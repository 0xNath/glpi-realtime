//! Handshake checks: Origin, session cookie, token format and hashing.
//!
//! The plugin generates `bin2hex(random_bytes(32))` (64 lowercase hex chars), stores the
//! session under `rt:s:{sha384(token)}` and sends the token in an HttpOnly cookie
//! restricted to `/ws`. Only the hash ever reaches Valkey.

use sha2::{Digest, Sha384};

pub const TOKEN_LEN: usize = 64;
/// Length of a lowercase hex-encoded SHA-384 session token hash (`rt:s:{hash}`).
pub const TOKEN_HASH_LEN: usize = 96;

/// Returns the token if it has the expected shape; anything else is rejected
/// before touching Valkey.
pub fn valid_token(token: &str) -> Option<&str> {
    (token.len() == TOKEN_LEN
        && token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(token)
}

pub fn token_hash(token: &str) -> String {
    hex::encode(Sha384::digest(token.as_bytes()))
}

/// Extracts every matching cookie value from one or more raw `Cookie` header byte slices,
/// in order. Operates at the byte level so an unrelated cookie containing non-UTF-8
/// `obs-text` bytes in the same `Cookie` header never discards a valid ASCII token.
pub fn cookie_values_bytes<'a, 'b, I>(
    headers: I,
    name: &'b str,
) -> impl Iterator<Item = &'a str> + use<'a, 'b, I>
where
    I: IntoIterator<Item = &'a [u8]>,
{
    let target = name.as_bytes();
    headers
        .into_iter()
        .flat_map(|h| h.split(|&b| b == b';'))
        .filter_map(move |pair| {
            let trimmed = pair.trim_ascii();
            let eq = trimmed.iter().position(|&b| b == b'=')?;
            let key = &trimmed[..eq];
            if key != target {
                return None;
            }
            let val = trimmed[eq + 1..].trim_ascii();
            let val = trim_quotes(val);
            std::str::from_utf8(val).ok()
        })
}

fn trim_quotes(mut s: &[u8]) -> &[u8] {
    while let Some((&b'"', rest)) = s.split_first() {
        s = rest;
    }
    while let Some((&b'"', rest)) = s.split_last() {
        s = rest;
    }
    s
}

/// Extracts every matching cookie value from one or more `Cookie` header values, in order.
pub fn cookie_values<'a, 'b, I>(
    headers: I,
    name: &'b str,
) -> impl Iterator<Item = &'a str> + use<'a, 'b, I>
where
    I: IntoIterator<Item = &'a str>,
{
    cookie_values_bytes(headers.into_iter().map(str::as_bytes), name)
}

/// Extracts the first cookie value matching `name` from one or more `Cookie` header values.
pub fn cookie_value<'a>(headers: impl IntoIterator<Item = &'a str>, name: &str) -> Option<&'a str> {
    cookie_values(headers, name).next()
}

/// Exact match against the allow-list (scheme and host are case-insensitive).
pub fn origin_allowed(origin: Option<&str>, allowed: &[String]) -> bool {
    match origin {
        Some(o) => {
            let o = o.trim_end_matches('/');
            allowed
                .iter()
                .any(|a| a.trim_end_matches('/').eq_ignore_ascii_case(o))
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOK: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn token_shape() {
        assert!(valid_token(TOK).is_some());
        assert!(valid_token(&TOK[1..]).is_none());
        assert!(valid_token(&TOK.to_uppercase()).is_none());
        assert!(valid_token(&format!("{}g", &TOK[1..])).is_none());
        assert!(valid_token("").is_none());
    }

    #[test]
    fn hash_is_sha384_hex() {
        let digest = token_hash("abc");
        assert_eq!(digest.len(), TOKEN_HASH_LEN);
        assert_eq!(
            digest,
            "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"
        );
    }

    #[test]
    fn cookie_parsing() {
        let h = ["a=1; glpi_rt=xyz; b=2"];
        assert_eq!(cookie_value(h, "glpi_rt"), Some("xyz"));
        assert_eq!(
            cookie_value(["glpi_rtx=1", "glpi_rt=\"q\""], "glpi_rt"),
            Some("q")
        );
        assert_eq!(cookie_value(["a=1"], "glpi_rt"), None);
        let all: Vec<_> = cookie_values(
            [
                "glpi_rt=first; other=0; glpi_rt=\"second\"",
                " glpi_rtx=3; glpi_rt = nope; glpi_rt=third ",
            ],
            "glpi_rt",
        )
        .collect();
        assert_eq!(all, vec!["first", "second", "third"]);
        let raw_with_obs: [&[u8]; 1] = [b"legacy=caf\xe9; glpi_rt=ascii_ok; tail=\xff"];
        let parsed: Vec<_> = cookie_values_bytes(raw_with_obs, "glpi_rt").collect();
        assert_eq!(parsed, vec!["ascii_ok"]);
    }

    #[test]
    fn origins() {
        let allowed = vec!["https://glpi.example".to_string()];
        assert!(origin_allowed(Some("https://glpi.example"), &allowed));
        assert!(origin_allowed(Some("HTTPS://GLPI.EXAMPLE/"), &allowed));
        assert!(!origin_allowed(Some("https://evil.example"), &allowed));
        assert!(!origin_allowed(Some("https://glpi.example.evil"), &allowed));
        assert!(!origin_allowed(Some("null"), &allowed));
        assert!(!origin_allowed(None, &allowed));
    }
}
