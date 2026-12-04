//! thel's Claude Code plugin, and the `claude` shim that loads it.
//!
//! Each app start writes the plugin into thel's data folder. It holds a skill
//! that teaches Claude thel's CLI, and SessionStart and SessionEnd hooks that
//! run `thel hook claude`, which tells thel which conversation runs in a
//! terminal so a restore can resume it. Nothing is installed into Claude's
//! own config: Claude loads the plugin with `--plugin-dir` for that run only.
//!
//! Two things pass the flag. A launcher's command can name the plugin folder
//! as `__THEL_CLAUDE_PLUGIN__`. And thel's terminals have a `claude` shim
//! first on PATH that adds it to a `claude` typed by hand.

use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

// SessionStart sources that name the conversation the terminal now shows.
const START_SOURCES: &str = "startup|resume|clear|compact|fork";
// SessionEnd reasons that mean the user quit Claude. Others, such as a
// killed process, keep the id so the conversation resumes.
const END_REASONS: &str = "prompt_input_exit|logout";
const SKILL: &str = include_str!("claude_skill.md");
/// In a launcher's command, replaced with the plugin folder when a terminal
/// starts.
pub const PLUGIN_PLACEHOLDER: &str = "__THEL_CLAUDE_PLUGIN__";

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

// `s` as one shell word, quoted only when it has to be, so a plain path
// reads plainly.
fn shell_word(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+:@".contains(c)) {
        s.to_string()
    } else {
        sh_quote(s)
    }
}

// Claude runs hooks through `sh -c` and adds their stdout to the
// conversation, so this prints nothing, and outside thel costs one `test`.
fn hook_command(exe: &str) -> String {
    format!("test -z \"$THEL_TERMINAL_ID\" || {} hook claude >/dev/null 2>&1 || true", sh_quote(exe))
}

fn hooks_json(exe: &str) -> String {
    let entry = |matcher: &str| {
        json!([{ "matcher": matcher, "hooks": [{ "type": "command", "command": hook_command(exe), "timeout": 5 }] }])
    };
    let v = json!({ "hooks": { "SessionStart": entry(START_SOURCES), "SessionEnd": entry(END_REASONS) } });
    serde_json::to_string_pretty(&v).unwrap_or_default()
}

fn plugin_json() -> String {
    let v = json!({
        "name": "thel",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "Lets thel resume a terminal's conversation after a restart, and teaches Claude thel's CLI",
    });
    serde_json::to_string_pretty(&v).unwrap_or_default()
}

// The `claude` thel's terminals find first on PATH: the next `claude` on
// PATH, with thel's plugin unless the command line already names it.
fn shim_script(plugin: &Path, bin: &Path) -> String {
    format!(
        r#"#!/bin/sh
# Written by thel at each start. Runs Claude Code with thel's plugin.
plugin={plugin}
here={bin}
real=
set -f
IFS=:
for d in $PATH; do
  [ -z "$d" ] || [ "$d" = "$here" ] && continue
  if [ -x "$d/claude" ] && [ ! -d "$d/claude" ]; then real=$d/claude; break; fi
done
unset IFS
set +f
if [ -z "$real" ]; then echo "claude: command not found" >&2; exit 127; fi
for a in "$@"; do [ "$a" = "$plugin" ] && exec "$real" "$@"; done
exec "$real" --plugin-dir "$plugin" "$@"
"#,
        plugin = sh_quote(&plugin.to_string_lossy()),
        bin = sh_quote(&bin.to_string_lossy()),
    )
}

// thel's data folder. Debug builds keep their own, as they do their daemon.
#[cfg(unix)]
fn data_dir() -> Option<PathBuf> {
    let base = match std::env::var_os("XDG_DATA_HOME") {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => {
            let home = PathBuf::from(std::env::var_os("HOME")?);
            if cfg!(target_os = "macos") {
                home.join("Library/Application Support")
            } else {
                home.join(".local/share")
            }
        }
    };
    Some(base.join(crate::daemon::app_dir_name()))
}

#[cfg(not(unix))]
fn data_dir() -> Option<PathBuf> {
    None
}

fn plugin_dir() -> Option<PathBuf> {
    Some(data_dir()?.join("claude-plugin"))
}

/// The folder holding thel's `claude` shim, which goes first on PATH in
/// every terminal.
pub fn shim_dir() -> Option<PathBuf> {
    Some(data_dir()?.join("bin"))
}

/// `args` with the plugin placeholder replaced by the plugin folder, as one
/// shell word. Left as it is where there is no data folder.
pub fn expand_plugin(args: Vec<String>) -> Vec<String> {
    let Some(dir) = plugin_dir() else { return args };
    let dir = shell_word(&dir.to_string_lossy());
    args.into_iter().map(|a| a.replace(PLUGIN_PLACEHOLDER, &dir)).collect()
}

// Writes through a temporary file, so a Claude starting meanwhile never
// reads half a file.
fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("thel-tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}

#[cfg(unix)]
fn write_files(data: &Path, exe: &str) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(data)?;
    let (plugin, bin) = (data.join("claude-plugin"), data.join("bin"));
    write_atomic(&plugin.join(".claude-plugin/plugin.json"), &plugin_json())?;
    write_atomic(&plugin.join("hooks/hooks.json"), &hooks_json(exe))?;
    write_atomic(&plugin.join("skills/thel/SKILL.md"), &SKILL.replace("__THEL__", &cli_name(exe)))?;
    let shim = bin.join("claude");
    write_atomic(&shim, &shim_script(&plugin, &bin))?;
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755))
}

/// Writes the plugin and the shim for this build of thel. Best effort; for
/// app start.
pub fn write_plugin() {
    #[cfg(unix)]
    if let (Some(data), Ok(exe)) = (data_dir(), own_exe()) {
        if let Err(e) = write_files(&data, &exe) {
            eprintln!("[thel] couldn't write the Claude plugin in {}: {e}", data.display());
        }
    }
}

// The program the hooks and skill run: an AppImage's own path rather than
// its mount, which is gone once it quits.
fn own_exe() -> Result<String, String> {
    if let Some(p) = std::env::var_os("APPIMAGE") {
        return Ok(p.to_string_lossy().into_owned());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.to_string_lossy().into_owned())
}

// How the skill runs thel: by name when PATH finds this same program, which
// reads better, or else by its full path.
fn cli_name(exe: &str) -> String {
    let exe = Path::new(exe);
    let same = |p: &Path| std::fs::canonicalize(p).ok() == std::fs::canonicalize(exe).ok();
    if let (Some(name), Some(path)) = (exe.file_name(), std::env::var_os("PATH")) {
        if std::env::split_paths(&path).map(|d| d.join(name)).find(|p| p.is_file()).is_some_and(|p| same(&p)) {
            return name.to_string_lossy().into_owned();
        }
    }
    shell_word(&exe.to_string_lossy())
}

/// Runs `thel hook claude`, as the plugin's hooks do. Always succeeds:
/// Claude must start whatever happens here.
pub fn hook() -> i32 {
    report();
    0
}

// Quiet and best effort.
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
    fn hooks_run_thel_on_start_and_on_quitting() {
        let v: Value = serde_json::from_str(&hooks_json("/opt/thel")).unwrap();
        assert_eq!(v["hooks"]["SessionStart"][0]["matcher"], START_SOURCES);
        assert_eq!(v["hooks"]["SessionEnd"][0]["matcher"], END_REASONS);
        let cmd = v["hooks"]["SessionStart"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(cmd.contains("'/opt/thel' hook claude"), "{cmd}");
    }

    #[test]
    fn hook_quotes_the_path() {
        assert_eq!(
            hook_command("/a b/it's"),
            r#"test -z "$THEL_TERMINAL_ID" || '/a b/it'\''s' hook claude >/dev/null 2>&1 || true"#
        );
    }

    #[test]
    fn the_skill_names_thel_everywhere() {
        assert!(SKILL.starts_with("---\nname: thel\n"));
        let text = SKILL.replace("__THEL__", "thel-dev");
        assert!(!text.contains("__THEL__"));
        assert!(text.contains("thel-dev session new"));
    }

    #[test]
    fn a_word_is_quoted_only_when_it_needs_it() {
        assert_eq!(shell_word("/home/me/.local/share/thel/claude-plugin"), "/home/me/.local/share/thel/claude-plugin");
        assert_eq!(shell_word("/no where/it's"), r"'/no where/it'\''s'");
    }

    #[cfg(unix)]
    #[test]
    fn the_shim_runs_the_real_claude_with_the_plugin_once() {
        use std::process::Command;
        let root = std::env::temp_dir().join(format!("thel-shim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let real = root.join("real");
        std::fs::create_dir_all(&real).unwrap();
        write_atomic(&real.join("claude"), "#!/bin/sh\necho \"$@\"\n").unwrap();
        Command::new("chmod").arg("+x").arg(real.join("claude")).status().unwrap();
        write_files(&root.join("data"), "/opt/thel").unwrap();
        let (bin, plugin) = (root.join("data/bin"), root.join("data/claude-plugin"));
        let run = |path: String, args: &[&str]| {
            let out = Command::new(bin.join("claude")).args(args).env("PATH", path).output().unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).trim().to_string())
        };
        let path = format!("{}:{}:/usr/bin:/bin", bin.display(), real.display());
        let p = plugin.display().to_string();
        assert_eq!(run(path.clone(), &["-c"]), (Some(0), format!("--plugin-dir {p} -c")));
        assert_eq!(run(path, &["--plugin-dir", &p]), (Some(0), format!("--plugin-dir {p}")));
        assert_eq!(run(format!("{}:/usr/bin:/bin", bin.display()), &[]).0, Some(127));
        assert!(plugin.join("skills/thel/SKILL.md").is_file() && plugin.join("hooks/hooks.json").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }
}
