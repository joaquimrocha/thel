//! thel's plugins for coding agents, and the shims that load them.
//!
//! Each app start writes a plugin per agent into thel's data folder. It holds
//! a skill that teaches the agent thel's CLI. Claude Code's also holds hooks
//! that run `thel hook claude`, which tells thel when a turn finished and
//! when Claude asks.
//!
//! - Claude Code and Copilot CLI load theirs for one run with
//!   `--plugin-dir`. A launcher can pass it with `__THEL_CLAUDE_PLUGIN__` or
//!   `__THEL_COPILOT_PLUGIN__`, and thel's terminals have `claude` and
//!   `copilot` shims first on PATH that add it. Nothing is installed.
//! - Antigravity (`agy`) has no such flag. Its plugin loads only from its
//!   plugins folder, so the user can opt in to a link there, made by
//!   [`set_agy_plugin`].

use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

const SKILL: &str = include_str!("agent_skill.md");

/// An agent thel has a plugin for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Agent {
    Claude,
    Copilot,
    Agy,
}

impl Agent {
    const ALL: [Agent; 3] = [Agent::Claude, Agent::Copilot, Agent::Agy];

    /// Its command, and its name in `thel hook <name>` and in reports.
    pub fn name(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Copilot => "copilot",
            Agent::Agy => "agy",
        }
    }

    pub fn from_name(name: &str) -> Option<Agent> {
        Agent::ALL.into_iter().find(|a| a.name() == name)
    }

    // Loaded with --plugin-dir, so it gets a shim and a launcher placeholder.
    fn per_run(self) -> bool {
        self != Agent::Agy
    }

    fn placeholder(self) -> String {
        format!("__THEL_{}_PLUGIN__", self.name().to_uppercase())
    }

    /// What a hook input says about the user: "finished" when the agent ended
    /// its turn, "asking" when it waits on a permission dialog or a question,
    /// with the text a notification shows. None for anything else, and for a
    /// subagent.
    fn attention(self, input: &str) -> Option<(&'static str, String)> {
        if self != Agent::Claude {
            return None;
        }
        let v: Value = serde_json::from_str(input).ok()?;
        let field = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("");
        if !field("agent_id").is_empty() {
            return None;
        }
        match (field("hook_event_name"), field("tool_name")) {
            ("Stop", _) => Some(("finished", "Finished".into())),
            ("PermissionRequest", "AskUserQuestion") => Some(("asking", "Asks a question".into())),
            ("PermissionRequest", tool) => {
                let tool: String = tool.chars().filter(|c| c.is_ascii_alphanumeric() || "_-".contains(*c)).take(40).collect();
                Some(("asking", if tool.is_empty() { "Needs permission".into() } else { format!("Needs permission for {tool}") }))
            }
            _ => None,
        }
    }

    // The hook command, which outside thel costs one `test`. Claude adds a
    // hook's stdout to the conversation, so it prints nothing.
    fn hook_command(self, exe: &str) -> String {
        format!("test -z \"$THEL_TERMINAL_ID\" || {} hook {} >/dev/null 2>&1 || true", sh_quote(exe), self.name())
    }

    /// The plugin's hooks, which tell thel when Claude finished a turn or
    /// asks. None for the other agents, whose plugins hold only the skill.
    fn hooks_json(self, exe: &str) -> Option<String> {
        if self != Agent::Claude {
            return None;
        }
        let group = json!([{ "hooks": [{ "type": "command", "command": self.hook_command(exe), "timeout": 5 }] }]);
        let v = json!({ "hooks": { "Stop": group, "PermissionRequest": group } });
        Some(serde_json::to_string_pretty(&v).unwrap_or_default())
    }

    // Where each agent looks for the manifest and the hooks in a plugin.
    fn layout(self) -> (&'static str, &'static str) {
        match self {
            Agent::Claude | Agent::Copilot => (".claude-plugin/plugin.json", "hooks/hooks.json"),
            Agent::Agy => ("plugin.json", "hooks.json"),
        }
    }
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

fn plugin_json() -> String {
    let v = json!({
        "name": "thel",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "Lets thel teach the agent its CLI",
    });
    serde_json::to_string_pretty(&v).unwrap_or_default()
}

// The `name` thel's terminals find first on PATH: the next `name` on PATH,
// with thel's plugin unless the command line already names it.
fn shim_script(name: &str, plugin: &Path, bin: &Path) -> String {
    format!(
        r#"#!/bin/sh
# Written by thel at each start. Runs {name} with thel's plugin.
plugin={plugin}
here={bin}
real=
set -f
IFS=:
for d in $PATH; do
  [ -z "$d" ] || [ "$d" = "$here" ] && continue
  if [ -x "$d/{name}" ] && [ ! -d "$d/{name}" ]; then real=$d/{name}; break; fi
done
unset IFS
set +f
if [ -z "$real" ]; then echo "{name}: command not found" >&2; exit 127; fi
for a in "$@"; do
  [ "$a" = "$plugin" ] || [ "$a" = "--plugin-dir=$plugin" ] && exec "$real" "$@"
done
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

fn plugin_dir(data: &Path, agent: Agent) -> PathBuf {
    data.join(format!("{}-plugin", agent.name()))
}

/// The folder holding thel's agent shims, which goes first on PATH in every
/// terminal.
pub fn shim_dir() -> Option<PathBuf> {
    Some(data_dir()?.join("bin"))
}

/// `args` with each agent's plugin placeholder replaced by its plugin
/// folder, as one shell word. Left as they are where there is no data
/// folder.
pub fn expand_plugins(args: Vec<String>) -> Vec<String> {
    let Some(data) = data_dir() else { return args };
    args.into_iter()
        .map(|a| {
            Agent::ALL.into_iter().filter(|a| a.per_run()).fold(a, |a, agent| {
                a.replace(&agent.placeholder(), &shell_word(&plugin_dir(&data, agent).to_string_lossy()))
            })
        })
        .collect()
}

// Writes through a temporary file, so an agent starting meanwhile never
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
    let bin = data.join("bin");
    let skill = SKILL.replace("__THEL__", &cli_name(exe));
    for agent in Agent::ALL {
        let plugin = plugin_dir(data, agent);
        let (manifest, hooks) = agent.layout();
        write_atomic(&plugin.join(manifest), &plugin_json())?;
        if let Some(json) = agent.hooks_json(exe) {
            write_atomic(&plugin.join(hooks), &json)?;
        }
        write_atomic(&plugin.join("skills/thel/SKILL.md"), &skill)?;
        if agent.per_run() {
            let shim = bin.join(agent.name());
            write_atomic(&shim, &shim_script(agent.name(), &plugin, &bin))?;
            std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(())
}

/// Writes the plugins and the shims for this build of thel. Best effort;
/// for app start.
pub fn write_plugins() {
    #[cfg(unix)]
    if let (Some(data), Ok(exe)) = (data_dir(), own_exe()) {
        if let Err(e) = write_files(&data, &exe) {
            eprintln!("[thel] couldn't write the agent plugins in {}: {e}", data.display());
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

/// What is at agy's plugins/thel.
#[derive(Debug, PartialEq)]
enum Found {
    Nothing,
    /// A link to this thel's agy plugin.
    Ours,
    /// Safe to replace: a link to another thel's plugin, or a link to
    /// nothing.
    Stale,
    /// Something thel did not make, with what it is.
    Foreign(String),
}

fn is_thel_plugin(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join("plugin.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .is_some_and(|v| v["name"] == "thel" && v["description"].as_str().is_some_and(|d| d.starts_with("Lets thel ")))
}

fn classify(link: &Path, target: &Path) -> Result<Found, String> {
    let meta = match std::fs::symlink_metadata(link) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Found::Nothing),
        Err(e) => return Err(format!("{}: {e}", link.display())),
    };
    if !meta.file_type().is_symlink() {
        let what = if meta.is_dir() { "a folder" } else { "a file" };
        return Ok(Found::Foreign(format!("is {what} thel did not make")));
    }
    let to = std::fs::read_link(link).map_err(|e| format!("{}: {e}", link.display()))?;
    let to = link.parent().map_or(to.clone(), |dir| dir.join(&to));
    if std::fs::canonicalize(&to).is_ok_and(|p| std::fs::canonicalize(target).is_ok_and(|t| t == p)) {
        return Ok(Found::Ours);
    }
    if !to.exists() || is_thel_plugin(&to) {
        return Ok(Found::Stale);
    }
    Ok(Found::Foreign(format!("links to {}, a plugin thel did not write", to.display())))
}

#[cfg(unix)]
fn link_at(link: &Path, target: &Path, on: bool) -> Result<(), String> {
    let err = |e: std::io::Error| format!("{}: {e}", link.display());
    match (classify(link, target)?, on) {
        (Found::Foreign(what), _) => Err(format!("{} {what}; move it away first", link.display())),
        (Found::Ours, true) | (Found::Nothing, false) => Ok(()),
        (Found::Ours | Found::Stale, false) => std::fs::remove_file(link).map_err(err),
        (found, true) => {
            if found == Found::Stale {
                std::fs::remove_file(link).map_err(err)?;
            }
            if let Some(dir) = link.parent() {
                std::fs::create_dir_all(dir).map_err(err)?;
            }
            std::os::unix::fs::symlink(target, link).map_err(err)
        }
    }
}

// agy's plugins folder has no override: it is always under ~/.gemini.
fn agy_link() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".gemini/config/plugins/thel"))
}

/// Whether agy loads thel's plugin: its plugins folder links to it.
#[tauri::command]
pub fn agy_plugin() -> bool {
    match (agy_link(), data_dir()) {
        (Some(link), Some(data)) => classify(&link, &plugin_dir(&data, Agent::Agy)) == Ok(Found::Ours),
        _ => false,
    }
}

/// Links agy's plugins folder to thel's agy plugin, or removes the link.
/// Refuses to replace or remove a plugins/thel that thel did not make.
#[tauri::command]
pub fn set_agy_plugin(on: bool) -> Result<(), String> {
    #[cfg(unix)]
    {
        let link = agy_link().ok_or("HOME is not set")?;
        let data = data_dir().ok_or("HOME is not set")?;
        if on {
            write_plugins();
        }
        link_at(&link, &plugin_dir(&data, Agent::Agy), on)
    }
    #[cfg(not(unix))]
    {
        let _ = on;
        Err("thel's agy plugin needs Linux or macOS".into())
    }
}

/// Runs `thel hook <agent>`, as the plugins' hooks do. Always succeeds:
/// the agent must carry on whatever happens here.
pub fn hook(agent: &str) -> i32 {
    if let Some(agent) = Agent::from_name(agent) {
        report(agent);
    }
    0
}

// Quiet and best effort.
fn report(agent: Agent) {
    let Some(id) = std::env::var_os("THEL_TERMINAL_ID").and_then(|s| s.into_string().ok()) else {
        return;
    };
    let mut input = String::new();
    if std::io::stdin().take(1 << 20).read_to_string(&mut input).is_err() {
        return;
    }
    #[cfg(unix)]
    if let Some((event, message)) = agent.attention(&input) {
        crate::daemon::send_agent_notify(&id, &message, event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0de";

    fn input(event: &str, extra: &str) -> String {
        format!(r#"{{"hook_event_name":"{event}","session_id":"{ID}"{extra}}}"#)
    }

    // Inputs as Claude Code 2.1.347 sent them, trimmed.
    #[test]
    fn claude_says_when_it_finished_and_when_it_asks() {
        let c = Agent::Claude;
        let perm = |tool: &str| input("PermissionRequest", &format!(r#","tool_name":"{tool}","tool_input":{{}}"#));
        assert_eq!(c.attention(&input("Stop", r#","stop_hook_active":false"#)), Some(("finished", "Finished".into())));
        assert_eq!(c.attention(&perm("AskUserQuestion")), Some(("asking", "Asks a question".into())));
        assert_eq!(c.attention(&perm("Bash")), Some(("asking", "Needs permission for Bash".into())));
        assert_eq!(c.attention(&perm("mcp__x__y\\u001b[2J")), Some(("asking", "Needs permission for mcp__x__y2J".into())));
        assert_eq!(c.attention(&input("Stop", r#","agent_id":"a1""#)), None);
        assert_eq!(c.attention(&input("PreToolUse", r#","tool_name":"Bash""#)), None);
        assert_eq!(c.attention(&input("SessionStart", r#","source":"startup""#)), None);
        assert_eq!(Agent::Copilot.attention(&input("Stop", "")), None);
    }

    #[test]
    fn only_claudes_plugin_has_hooks_and_they_run_thel() {
        let v: Value = serde_json::from_str(&Agent::Claude.hooks_json("/opt/thel").unwrap()).unwrap();
        for event in ["Stop", "PermissionRequest"] {
            let cmd = v["hooks"][event][0]["hooks"][0]["command"].as_str().unwrap();
            assert!(cmd.contains("'/opt/thel' hook claude"), "{cmd}");
        }
        assert!(Agent::Copilot.hooks_json("/opt/thel").is_none());
        assert!(Agent::Agy.hooks_json("/opt/thel").is_none());
    }

    #[test]
    fn hook_quotes_the_path() {
        assert_eq!(
            Agent::Claude.hook_command("/a b/it's"),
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
    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("thel-agents-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[cfg(unix)]
    #[test]
    fn the_shims_run_the_real_agent_with_its_plugin_once() {
        use std::process::Command;
        let root = scratch("shim");
        let real = root.join("real");
        for name in ["claude", "copilot"] {
            write_atomic(&real.join(name), "#!/bin/sh\necho \"$@\"\n").unwrap();
            Command::new("chmod").arg("+x").arg(real.join(name)).status().unwrap();
        }
        write_files(&root.join("data"), "/opt/thel").unwrap();
        let bin = root.join("data/bin");
        assert!(!bin.join("agy").exists());
        let run = |name: &str, path: String, args: &[&str]| {
            let out = Command::new(bin.join(name)).args(args).env("PATH", path).output().unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).trim().to_string())
        };
        let path = format!("{}:{}:/usr/bin:/bin", bin.display(), real.display());
        for name in ["claude", "copilot"] {
            let p = root.join(format!("data/{name}-plugin")).display().to_string();
            assert_eq!(run(name, path.clone(), &["-c"]), (Some(0), format!("--plugin-dir {p} -c")));
            assert_eq!(run(name, path.clone(), &["--plugin-dir", &p]), (Some(0), format!("--plugin-dir {p}")));
            let joined = format!("--plugin-dir={p}");
            assert_eq!(run(name, path.clone(), &[&joined]), (Some(0), joined.clone()));
        }
        assert_eq!(run("claude", format!("{}:/usr/bin:/bin", bin.display()), &[]).0, Some(127));
        let agy = root.join("data/agy-plugin");
        assert!(agy.join("plugin.json").is_file() && !agy.join("hooks.json").exists());
        assert!(agy.join("skills/thel/SKILL.md").is_file() && is_thel_plugin(&agy));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_agy_link_comes_and_goes_and_leaves_the_users_plugins_alone() {
        let root = scratch("agy");
        write_files(&root.join("data"), "/opt/thel").unwrap();
        let (link, ours) = (root.join("gemini/plugins/thel"), root.join("data/agy-plugin"));
        link_at(&link, &ours, true).unwrap();
        assert_eq!(classify(&link, &ours).unwrap(), Found::Ours);
        link_at(&link, &ours, true).unwrap();
        link_at(&link, &ours, false).unwrap();
        assert_eq!(classify(&link, &ours).unwrap(), Found::Nothing);
        link_at(&link, &ours, false).unwrap();

        std::os::unix::fs::symlink(root.join("gone"), &link).unwrap();
        link_at(&link, &ours, true).unwrap();
        assert_eq!(classify(&link, &ours).unwrap(), Found::Ours);

        std::fs::remove_file(&link).unwrap();
        std::fs::create_dir_all(&link).unwrap();
        assert!(link_at(&link, &ours, true).is_err() && link_at(&link, &ours, false).is_err());
        assert!(link.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }
}
