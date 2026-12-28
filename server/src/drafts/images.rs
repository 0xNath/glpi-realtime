//! Pasted-image storage, quotas, validation, and retrieval for shared drafts.

use fred::prelude::*;
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::protocol::Room;
use crate::store::Grant;

use super::lua::PUT_IMAGE;
use super::{DraftError, Drafts, Kind};

/// Limits on pasted images attached to a shared draft.
pub const MAX_IMAGE_BYTES: usize = 256 * 1024;
pub const MAX_IMAGE_B64_BYTES: usize = MAX_IMAGE_BYTES.div_ceil(3) * 4;
/// WebSocket frame ceiling for `draft_image_put` / `draft_image` (base64 + JSON envelope).
pub const MAX_IMAGE_FRAME_BYTES: usize = 384 * 1024;
pub const MAX_IMAGES_PER_DRAFT: usize = 8;

/// `image_id`: 16..=96 lowercase hex characters (`[a-f0-9]{16,96}`, supporting SHA-384).
pub fn valid_image_id(s: &str) -> bool {
    (16..=96).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Allowed image MIME types (never SVG).
pub fn valid_image_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Checks that decoded bytes start with the magic header matching `mime`.
pub fn valid_image_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum B64Error {
    Invalid,
    TooLarge,
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Strict standard base64 decoder with an upfront decoded-byte ceiling.
pub fn decode_base64_bounded(input: &str, max_bytes: usize) -> Result<Vec<u8>, B64Error> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return Err(B64Error::Invalid);
    }
    let max_b64 = max_bytes.div_ceil(3) * 4;
    if bytes.len() > max_b64 {
        return Err(B64Error::TooLarge);
    }
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let decoded_len = (bytes.len() / 4) * 3 - pad;
    if decoded_len == 0 {
        return Err(B64Error::Invalid);
    }
    if decoded_len > max_bytes {
        return Err(B64Error::TooLarge);
    }
    let mut out = Vec::with_capacity(decoded_len);
    let (chunks, _) = bytes.as_chunks::<4>();
    let last_idx = chunks.len() - 1;
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx == last_idx;
        let a = b64_val(chunk[0]).ok_or(B64Error::Invalid)?;
        let b = b64_val(chunk[1]).ok_or(B64Error::Invalid)?;
        if is_last && pad == 2 {
            if chunk[2] != b'=' || chunk[3] != b'=' {
                return Err(B64Error::Invalid);
            }
            out.push((a << 2) | (b >> 4));
        } else if is_last && pad == 1 {
            let c = b64_val(chunk[2]).ok_or(B64Error::Invalid)?;
            if chunk[3] != b'=' {
                return Err(B64Error::Invalid);
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        } else {
            let c = b64_val(chunk[2]).ok_or(B64Error::Invalid)?;
            let d = b64_val(chunk[3]).ok_or(B64Error::Invalid)?;
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

/// Stored pasted image for a shared draft.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DraftImage {
    pub mime: String,
    pub data: String,
}

impl Drafts {
    pub(super) fn image_key_prefix(&self, room: &Room, kind: Kind, draft_id: &str) -> String {
        format!(
            "{}di:{room}:{}:{draft_id}:",
            self.store.prefix(),
            kind.as_str()
        )
    }

    fn image_key(&self, room: &Room, kind: Kind, draft_id: &str, image_id: &str) -> String {
        format!("{}{image_id}", self.image_key_prefix(room, kind, draft_id))
    }

    pub(super) fn image_index_key(&self, room: &Room, kind: Kind, draft_id: &str) -> String {
        format!(
            "{}dil:{room}:{}:{draft_id}",
            self.store.prefix(),
            kind.as_str()
        )
    }

    /// Stores a pasted image for a shared draft after validating MIME, size, and magic bytes.
    #[allow(clippy::too_many_arguments)]
    pub async fn put_image(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        image_id: &str,
        mime: &str,
        data: &str,
        caller_conn: &str,
        grant: &Grant,
    ) -> Result<(), DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        if !valid_image_id(image_id) || !valid_image_mime(mime) {
            return Err(DraftError::InvalidImage);
        }
        let decoded = match decode_base64_bounded(data, MAX_IMAGE_BYTES) {
            Ok(bytes) => bytes,
            Err(B64Error::TooLarge) => return Err(DraftError::TooLarge),
            Err(B64Error::Invalid) => return Err(DraftError::InvalidImage),
        };
        if !valid_image_magic(mime, &decoded) {
            return Err(DraftError::InvalidImage);
        }
        let img = DraftImage {
            mime: mime.to_string(),
            data: data.to_string(),
        };
        let json = serde_json::to_string(&img).expect("draft image serializes");
        let keys = vec![
            self.key(room, kind, draft_id),
            self.image_key(room, kind, draft_id, image_id),
            self.image_index_key(room, kind, draft_id),
            self.index_key(room),
        ];
        let args = vec![
            caller_conn.to_string(),
            image_id.to_string(),
            json,
            self.ttl_secs.to_string(),
            MAX_IMAGES_PER_DRAFT.to_string(),
            Self::index_field(kind, draft_id),
            super::MAX_DRAFTS_PER_ROOM.to_string(),
            self.image_key_prefix(room, kind, draft_id),
        ];
        let res: String = self
            .store
            .with(
                "draft",
                |c| async move { c.eval(PUT_IMAGE, keys, args).await },
            )
            .await
            .map_err(|e| {
                warn!(error = %e, %room, "drafts: put_image failed");
                DraftError::Unavailable
            })?;
        match res.as_str() {
            "ok" => Ok(()),
            "locked" => Err(DraftError::LockedImage),
            "too_many" => Err(DraftError::TooManyImages),
            "too_many_drafts" => Err(DraftError::TooManyDrafts),
            _ => Err(DraftError::Unavailable),
        }
    }

    /// Reads a pasted image belonging to a shared draft.
    pub async fn get_image(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        image_id: &str,
        grant: &Grant,
    ) -> Result<Option<DraftImage>, DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        if !valid_image_id(image_id) {
            return Err(DraftError::InvalidImage);
        }
        let raw: Option<String> = self
            .store
            .with("draft", |c| async move {
                c.get(self.image_key(room, kind, draft_id, image_id)).await
            })
            .await
            .map_err(|_| DraftError::Unavailable)?;
        Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_validation_and_magic_bytes() {
        assert!(valid_image_id("0123456789abcdef"));
        assert!(valid_image_id(&"a".repeat(64)));
        assert!(valid_image_id(&"a".repeat(96)));
        assert!(!valid_image_id("0123456789abcde")); // 15 chars
        assert!(!valid_image_id(&"a".repeat(97)));
        assert!(!valid_image_id("0123456789ABCDEF")); // uppercase rejected
        assert!(!valid_image_id("0123456789abcdeg")); // non-hex

        assert!(valid_image_mime("image/png"));
        assert!(valid_image_mime("image/jpeg"));
        assert!(valid_image_mime("image/gif"));
        assert!(valid_image_mime("image/webp"));
        assert!(!valid_image_mime("image/svg+xml"));
        assert!(!valid_image_mime("text/html"));

        assert!(valid_image_magic("image/png", b"\x89PNG\r\n\x1a\nxxxx"));
        assert!(!valid_image_magic("image/png", b"<svg></svg>"));
        assert!(valid_image_magic("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!valid_image_magic("image/jpeg", b"\x89PNG\r\n\x1a\n"));
        assert!(valid_image_magic("image/gif", b"GIF89a\x01\x00"));
        assert!(valid_image_magic("image/gif", b"GIF87a\x01\x00"));
        assert!(valid_image_magic("image/webp", b"RIFF\x10\x00\x00\x00WEBP"));
        assert!(!valid_image_magic(
            "image/webp",
            b"RIFF\x10\x00\x00\x00AVI "
        ));
        assert!(!valid_image_magic("image/webp", b"RIFF1234"));
    }

    #[test]
    fn base64_decoder_bounds_and_padding() {
        // "hello" -> "aGVsbG8="
        assert_eq!(decode_base64_bounded("aGVsbG8=", 16).unwrap(), b"hello");
        // "hi" -> "aGk="
        assert_eq!(decode_base64_bounded("aGk=", 16).unwrap(), b"hi");
        // "a" -> "YQ=="
        assert_eq!(decode_base64_bounded("YQ==", 16).unwrap(), b"a");
        // "abc" -> "YWJj"
        assert_eq!(decode_base64_bounded("YWJj", 16).unwrap(), b"abc");

        assert_eq!(decode_base64_bounded("", 16), Err(B64Error::Invalid));
        assert_eq!(decode_base64_bounded("abc", 16), Err(B64Error::Invalid));
        assert_eq!(
            decode_base64_bounded("aGVs!G8=", 16),
            Err(B64Error::Invalid)
        );
        assert_eq!(
            decode_base64_bounded("aGVsbG8=", 4),
            Err(B64Error::TooLarge)
        );
    }
}
