//! Opt-in Home Assistant entity state-change intake via its REST `/api/states` endpoint.
//! Access tokens are retrieved on demand from the configured credential helper
//! and passed via curl stdin config (`-K -`) so secrets stay out of process args.

use std::collections::BTreeMap;

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    protocol::SourceRef,
    sources::{
        Source, SourceBatch, SourceCheckpoint, SourceCoverage, SourceEvent, SourceKey,
        http::{HttpApi, HttpFailure, Target, UrlRule},
        parse_timestamp_ms,
    },
};

#[derive(Debug)]
pub struct HomeAssistantSource {
    account: String,
    api: HttpApi,
    entities: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Checkpoint {
    account: String,
    #[serde(default)]
    states: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct HaState {
    entity_id: String,
    state: String,
    #[serde(default)]
    attributes: serde_json::Value,
    #[serde(default)]
    last_changed: Option<String>,
    #[serde(default)]
    last_updated: Option<String>,
}

impl HomeAssistantSource {
    pub fn new(
        account: String,
        url: String,
        credential_command: Vec<String>,
        entities: Vec<String>,
    ) -> Result<Self> {
        ensure!(
            !account.trim().is_empty() && !account.chars().any(char::is_control),
            "Home Assistant source needs an explicit account"
        );
        let api = HttpApi::new("Home Assistant", &url, credential_command, UrlRule::AnyHttp)?;
        ensure!(
            !entities.is_empty()
                && entities
                    .iter()
                    .all(|pattern| !pattern.trim().is_empty()
                        && !pattern.chars().any(char::is_control)),
            "Home Assistant source requires a non-empty entities allowlist"
        );
        Ok(Self {
            account,
            api,
            entities,
        })
    }

    async fn read_states(&self) -> Result<Vec<HaState>, HttpFailure> {
        self.api
            .open()
            .await?
            .get(&Target::fixed("/api/states"))
            .await?
            .json()
    }

    #[cfg(test)]
    fn with_curl(mut self, program: String) -> Self {
        self.api = self.api.with_curl(program);
        self
    }

    fn matches_entity(&self, entity_id: &str) -> bool {
        self.entities.iter().any(|pattern| {
            if let Some(prefix) = pattern.strip_suffix('*') {
                entity_id.starts_with(prefix)
            } else {
                entity_id == pattern
            }
        })
    }

    fn diff_states(
        &self,
        states: Vec<HaState>,
        previous: &Checkpoint,
        initial: bool,
    ) -> (Vec<SourceEvent>, Checkpoint) {
        // An allowlisted entity that is absent from this response keeps its
        // fingerprint, so its return in another state is still a change.
        let mut next = Checkpoint {
            account: self.account.clone(),
            states: previous
                .states
                .iter()
                .filter(|(entity_id, _)| self.matches_entity(entity_id))
                .map(|(entity_id, fingerprint)| (entity_id.clone(), fingerprint.clone()))
                .collect(),
        };
        let mut events = Vec::new();

        for item in states {
            if item.entity_id.is_empty() || !self.matches_entity(&item.entity_id) {
                continue;
            }
            let fingerprint = state_fingerprint(&item);
            let prior = previous.states.get(&item.entity_id);
            if prior.is_some_and(|prev| prev != &fingerprint) || (prior.is_none() && initial) {
                let friendly = item
                    .attributes
                    .get("friendly_name")
                    .and_then(|v| v.as_str())
                    .filter(|name| !name.is_empty())
                    .unwrap_or(&item.entity_id);
                let occurred_at = item
                    .last_changed
                    .as_deref()
                    .or(item.last_updated.as_deref())
                    .and_then(parse_timestamp_ms);
                let short_fp = fingerprint.get(..16).unwrap_or(&fingerprint);
                let title = format!("{friendly}: {}", item.state);
                let text = format!(
                    "Entity {} changed to '{}'{}.",
                    item.entity_id,
                    item.state,
                    prior
                        .map(|_| " (state transition)")
                        .unwrap_or(" (initial observation)")
                );
                events.push(SourceEvent {
                    github: None,
                    id: format!("state:{}:{short_fp}", item.entity_id),
                    version: event_version(&fingerprint, &title, &text),
                    legacy_version: None,
                    source: SourceRef {
                        provider: "home_assistant".into(),
                        account: self.account.clone(),
                        thread_id: format!("entity:{}", item.entity_id),
                    },
                    title,
                    text,
                    occurred_at,
                });
            }
            next.states.insert(item.entity_id, fingerprint);
        }

        (events, next)
    }
}

fn state_fingerprint(state: &HaState) -> String {
    let changed = state
        .last_changed
        .as_deref()
        .or(state.last_updated.as_deref())
        .unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(state.entity_id.as_bytes());
    hasher.update(b":");
    hasher.update(state.state.as_bytes());
    hasher.update(b":");
    hasher.update(changed.as_bytes());
    hex::encode(hasher.finalize())
}

/// The runtime rejects a page that repeats an id and a version with another
/// title or text, so the version covers both. Each field carries its length,
/// so two different sets of fields cannot hash the same bytes.
fn event_version(fingerprint: &str, title: &str, text: &str) -> String {
    let mut hasher = Sha256::new();
    for field in [fingerprint, title, text] {
        hasher.update((field.len() as u64).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    hex::encode(hasher.finalize())
}

fn unavailable_text(failure: HttpFailure) -> String {
    match failure {
        HttpFailure::Credential => {
            "Home Assistant credentials are unavailable; check credential_command.".into()
        }
        HttpFailure::NotRun => {
            "Home Assistant could not run curl; check that curl is on the service PATH.".into()
        }
        HttpFailure::TimedOut | HttpFailure::Unreachable | HttpFailure::Oversized => {
            "Home Assistant API is unreachable; checkpoint retained.".into()
        }
        HttpFailure::Status(code) => {
            format!("Home Assistant API returned HTTP {code}; checkpoint retained.")
        }
        HttpFailure::Unreadable => "Home Assistant returned an invalid /api/states payload.".into(),
    }
}

#[async_trait::async_trait]
impl Source for HomeAssistantSource {
    fn key(&self) -> SourceKey {
        SourceKey {
            provider: "home_assistant".into(),
            account: self.account.clone(),
        }
    }

    async fn poll(&self, checkpoint: Option<&SourceCheckpoint>) -> Result<SourceBatch> {
        let key = self.key();
        let previous: Checkpoint = match checkpoint {
            Some(saved) => {
                serde_json::from_str(&saved.value).context("Invalid Home Assistant checkpoint")?
            }
            None => Checkpoint {
                account: self.account.clone(),
                ..Default::default()
            },
        };
        ensure!(
            previous.account == self.account,
            "Home Assistant checkpoint belongs to another account"
        );
        let states = match self.read_states().await {
            Ok(states) => states,
            Err(failure) => return Ok(SourceBatch::unavailable(key, unavailable_text(failure))),
        };

        let (events, next) = self.diff_states(states, &previous, checkpoint.is_none());
        let value = serde_json::to_string(&next)?;
        Ok(SourceBatch {
            source: key,
            events,
            checkpoint: Some(SourceCheckpoint { value }),
            coverage: SourceCoverage::Complete,
            progress: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;
    use crate::sources::{
        http::testing::{Canned, FakeApi, credential_script, curl_shim, proxied_curl, shim_runs},
        read_command,
    };

    fn write_test_helper(dir: &std::path::Path, name: &str, body: &str) -> Vec<String> {
        let script = dir.join(name);
        std::fs::write(&script, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        vec![script.to_string_lossy().into_owned()]
    }

    #[test]
    fn rejects_empty_entities_allowlist() {
        let err = HomeAssistantSource::new(
            "home-example".into(),
            "http://127.0.0.1:8123".into(),
            vec!["true".into()],
            vec![],
        )
        .unwrap_err();
        assert!(err.to_string().contains("allowlist"));
    }

    const LEAK: &str = "binary_sensor.demo_leak";
    const LAMP: &str = "light.demo_lamp";

    fn source_for(entities: &[&str]) -> HomeAssistantSource {
        HomeAssistantSource::new(
            "home-example".into(),
            "http://127.0.0.1:8123".into(),
            vec!["true".into()],
            entities.iter().map(|entity| (*entity).to_owned()).collect(),
        )
        .unwrap()
    }

    fn observed(entity_id: &str, state: &str, changed: &str, friendly_name: &str) -> HaState {
        HaState {
            entity_id: entity_id.into(),
            state: state.into(),
            attributes: serde_json::json!({ "friendly_name": friendly_name }),
            last_changed: Some(changed.into()),
            last_updated: None,
        }
    }

    fn diff_polls(
        source: &HomeAssistantSource,
        responses: Vec<Vec<HaState>>,
    ) -> Vec<(Vec<SourceEvent>, Checkpoint)> {
        let mut previous = Checkpoint {
            account: "home-example".into(),
            ..Default::default()
        };
        let mut polls = Vec::new();
        for (index, states) in responses.into_iter().enumerate() {
            let (events, next) = source.diff_states(states, &previous, index == 0);
            previous = next.clone();
            polls.push((events, next));
        }
        polls
    }

    fn assert_equal_identity_implies_equal_content(events: &[&SourceEvent]) {
        for (index, left) in events.iter().enumerate() {
            for right in &events[index + 1..] {
                assert!(
                    left.id != right.id
                        || left.version != right.version
                        || (left.title == right.title && left.text == right.text),
                    "id {} with version {} carries both {:?} / {:?} and {:?} / {:?}",
                    left.id,
                    left.version,
                    left.title,
                    left.text,
                    right.title,
                    right.text
                );
            }
        }
    }

    #[test]
    fn return_to_the_first_state_and_time_gets_a_new_version() {
        let source = source_for(&[LEAK]);
        let polls = diff_polls(
            &source,
            vec![
                vec![observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak")],
                vec![observed(LEAK, "on", "2026-11-22T02:00:00Z", "Demo Leak")],
                vec![observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak")],
            ],
        );

        assert_eq!(polls[0].0.len(), 1, "the first poll reports the entity");
        assert_eq!(
            polls[2].0.len(),
            1,
            "the return to the first state is a change"
        );
        let first = &polls[0].0[0];
        let returned = &polls[2].0[0];
        assert_eq!(returned.id, first.id);
        assert_ne!(
            returned.text, first.text,
            "the return is a transition, not an initial observation"
        );
        assert_ne!(
            returned.version, first.version,
            "different text under the same id needs a new version"
        );
        let all: Vec<&SourceEvent> = polls.iter().flat_map(|(events, _)| events).collect();
        assert_equal_identity_implies_equal_content(&all);
    }

    #[test]
    fn return_to_an_earlier_state_under_a_new_friendly_name_gets_a_new_version() {
        let source = source_for(&[LEAK]);
        let polls = diff_polls(
            &source,
            vec![
                vec![observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak")],
                vec![observed(LEAK, "on", "2026-11-22T02:00:00Z", "Demo Leak")],
                vec![observed(LEAK, "off", "2026-11-22T03:00:00Z", "Demo Leak")],
                vec![observed(LEAK, "on", "2026-11-22T02:00:00Z", "Pantry Leak")],
            ],
        );

        assert_eq!(polls[1].0.len(), 1);
        assert_eq!(polls[3].0.len(), 1, "the return to on is a change");
        let earlier = &polls[1].0[0];
        let returned = &polls[3].0[0];
        assert_eq!(returned.id, earlier.id);
        assert_eq!(returned.text, earlier.text);
        assert_eq!(earlier.title, "Demo Leak: on");
        assert_eq!(returned.title, "Pantry Leak: on");
        let all: Vec<&SourceEvent> = polls.iter().flat_map(|(events, _)| events).collect();
        assert_equal_identity_implies_equal_content(&all);
    }

    #[test]
    fn entity_absent_from_one_response_reports_its_change_on_return() {
        let source = source_for(&[LEAK, "light.demo_*"]);
        let polls = diff_polls(
            &source,
            vec![
                vec![
                    observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak"),
                    observed(LAMP, "off", "2026-11-22T01:00:00Z", "Demo Lamp"),
                ],
                vec![observed(LAMP, "off", "2026-11-22T01:00:00Z", "Demo Lamp")],
                vec![
                    observed(LEAK, "on", "2026-11-22T02:00:00Z", "Demo Leak"),
                    observed(LAMP, "off", "2026-11-22T01:00:00Z", "Demo Lamp"),
                ],
            ],
        );

        assert!(polls[1].0.is_empty(), "an absence is not a change");
        let titles: Vec<&str> = polls[2].0.iter().map(|e| e.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Demo Leak: on"],
            "the entity changed while it was absent"
        );
        assert_eq!(polls[2].0[0].source.thread_id, format!("entity:{LEAK}"));
        assert!(
            polls[1].1.states.contains_key(LEAK),
            "the checkpoint keeps an allowlisted entity that is absent from a response"
        );
    }

    #[test]
    fn entity_absent_from_one_response_reports_nothing_when_it_returns_unchanged() {
        let source = source_for(&[LEAK]);
        let polls = diff_polls(
            &source,
            vec![
                vec![observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak")],
                vec![],
                vec![observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak")],
            ],
        );

        assert_eq!(polls[0].0.len(), 1, "the first poll reports the entity");
        assert!(polls[1].0.is_empty());
        assert!(
            polls[2].0.is_empty(),
            "the same state and changed time is not a change"
        );
    }

    #[test]
    fn checkpoint_drops_an_absent_entity_that_left_the_allowlist() {
        let retired = "sensor.demo_retired";
        let wide = source_for(&[LEAK, retired]);
        let saved = diff_polls(
            &wide,
            vec![vec![
                observed(LEAK, "off", "2026-11-22T01:00:00Z", "Demo Leak"),
                observed(retired, "7", "2026-11-22T01:00:00Z", "Demo Retired"),
            ]],
        )
        .remove(0)
        .1;
        assert!(saved.states.contains_key(retired));

        let narrow = source_for(&[LEAK]);
        let (events, next) = narrow.diff_states(Vec::new(), &saved, false);

        assert!(events.is_empty());
        let kept: Vec<&str> = next.states.keys().map(String::as_str).collect();
        assert_eq!(
            kept,
            [LEAK],
            "the checkpoint keeps the allowlisted entity and drops the other one"
        );
    }

    #[tokio::test]
    async fn polls_report_a_change_across_an_absence_and_a_return_to_the_first_state() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let step = Arc::new(AtomicUsize::new(0));
        let server_step = step.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let current_step = server_step.load(Ordering::Relaxed);
                tokio::spawn(async move {
                    let mut buf = [0_u8; 2048];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]);
                    let (status, body) = if request.starts_with("GET /api/states ") {
                        (
                            "200 OK",
                            match current_step {
                                0 | 3 => {
                                    r#"[{"entity_id":"binary_sensor.demo_leak","state":"off","attributes":{"friendly_name":"Demo Leak"},"last_changed":"2026-11-22T01:00:00Z"}]"#
                                }
                                1 => r#"[{"entity_id":"sensor.demo_unlisted","state":"1"}]"#,
                                _ => {
                                    r#"[{"entity_id":"binary_sensor.demo_leak","state":"on","attributes":{"friendly_name":"Demo Leak"},"last_changed":"2026-11-22T02:00:00Z"}]"#
                                }
                            },
                        )
                    } else {
                        ("404 Not Found", "{}")
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let cred = write_test_helper(
            dir.path(),
            "cred.sh",
            "#!/bin/sh\nprintf '%s' 'ha-test-token-123'\n",
        );
        let source = HomeAssistantSource::new(
            "home-example".into(),
            format!("http://127.0.0.1:{port}"),
            cred,
            vec![LEAK.into()],
        )
        .unwrap();

        let first = source.poll(None).await.unwrap();
        assert_eq!(first.coverage, SourceCoverage::Complete);
        assert_eq!(first.events.len(), 1, "the first poll reports the entity");

        step.store(1, Ordering::Relaxed);
        let absent = source.poll(first.checkpoint.as_ref()).await.unwrap();
        assert_eq!(absent.coverage, SourceCoverage::Complete);
        assert!(absent.events.is_empty(), "an absence is not a change");

        step.store(2, Ordering::Relaxed);
        let changed = source.poll(absent.checkpoint.as_ref()).await.unwrap();
        assert_eq!(changed.coverage, SourceCoverage::Complete);
        let titles: Vec<&str> = changed.events.iter().map(|e| e.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Demo Leak: on"],
            "the entity changed while it was absent"
        );

        step.store(3, Ordering::Relaxed);
        let returned = source.poll(changed.checkpoint.as_ref()).await.unwrap();
        assert_eq!(returned.coverage, SourceCoverage::Complete);
        assert_eq!(
            returned.events.len(),
            1,
            "the return to the first state is a change"
        );
        assert_eq!(returned.events[0].id, first.events[0].id);
        assert_ne!(
            returned.events[0].version, first.events[0].version,
            "different text under the same id needs a new version"
        );
        let all: Vec<&SourceEvent> = [&first, &absent, &changed, &returned]
            .into_iter()
            .flat_map(|batch| &batch.events)
            .collect();
        assert_equal_identity_implies_equal_content(&all);

        server.abort();
    }

    #[tokio::test]
    async fn polls_state_changes_with_private_credential_command_and_fails_honestly_on_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let step = Arc::new(AtomicUsize::new(0));
        let server_step = step.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let current_step = server_step.load(Ordering::Relaxed);
                tokio::spawn(async move {
                    let mut buf = [0_u8; 2048];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]);
                    assert!(
                        request.contains("Authorization: Bearer ha-test-token-123"),
                        "Request must carry bearer token from credential helper: {request}"
                    );
                    let (status, body) = if request.starts_with("GET /api/states ") {
                        match current_step {
                            0 => (
                                "200 OK",
                                r#"[{"entity_id":"binary_sensor.leak","state":"off","attributes":{"friendly_name":"Kitchen Leak"},"last_changed":"2026-11-22T01:00:00Z"},{"entity_id":"sensor.ignored","state":"on"}]"#,
                            ),
                            1 => (
                                "200 OK",
                                r#"[{"entity_id":"binary_sensor.leak","state":"on","attributes":{"friendly_name":"Kitchen Leak"},"last_changed":"2026-11-22T02:00:00Z"}]"#,
                            ),
                            2 => ("500 Internal Server Error", "{}"),
                            _ => ("200 OK", "not-json"),
                        }
                    } else {
                        ("404 Not Found", "{}")
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let cred = write_test_helper(
            dir.path(),
            "cred.sh",
            "#!/bin/sh\nprintf '%s' 'ha-test-token-123'\n",
        );
        let source = HomeAssistantSource::new(
            "home-example".into(),
            format!("http://127.0.0.1:{port}"),
            cred,
            vec!["binary_sensor.leak".into()],
        )
        .unwrap();

        let first = source.poll(None).await.unwrap();
        assert_eq!(first.coverage, SourceCoverage::Complete);
        assert_eq!(first.events.len(), 1);
        assert_eq!(first.events[0].title, "Kitchen Leak: off");

        // No state change -> no duplicate events.
        let second = source.poll(first.checkpoint.as_ref()).await.unwrap();
        assert_eq!(second.coverage, SourceCoverage::Complete);
        assert!(second.events.is_empty());

        // State flips off -> on -> emits transition event.
        step.store(1, Ordering::Relaxed);
        let third = source.poll(second.checkpoint.as_ref()).await.unwrap();
        assert_eq!(third.coverage, SourceCoverage::Complete);
        assert_eq!(third.events.len(), 1);
        assert_eq!(third.events[0].title, "Kitchen Leak: on");

        // HTTP 500 -> Unavailable with checkpoint retained.
        step.store(2, Ordering::Relaxed);
        let http_err = source.poll(third.checkpoint.as_ref()).await.unwrap();
        assert!(matches!(
            http_err.coverage,
            SourceCoverage::Unavailable { .. }
        ));
        assert!(http_err.checkpoint.is_none());

        // Invalid JSON -> Unavailable with checkpoint retained.
        step.store(3, Ordering::Relaxed);
        let bad_json = source.poll(third.checkpoint.as_ref()).await.unwrap();
        assert!(matches!(
            bad_json.coverage,
            SourceCoverage::Unavailable { .. }
        ));
        assert!(bad_json.checkpoint.is_none());

        server.abort();
    }

    fn demo_leak_off() -> serde_json::Value {
        serde_json::json!([{
            "entity_id": LEAK,
            "state": "off",
            "attributes": { "friendly_name": "Demo Leak" },
            "last_changed": "2026-11-22T01:00:00Z"
        }])
    }

    fn unavailable(message: &str) -> SourceCoverage {
        SourceCoverage::Unavailable {
            message: message.into(),
        }
    }

    #[tokio::test]
    async fn a_missing_curl_is_named_and_a_dead_server_is_unreachable() {
        let server = FakeApi::start(|_| Canned::json(200, demo_leak_off())).await;
        let dir = tempfile::tempdir().unwrap();
        let command = credential_script(dir.path(), "example-ha-token");

        let without_curl = HomeAssistantSource::new(
            "home-example".into(),
            server.url.clone(),
            command.clone(),
            vec![LEAK.into()],
        )
        .unwrap()
        .with_curl("/nonexistent/example-curl".into());
        let batch = without_curl.poll(None).await.unwrap();
        assert_eq!(
            batch.coverage,
            unavailable(
                "Home Assistant could not run curl; check that curl is on the service PATH."
            )
        );
        assert!(batch.checkpoint.is_none());
        assert!(server.seen().is_empty());

        let dead_server = HomeAssistantSource::new(
            "home-example".into(),
            FakeApi::dead_url(),
            command,
            vec![LEAK.into()],
        )
        .unwrap();
        assert_eq!(
            dead_server.poll(None).await.unwrap().coverage,
            unavailable("Home Assistant API is unreachable; checkpoint retained.")
        );
    }

    #[tokio::test]
    async fn a_proxy_in_the_environment_of_curl_receives_no_home_assistant_request() {
        let proxy = FakeApi::start(|_| Canned::json(200, demo_leak_off())).await;
        let server = FakeApi::start(|_| Canned::json(200, demo_leak_off())).await;
        let dir = tempfile::tempdir().unwrap();
        let source = HomeAssistantSource::new(
            "home-example".into(),
            server.url.clone(),
            credential_script(dir.path(), "example-ha-token"),
            vec![LEAK.into()],
        )
        .unwrap()
        .with_curl(proxied_curl(dir.path(), &proxy.url));

        let batch = source.poll(None).await.unwrap();

        assert_eq!(
            proxy.connections(),
            0,
            "the proxy received the request and its bearer token"
        );
        assert_eq!(batch.coverage, SourceCoverage::Complete);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(server.seen().len(), 1);
    }

    #[test]
    fn an_address_with_a_quote_or_a_backslash_is_refused_with_a_message_that_names_the_cause() {
        for refused in [
            "http://127.0.0.1:8123/\"",
            "http://127.0.0.1:8123/\\",
            "http://127.0.0.1:8123/a\u{7}b",
        ] {
            let error = HomeAssistantSource::new(
                "home-example".into(),
                refused.into(),
                vec!["true".into()],
                vec![LEAK.into()],
            )
            .unwrap_err();
            assert_eq!(
                error.to_string(),
                "Home Assistant URL must not contain white space, a control character, a double quote or a backslash",
                "{refused:?}"
            );
        }
    }

    #[tokio::test]
    async fn curl_gets_no_address_or_token_as_an_argument_and_does_not_read_its_own_config_file() {
        let server = FakeApi::start(|_| Canned::json(200, demo_leak_off())).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".curlrc"),
            "header = \"X-Example-Curlrc: read\"\n",
        )
        .unwrap();
        let address = server.url.trim_start_matches("http://");
        let shim = curl_shim(dir.path(), &["example-ha-token", address, "/api/states"]);
        let source = HomeAssistantSource::new(
            "home-example".into(),
            server.url.clone(),
            credential_script(dir.path(), "example-ha-token"),
            vec![LEAK.into()],
        )
        .unwrap()
        .with_curl(shim);

        let batch = source.poll(None).await.unwrap();

        assert_eq!(batch.coverage, SourceCoverage::Complete);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(
            shim_runs(dir.path()),
            1,
            "the request went through the shim"
        );
        let polled = &server.seen()[0];
        assert_eq!(polled.target, "/api/states");
        assert_eq!(polled.bearer.as_deref(), Some("example-ha-token"));
        assert_eq!(polled.header("X-Example-Curlrc"), None);

        let without_q = read_command(&[
            "sh".into(),
            "-c".into(),
            "CURL_HOME=\"$0\" exec curl -sS \"$1\"".into(),
            dir.path().to_string_lossy().into_owned(),
            format!("{}/control", server.url),
        ])
        .await
        .unwrap();
        assert_eq!(without_q.exit_code, 0);
        assert_eq!(
            server.seen()[1].header("X-Example-Curlrc"),
            Some("read"),
            "without -q the same curl reads the file, so the check above can fail"
        );
    }
}
