//! Optional Rex Lua action helpers (task picker and quick main-chat prompt).
//! Kept separate from core execution and durable approvals because `rex.ui`
//! requires an attached Rex client and `client.perform` requires Remote Control.

pub const MODULE: &str = include_str!("actions.lua");

#[cfg(test)]
mod tests {
    use super::MODULE;

    #[test]
    fn actions_module_defines_picker_and_quick_prompt_outside_core_execution() {
        assert!(MODULE.contains("rex.ui.pick"));
        assert!(MODULE.contains("rex.ui.input"));
        assert!(MODULE.contains("session.select"));
        assert!(MODULE.contains("agent_jump_to_task"));
        assert!(MODULE.contains("agent_quick_prompt"));
        assert!(!MODULE.contains("agent_messages"));
    }

    #[test]
    #[ignore = "requires the installed native Rex CLI"]
    fn actions_module_passes_native_rex_config_check() {
        use crate::serialized_spawn::SerializedSpawn;
        let directory = tempfile::tempdir().unwrap();
        let module = directory.path().join("agent_actions.lua");
        let init = directory.path().join("init.lua");
        std::fs::write(&module, MODULE).unwrap();
        std::fs::write(&init, "require('agent_actions')\n").unwrap();
        let output = std::process::Command::new("rex")
            .args(["config", "check"])
            .arg(&init)
            .arg("--json")
            .output_serialized()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let checked: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(checked["diagnostics"].as_array().unwrap().len(), 0);
        let names: Vec<_> = checked["actions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|action| action["name"].as_str())
            .collect();
        assert!(names.contains(&"agent_jump_to_task"), "{names:?}");
        assert!(names.contains(&"agent_quick_prompt"), "{names:?}");
    }

    #[test]
    #[ignore = "requires the native Rex CLI and a private Rex server; runs the action bodies in the CLI with a stub beep-boop"]
    fn native_actions_run_beep_boop_and_return_what_it_reports() {
        use crate::{
            executable_fixture::write_executable, rex::tests::private_test_server,
            serialized_spawn::SerializedSpawn,
        };
        let (_, server) = private_test_server().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let module = directory.path().join("agent_actions.lua");
        std::fs::write(&module, MODULE).unwrap();
        let received = directory.path().join("received");
        write_executable(
            &directory.path().join("beep-boop"),
            r#"#!/bin/sh
printf '%s\n' "$*" >> "$AGENT_TEST_BEEP_BOOP_RECEIVED"
case "$*" in
  "--json tasks list") printf '%s\n' '{"type":"tasks","tasks":[]}' ;;
  "--json chat -- refuse") exit 7 ;;
  "--json chat -- "*) printf '%s\n' 'not an event' '{"type":"accepted"}' ;;
esac
"#,
        );
        let path = format!(
            "{}:{}",
            directory.path().display(),
            std::env::var("PATH").unwrap()
        );
        let run = |action: &str, args: &str| -> serde_json::Value {
            let output = std::process::Command::new("rex")
                .args(["--autostart=false", "--server", &server, "do"])
                .arg(&module)
                .args(["--action", action, "--args", args, "--json"])
                .env("PATH", &path)
                .env("AGENT_TEST_BEEP_BOOP_RECEIVED", &received)
                .output_serialized()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            serde_json::from_slice(&output.stdout).unwrap()
        };
        assert_eq!(
            run("agent_quick_prompt", r#"{"prompt":"  hello  "}"#),
            serde_json::json!({ "sent": true, "events": [{ "type": "accepted" }] })
        );
        assert_eq!(
            run("agent_quick_prompt", r#"{"prompt":"refuse"}"#),
            serde_json::json!({ "error": "Beep Boop chat command failed", "exit_code": 7 })
        );
        assert_eq!(
            run("agent_jump_to_task", "{}"),
            serde_json::json!({ "empty": true })
        );
        assert_eq!(
            std::fs::read_to_string(&received).unwrap(),
            "--json chat -- hello\n--json chat -- refuse\n--json tasks list\n"
        );
    }
}
