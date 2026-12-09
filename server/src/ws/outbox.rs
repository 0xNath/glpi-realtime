//! What a connection sends: a bounded queue, drained to the socket by a writer task.

use std::borrow::Cow;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::extract::ws::{Message, Utf8Bytes, WebSocket};
use futures_util::SinkExt;
use futures_util::stream::SplitSink;
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;
use tokio::task::JoinHandle;

use crate::protocol::{self, ByeReason, ServerMsg};

/// Why a connection ends.
pub(super) enum End {
    /// Peer closed or the transport failed.
    Gone,
    /// We close, after telling the client why.
    Bye(ByeReason),
    /// Outbound queue full: drop without further writes.
    Slow,
}

impl End {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Gone => "gone",
            Self::Slow => "slow",
            Self::Bye(r) => r.label(),
        }
    }
}

/// What handling a message or an event leads to: go on, or end the connection.
pub(super) type Flow = Result<(), End>;

pub(super) struct Outbox {
    tx: mpsc::Sender<Message>,
    anon_view: Arc<AtomicBool>,
}

/// The queue and its writer task. Text frames are anonymized for self-service sessions
/// (`anon_view`): `anon` never leaves the server.
pub(super) fn spawn(
    mut sink: SplitSink<WebSocket, Message>,
    capacity: usize,
    anon_view: bool,
) -> (Outbox, JoinHandle<()>) {
    let (tx, mut rx) = mpsc::channel::<Message>(capacity);
    let anon_flag = Arc::new(AtomicBool::new(anon_view));
    let writer_anon = Arc::clone(&anon_flag);
    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            let anon = writer_anon.load(Ordering::Acquire);
            let m = match m {
                Message::Text(t) => match crate::avatar::anonymize(t.as_str(), anon) {
                    Cow::Borrowed(_) => Message::Text(t),
                    Cow::Owned(o) => Message::Text(o.into()),
                },
                other => other,
            };
            let is_close = matches!(m, Message::Close(_));
            if sink.send(m).await.is_err() || is_close {
                break;
            }
        }
        let _ = sink.close().await;
    });
    (
        Outbox {
            tx,
            anon_view: anon_flag,
        },
        writer,
    )
}

impl Outbox {
    /// Updates whether outgoing frames must anonymize support agents (after session refresh).
    pub(super) fn set_anon_view(&self, v: bool) {
        self.anon_view.store(v, Ordering::Release);
    }

    /// Queues a frame without waiting: a full queue means the client does not keep up.
    pub(super) fn push(&self, m: Message) -> Flow {
        self.tx.try_send(m).map_err(|e| match e {
            TrySendError::Full(_) => End::Slow,
            TrySendError::Closed(_) => End::Gone,
        })?;
        metrics::counter!("rt_messages_out_total").increment(1);
        Ok(())
    }

    /// An already encoded frame (accepts `String` or refcounted `Utf8Bytes` without copying).
    pub(super) fn text(&self, text: impl Into<Utf8Bytes>) -> Flow {
        self.push(Message::Text(text.into()))
    }

    /// Best-effort send of an already encoded ephemeral frame (`world_peer`): drops if the
    /// outbound queue is full instead of disconnecting the peer as slow.
    pub(super) fn try_text(&self, text: impl Into<Utf8Bytes>) {
        if self.tx.try_send(Message::Text(text.into())).is_ok() {
            metrics::counter!("rt_messages_out_total").increment(1);
        }
    }

    /// `msg`, answering the client's request `id` if any.
    pub(super) fn send(&self, msg: &ServerMsg, id: Option<u32>) -> Flow {
        self.text(protocol::encode(msg, id))
    }

    /// For the presence tracker, which writes to this connection itself.
    pub(super) fn sender(&self) -> mpsc::Sender<Message> {
        self.tx.clone()
    }

    /// Shared `anon_view` flag so broadcast fan-outs can pre-anonymize once per visibility class.
    pub(super) fn anon_view(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.anon_view)
    }

    pub(super) fn is_anon_view(&self) -> bool {
        self.anon_view.load(Ordering::Acquire)
    }
}
