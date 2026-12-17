//! Checkpoints carry notification IDs, never trusted classifications, paths or event bodies.
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

use crate::sources::SourceBatch;

const MAX_PENDING: usize = 2048;
const MAX_REPLAYS: usize = 4;
const MAX_ATTEMPTS: u8 = 8;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RetryQueue {
    pending: Vec<Retry>,
    gap_until: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Retry {
    id: u64,
    attempts: u8,
}

impl RetryQueue {
    pub(super) fn is_empty(&self) -> bool {
        self.pending.is_empty() && self.gap_until == 0
    }

    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            self.pending.len() <= MAX_PENDING
                && self
                    .pending
                    .iter()
                    .all(|retry| retry.attempts < MAX_ATTEMPTS),
            "Invalid GitHub retry queue"
        );
        Ok(())
    }

    pub(super) fn warning(&self, now: u64) -> Option<String> {
        (!self.pending.is_empty() || now < self.gap_until).then(|| {
            "Some GitHub subjects or review threads could not be verified. Only confirmed findings are shown.".to_owned()
        })
    }

    pub(super) fn due(&self) -> impl Iterator<Item = u64> {
        self.pending.iter().take(MAX_REPLAYS).map(|retry| retry.id)
    }

    pub(super) fn settle(
        &mut self,
        batch: &SourceBatch,
        mut failed: BTreeSet<u64>,
        mut gap: bool,
        now: u64,
    ) {
        let observed: BTreeSet<u64> = batch
            .events
            .iter()
            .filter_map(|event| event.id.parse().ok())
            .collect();
        let mut attempts = BTreeMap::new();
        for retry in self.pending.drain(..self.pending.len().min(MAX_REPLAYS)) {
            attempts.insert(retry.id, retry.attempts + 1);
        }
        // Overlap can settle another queued ID before it reaches the front.
        self.pending
            .retain(|retry| failed.remove(&retry.id) || !observed.contains(&retry.id));
        for id in failed {
            let attempts = attempts.get(&id).copied().unwrap_or_default();
            if attempts == MAX_ATTEMPTS || self.pending.len() == MAX_PENDING {
                gap = true;
            } else {
                self.pending.push(Retry { id, attempts });
            }
        }
        if gap {
            self.gap_until = now.saturating_add(7 * 86_400);
        } else if now >= self.gap_until {
            self.gap_until = 0;
        }
    }
}
