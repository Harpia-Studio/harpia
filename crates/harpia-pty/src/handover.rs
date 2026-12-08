use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use crate::wire::MAX_RECONNECT_BUFFER_BYTES;

pub const UNACKED_EXIT_ORPHAN_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BufferedPtyEvent {
    Data {
        pty_id: u32,
        fg_pgid: i32,
        data: Vec<u8>,
    },
    InputClosed {
        pty_id: u32,
    },
    Exit {
        pty_id: u32,
        exit_code: Option<i32>,
    },
}

/// Per-PTY bounded reconnect buffer (`4 MiB` cap) that evicts oldest `Data` chunks while
/// guaranteeing `Exit` and `InputClosed` events are NEVER dropped during a live handover.
#[derive(Debug, Default)]
pub struct SessionReconnectBuffer {
    events: VecDeque<BufferedPtyEvent>,
    buffered_data_bytes: usize,
    dropped_data_bytes: u64,
}

impl SessionReconnectBuffer {
    pub fn push(&mut self, event: BufferedPtyEvent) {
        match event {
            BufferedPtyEvent::Data {
                pty_id,
                fg_pgid,
                data,
            } => {
                let chunk_len = data.len();
                if chunk_len > MAX_RECONNECT_BUFFER_BYTES {
                    let keep_from = chunk_len - MAX_RECONNECT_BUFFER_BYTES;
                    let dropped = chunk_len - MAX_RECONNECT_BUFFER_BYTES;
                    self.dropped_data_bytes = self
                        .dropped_data_bytes
                        .saturating_add(u64::try_from(dropped).unwrap_or(u64::MAX));
                    // Evict all prior Data chunks, preserve non-Data lifecycle events.
                    self.evict_all_data();
                    self.buffered_data_bytes = MAX_RECONNECT_BUFFER_BYTES;
                    self.events.push_back(BufferedPtyEvent::Data {
                        pty_id,
                        fg_pgid,
                        data: data[keep_from..].to_vec(),
                    });
                    return;
                }

                while self.buffered_data_bytes + chunk_len > MAX_RECONNECT_BUFFER_BYTES {
                    if !self.evict_oldest_data() {
                        break;
                    }
                }
                self.buffered_data_bytes = self.buffered_data_bytes.saturating_add(chunk_len);
                self.events.push_back(BufferedPtyEvent::Data {
                    pty_id,
                    fg_pgid,
                    data,
                });
            }
            lifecycle => {
                // Never evict Exit or InputClosed.
                self.events.push_back(lifecycle);
            }
        }
    }

    fn evict_oldest_data(&mut self) -> bool {
        if let Some(pos) = self
            .events
            .iter()
            .position(|e| matches!(e, BufferedPtyEvent::Data { .. }))
            && let Some(BufferedPtyEvent::Data { data, .. }) = self.events.remove(pos)
        {
            self.buffered_data_bytes = self.buffered_data_bytes.saturating_sub(data.len());
            self.dropped_data_bytes = self
                .dropped_data_bytes
                .saturating_add(u64::try_from(data.len()).unwrap_or(u64::MAX));
            return true;
        }
        false
    }

    fn evict_all_data(&mut self) {
        let mut kept = VecDeque::new();
        while let Some(ev) = self.events.pop_front() {
            match ev {
                BufferedPtyEvent::Data { data, .. } => {
                    self.buffered_data_bytes = self.buffered_data_bytes.saturating_sub(data.len());
                    self.dropped_data_bytes = self
                        .dropped_data_bytes
                        .saturating_add(u64::try_from(data.len()).unwrap_or(u64::MAX));
                }
                other => kept.push_back(other),
            }
        }
        self.events = kept;
    }

    pub fn drain(&mut self) -> Vec<BufferedPtyEvent> {
        self.buffered_data_bytes = 0;
        self.events.drain(..).collect()
    }

    pub fn buffered_data_bytes(&self) -> usize {
        self.buffered_data_bytes
    }

    pub fn dropped_data_bytes(&self) -> u64 {
        self.dropped_data_bytes
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoverClaimResult {
    pub controller_epoch: u64,
    pub buffered_event_count: usize,
    pub unacked_exits: Vec<(u32, Option<i32>)>,
}

/// Coordinates causal live handover between controllers (`prepare_handover` -> `claim_controller`
/// -> `resume_stream` / `abort_handover`) with zero output/exit loss.
#[derive(Debug, Default)]
pub struct OutboundHub {
    controller_epoch: u64,
    buffering: bool,
    buffers: HashMap<u32, SessionReconnectBuffer>,
    unacked_exits: HashMap<u32, (Option<i32>, Instant)>,
}

impl OutboundHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn controller_epoch(&self) -> u64 {
        self.controller_epoch
    }

    pub fn is_buffering(&self) -> bool {
        self.buffering
    }

    pub fn prepare_handover(&mut self) -> u64 {
        self.buffering = true;
        self.controller_epoch
    }

    pub fn record_event(&mut self, event: BufferedPtyEvent) -> Option<BufferedPtyEvent> {
        let pty_id = match &event {
            BufferedPtyEvent::Data { pty_id, .. }
            | BufferedPtyEvent::InputClosed { pty_id }
            | BufferedPtyEvent::Exit { pty_id, .. } => *pty_id,
        };
        if let BufferedPtyEvent::Exit { pty_id, exit_code } = &event {
            self.unacked_exits
                .insert(*pty_id, (*exit_code, Instant::now()));
        }

        if self.buffering {
            self.buffers.entry(pty_id).or_default().push(event);
            None
        } else {
            Some(event)
        }
    }

    pub fn claim_controller(&mut self, start_buffered: bool) -> HandoverClaimResult {
        self.prune_expired_exits();
        self.controller_epoch = self.controller_epoch.saturating_add(1);
        self.buffering = start_buffered;
        let buffered_event_count = self.buffers.values().map(|b| b.events.len()).sum();
        let unacked_exits = self
            .unacked_exits
            .iter()
            .map(|(&id, (code, _))| (id, *code))
            .collect();
        HandoverClaimResult {
            controller_epoch: self.controller_epoch,
            buffered_event_count,
            unacked_exits,
        }
    }

    pub fn resume_stream(&mut self) -> Vec<BufferedPtyEvent> {
        self.buffering = false;
        let mut flushed = Vec::new();
        let mut ids: Vec<u32> = self.buffers.keys().copied().collect();
        ids.sort_unstable();
        for id in ids {
            if let Some(mut buf) = self.buffers.remove(&id) {
                flushed.extend(buf.drain());
            }
        }
        flushed
    }

    pub fn abort_handover(&mut self) -> Vec<BufferedPtyEvent> {
        self.resume_stream()
    }

    pub fn ack_exit(&mut self, pty_id: u32) {
        self.unacked_exits.remove(&pty_id);
    }

    fn prune_expired_exits(&mut self) {
        let now = Instant::now();
        self.unacked_exits
            .retain(|_, (_, ts)| now.saturating_duration_since(*ts) < UNACKED_EXIT_ORPHAN_TTL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handover_buffers_bounded_data_and_never_drops_exit_events() {
        let mut hub = OutboundHub::new();
        hub.prepare_handover();
        assert!(hub.is_buffering());

        // Push 5 MiB of data (exceeds 4 MiB cap) + an Exit event
        let big_chunk = vec![b'A'; 3 * 1024 * 1024];
        assert!(
            hub.record_event(BufferedPtyEvent::Data {
                pty_id: 1,
                fg_pgid: 100,
                data: big_chunk.clone(),
            })
            .is_none()
        );
        assert!(
            hub.record_event(BufferedPtyEvent::Data {
                pty_id: 1,
                fg_pgid: 100,
                data: vec![b'B'; 2 * 1024 * 1024],
            })
            .is_none()
        );
        assert!(
            hub.record_event(BufferedPtyEvent::Exit {
                pty_id: 1,
                exit_code: Some(0),
            })
            .is_none()
        );

        let claim = hub.claim_controller(true);
        assert_eq!(claim.controller_epoch, 1);
        assert_eq!(claim.unacked_exits, vec![(1, Some(0))]);

        let flushed = hub.resume_stream();
        assert!(!hub.is_buffering());
        // Oldest 3 MiB chunk evicted, 2 MiB chunk + Exit preserved
        assert!(flushed.iter().any(|e| matches!(
            e,
            BufferedPtyEvent::Exit {
                pty_id: 1,
                exit_code: Some(0)
            }
        )));
        let total_data: usize = flushed
            .iter()
            .filter_map(|e| match e {
                BufferedPtyEvent::Data { data, .. } => Some(data.len()),
                _ => None,
            })
            .sum();
        assert!(total_data <= MAX_RECONNECT_BUFFER_BYTES);
    }
}
