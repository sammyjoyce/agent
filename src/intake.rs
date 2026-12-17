//! Bounded read-only source pages. Pi owns timing, admission and checkpoints.
use crate::{
    background::{SourcePollCursor, SourceRead},
    protocol::SourceState,
    sources::{
        DISCOVERY_ACCOUNT, SourceBatch, SourceConfig, SourceCoverage, SourceKey,
        github::{GitHubSubject, PrReviewPolicy},
    },
};
use anyhow::{Context, Result, ensure};

pub async fn poll(
    config: &[SourceConfig],
    states: &[SourceState],
    cursor: Option<SourcePollCursor>,
    pr_review_policy: Option<PrReviewPolicy>,
) -> Result<(Vec<SourceRead>, Vec<SourceKey>, Option<SourcePollCursor>)> {
    let catalog = crate::sources::configured(config).await;
    let mut reads = Vec::new();
    let mut retired = Vec::new();
    if cursor.is_none() {
        retired = states
            .iter()
            .filter(|state| {
                state.source.account == DISCOVERY_ACCOUNT
                    && state.checkpoint.is_none()
                    && !catalog
                        .failures
                        .iter()
                        .any(|failure| failure.source == state.source)
                    && !catalog
                        .sources
                        .iter()
                        .any(|source| source.key() == state.source)
            })
            .map(|state| state.source.clone())
            .collect();
        for batch in catalog.failures {
            let expected_checkpoint = states
                .iter()
                .find(|state| state.source == batch.source)
                .and_then(|state| state.checkpoint.clone());
            reads.push(SourceRead {
                batch,
                expected_checkpoint,
                reviews: None,
                review_warning: None,
            });
        }
    }
    let mut sources = catalog.sources.into_iter();
    let (source, page) = if let Some(cursor) = cursor {
        ensure!(cursor.page < 4, "Source continuation page is invalid");
        let source = sources
            .find(|source| source.key() == cursor.source)
            .context("Source accounts changed during collection; saved checkpoints are retained")?;
        (Some(source), cursor.page)
    } else {
        (sources.next(), 0)
    };
    let Some(source) = source else {
        return Ok((reads, retired, None));
    };
    let key = source.key();
    let expected_checkpoint = states
        .iter()
        .find(|state| state.source == key)
        .and_then(|state| state.checkpoint.clone());
    let (mut batch, mut review) = source
        .poll_with_reviews(
            expected_checkpoint.as_ref(),
            pr_review_policy.unwrap_or_default(),
        )
        .await
        .unwrap_or_else(|_| {
            (
                SourceBatch {
                    progress: None,
                    source: key.clone(),
                    events: Vec::new(),
                    checkpoint: None,
                    coverage: SourceCoverage::Unavailable {
                        message: "Source read failed; coverage is unknown".into(),
                    },
                },
                Default::default(),
            )
        });
    // Older runtimes send no policy and put every event into general triage.
    if key.provider == "github" && pr_review_policy.is_none() {
        let count = batch.events.len();
        batch
            .events
            .retain(|event| matches!(event.github, Some(GitHubSubject::Other { .. })));
        if batch.events.len() != count {
            batch.checkpoint = None;
            batch.coverage = SourceCoverage::Partial {
                message: "GitHub PRs require a compatible runtime; checkpoint retained".into(),
            };
        }
    }
    // Each page is admitted before another is read. Keep room for protocol
    // framing even when provider normalization expands an unusually large page.
    let limit = crate::runtime::MAX_FRAME_BYTES / 2;
    let bytes = serde_json::to_vec(&batch)?.len();
    if bytes > limit {
        batch.events.clear();
        review = Default::default();
        batch.checkpoint = None;
        batch.coverage = SourceCoverage::Partial {
            message: "Source page exceeds the transport limit; checkpoint retained".into(),
        };
    } else if let Some(reviews) = &review.reviews
        && bytes + serde_json::to_vec(reviews)?.len() > limit
    {
        review.reviews = None;
        review.warning = Some("GitHub review findings exceeded the transport limit".into());
    }
    let next = if batch.coverage == SourceCoverage::More && page < 3 {
        Some(SourcePollCursor {
            source: key,
            page: page + 1,
        })
    } else {
        sources.next().map(|source| SourcePollCursor {
            source: source.key(),
            page: 0,
        })
    };
    reads.push(SourceRead {
        batch,
        expected_checkpoint,
        reviews: review.reviews,
        review_warning: review.warning,
    });
    Ok((reads, retired, next))
}
