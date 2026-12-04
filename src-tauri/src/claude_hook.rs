//! `thel hook claude`: tells thel which Claude Code conversation runs in a
//! terminal, so a restore can resume it with `claude --resume <id>`.
//!
//! Claude Code runs it from its SessionStart and SessionEnd hooks with the
//! hook's JSON on stdin. `thel install claude:hook` adds those hooks to
//! Claude's settings.json; `thel uninstall claude:hook` takes them out.

use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

// SessionStart sources that name the conversation the terminal now shows.
const START_SOURCES: &str = "startup|resume|clear|compact|fork";
// SessionEnd reasons that mean the user quit Claude. Others, such as a
// killed process, keep the id so the conversation resumes.
const END_REASONS: &str = "prompt_input_exit|logout";
// In every hook command thel installs, to find them again.
const MARKER: &str = "hook claude";

/// Whether `s` is a UUID in its usual 8-4-4-4-12 hex form.
pub fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// The conversation id and source a hook input reports, the source being
/// "end" when the user quit. None for a subagent, another event, or a
/// malformed input.
fn parse(input: &str) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(input).ok()?;
    let field = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("");
    if !field("agent_id").is_empty() {
        return None;
    }
    let session = field("session_id");
    if !is_uuid(session) {
        return None;
    }
    let source = match field("hook_event_name") {
        "SessionStart" if START_SOURCES.split('|').any(|s| s == field("source")) => field("source"),
        "SessionEnd" if END_REASONS.split('|').any(|r| r == field("reason")) => "end",
        _ => return None,
    };
    Some((session.to_string(), source.to_string()))
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

// Claude runs hooks through `sh -c` and adds their stdout to the
// conversation, so this prints nothing, and outside thel costs one `test`.
fn hook_command(exe: &str) -> String {
    format!("test -z \"$THEL_TERMINAL_ID\" || {} {MARKER} >/dev/null 2>&1 || true", sh_quote(exe))
}

fn is_ours(hook: &Value) -> bool {
    hook.get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| c.contains("THEL_TERMINAL_ID") && c.contains(MARKER))
}

// Drops thel's hooks from every event, and any group or event left empty.
fn remove_ours(hooks: &mut Map<String, Value>) {
    for groups in hooks.values_mut() {
        if let Some(groups) = groups.as_array_mut() {
            for g in groups.iter_mut() {
                if let Some(list) = g.get_mut("hooks").and_then(Value::as_array_mut) {
                    list.retain(|h| !is_ours(h));
                }
            }
            groups.retain(|g| g.get("hooks").and_then(Value::as_array).is_none_or(|l| !l.is_empty()));
        }
    }
    hooks.retain(|_, groups| groups.as_array().is_none_or(|g| !g.is_empty()));
}

fn load(settings: &str) -> Result<Map<String, Value>, String> {
    if settings.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str(settings) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err("settings.json is not a JSON object".into()),
        Err(e) => Err(format!("settings.json is not valid JSON: {e}")),
    }
}

fn save(root: Map<String, Value>) -> String {
    let mut out = serde_json::to_string_pretty(&Value::Object(root)).unwrap_or_default();
    out.push('\n');
    out
}

/// `settings` (the text of Claude's settings.json) with thel's hooks, running
/// `exe`, in place of any it had. Every other setting and hook is kept.
fn install(settings: &str, exe: &str) -> Result<String, String> {
    let mut root = load(settings)?;
    let hooks = root.entry("hooks").or_insert_with(|| json!({}));
    let Some(hooks) = hooks.as_object_mut() else {
        return Err("\"hooks\" in settings.json is not an object".into());
    };
    remove_ours(hooks);
    let entry = |matcher: &str| {
        json!({ "matcher": matcher, "hooks": [{ "type": "command", "command": hook_command(exe), "timeout": 5 }] })
    };
    for (event, matcher) in [("SessionStart", START_SOURCES), ("SessionEnd", END_REASONS)] {
        let groups = hooks.entry(event).or_insert_with(|| json!([]));
        let Some(groups) = groups.as_array_mut() else {
            return Err(format!("\"hooks.{event}\" in settings.json is not a list"));
        };
        groups.push(entry(matcher));
    }
    Ok(save(root))
}

/// `settings` without thel's hooks.
fn uninstall(settings: &str) -> Result<String, String> {
    let mut root = load(settings)?;
    if let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) {
        remove_ours(hooks);
        if hooks.is_empty() {
            root.remove("hooks");
        }
    }
    Ok(save(root))
}

// Where Claude Code reads its user settings from.
fn settings_path() -> Option<PathBuf> {
    let dir = match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => PathBuf::from(std::env::var_os("HOME")?).join(".claude"),
    };
    Some(dir.join("settings.json"))
}

// Writes through a temporary file, so a crash can't leave Claude's settings
// half written. A symlinked settings.json (dotfiles) keeps its link and its
// target's mode.
fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.thel-tmp");
    std::fs::write(&tmp, text)?;
    if let Ok(meta) = std::fs::metadata(&path) {
        std::fs::set_permissions(&tmp, meta.permissions())?;
    }
    std::fs::rename(&tmp, &path)
}

fn edit_settings(change: impl FnOnce(&str) -> Result<String, String>) -> Result<PathBuf, String> {
    let path = settings_path().ok_or("HOME is not set")?;
    let current = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let next = change(&current)?;
    if next != current {
        write_atomic(&path, &next).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(path)
}

// The program the hook should run: an AppImage's own path rather than its
// mount, which is gone once it quits.
fn own_exe() -> Result<String, String> {
    if let Some(p) = std::env::var_os("APPIMAGE") {
        return Ok(p.to_string_lossy().into_owned());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.to_string_lossy().into_owned())
}

/// Adds thel's hooks to Claude Code's settings.json, in place of any it had.
/// Returns the file's path.
pub fn install_hook() -> Result<PathBuf, String> {
    own_exe().and_then(|exe| edit_settings(|s| install(s, &exe)))
}

/// Removes thel's hooks from Claude Code's settings.json. Returns its path.
pub fn uninstall_hook() -> Result<PathBuf, String> {
    edit_settings(uninstall)
}

/// Runs `thel hook claude`, as Claude Code's hooks do. Always succeeds:
/// Claude must start whatever happens here.
pub fn hook() -> i32 {
    report();
    0
}

// The hook itself. Quiet and best effort: Claude must start whatever
// happens here.
fn report() {
    let Some(id) = std::env::var_os("THEL_TERMINAL_ID").and_then(|s| s.into_string().ok()) else {
        return;
    };
    let mut input = String::new();
    if std::io::stdin().take(1 << 20).read_to_string(&mut input).is_err() {
        return;
    }
    #[cfg(unix)]
    if let Some((session, source)) = parse(&input) {
        crate::daemon::send_agent_session(&id, &session, &source);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0de";

    fn input(event: &str, extra: &str) -> String {
        format!(r#"{{"hook_event_name":"{event}","session_id":"{ID}"{extra}}}"#)
    }

    #[test]
    fn uuid_shape() {
        assert!(is_uuid(ID));
        assert!(!is_uuid("0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0d"));
        assert!(!is_uuid("0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0d;"));
        assert!(!is_uuid("0b5a3a52x6a8e-4c43-9a43-35b1f6f4a0de"));
    }

    #[test]
    fn reads_start_and_user_exit() {
        let start = input("SessionStart", r#","source":"clear""#);
        assert_eq!(parse(&start), Some((ID.into(), "clear".into())));
        let end = input("SessionEnd", r#","reason":"prompt_input_exit""#);
        assert_eq!(parse(&end), Some((ID.into(), "end".into())));
    }

    #[test]
    fn ignores_subagents_other_endings_and_bad_ids() {
        assert_eq!(parse(&input("SessionStart", r#","source":"startup","agent_id":"a1""#)), None);
        assert_eq!(parse(&input("SessionEnd", r#","reason":"other""#)), None);
        assert_eq!(parse(&input("Stop", "")), None);
        assert_eq!(parse(r#"{"hook_event_name":"SessionStart","source":"startup","session_id":"x; rm -rf ~"}"#), None);
        assert_eq!(parse("not json"), None);
    }

    #[test]
    fn install_keeps_other_settings_and_replaces_its_own() {
        let user = r#"{"model":"opus","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}"#;
        let once = install(user, "/opt/thel").unwrap();
        let twice = install(&once, "/usr/bin/thel").unwrap();
        let v: Value = serde_json::from_str(&twice).unwrap();
        assert_eq!(v["model"], "opus");
        let start = v["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(start.len(), 2);
        assert_eq!(start[0]["hooks"][0]["command"], "echo hi");
        let ours = start[1]["hooks"][0]["command"].as_str().unwrap();
        assert!(ours.contains("'/usr/bin/thel' hook claude"), "{ours}");
        assert_eq!(v["hooks"]["SessionEnd"].as_array().unwrap().len(), 1);
        assert!(twice.find("\"model\"").unwrap() < twice.find("\"hooks\"").unwrap());
    }

    #[test]
    fn uninstall_leaves_only_the_users_hooks() {
        let user = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}"#;
        let back: Value = serde_json::from_str(&uninstall(&install(user, "/t").unwrap()).unwrap()).unwrap();
        assert_eq!(back, serde_json::from_str::<Value>(user).unwrap());
        assert_eq!(uninstall(&install("", "/t").unwrap()).unwrap(), "{}\n");
    }

    #[test]
    fn refuses_settings_it_cannot_read() {
        assert!(install("[1]", "/t").is_err());
        assert!(install("{nope", "/t").is_err());
        assert!(install(r#"{"hooks":[]}"#, "/t").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_settings_file_keeps_its_link_and_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("thel-claude-hook-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (real, link) = (dir.join("real.json"), dir.join("settings.json"));
        std::fs::write(&real, "{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_atomic(&link, "{\"a\":1}").unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "{\"a\":1}");
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn hook_quotes_the_path() {
        assert_eq!(
            hook_command("/a b/it's"),
            r#"test -z "$THEL_TERMINAL_ID" || '/a b/it'\''s' hook claude >/dev/null 2>&1 || true"#
        );
    }
}
