//! Notifications identify candidates. Only this native read supplies current review facts.
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
};

use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    GitHubNonPrSubject, GitHubReview, GitHubReviewFinding, GitHubSubject, PrReviewPolicy,
    Repository, RetryQueue, ReviewRead, ScopedRead, Subject, parse_timestamp,
};
use crate::sources::SourceBatch;
use tokio::task::JoinSet;

const MAX_SUBJECTS: usize = 48;
const MAX_REPOSITORIES: usize = 8;
const REVIEW_FIELDS: &str = "fragment review on PullRequest {
    state headRefOid
    commits(last:1) {nodes {commit {oid statusCheckRollup {state}}}}
    reviewThreads(last:32) {
        pageInfo {hasPreviousPage}
        nodes {id isResolved isOutdated path line
            comments(first:1) {nodes {id viewerDidAuthor state updatedAt bodyText}}
        }
    }
}";

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Reference {
    repository_id: String,
    repository: String,
    number: u32,
}

fn node_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_/+=".contains(&c))
}

impl Reference {
    fn pull_request(&self) -> GitHubSubject {
        GitHubSubject::PullRequest {
            repository_id: self.repository_id.clone(),
            repository: self.repository.clone(),
            number: self.number,
        }
    }
}

pub(super) struct ReviewPlan {
    policy: PrReviewPolicy,
    subjects: BTreeMap<Reference, Vec<usize>>,
}

impl ReviewPlan {
    pub(super) fn new(policy: PrReviewPolicy) -> Self {
        Self {
            policy,
            subjects: BTreeMap::new(),
        }
    }

    pub(super) fn classify(
        &mut self,
        repo: &Repository,
        subject: &Subject,
        index: usize,
    ) -> GitHubSubject {
        let prefix = format!("https://api.github.com/repos/{}/", repo.full_name);
        let path = match subject.url.as_deref() {
            Some(url) => match url.strip_prefix(&prefix) {
                Some(path) => Some(path),
                None => return GitHubSubject::Unknown,
            },
            None => None,
        };
        let numeric = |value: &str| {
            !value.starts_with('0')
                && value.parse::<u64>().is_ok()
                && value.bytes().all(|c| c.is_ascii_digit())
        };
        let other = |subject_type| GitHubSubject::Other { subject_type };
        let (number, is_pr) = match (subject.kind.as_str(), path.and_then(|p| p.split_once('/'))) {
            ("PullRequest", Some(("pulls" | "issues", number)))
            | ("Issue", Some(("pulls", number))) => (number, true),
            ("Issue", Some(("issues", number))) => (number, false),
            ("CheckSuite", _) => return GitHubSubject::CheckSuite,
            ("Release", Some(("releases", id))) if numeric(id) => {
                return other(GitHubNonPrSubject::Release);
            }
            ("Commit", Some(("commits", oid)))
                if oid.len() == 40 && oid.bytes().all(|c| c.is_ascii_hexdigit()) =>
            {
                return other(GitHubNonPrSubject::Commit);
            }
            ("Discussion", Some(("discussions", id))) if numeric(id) => {
                return other(GitHubNonPrSubject::Discussion);
            }
            ("Discussion", _) if path.is_none() => return other(GitHubNonPrSubject::Discussion),
            ("RepositoryInvitation", _) if path.is_none() => {
                return other(GitHubNonPrSubject::RepositoryInvitation);
            }
            (kind @ ("RepositoryVulnerabilityAlert" | "DependabotAlert"), _)
                if path
                    .is_none_or(|p| p.strip_prefix("dependabot/alerts/").is_some_and(numeric)) =>
            {
                return other(if kind == "DependabotAlert" {
                    GitHubNonPrSubject::DependabotAlert
                } else {
                    GitHubNonPrSubject::RepositoryVulnerabilityAlert
                });
            }
            _ => return GitHubSubject::Unknown,
        };
        let Some(id) = repo.node_id.as_ref().filter(|id| node_id(id)) else {
            return GitHubSubject::Unknown;
        };
        let Ok(n) = number.parse::<i32>() else {
            return GitHubSubject::Unknown;
        };
        if !numeric(number) {
            return GitHubSubject::Unknown;
        }
        let reference = Reference {
            repository_id: id.clone(),
            repository: repo.full_name.clone(),
            number: n as u32,
        };
        let classification = if is_pr {
            reference.pull_request()
        } else {
            GitHubSubject::Unknown
        };
        // An /issues/ URL also addresses a pull request. Never route it to general
        // triage until the scoped GitHub account confirms it really is an Issue.
        if !is_pr || self.policy == PrReviewPolicy::Notify {
            self.subjects.entry(reference).or_default().push(index);
        }
        classification
    }

    async fn read(
        namespace: &str,
        policy: PrReviewPolicy,
        subjects: &[(Reference, Vec<usize>)],
    ) -> Result<Value> {
        let fragment = match policy {
            PrReviewPolicy::Off => "",
            PrReviewPolicy::Notify => "...review",
        };
        let mut query = String::from("query=query {");
        for (i, (reference, _)) in subjects.iter().enumerate() {
            let (owner, name) = reference
                .repository
                .split_once('/')
                .context("Missing GitHub owner")?;
            write!(
                query,
                "r{i}:repository(owner:{owner:?},name:{name:?}) {{ id nameWithOwner issueOrPullRequest(number:{}) {{ __typename ... on Issue {{ number }} ... on PullRequest {{ number {fragment} }} }} }} ",
                reference.number
            )?;
        }
        query.push('}');
        if policy == PrReviewPolicy::Notify {
            query.push_str(REVIEW_FIELDS);
        }
        let mut response = ScopedRead::Graphql(query).read(namespace).await?;
        ensure!(
            response
                .get("errors")
                .is_none_or(|value| value.as_array().is_some_and(Vec::is_empty))
                && response["data"].is_object(),
            "Incomplete GitHub subject response"
        );
        Ok(response["data"].take())
    }

    pub(super) async fn collect(
        self,
        batch: &mut SourceBatch,
        retry: &mut RetryQueue,
        mut failed: BTreeSet<u64>,
        now: u64,
    ) -> ReviewRead {
        let policy = self.policy;
        let priorities: BTreeSet<_> = retry.due().map(|id| id.to_string()).collect();
        let mut unresolved: BTreeSet<_> = self.subjects.values().flatten().copied().collect();
        let mut incomplete = batch.events.iter().enumerate().any(|(i, event)| {
            event.github == Some(GitHubSubject::Unknown) && !unresolved.contains(&i)
        });
        let mut subjects: Vec<_> = self.subjects.into_iter().collect();
        subjects.sort_by_key(|(_, indices)| {
            !indices
                .iter()
                .any(|&i| priorities.contains(&batch.events[i].id))
        });
        // Reserve room for old lookups even when the overlapping feed is still above the limits.
        let mut groups = BTreeMap::<String, Vec<_>>::new();
        let mut remaining = MAX_SUBJECTS;
        for (reference, indices) in subjects {
            if remaining == 0 {
                break;
            }
            if groups.len() == MAX_REPOSITORIES && !groups.contains_key(&reference.repository_id) {
                continue;
            }
            groups
                .entry(reference.repository_id.clone())
                .or_default()
                .push((reference, indices));
            remaining -= 1;
        }
        let mut reads = JoinSet::new();
        for group in groups.into_values() {
            let namespace = batch.source.account.clone();
            reads.spawn(async move {
                let data = Self::read(&namespace, policy, &group).await?;
                anyhow::Ok((group, data))
            });
        }
        let mut reviews = Vec::new();
        while let Some(result) = reads.join_next().await {
            let Ok(Ok((group, mut data))) = result else {
                continue;
            };
            for (i, (reference, indices)) in group.into_iter().enumerate() {
                let item = data[format!("r{i}")].take();
                if let Ok(review) =
                    reference.resolve(item, &indices, batch, policy, &mut incomplete)
                {
                    reviews.extend(review);
                    for index in indices {
                        unresolved.remove(&index);
                    }
                }
            }
        }
        for index in unresolved {
            let id = &batch.events[index].id;
            match id.parse::<u64>() {
                Ok(thread) if thread.to_string() == *id => {
                    failed.insert(thread);
                }
                _ => incomplete = true,
            }
        }
        retry.settle(batch, failed, incomplete, now);
        reviews.sort_by(|a, b| (&a.repository_id, a.number).cmp(&(&b.repository_id, b.number)));
        ReviewRead {
            reviews: (policy == PrReviewPolicy::Notify).then_some(reviews),
            warning: retry.warning(now),
        }
    }
}

impl Reference {
    fn resolve(
        self,
        mut item: Value,
        indices: &[usize],
        batch: &mut SourceBatch,
        policy: PrReviewPolicy,
        incomplete: &mut bool,
    ) -> Result<Option<GitHubReview>> {
        let subject = &item["issueOrPullRequest"];
        ensure!(
            item["id"] == self.repository_id
                && item["nameWithOwner"] == self.repository
                && subject["number"] == self.number,
            "GitHub subject identity mismatch"
        );
        let classification = match subject["__typename"].as_str() {
            Some("Issue")
                if indices
                    .iter()
                    .all(|&i| batch.events[i].github == Some(GitHubSubject::Unknown)) =>
            {
                GitHubSubject::Other {
                    subject_type: GitHubNonPrSubject::Issue,
                }
            }
            Some("PullRequest") => self.pull_request(),
            _ => anyhow::bail!("GitHub subject type mismatch"),
        };
        for &i in indices {
            batch.events[i].github = Some(classification.clone());
        }
        if policy == PrReviewPolicy::Notify
            && matches!(classification, GitHubSubject::PullRequest { .. })
        {
            return review(self, item["issueOrPullRequest"].take(), incomplete);
        }
        Ok(None)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Thread {
    id: String,
    is_resolved: bool,
    is_outdated: bool,
    path: String,
    line: Option<u32>,
    comments: Comments,
}

#[derive(Deserialize)]
struct Comments {
    nodes: Vec<Comment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Comment {
    id: String,
    viewer_did_author: bool,
    state: String,
    updated_at: String,
    body_text: String,
}

impl Thread {
    fn finding(self) -> Result<Option<GitHubReviewFinding>> {
        if self.is_resolved || self.is_outdated {
            return Ok(None);
        }
        let [comment] = self.comments.nodes.as_slice() else {
            anyhow::bail!("Missing GitHub review root");
        };
        if comment.viewer_did_author || comment.state == "PENDING" {
            return Ok(None);
        }
        ensure!(
            comment.state == "SUBMITTED" && node_id(&self.id) && node_id(&comment.id),
            "Invalid GitHub review root"
        );
        parse_timestamp(&comment.updated_at)?;
        let version = hex::encode(Sha256::digest(format!(
            "{}:{}",
            comment.id, comment.updated_at
        )));
        let mut summary = "Review comment".to_owned();
        if (1..=96).contains(&self.path.len())
            && self
                .path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
            && self
                .path
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."))
        {
            write!(summary, " in {}", self.path)?;
            if let Some(line) = self.line {
                write!(summary, ":{line}")?;
            }
        }
        let excerpt = comment
            .body_text
            .split_whitespace()
            .take_while(|word| {
                !word.contains("://") && !word.contains('@') && !word.starts_with("www.")
            })
            .take(32)
            .collect::<Vec<_>>()
            .join(" ");
        let excerpt: String = excerpt
            .chars()
            .filter(|c| c.is_alphanumeric() || " ,.!?:;_-/()".contains(*c))
            .take(120)
            .collect();
        if !excerpt.trim().is_empty() {
            write!(summary, ": {}", excerpt.trim())?;
        } else {
            summary.push_str(": check the unresolved inline feedback");
        }
        Ok(Some(GitHubReviewFinding {
            id: self.id,
            version,
            summary,
        }))
    }
}

fn review(
    reference: Reference,
    mut pr: Value,
    incomplete: &mut bool,
) -> Result<Option<GitHubReview>> {
    match pr["state"].as_str() {
        Some("MERGED" | "CLOSED") => return Ok(None),
        Some("OPEN") => (),
        _ => anyhow::bail!("Unknown GitHub PR state"),
    }
    let threads = &mut pr["reviewThreads"];
    *incomplete |= threads["pageInfo"]["hasPreviousPage"] != false;
    let threads = threads["nodes"].take();
    let head = pr["headRefOid"].as_str().context("Missing PR head")?;
    let commit = &pr["commits"]["nodes"][0]["commit"];
    ensure!(
        head.len() == 40 && head.bytes().all(|b| b.is_ascii_hexdigit()) && commit["oid"] == head,
        "Mismatched GitHub PR head"
    );
    let rollup = commit
        .get("statusCheckRollup")
        .context("Missing GitHub CI result")?;
    let mut findings = BTreeMap::new();
    let ci = match rollup["state"].as_str() {
        Some(state @ ("ERROR" | "FAILURE")) => {
            findings.insert(
                "ci".to_owned(),
                GitHubReviewFinding {
                    id: "ci".into(),
                    version: state.into(),
                    summary: "CI failed on the current head".into(),
                },
            );
            "failing"
        }
        Some("SUCCESS") => "passing",
        Some("PENDING" | "EXPECTED") => "pending",
        None if rollup.is_null() => "not reported",
        _ => anyhow::bail!("Unknown GitHub CI state"),
    };
    let nodes = threads
        .as_array()
        .context("Missing GitHub review threads")?;
    *incomplete |= nodes.len() > 32;
    for node in nodes.iter().take(32) {
        let finding = Thread::deserialize(node)
            .map_err(anyhow::Error::from)
            .and_then(Thread::finding);
        match finding {
            Ok(Some(finding)) => {
                findings.insert(finding.id.clone(), finding);
            }
            Ok(None) => (),
            Err(_) => *incomplete = true,
        }
    }
    if findings.is_empty() {
        return Ok(None);
    }
    Ok(Some(GitHubReview {
        repository_id: reference.repository_id,
        repository: reference.repository,
        number: reference.number,
        head: head.into(),
        ci: ci.into(),
        findings: findings.into_values().collect(),
    }))
}
