use serde_json::{Value, json};
use std::fs;

use agent_cli::{
    background::{self, BackgroundRequest, BackgroundResponse},
    protocol::SourceState,
    sources::{SourceConfig, SourceCoverage, SourceKey},
};

#[path = "fixtures/executable.rs"]
mod executable_fixture;
use executable_fixture::write_executable;

const GOOGLE: [SourceConfig; 1] = [SourceConfig::Google {
    enabled: true,
    namespaces: None,
}];
const ACCOUNT_NAMED_DISCOVERY: &str = r#"{"namespaces":[{"id":"discovery","provider":"google"}]}"#;
const EMPTY_MAILBOX: &str = r#"{"status":"executed","fields":{"status":"ok","messages":[],"has_more":false,"failures":[]},"coverage":{"status":"complete","next_cursor":null}}"#;

/// Tests take turns because each one points PATH at its own fake switchboard.
static SWITCHBOARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Switchboard {
    bin: tempfile::TempDir,
}

impl Switchboard {
    fn install() -> Self {
        let bin = tempfile::tempdir().unwrap();
        let registry = bin.path().join("registry.json");
        let mail_fails = bin.path().join("mail-fails");
        let switchboard = bin.path().join("switchboard");
        write_executable(
            &switchboard,
            &format!(
                "#!/bin/sh\ncase \"$1\" in\n  ns) [ -f '{}' ] || exit 1; exec cat '{}' ;;\n  google.mail.search) [ -f '{}' ] && exit 1; printf '%s' '{EMPTY_MAILBOX}' ;;\n  *) exit 1 ;;\nesac\n",
                registry.display(),
                registry.display(),
                mail_fails.display(),
            ),
        );
        let path = std::env::join_paths(
            std::iter::once(bin.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        // Callers hold SWITCHBOARD, so no other thread reads the environment.
        unsafe { std::env::set_var("PATH", path) };
        Self { bin }
    }

    fn list(&self, registry: &str) {
        fs::write(self.bin.path().join("registry.json"), registry).unwrap();
    }

    fn fail_mail_reads(&self, fails: bool) {
        let flag = self.bin.path().join("mail-fails");
        if fails {
            fs::write(flag, "").unwrap();
        } else {
            fs::remove_file(flag).unwrap();
        }
    }
}

async fn round(config: &[SourceConfig], states: &mut Vec<SourceState>) {
    let BackgroundResponse::Sources {
        reads,
        retired,
        cursor,
    } = background::execute(BackgroundRequest::PollSources {
        pr_review_policy: None,
        sources: config.to_vec(),
        states: states.clone(),
        cursor: None,
    })
    .await
    .unwrap()
    else {
        panic!("Source polling returned another background response");
    };
    assert!(cursor.is_none(), "The fixture has one account page at most");
    for read in reads {
        let batch = read.batch;
        let previous = states.iter().position(|state| state.source == batch.source);
        let retained = previous.and_then(|index| states[index].checkpoint.clone());
        // Mirrors SourceJournal.admit: only a complete read replaces the checkpoint.
        let checkpoint = match batch.coverage {
            SourceCoverage::Complete | SourceCoverage::More => batch.checkpoint.or(retained),
            _ => retained,
        };
        let admitted = SourceState {
            last_completed_at: None,
            progress: batch.progress,
            source: batch.source,
            checkpoint,
            coverage: batch.coverage,
            checked_at: 0,
        };
        match previous {
            Some(index) => states[index] = admitted,
            None => states.push(admitted),
        }
    }
    states.retain(|state| !retired.contains(&state.source));
}

fn state<'a>(states: &'a [SourceState], account: &str) -> Option<&'a SourceState> {
    states.iter().find(|state| {
        state.source
            == SourceKey {
                provider: "google".into(),
                account: account.into(),
            }
    })
}

#[tokio::test]
async fn successful_discovery_retires_the_failed_discovery_placeholder() {
    let _turn = SWITCHBOARD.lock().await;
    let switchboard = Switchboard::install();
    let mut states = Vec::new();

    for _ in 0..2 {
        round(&GOOGLE, &mut states).await;
        assert_eq!(states.len(), 1);
        assert!(matches!(
            state(&states, "discovery").unwrap().coverage,
            SourceCoverage::Unavailable { .. }
        ));
    }

    switchboard.list(r#"{"namespaces":[{"id":"google.example","provider":"google"}]}"#);
    round(&GOOGLE, &mut states).await;
    let account = state(&states, "google.example").unwrap();
    assert_eq!(account.coverage, SourceCoverage::Complete);
    assert!(account.checkpoint.is_some());
    assert!(
        state(&states, "discovery").is_none(),
        "A successful discovery must retire the failed discovery placeholder: {states:?}"
    );
}

#[tokio::test]
async fn an_account_named_discovery_keeps_its_checkpoint_across_rounds() {
    let _turn = SWITCHBOARD.lock().await;
    let switchboard = Switchboard::install();
    switchboard.list(ACCOUNT_NAMED_DISCOVERY);
    let mut states = Vec::new();

    for round_number in 1..=3 {
        round(&GOOGLE, &mut states).await;
        let account = state(&states, "discovery")
            .unwrap_or_else(|| panic!("Round {round_number} deleted the account's state"));
        assert_eq!(account.coverage, SourceCoverage::Complete);
        assert!(account.checkpoint.is_some());
    }
}

#[tokio::test]
async fn an_account_named_discovery_reads_unavailable_while_its_reads_fail() {
    let _turn = SWITCHBOARD.lock().await;
    let switchboard = Switchboard::install();
    switchboard.list(ACCOUNT_NAMED_DISCOVERY);
    switchboard.fail_mail_reads(true);
    let mut states = Vec::new();

    for round_number in 1..=3 {
        round(&GOOGLE, &mut states).await;
        let account = state(&states, "discovery").unwrap_or_else(|| {
            panic!("Round {round_number} hid a failing account that never read")
        });
        assert!(matches!(
            account.coverage,
            SourceCoverage::Unavailable { .. }
        ));
    }

    switchboard.fail_mail_reads(false);
    round(&GOOGLE, &mut states).await;
    let checkpoint = state(&states, "discovery").unwrap().checkpoint.clone();
    assert!(checkpoint.is_some());

    switchboard.fail_mail_reads(true);
    for round_number in 1..=3 {
        round(&GOOGLE, &mut states).await;
        let account = state(&states, "discovery").unwrap_or_else(|| {
            panic!("Round {round_number} hid a failing account with a checkpoint")
        });
        assert!(matches!(
            account.coverage,
            SourceCoverage::Unavailable { .. }
        ));
        assert_eq!(account.checkpoint, checkpoint);
    }
}

#[tokio::test]
async fn an_account_named_discovery_keeps_its_checkpoint_after_leaving_discovery() {
    let _turn = SWITCHBOARD.lock().await;
    let switchboard = Switchboard::install();
    switchboard.list(ACCOUNT_NAMED_DISCOVERY);
    let mut states = Vec::new();
    round(&GOOGLE, &mut states).await;
    let checkpoint = state(&states, "discovery").unwrap().checkpoint.clone();
    assert!(checkpoint.is_some());

    switchboard.list(r#"{"namespaces":[]}"#);
    for round_number in 1..=2 {
        round(&GOOGLE, &mut states).await;
        let account = state(&states, "discovery").unwrap_or_else(|| {
            panic!("Round {round_number} deleted an undiscovered account's checkpoint")
        });
        assert_eq!(account.checkpoint, checkpoint);
    }
}

const HEAD: &str = "1234567890abcdef1234567890abcdef12345678";

impl Switchboard {
    async fn github(&self, policy: Option<&str>, rows: &[Value], data: Value) -> Value {
        self.github_from(policy, rows, data, Value::Null).await
    }

    async fn github_from(
        &self,
        policy: Option<&str>,
        rows: &[Value],
        data: Value,
        checkpoint: Value,
    ) -> Value {
        let dir = self.bin.path();
        for row in rows {
            if let Some(id) = row["id"].as_str().and_then(|id| id.parse::<u64>().ok()) {
                self.thread(id, row);
            }
        }
        self.list(r#"{"namespaces":[{"id":"github.unselected","provider":"github"},{"id":"github.fixture","provider":"github"}]}"#);
        let feed = format!(
            "HTTP/2.0 200 OK\r\nX-Poll-Interval: 120\r\n\r\n{}",
            json!(rows)
        );
        fs::write(
            dir.join("notifications"),
            json!({"status":"executed", "fields":{"status":"ok","stdout_text":feed}}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("graphql"),
            json!({"status":"executed","fields":{"status":"ok","response":{"data":data}}})
                .to_string(),
        )
        .unwrap();
        fs::write(dir.join("queries"), "").unwrap();
        fs::write(dir.join("replays"), "").unwrap();
        write_executable(
            &dir.join("switchboard"),
            &format!(
                r#"#!/bin/sh
cd '{}' || exit 1
if [ "$*" = 'ns list --json' ]; then exec cat registry.json; fi
[ "$1 $2 $3 $4 $5 $6" = 'github.cli.read --ns github.fixture --json -- api' ] || exit 2
case "$7" in
notifications) [ "$8 $9" = '--method GET' ] || exit 3; exec cat notifications ;;
notifications/threads/*) [ "$#" = 9 ] && [ "$8 $9" = '--method GET' ] || exit 7
  id="${{7##*/}}"
  printf '%s\n' "$id" >> replays
  exec cat "thread-$id" ;;
graphql) [ "$#" = 9 ] && [ "$8" = '-f' ] || exit 4
  printf '%s\n' "$9" >> queries
  case "$9" in *unavailable*) exit 5;; esac
  exec cat graphql ;;
*) exit 6 ;;
esac
"#,
                dir.display()
            ),
        );
        let mut request = json!({"type":"poll_sources", "states":[], "cursor":null,
            "sources":[{"provider":"github", "namespaces":["github.fixture"], "owner_filter":{"mode":"include","owners":["Example"]}}]});
        if !checkpoint.is_null() {
            request["states"] = json!([{
                "source":{"provider":"github", "account":"github.fixture"},
                "coverage":{"status":"partial", "message":"unconfirmed"}, "checked_at":0, "checkpoint":checkpoint
            }]);
        }
        if let Some(policy) = policy {
            request["pr_review_policy"] = json!(policy);
        }
        let response = background::execute(serde_json::from_value(request).unwrap())
            .await
            .unwrap();
        let response = serde_json::to_value(response).unwrap();
        assert_eq!(response["reads"].as_array().unwrap().len(), 1);
        response["reads"][0].clone()
    }

    fn thread(&self, id: u64, row: &Value) {
        fs::write(
            self.bin.path().join(format!("thread-{id}")),
            json!({"status":"executed", "fields":{"status":"ok","response":row}}).to_string(),
        )
        .unwrap();
    }

    fn replays(&self) -> String {
        fs::read_to_string(self.bin.path().join("replays")).unwrap()
    }

    fn queries(&self) -> String {
        fs::read_to_string(self.bin.path().join("queries")).unwrap()
    }
}

fn due(read: &Value) -> Value {
    let mut window: Value =
        serde_json::from_str(read["batch"]["checkpoint"]["value"].as_str().unwrap()).unwrap();
    window["not_before"] = json!(0);
    json!({"value":window.to_string()})
}

fn notification(kind: &str, path: &str, id: usize) -> Value {
    json!({"id":id.to_string(), "reason":"author", "updated_at":"2026-01-01T00:00:00Z", "unread":false,
        "repository":{"full_name":"example/board", "node_id":"R_board"},
        "subject":{"title":"untrusted title", "type":kind, "url":format!("https://api.github.com/repos/example/board/{path}"),
            "latest_comment_url":"https://invalid.example/never-follow"}})
}

fn repository(item: Value) -> Value {
    json!({"id":"R_board", "nameWithOwner":"example/board", "issueOrPullRequest":item})
}

fn pull(number: u32, state: &str, ci: &str, threads: Vec<Value>) -> Value {
    repository(
        json!({"__typename":"PullRequest", "number":number, "state":state, "headRefOid":HEAD,
        "commits":{"nodes":[{"commit":{"oid":HEAD,"statusCheckRollup":{"state":ci}}}]},
        "reviewThreads":{"pageInfo":{"hasPreviousPage":false}, "nodes":threads}}),
    )
}

fn thread(id: &str) -> Value {
    json!({"id":id, "isResolved":false, "isOutdated":false, "path":"src/csv.rs", "line":42,
        "comments":{"nodes":[{"id":format!("C_{id}"), "state":"SUBMITTED", "viewerDidAuthor":false,
            "originalCommit":{"oid":HEAD}, "updatedAt":"2026-01-01T00:00:00Z",
            "bodyText":"Escape embedded\nquotes\u{202e} in CSV. https://invalid.example/not-for-main"}]}})
}

#[tokio::test]
async fn github_native_poll_coalesces_current_findings_without_changing_event_versions() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut excluded = notification("PullRequest", "pulls/999", 99);
    excluded["repository"]["full_name"] = json!("other/board");
    let rows = [
        notification("PullRequest", "pulls/7", 1),
        notification("Issue", "issues/7", 2),
        notification("Issue", "issues/8", 3),
        excluded,
    ];
    let mut data = json!({"r0":pull(7, "OPEN", "FAILURE", vec![thread("T_one"), thread("T_one")]),
        "r1":repository(json!({"__typename":"Issue","number":8}))});
    let read = adapter.github(Some("notify"), &rows, data.clone()).await;
    let query = adapter.queries();
    assert!(query.starts_with(r#"query=query {r0:repository(owner:"example",name:"board")"#));
    assert!(query.contains("viewerDidAuthor") && query.contains("isResolved isOutdated"));
    assert_eq!(query.matches("number:7").count(), 1);
    assert!(
        !query.contains("invalid.example")
            && !query.contains("999")
            && !query.contains("untrusted")
    );
    assert!(read.get("review_warning").is_none());
    let events = &read["batch"]["events"];
    assert_eq!(events.as_array().unwrap().len(), 3);
    let pr = json!({"kind":"pull_request", "repository_id":"R_board", "repository":"example/board", "number":7});
    assert_eq!(events[0]["github"], pr);
    assert_eq!(events[1]["github"], pr);
    assert_eq!(
        events[2]["github"],
        json!({"kind":"other", "subject_type":"Issue"})
    );
    assert_eq!(read["reviews"].as_array().unwrap().len(), 1);
    let review = &read["reviews"][0];
    assert_eq!(review["head"], HEAD);
    assert_eq!(review["ci"], "failing");
    assert_eq!(review["findings"].as_array().unwrap().len(), 2);
    let finding = &review["findings"][0];
    assert_eq!(finding["id"], "T_one");
    assert_eq!(
        finding["summary"],
        "Review comment in src/csv.rs:42: Escape embedded quotes in CSV."
    );
    assert_eq!(review["findings"][1]["id"], "ci");
    let replay = adapter.github(Some("notify"), &rows, data.clone()).await;
    assert_eq!(replay["reviews"], read["reviews"]);
    data["r0"]["issueOrPullRequest"]["reviewThreads"]["nodes"][1]["comments"]["nodes"][0]["updatedAt"] =
        json!("2026-01-01T01:00:00Z");
    let edit = adapter.github(Some("notify"), &rows, data).await;
    assert_eq!(edit["batch"]["events"], *events);
    assert_ne!(
        edit["reviews"][0]["findings"][0]["version"],
        finding["version"]
    );
}

#[tokio::test]
async fn github_off_and_legacy_readers_cannot_request_reviews_or_promote_ambiguous_issues() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut unknown = notification("PullRequest", "pulls/1", 1);
    unknown["subject"]["url"] = Value::Null;
    let rows = [
        unknown,
        notification("PullRequest", "pulls/2", 2),
        notification("Issue", "issues/3", 3),
        notification("Issue", "issues/4", 4),
    ];
    let data = json!({"r0":repository(json!({"__typename":"Issue", "number":3})),
        "r1":repository(json!({"__typename":"PullRequest", "number":4}))});
    let off = adapter.github(Some("off"), &rows, data.clone()).await;
    assert_eq!(off["batch"]["coverage"]["status"], "complete");
    assert!(!off["batch"]["checkpoint"].is_null());
    assert!(off.get("reviews").is_none());
    assert_eq!(off["batch"]["events"][0]["github"]["kind"], "unknown");
    assert_eq!(off["batch"]["events"][3]["github"]["kind"], "pull_request");
    assert!(!adapter.queries().contains("reviewThreads"));
    let legacy = adapter.github(None, &rows, data).await;
    assert!(legacy.get("reviews").is_none());
    assert_eq!(
        legacy["batch"]["events"],
        json!([off["batch"]["events"][2]])
    );
    assert!(legacy["batch"]["checkpoint"].is_null());
    let pr = adapter.github(Some("off"), &rows[..2], Value::Null).await;
    assert!(adapter.queries().is_empty());
    assert!(pr.get("reviews").is_none());
    assert!(serde_json::from_value::<BackgroundRequest>(json!({"type":"poll_sources", "states":[], "sources":[], "cursor":null,"pr_review_policy":"auto_fix"})).is_err());
}

#[tokio::test]
async fn github_only_reports_current_threads_even_when_their_root_predates_the_head() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut resolved = thread("T_resolved");
    resolved["isResolved"] = json!(true);
    let mut outdated = thread("T_outdated");
    outdated["isOutdated"] = json!(true);
    let mut own = thread("T_self");
    own["comments"]["nodes"][0]["viewerDidAuthor"] = json!(true);
    let mut pending = thread("T_pending");
    pending["comments"]["nodes"][0]["state"] = json!("PENDING");
    let mut older = thread("T_current");
    older["comments"]["nodes"][0]["originalCommit"]["oid"] = json!("a".repeat(40));
    let data = json!({"r0":pull(1, "OPEN", "SUCCESS", vec![resolved, outdated, own, pending, older]),
        "r1":pull(2, "CLOSED", "FAILURE", vec![thread("T_closed")]),
        "r2":pull(3, "MERGED", "ERROR", vec![thread("T_merged")])});
    let rows = (1..=3)
        .map(|id| notification("PullRequest", &format!("pulls/{id}"), id))
        .collect::<Vec<_>>();
    let read = adapter.github(Some("notify"), &rows, data).await;
    assert!(read.get("review_warning").is_none());
    assert_eq!(read["reviews"].as_array().unwrap().len(), 1);
    assert_eq!(read["reviews"][0]["head"], HEAD);
    let findings = read["reviews"][0]["findings"].as_array().unwrap();
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["id"], "T_current");
    assert!(adapter.queries().contains("isResolved isOutdated"));
}

#[tokio::test]
async fn github_review_limits_and_isolated_errors_do_not_stall_the_notification_checkpoint() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut rows = (1..=49)
        .map(|id| notification("PullRequest", &format!("pulls/{id}"), id))
        .collect::<Vec<_>>();
    let mut missing = notification("Issue", "issues/50", 50);
    missing["repository"] = json!({"full_name":"example/unavailable","node_id":"R_missing"});
    missing["subject"]["url"] = json!("https://api.github.com/repos/example/unavailable/issues/50");
    rows.push(missing);
    let mut spoof = notification("Issue", "issues/51", 51);
    spoof["subject"]["url"] = json!("https://api.github.com/repos/other/board/issues/51");
    rows.push(spoof);
    let mut data = json!({"r0":pull(1, "OPEN", "SUCCESS", vec![thread("T_visible")]),
        "r1":pull(2, "OPEN", "FAILURE", vec![]), "r2":pull(3, "OPEN", "FAILURE", vec![]),
        "r3":pull(4, "OPEN", "FAILURE", vec![]), "r4":pull(5, "OPEN", "FAILURE", vec![])});
    data["r0"]["issueOrPullRequest"]["reviewThreads"]["pageInfo"]["hasPreviousPage"] = json!(true);
    data["r1"]["id"] = json!("R_wrong");
    data["r2"]["nameWithOwner"] = json!("elsewhere/board");
    data["r3"]["issueOrPullRequest"]["number"] = json!(400);
    data["r4"]["issueOrPullRequest"]["commits"]["nodes"][0]["commit"]["oid"] =
        json!("b".repeat(40));
    let read = adapter.github(Some("notify"), &rows, data.clone()).await;
    assert_eq!(adapter.queries().matches("issueOrPullRequest(").count(), 48);
    for page in [
        read,
        adapter
            .github(
                Some("notify"),
                &[rows[0].clone(), rows[49].clone(), rows[50].clone()],
                data,
            )
            .await,
    ] {
        assert_eq!(page["batch"]["coverage"]["status"], "complete");
        assert!(!page["batch"]["checkpoint"].is_null());
        assert!(page["review_warning"].is_string());
        assert_eq!(page["reviews"].as_array().unwrap().len(), 1);
        assert_eq!(page["reviews"][0]["number"], 1);
        assert_eq!(page["reviews"][0]["findings"][0]["id"], "T_visible");
        assert_eq!(
            page["batch"]["events"].as_array().unwrap().last().unwrap()["github"]["kind"],
            "unknown"
        );
    }
    assert!(adapter.queries().contains("unavailable"));
    assert!(!adapter.queries().contains("number:51"));
}

#[tokio::test]
async fn github_deferred_issue_is_rechecked_after_overlap_without_blocking_other_events() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut data = json!({});
    let mut rows = Vec::new();
    for id in 1..=49 {
        rows.push(notification("Issue", &format!("issues/{id}"), id));
        data[format!("r{}", id - 1)] = repository(json!({"__typename":"Issue","number":id}));
    }
    let first = adapter.github(Some("off"), &rows, data).await;
    assert_eq!(adapter.queries().matches("issueOrPullRequest(").count(), 48);
    assert!(first["review_warning"].is_string());
    assert_eq!(first["batch"]["coverage"]["status"], "complete");
    let queued = &first["batch"]["events"][48];
    assert_eq!(queued["github"]["kind"], "unknown");
    assert_eq!(
        first["batch"]["events"][47]["github"]["subject_type"],
        "Issue"
    );
    let checkpoint = &first["batch"]["checkpoint"];
    assert!(
        !checkpoint["value"]
            .as_str()
            .unwrap()
            .contains("untrusted title")
    );
    let throttled = adapter
        .github_from(Some("off"), &[], Value::Null, checkpoint.clone())
        .await;
    assert_eq!(throttled["review_warning"], first["review_warning"]);
    assert_eq!(throttled["batch"]["checkpoint"], *checkpoint);
    assert!(adapter.replays().is_empty() && adapter.queries().is_empty());

    let release = notification("Release", "releases/50", 50);
    let failed = adapter
        .github_from(Some("off"), &[release], Value::Null, due(&throttled))
        .await;
    assert_eq!(adapter.replays(), "49\n");
    assert_eq!(
        failed["batch"]["events"][0]["github"]["subject_type"],
        "Release"
    );
    assert_eq!(failed["batch"]["events"][1], *queued);
    assert_eq!(failed["batch"]["coverage"]["status"], "complete");
    assert!(failed["review_warning"].is_string());

    let recovered = adapter
        .github_from(
            Some("off"),
            &[],
            json!({"r0":repository(json!({"__typename":"Issue","number":49}))}),
            due(&failed),
        )
        .await;
    assert_eq!(adapter.replays(), "49\n");
    assert!(adapter.queries().contains("number:49"));
    let verified = &recovered["batch"]["events"][0];
    assert_eq!(
        verified["github"],
        json!({"kind":"other","subject_type":"Issue"})
    );
    assert_eq!(verified["version"], queued["version"]);
    assert_eq!(verified["id"], queued["id"]);
    assert!(recovered.get("review_warning").is_none());
    let clear = adapter
        .github_from(Some("off"), &[], Value::Null, due(&recovered))
        .await;
    assert_eq!(clear["batch"]["events"], json!([]));
    assert!(clear.get("review_warning").is_none() && adapter.replays().is_empty());
}

#[tokio::test]
async fn github_old_lookups_get_a_turn_across_the_repository_limit_and_stay_bounded() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let rows = (1..=10).map(|id| {
        let mut row = notification("Issue", "issues/7", id);
        row["repository"] = json!({"full_name":format!("example/project{id:02}"), "node_id":format!("R_{id:02}")});
        row["subject"]["url"] = json!(format!("https://api.github.com/repos/example/project{id:02}/issues/7"));
        row
    }).collect::<Vec<_>>();
    let mut page = adapter.github(Some("off"), &rows, Value::Null).await;
    assert_eq!(adapter.queries().lines().count(), 8);
    assert!(!adapter.queries().contains("project10"));
    for _ in 0..3 {
        page = adapter
            .github_from(Some("off"), &rows, Value::Null, due(&page))
            .await;
        assert!(adapter.replays().is_empty());
        assert_eq!(adapter.queries().lines().count(), 8);
    }
    assert!(adapter.queries().contains("project10"));
    let quiet = adapter
        .github_from(Some("off"), &[], Value::Null, due(&page))
        .await;
    assert_eq!(adapter.replays().lines().count(), 4);
    assert!(quiet["review_warning"].is_string());
}

#[tokio::test]
async fn github_only_replays_a_matching_native_thread_in_the_same_account_and_partition() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let row = notification("Issue", "issues/7", 7);
    let page = adapter
        .github(Some("notify"), std::slice::from_ref(&row), Value::Null)
        .await;
    assert!(page["review_warning"].is_string());
    let data = json!({"r0":pull(7,"OPEN","FAILURE",vec![])});
    let replay = adapter
        .github_from(Some("notify"), &[], data.clone(), due(&page))
        .await;
    assert_eq!(
        replay["batch"]["events"][0]["github"]["kind"],
        "pull_request"
    );
    assert_eq!(replay["reviews"][0]["number"], 7);
    assert!(replay.get("review_warning").is_none());

    let mut excluded = row.clone();
    excluded["repository"]["full_name"] = json!("other/board");
    for mismatched in [excluded, notification("Issue", "issues/7", 8)] {
        adapter.thread(7, &mismatched);
        let ignored = adapter
            .github_from(Some("notify"), &[], data.clone(), due(&page))
            .await;
        assert_eq!(ignored["batch"]["events"], json!([]));
        assert!(adapter.queries().is_empty());
    }
    adapter.thread(7, &row);
    let value: Value = serde_json::from_str(due(&page)["value"].as_str().unwrap()).unwrap();
    for field in ["owner_policy", "account", "retry"] {
        let mut altered = value.clone();
        altered[field] = match field {
            "owner_policy" => json!("exclude:example"),
            "account" => json!("github.unselected"),
            _ => json!({"pending":[{"id":"../pulls/7", "attempts":0}], "gap_until":0}),
        };
        let ignored = adapter
            .github_from(
                Some("notify"),
                &[],
                data.clone(),
                json!({"value":altered.to_string()}),
            )
            .await;
        assert_eq!(ignored["batch"]["events"], json!([]));
        assert!(adapter.queries().is_empty() && adapter.replays().is_empty());
        if field == "owner_policy" {
            assert!(ignored.get("review_warning").is_none());
        } else {
            assert_eq!(ignored["batch"]["coverage"]["status"], "unavailable");
            assert!(ignored["batch"]["checkpoint"].is_null());
        }
    }
}

#[tokio::test]
async fn github_check_suites_are_passive_and_unrelated_notifications_need_consistent_evidence() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    let mut check = notification("CheckSuite", "check-suites/7", 1);
    check["subject"]["url"] = Value::Null;
    let rows = [
        check,
        notification("CheckSuite", "check-suites/7", 2),
        notification("DependabotAlert", "dependabot/alerts/7", 3),
        notification("Discussion", "discussions/7", 4),
        notification("Commit", &format!("commits/{HEAD}"), 5),
        notification("DependabotAlert", "pulls/7", 6),
        notification("FutureSubject", "releases/7", 7),
        notification("Release", "releases/../pulls/7", 8),
    ];
    let page = adapter.github(Some("notify"), &rows, Value::Null).await;
    assert!(adapter.queries().is_empty());
    let events = page["batch"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 8);
    assert!(
        events[..2]
            .iter()
            .all(|event| event["github"]["kind"] == "check_suite")
    );
    for (event, kind) in events[2..5]
        .iter()
        .zip(["DependabotAlert", "Discussion", "Commit"])
    {
        assert_eq!(event["github"], json!({"kind":"other","subject_type":kind}));
    }
    assert!(
        events[5..]
            .iter()
            .all(|event| event["github"]["kind"] == "unknown")
    );
    assert!(page["review_warning"].is_string());
    let after = adapter
        .github_from(Some("notify"), &[], Value::Null, due(&page))
        .await;
    assert_eq!(page["review_warning"], after["review_warning"]);
    let legacy = adapter.github(None, &rows[..5], Value::Null).await;
    assert_eq!(legacy["batch"]["events"], json!(&events[2..5]));
}

#[tokio::test]
async fn github_malformed_rows_retain_the_checkpoint_and_keep_unrelated_valid_events() {
    let _turn = SWITCHBOARD.lock().await;
    let adapter = Switchboard::install();
    for malformed in [
        json!({"repository":{"full_name":"example/board"}, "subject":{"url":123}}),
        json!({"repository":null}),
        json!({"repository":{"full_name":"example/board"}, "subject":null}),
    ] {
        let read = adapter
            .github(
                Some("off"),
                &[malformed, notification("Release", "releases/5", 5)],
                Value::Null,
            )
            .await;
        assert_eq!(read["batch"]["coverage"]["status"], "partial");
        assert!(read["batch"]["checkpoint"].is_null());
        assert_eq!(read["batch"]["events"].as_array().unwrap().len(), 1);
        assert_eq!(read["batch"]["events"][0]["id"], "5");
    }
}
