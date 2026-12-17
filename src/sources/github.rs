//! GitHub notification intake through the existing Switchboard GitHub CLI.
//! Includes read threads in a seven-day initial window, then overlaps settled
//! windows by two minutes. GitHub's notification feed is not a repository archive.
//! The native CLI owns pagination; returned updates need not be in time order.

mod retry;
mod reviews;

use std::{collections::BTreeSet, time::Duration};

use anyhow::{Context, Result, ensure};
use retry::RetryQueue;
use reviews::ReviewPlan;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::task::JoinSet;

use crate::{
    protocol::SourceRef,
    sources::{
        ReadOutput, Source, SourceBatch, SourceCheckpoint, SourceCoverage, SourceEvent, SourceKey,
        now_seconds, read_command,
    },
};

#[derive(
    Clone,
    Copy,
    Debug,
    Default,
    PartialEq,
    Eq,
    Deserialize,
    Serialize,
    schemars::JsonSchema,
    ts_rs::TS,
)]
#[serde(rename_all = "snake_case")]
pub enum PrReviewPolicy {
    #[default]
    Off,
    Notify,
}

impl PrReviewPolicy {
    pub(crate) fn is_off(&self) -> bool {
        *self == Self::Off
    }
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema, ts_rs::TS,
)]
pub enum GitHubNonPrSubject {
    Issue,
    Release,
    Commit,
    Discussion,
    RepositoryInvitation,
    RepositoryVulnerabilityAlert,
    DependabotAlert,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GitHubSubject {
    PullRequest {
        repository_id: String,
        repository: String,
        number: u32,
    },
    CheckSuite,
    Other {
        subject_type: GitHubNonPrSubject,
    },
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema, ts_rs::TS)]
pub struct GitHubReview {
    pub repository_id: String,
    pub repository: String,
    pub number: u32,
    pub head: String,
    pub ci: String,
    pub findings: Vec<GitHubReviewFinding>,
}

#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema, ts_rs::TS)]
pub struct GitHubReviewFinding {
    pub id: String,
    pub version: String,
    pub summary: String,
}

#[derive(Default)]
pub struct ReviewRead {
    pub(crate) reviews: Option<Vec<GitHubReview>>,
    pub(crate) warning: Option<String>,
}

#[derive(Debug)]
pub struct GitHubSource {
    namespace: String,
    owner_filter: Option<GitHubOwnerFilter>,
}

/// Partition notifications using repository.full_name, never subject/title text.
#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema, ts_rs::TS)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitHubOwnerFilter {
    Include { owners: Vec<String> },
    Exclude { owners: Vec<String> },
}

fn valid_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && owner
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && !owner.contains("--")
}

impl GitHubOwnerFilter {
    fn checkpoint_policy(&self) -> String {
        let (Self::Include { owners } | Self::Exclude { owners }) = self;
        let mut owners: Vec<_> = owners
            .iter()
            .map(|owner| owner.to_ascii_lowercase())
            .collect();
        owners.sort();
        owners.dedup();
        let mode = match self {
            Self::Include { .. } => "include",
            Self::Exclude { .. } => "exclude",
        };
        format!("{mode}:{}", owners.join(","))
    }

    pub fn validate(&self) -> Result<()> {
        let (Self::Include { owners } | Self::Exclude { owners }) = self;
        ensure!(
            !owners.is_empty() && owners.iter().all(|owner| valid_owner(owner)),
            "GitHub owner filter needs nonempty exact owner names"
        );
        Ok(())
    }

    fn accepts(&self, owner: &str) -> bool {
        let (Self::Include { owners } | Self::Exclude { owners }) = self;
        let found = owners
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(owner));
        match self {
            Self::Include { .. } => found,
            Self::Exclude { .. } => !found,
        }
    }
}

#[derive(Deserialize)]
struct Registry {
    namespaces: Vec<Namespace>,
}
#[derive(Deserialize)]
struct Namespace {
    id: String,
    provider: String,
}
#[derive(Debug, Deserialize, Serialize)]
struct Window {
    account: String,
    since: u64,
    until: u64,
    not_before: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_policy: Option<String>,
    #[serde(default, skip_serializing_if = "RetryQueue::is_empty")]
    retry: RetryQueue,
}

impl Window {
    fn checkpoint(&self, batch: &mut SourceBatch) -> Result<()> {
        if batch.coverage == SourceCoverage::Complete {
            batch.checkpoint = Some(SourceCheckpoint {
                value: serde_json::to_string(self)?,
            });
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Envelope {
    status: String,
    fields: Option<Fields>,
}
#[derive(Deserialize, Serialize)]
struct Fields {
    status: String,
    stdout_text: String,
}
enum ScopedRead {
    Graphql(String),
    Notification(u64),
}

impl ScopedRead {
    async fn read(self, namespace: &str) -> Result<Value> {
        let (endpoint, flag, argument) = match self {
            Self::Graphql(query) => ("graphql".to_owned(), "-f", query),
            Self::Notification(id) => (
                format!("notifications/threads/{id}"),
                "--method",
                "GET".to_owned(),
            ),
        };
        let args = [
            "switchboard".into(),
            "github.cli.read".into(),
            "--ns".into(),
            namespace.into(),
            "--json".into(),
            "--".into(),
            "api".into(),
            endpoint,
            flag.into(),
            argument,
        ];
        let output = tokio::time::timeout(Duration::from_secs(8), read_command(&args)).await??;
        ensure!(
            output.exit_code == 0 && !output.truncated,
            "GitHub subject read failed"
        );
        let mut envelope: Value = serde_json::from_str(&output.stdout)?;
        ensure!(
            envelope["status"] == "executed" && envelope["fields"]["status"] == "ok",
            "Incomplete GitHub result"
        );
        Ok(envelope["fields"]["response"].take())
    }
}

#[derive(Deserialize)]
struct Notification {
    #[serde(default)]
    id: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    repository: serde_json::Value,
    #[serde(default)]
    subject: serde_json::Value,
}
#[derive(Deserialize)]
struct Repository {
    full_name: String,
    node_id: Option<String>,
}
#[derive(Deserialize)]
struct Subject {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    url: Option<String>,
    latest_comment_url: Option<String>,
}
struct Page {
    notifications: Vec<Notification>,
    has_next: bool,
    poll_interval: u64,
}
struct Scan {
    notifications: Vec<Notification>,
    exhausted: bool,
    poll_interval: u64,
}

impl GitHubSource {
    pub fn new(namespace: String) -> Result<Self> {
        ensure!(
            !namespace.trim().is_empty(),
            "GitHub source needs an explicit namespace"
        );
        Ok(Self {
            namespace,
            owner_filter: None,
        })
    }

    pub async fn discover(selected: Option<&[String]>) -> Result<Vec<Self>> {
        Self::discover_filtered(selected, None).await
    }

    pub async fn discover_filtered(
        selected: Option<&[String]>,
        filter: Option<GitHubOwnerFilter>,
    ) -> Result<Vec<Self>> {
        if let Some(filter) = &filter {
            filter.validate()?;
        }

        let output = read_command(&[
            "switchboard".into(),
            "ns".into(),
            "list".into(),
            "--json".into(),
        ])
        .await?;
        output.check_discovery()?;
        let mut sources = Self::from_registry(&output.stdout, selected)?;
        for source in &mut sources {
            source.owner_filter = filter.clone();
        }
        Ok(sources)
    }

    fn from_registry(output: &str, selected: Option<&[String]>) -> Result<Vec<Self>> {
        let registry: Registry =
            serde_json::from_str(output).context("Invalid Switchboard namespace registry")?;
        let namespaces: Vec<_> = registry
            .namespaces
            .into_iter()
            .filter(|item| item.provider == "github")
            .collect();
        if let Some(selected) = selected {
            for namespace in selected {
                ensure!(
                    namespaces.iter().any(|item| &item.id == namespace),
                    "Requested GitHub namespace is not configured"
                );
            }
        }
        namespaces
            .into_iter()
            .filter(|item| selected.is_none_or(|ids| ids.contains(&item.id)))
            .map(|item| Self::new(item.id))
            .collect()
    }

    fn window(&self, checkpoint: Option<&SourceCheckpoint>, now: u64) -> Result<Window> {
        let mut window = match checkpoint {
            Some(checkpoint) => serde_json::from_str(&checkpoint.value)
                .context("Invalid GitHub source checkpoint")?,
            None => Window {
                account: self.namespace.clone(),
                since: now.saturating_sub(7 * 86_400),
                until: 0,
                not_before: 0,
                owner_policy: None,
                retry: RetryQueue::default(),
            },
        };
        ensure!(
            window.account == self.namespace,
            "GitHub checkpoint belongs to another account"
        );
        let policy = self
            .owner_filter
            .as_ref()
            .map(GitHubOwnerFilter::checkpoint_policy);
        if window.owner_policy != policy {
            // A broader/different partition must not inherit the old partition's
            // consumed window or throttle. Replay the normal seven-day intake
            // horizon; journal event identity deduplicates already-admitted rows.
            // This is notification intake, not a historical repository backfill.
            window.since = now.saturating_sub(7 * 86_400);
            window.not_before = 0;
            window.owner_policy = policy;
            window.retry = RetryQueue::default();
        }
        window.retry.validate()?;
        // Every native scan starts from the last committed baseline. Legacy
        // before/page fields are ignored rather than carrying their stuck keyset.
        window.until = now.saturating_add(1);
        ensure!(
            window.since < window.until,
            "GitHub checkpoint window is invalid"
        );
        Ok(window)
    }

    async fn replay_notifications(
        &self,
        retry: &RetryQueue,
        batch: &mut SourceBatch,
        plan: &mut ReviewPlan,
    ) -> BTreeSet<u64> {
        let mut missing = BTreeSet::new();
        if batch.coverage != SourceCoverage::Complete {
            return missing;
        }
        let mut reads = JoinSet::new();
        for id in retry.due() {
            if batch.events.iter().any(|event| event.id == id.to_string()) || !missing.insert(id) {
                continue;
            }
            let namespace = self.namespace.clone();
            reads.spawn(async move {
                let value = ScopedRead::Notification(id).read(&namespace).await?;
                let row: Notification = serde_json::from_value(value)?;
                ensure!(
                    row.id == id.to_string(),
                    "GitHub notification identity mismatch"
                );
                anyhow::Ok((id, row))
            });
        }
        while let Some(result) = reads.join_next().await {
            if let Ok(Ok((id, row))) = result
                && let Ok(event) = self.event(row, batch.events.len(), plan)
            {
                missing.remove(&id);
                batch.events.extend(event);
            }
        }
        missing
    }

    fn event(
        &self,
        notification: Notification,
        index: usize,
        plan: &mut ReviewPlan,
    ) -> Result<Option<SourceEvent>> {
        let key = self.key();
        let repository: Repository = serde_json::from_value(notification.repository)?;
        let (owner, repo) = repository
            .full_name
            .split_once('/')
            .context("Missing GitHub owner")?;
        ensure!(
            valid_owner(owner)
                && !repo.is_empty()
                && repo.len() <= 100
                && !matches!(repo, "." | "..")
                && repo
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
            "Invalid GitHub repository"
        );
        if self
            .owner_filter
            .as_ref()
            .is_some_and(|filter| !filter.accepts(owner))
        {
            return Ok(None);
        }
        let subject: Subject = serde_json::from_value(notification.subject)?;
        ensure!(
            !notification.id.is_empty()
                && !subject.kind.trim().is_empty()
                && !subject.title.trim().is_empty(),
            "Incomplete GitHub notification"
        );
        parse_timestamp(&notification.updated_at)?;
        let github = plan.classify(&repository, &subject, index);
        let mut text = format!(
            "Repository: {}\nType: {}\nReason: {}\nUpdated: {}\nSubject: {}",
            repository.full_name,
            subject.kind,
            notification.reason,
            notification.updated_at,
            subject.title
        );
        if let Some(url) = subject.url {
            text.push_str(&format!("\nSubject API: {url}"));
        }
        if let Some(url) = subject.latest_comment_url {
            text.push_str(&format!("\nLatest comment API: {url}"));
        }
        let title = format!("{}: {}", repository.full_name, subject.title);
        // Updated time is provenance, never a pagination key.
        let mut digest = Sha256::new();
        for part in [&title, &text] {
            digest.update((part.len() as u64).to_be_bytes());
            digest.update(part.as_bytes());
        }
        let version = format!(
            "{}:{}",
            notification.updated_at,
            hex::encode(digest.finalize())
        );
        Ok(Some(SourceEvent {
            github: Some(github),
            occurred_at: None,
            id: notification.id.clone(),
            version,
            legacy_version: None,
            source: SourceRef {
                provider: key.provider.clone(),
                account: key.account.clone(),
                thread_id: notification.id,
            },
            title,
            text,
        }))
    }

    fn normalize_output(
        &self,
        output: ReadOutput,
        window: &mut Window,
        now: u64,
        plan: &mut ReviewPlan,
    ) -> SourceBatch {
        let key = self.key();
        let Ok(envelope) = serde_json::from_str::<Envelope>(&output.stdout) else {
            return SourceBatch::unavailable(
                key,
                "GitHub helper returned no valid result; check scoped provider access",
            );
        };
        let Some(fields) = envelope.fields else {
            return SourceBatch::unavailable(key, "GitHub result has no notification coverage");
        };
        let Ok(scan) = parse_scan(&fields.stdout_text) else {
            return SourceBatch::unavailable(
                key,
                "GitHub notifications could not be read completely; checkpoint retained",
            );
        };
        let mut invalid = false;
        let mut events = Vec::new();
        for notification in scan.notifications {
            match self.event(notification, events.len(), plan) {
                Ok(Some(event)) => events.push(event),
                Ok(None) => (),
                Err(_) => invalid = true,
            }
        }
        let mut batch = SourceBatch {
            progress: None,
            source: key,
            events,
            checkpoint: None,
            coverage: SourceCoverage::Partial {
                message: "GitHub notification coverage is incomplete; checkpoint retained".into(),
            },
        };
        if output.exit_code != 0
            || envelope.status != "executed"
            || fields.status != "ok"
            || invalid
            || output.truncated
            || !scan.exhausted
        {
            return batch;
        }
        window.not_before = now.saturating_add(scan.poll_interval.max(60));
        window.since = window.until.saturating_sub(120);
        window.until = 0;
        batch.coverage = SourceCoverage::Complete;
        batch
    }
}

#[async_trait::async_trait]
impl Source for GitHubSource {
    fn key(&self) -> SourceKey {
        SourceKey {
            provider: "github".into(),
            account: self.namespace.clone(),
        }
    }

    async fn poll(&self, checkpoint: Option<&SourceCheckpoint>) -> Result<SourceBatch> {
        let (batch, _) = self
            .poll_with_reviews(checkpoint, PrReviewPolicy::Off)
            .await?;
        Ok(batch)
    }

    async fn poll_with_reviews(
        &self,
        checkpoint: Option<&SourceCheckpoint>,
        policy: PrReviewPolicy,
    ) -> Result<(SourceBatch, ReviewRead)> {
        let now = now_seconds()?;
        let mut window = self.window(checkpoint, now)?;
        if now < window.not_before {
            let settled: Window = serde_json::from_str(
                &checkpoint
                    .context("GitHub poll interval requires a checkpoint")?
                    .value,
            )?;
            return Ok((
                SourceBatch {
                    progress: None,
                    source: self.key(),
                    events: Vec::new(),
                    checkpoint: checkpoint.cloned(),
                    coverage: if settled.until == 0 {
                        SourceCoverage::Complete
                    } else {
                        SourceCoverage::More
                    },
                },
                ReviewRead {
                    reviews: None,
                    warning: window.retry.warning(now),
                },
            ));
        }
        // Keep headers for pagination/polling limits, and project native JSON
        // before capture so repository metadata cannot crowd out notifications.
        let argv = vec![
            "switchboard".into(), "github.cli.read".into(), "--ns".into(), self.namespace.clone(), "--json".into(), "--".into(),
            "api".into(), "notifications".into(), "--method".into(), "GET".into(), "--include".into(), "--paginate".into(),
            "-F".into(), "all=true".into(), "-F".into(), "per_page=50".into(),
            "-F".into(), format!("since={}", utc_timestamp(window.since)?),
            "--jq".into(), "map({id,updated_at,reason,repository:{full_name:.repository.full_name,node_id:.repository.node_id},subject:{title:.subject.title,url:.subject.url,latest_comment_url:.subject.latest_comment_url,type:.subject.type}})".into(),
        ];
        let Ok(output) = read_command(&argv).await else {
            return Ok((
                SourceBatch::unavailable(
                    self.key(),
                    "GitHub helper could not run; check scoped read-only authorization",
                ),
                ReviewRead::default(),
            ));
        };
        let now = now_seconds()?;
        let mut plan = ReviewPlan::new(policy);
        let mut batch =
            output.normalize(|output| self.normalize_output(output, &mut window, now, &mut plan));
        let failed = self
            .replay_notifications(&window.retry, &mut batch, &mut plan)
            .await;
        let reviews = plan
            .collect(&mut batch, &mut window.retry, failed, now)
            .await;
        window.checkpoint(&mut batch)?;
        Ok((batch, reviews))
    }
}

/// `gh --include --paginate` emits one HTTP header block and JSON array per
/// page. Keep earlier pages when a later response or projection fails.
fn parse_scan(output: &str) -> Result<Scan> {
    let mut scan = Scan {
        notifications: Vec::new(),
        exhausted: false,
        poll_interval: 60,
    };
    let mut remaining = output.trim_start();
    let mut parsed_page = false;
    loop {
        let (page, tail) = match parse_page(remaining) {
            Ok(page) => page,
            Err(_) if parsed_page => return Ok(scan),
            Err(error) => return Err(error),
        };
        parsed_page = true;
        scan.notifications.extend(page.notifications);
        scan.poll_interval = scan.poll_interval.max(page.poll_interval);
        remaining = tail.trim_start();
        if remaining.is_empty() {
            scan.exhausted = !page.has_next;
            return Ok(scan);
        }
        if !page.has_next {
            return Ok(scan);
        }
    }
}

fn parse_page(output: &str) -> Result<(Page, &str)> {
    let (headers, body) = output
        .split_once("\r\n\r\n")
        .or_else(|| output.split_once("\n\n"))
        .context("Missing native GitHub response headers")?;
    let status = headers
        .lines()
        .next()
        .context("Missing GitHub HTTP status")?;
    ensure!(
        status.starts_with("HTTP/") && status.split_whitespace().nth(1) == Some("200"),
        "GitHub notification request failed"
    );
    let mut has_next = false;
    let mut poll_interval = 60;
    for line in headers.lines().skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("x-poll-interval") {
            poll_interval = value
                .trim()
                .parse()
                .context("Invalid GitHub poll interval")?;
        }
        if name.eq_ignore_ascii_case("link") {
            for link in value.split(',') {
                let (target, params) = link
                    .split_once('>')
                    .context("Invalid GitHub pagination link")?;
                ensure!(
                    target.trim_start().starts_with('<'),
                    "Invalid GitHub pagination target"
                );
                let relation = params
                    .split(';')
                    .find_map(|param| param.trim().strip_prefix("rel="))
                    .context("Missing GitHub pagination relation")?;
                has_next |= relation
                    .trim_matches('"')
                    .split_whitespace()
                    .any(|relation| relation == "next");
            }
        }
    }
    let mut json = serde_json::Deserializer::from_str(body).into_iter::<Vec<Notification>>();
    let notifications = json.next().context("Missing GitHub notification array")??;
    Ok((
        Page {
            notifications,
            has_next,
            poll_interval,
        },
        &body[json.byte_offset()..],
    ))
}

fn utc_timestamp(seconds: u64) -> Result<String> {
    let date = chrono::DateTime::from_timestamp(seconds.try_into()?, 0)
        .context("GitHub checkpoint date is invalid")?;
    Ok(date.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

fn parse_timestamp(value: &str) -> Result<u64> {
    Ok(chrono::DateTime::parse_from_rfc3339(value)?
        .timestamp()
        .try_into()?)
}

#[cfg(test)]
mod tests {
    use crate::sources::{
        ReadOutput, Source, SourceCoverage,
        github::{Envelope, Fields, GitHubSource, Window, utc_timestamp},
    };

    #[test]
    fn owner_policy_changes_replay_the_intake_horizon_without_crossing_accounts() {
        use crate::sources::{SourceCheckpoint, github::GitHubOwnerFilter};
        let now = 1_800_000_000;
        let legacy = SourceCheckpoint {
            value: format!(
                r#"{{"account":"github.example","since":{},"until":0,"not_before":{}}}"#,
                now - 120,
                now + 600
            ),
        };
        let mut filtered = source();
        filtered.owner_filter = Some(GitHubOwnerFilter::Include {
            owners: vec!["Example-Collective".into()],
        });
        let replay = filtered.window(Some(&legacy), now).unwrap();
        assert_eq!(replay.since, now - 7 * 86_400);
        assert_eq!(replay.not_before, 0);
        let checkpoint = SourceCheckpoint {
            value: serde_json::to_string(&replay).unwrap(),
        };
        filtered.owner_filter = Some(GitHubOwnerFilter::Include {
            owners: vec!["EXAMPLE-COLLECTIVE".into()],
        });
        let continued = filtered.window(Some(&checkpoint), now + 60).unwrap();
        assert_eq!(continued.since, replay.since);
        assert_eq!(continued.owner_policy, replay.owner_policy);
        filtered.owner_filter = Some(GitHubOwnerFilter::Exclude {
            owners: vec!["example-collective".into()],
        });
        assert_eq!(
            filtered.window(Some(&checkpoint), now + 60).unwrap().since,
            now + 60 - 7 * 86_400
        );
        assert!(
            GitHubSource::new("github.other".into())
                .unwrap()
                .window(Some(&checkpoint), now)
                .is_err()
        );
    }

    const NOTIFICATION: &str = r#"[{"id":"123456","updated_at":"2023-11-14T21:00:00Z","reason":"review_requested","repository":{"full_name":"example/board","node_id":"R_board"},"subject":{"title":"Verify board change","type":"PullRequest","url":"https://api.github.com/repos/example/board/pulls/7","latest_comment_url":null}}]"#;
    impl GitHubSource {
        fn normalize(
            &self,
            output: ReadOutput,
            mut window: Window,
            now: u64,
        ) -> crate::sources::SourceBatch {
            let mut plan = super::ReviewPlan::new(super::PrReviewPolicy::Off);
            let mut batch = output
                .normalize(|output| self.normalize_output(output, &mut window, now, &mut plan));
            window.checkpoint(&mut batch).unwrap();
            batch
        }
    }

    fn source() -> GitHubSource {
        GitHubSource::new("github.example".into()).unwrap()
    }
    fn output(body: &str, next: bool) -> ReadOutput {
        let link = if next {
            "Link: <https://api.github.com/notifications?page=2>; rel=\"next\", <https://api.github.com/notifications?page=4>; rel=\"last\"\r\n"
        } else {
            ""
        };
        ReadOutput {
            exit_code: 0,
            truncated: false,
            stdout: serde_json::to_string(&Envelope {
                status: "executed".into(),
                fields: Some(Fields {
                    status: "ok".into(),
                    stdout_text: format!("HTTP/2.0 200 OK\n{link}X-Poll-Interval: 120\r\n\n{body}"),
                }),
            })
            .unwrap(),
        }
    }

    fn paginated(pages: &[ReadOutput]) -> ReadOutput {
        let stdout_text = pages
            .iter()
            .map(|page| {
                serde_json::from_str::<Envelope>(&page.stdout)
                    .unwrap()
                    .fields
                    .unwrap()
                    .stdout_text
            })
            .collect::<Vec<_>>()
            .join("\n");
        ReadOutput {
            exit_code: 0,
            truncated: false,
            stdout: serde_json::to_string(&Envelope {
                status: "executed".into(),
                fields: Some(Fields {
                    status: "ok".into(),
                    stdout_text,
                }),
            })
            .unwrap(),
        }
    }

    #[test]
    fn native_paginated_scan_accepts_nonmonotonic_rows_and_migrates_the_legacy_checkpoint() {
        let source = source();
        let checkpoint = crate::sources::SourceCheckpoint {
            value: r#"{"account":"github.example","since":1699395200,"until":1700000001,"before":1699995601,"page":2,"not_before":0}"#.into(),
        };
        let newer = NOTIFICATION
            .replace("123456", "123457")
            .replace("21:00:00Z", "23:00:00Z");
        let batch = source.normalize(
            paginated(&[output(NOTIFICATION, true), output(&newer, false)]),
            source.window(Some(&checkpoint), 1_710_000_000).unwrap(),
            1_710_000_000,
        );
        assert_eq!(batch.coverage, SourceCoverage::Complete);
        assert_eq!(batch.events.len(), 2);
        assert_eq!(batch.events[1].id, "123457");
        let saved: Window = serde_json::from_str(&batch.checkpoint.unwrap().value).unwrap();
        assert_eq!(saved.since, 1_710_000_001 - 120);
        assert_eq!(saved.until, 0);
        assert_eq!(saved.not_before, 1_710_000_120);
    }

    #[test]
    fn native_paginated_late_failure_retains_the_baseline_without_forging_completion() {
        let source = source();
        // Switchboard returns provider_failed without fields when gh fails on a
        // later page. Previously admitted events remain in the durable journal.
        let scan = ReadOutput {
            exit_code: 1,
            truncated: false,
            stdout: serde_json::to_string(&Envelope {
                status: "error".into(),
                fields: None,
            })
            .unwrap(),
        };
        let batch = source.normalize(
            scan,
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(batch.events.is_empty());
        assert!(matches!(batch.coverage, SourceCoverage::Unavailable { .. }));
        assert!(batch.checkpoint.is_none());
    }

    #[test]
    fn helper_storage_failure_explains_unavailable_notification_coverage() {
        let source = source();
        let batch = source.normalize(
            ReadOutput {
                exit_code: 1,
                truncated: false,
                stdout: crate::sources::tests::STORAGE_FAILURE.into(),
            },
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(batch.events.is_empty() && batch.checkpoint.is_none());
        assert!(
            matches!(batch.coverage, SourceCoverage::Unavailable { message } if message.starts_with("Source helper storage failure during persistence;") && !message.contains("private-token"))
        );
    }

    #[test]
    fn native_cli_notification_preserves_identity_version_and_scan_start_cutoff() {
        let source = source();
        let batch = source.normalize(
            output(NOTIFICATION, false),
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert_eq!(batch.coverage, SourceCoverage::Complete);
        let event = &batch.events[0];
        assert_eq!(event.id, "123456");
        assert_eq!(event.source.thread_id, "123456");
        assert_eq!(
            event.version,
            "2023-11-14T21:00:00Z:64cb29835418641d6dd2887f293739383072cf8d347a7371fceb001bdc3cfaf7"
        );
        assert_eq!(event.source.provider, "github");
        assert_eq!(event.source.account, "github.example");
        assert!(event.text.contains("review_requested") && event.text.contains("/pulls/7"));
        let next = source
            .window(batch.checkpoint.as_ref(), 1_710_000_000)
            .unwrap();
        assert_eq!(next.since, 1_700_000_001 - 120);
        assert_eq!(next.until, 1_710_000_001);
        assert_eq!(next.not_before, 1_700_000_120);
        assert!(
            GitHubSource::new("github.other".into())
                .unwrap()
                .window(batch.checkpoint.as_ref(), 1_710_000_000)
                .is_err()
        );
    }

    #[test]
    fn changed_projected_content_gets_a_distinct_version_without_moving_the_cursor() {
        let source = source();
        let normalize = |body: &str| {
            source.normalize(
                output(body, false),
                source.window(None, 1_700_000_000).unwrap(),
                1_700_000_000,
            )
        };
        let original = normalize(NOTIFICATION);
        let replay = normalize(NOTIFICATION);
        let read = normalize(&NOTIFICATION.replace(
            "\"reason\":",
            "\"unread\":false,\"last_read_at\":\"2023-11-14T21:01:00Z\",\"reason\":",
        ));
        assert_eq!(
            serde_json::to_string(&original.events).unwrap(),
            serde_json::to_string(&replay.events).unwrap()
        );
        assert_eq!(
            serde_json::to_string(&original.events).unwrap(),
            serde_json::to_string(&read.events).unwrap()
        );
        for changed in [
            NOTIFICATION.replace("Verify board change", "Review board change"),
            NOTIFICATION.replace("example/board", "example/renamed-board"),
            NOTIFICATION.replace("/pulls/7", "/pulls/8"),
        ] {
            let changed = normalize(&changed);
            assert_ne!(original.events[0].text, changed.events[0].text);
            assert_ne!(original.events[0].version, changed.events[0].version);
            assert_eq!(original.events[0].id, changed.events[0].id);
            assert_eq!(
                serde_json::to_string(&original.events[0].source).unwrap(),
                serde_json::to_string(&changed.events[0].source).unwrap()
            );
            assert_eq!(original.checkpoint, changed.checkpoint);
        }
    }

    #[test]
    fn empty_array_is_complete_and_next_window_keeps_overlap_from_the_frozen_cutoff() {
        let source = source();
        let batch = source.normalize(
            output("[]", false),
            source.window(None, 1_700_000_000).unwrap(),
            1_710_000_000,
        );
        assert_eq!(batch.coverage, SourceCoverage::Complete);
        assert!(batch.events.is_empty());
        let saved: Window = serde_json::from_str(&batch.checkpoint.unwrap().value).unwrap();
        assert_eq!(saved.since, 1_700_000_001 - 120);
        assert_eq!(saved.until, 0);
        assert_eq!(
            utc_timestamp(1_700_000_000).unwrap(),
            "2023-11-14T22:13:20Z"
        );
    }

    #[test]
    fn native_pagination_requires_the_final_page_even_when_an_earlier_page_is_valid() {
        let source = source();
        let missing = source.normalize(
            output(NOTIFICATION, true),
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(matches!(missing.coverage, SourceCoverage::Partial { .. }));
        assert!(missing.checkpoint.is_none());
        assert_eq!(missing.events[0].id, "123456");
        let complete = source.normalize(
            paginated(&[output(NOTIFICATION, true), output("[]", false)]),
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert_eq!(complete.coverage, SourceCoverage::Complete);
        assert_eq!(complete.events.len(), 1);
        assert!(complete.checkpoint.is_some());
    }

    #[test]
    fn failed_partial_and_truncated_reads_never_advance() {
        let source = source();
        let mut partial = output(NOTIFICATION, true);
        partial.exit_code = 1;
        let batch = source.normalize(
            partial,
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert_eq!(batch.events.len(), 1);
        assert!(matches!(batch.coverage, SourceCoverage::Partial { .. }));
        assert!(batch.checkpoint.is_none());
        let mut truncated = output(NOTIFICATION, true);
        truncated.truncated = true;
        let batch = source.normalize(
            truncated,
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(matches!(batch.coverage, SourceCoverage::Partial { .. }));
        assert_eq!(batch.events.len(), 1);
        assert!(batch.checkpoint.is_none());
        let mut denied = output("[]", false);
        denied.stdout = denied.stdout.replace("200 OK", "403 Forbidden");
        let batch = source.normalize(
            denied,
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(matches!(batch.coverage, SourceCoverage::Unavailable { .. }));
        assert!(batch.checkpoint.is_none());
        let batch = source.normalize(
            output(&NOTIFICATION.replace("\"123456\"", "\"\""), false),
            source.window(None, 1_700_000_000).unwrap(),
            1_700_000_000,
        );
        assert!(matches!(batch.coverage, SourceCoverage::Partial { .. }));
        assert!(batch.checkpoint.is_none());
    }

    #[test]
    fn namespace_discovery_is_optional_and_rejects_other_provider_accounts() {
        let registry = r#"{"namespaces":[{"id":"github.one","provider":"github"},{"id":"github.two","provider":"github"},{"id":"google.example","provider":"google"}]}"#;
        assert_eq!(
            GitHubSource::from_registry(registry, None).unwrap().len(),
            2
        );
        let selected = GitHubSource::from_registry(registry, Some(&["github.two".into()])).unwrap();
        assert_eq!(selected[0].key().account, "github.two");
        assert!(GitHubSource::from_registry(registry, Some(&["google.example".into()])).is_err());
        assert!(
            GitHubSource::from_registry(r#"{"namespaces":[]}"#, None)
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn server_poll_interval_defers_the_native_read_without_forging_new_progress() {
        let source = source();
        let mut window = source
            .window(None, crate::sources::now_seconds().unwrap())
            .unwrap();
        window.not_before = u64::MAX;
        let checkpoint = crate::sources::SourceCheckpoint {
            value: serde_json::to_string(&window).unwrap(),
        };
        let batch = source.poll(Some(&checkpoint)).await.unwrap();
        assert!(batch.events.is_empty());
        assert_eq!(batch.coverage, SourceCoverage::More);
        assert_eq!(batch.checkpoint.as_ref(), Some(&checkpoint));
    }

    #[tokio::test]
    #[ignore = "requires an existing scoped Switchboard GitHub namespace with notification read access"]
    async fn live_notification_read_uses_the_existing_github_cli_namespace() {
        let namespace = std::env::var("AGENT_TEST_GITHUB_NAMESPACE")
            .expect("Set AGENT_TEST_GITHUB_NAMESPACE to an existing namespace");
        let source = GitHubSource::discover(Some(&[namespace]))
            .await
            .unwrap()
            .pop()
            .unwrap();
        let batch = source.poll(None).await.unwrap();
        assert_eq!(batch.coverage, SourceCoverage::Complete);
        assert!(batch.checkpoint.is_some());
        eprintln!(
            "Native GitHub CLI read verified: {} notifications normalized with durable checkpoint candidate.",
            batch.events.len()
        );
    }
}
