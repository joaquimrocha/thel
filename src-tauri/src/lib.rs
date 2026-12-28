mod agents;
#[cfg(unix)]
mod attach;
#[cfg(target_os = "linux")]
mod cgroup;
#[cfg(unix)]
mod daemon;
mod git;
mod menu;
mod notify_cmd;
mod opener;
mod pty;
mod session;
#[cfg(all(unix, feature = "browser-access"))]
mod web;

use pty::{CreateOpts, TermMsg, TermStatus};
use tauri::ipc::Channel;
use tauri::Manager;
// Emitter (emit_to) is only used by the Linux notification-click path; importing
// it unconditionally warns as unused on macOS/Windows.
#[cfg(target_os = "linux")]
use tauri::Emitter;

/// Runs `f` on the blocking thread pool. Commands that wait on a process, the
/// filesystem or the daemon use it so they hold neither the main thread nor
/// one of the few async runtime threads. Panics if `f` panicked.
pub(crate) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .expect("blocking command panicked")
}

/// Bring a window to the foreground (e.g. when a notification is clicked). Must
/// run on the GTK main thread. On Wayland a background process can't raise
/// itself; `token` is the XDG activation token the compositor granted for the
/// click, fed to GTK so the present is allowed instead of bouncing to GNOME's
/// "app is ready" notification.
#[cfg(target_os = "linux")]
fn focus_window(app: &tauri::AppHandle, label: &str, token: Option<&str>) {
    use gtk::prelude::*;
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        if let Ok(gtk_win) = w.gtk_window() {
            if let Some(t) = token {
                gtk_win.set_startup_id(t);
            }
            gtk_win.present();
        }
        let _ = w.set_focus();
    }
}

/// Emitted to a window when its notification banner is clicked, so the frontend
/// can switch to the terminal the notification was about.
#[cfg(target_os = "linux")]
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NotifTarget {
    session_id: String,
    terminal_id: String,
}

#[tauri::command]
async fn create_session(opts: CreateOpts, on_data: Channel<TermMsg>) -> Result<(), String> {
    blocking(move || pty::create(opts, on_data)).await
}

// In the terminal commands, `machine` is the SSH target of the machine whose
// daemon runs the terminal, left out for this machine.

#[tauri::command]
async fn write_session(machine: Option<String>, id: String, data: String) -> Result<(), String> {
    blocking(move || pty::write(machine.as_deref(), &id, &data)).await
}

#[tauri::command]
async fn resize_session(machine: Option<String>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    blocking(move || pty::resize(machine.as_deref(), &id, cols, rows)).await
}

#[tauri::command]
async fn use_session_size(machine: Option<String>, id: String) -> Result<(), String> {
    blocking(move || pty::use_size(machine.as_deref(), &id)).await
}

#[tauri::command]
async fn close_session(machine: Option<String>, id: String) -> Result<(), String> {
    blocking(move || pty::close(machine.as_deref(), &id)).await
}

#[tauri::command]
async fn terminal_status(machine: Option<String>, id: String) -> TermStatus {
    blocking(move || pty::status(machine.as_deref(), &id)).await
}

/// The ones among `ids` the daemon is running. A restored terminal left out
/// would start a new process on attach, so the GUI waits until it is shown.
#[tauri::command]
async fn live_terminals(machine: Option<String>, ids: Vec<String>) -> Vec<String> {
    #[cfg(unix)]
    return blocking(move || {
        let live = daemon::statuses(machine.as_deref());
        ids.into_iter().filter(|id| live.contains_key(id)).collect()
    })
    .await;
    #[cfg(not(unix))]
    {
        let _ = (machine, ids);
        Vec::new()
    }
}

/// Connects to the machine at SSH target `target`, if not connected yet, and
/// returns the thel version there. The window calls it to bring a lost
/// machine back.
#[tauri::command]
async fn connect_machine(target: String) -> Result<String, String> {
    #[cfg(unix)]
    return blocking(move || daemon::connect(&target)).await;
    #[cfg(not(unix))]
    {
        let _ = target;
        Err("remote machines need the session daemon, which this platform lacks".into())
    }
}

/// Optional features compiled into this build, so the UI hides controls for
/// features disabled at compile time.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BuildFeatures {
    browser_access: bool,
    ssh_key_setup: bool,
}

/// Reports which optional features were compiled into this build.
#[tauri::command]
fn build_features() -> BuildFeatures {
    BuildFeatures {
        browser_access: cfg!(all(unix, feature = "browser-access")),
        ssh_key_setup: cfg!(all(unix, feature = "ssh-key-setup")),
    }
}

/// Makes thel's own SSH key for `target` and returns the command that puts
/// it on the machine (daemon::machine_key_setup).
#[cfg(all(unix, feature = "ssh-key-setup"))]
#[tauri::command]
async fn machine_key_setup(target: String) -> Result<daemon::KeySetup, String> {
    blocking(move || daemon::machine_key_setup(&target)).await
}

#[cfg(not(all(unix, feature = "ssh-key-setup")))]
#[tauri::command]
async fn machine_key_setup(target: String) -> Result<(), String> {
    let _ = target;
    Err(if cfg!(unix) {
        "SSH key setup is disabled in this build"
    } else {
        "remote machines need the session daemon, which this platform lacks"
    }
    .into())
}

/// How thel logs in to `target` (daemon::machine_ssh).
#[cfg(unix)]
#[tauri::command]
async fn machine_ssh(target: String) -> Result<daemon::MachineSsh, String> {
    blocking(move || daemon::machine_ssh(&target)).await
}

/// Sets how thel logs in to `target` (daemon::set_machine_ssh).
#[cfg(unix)]
#[tauri::command]
async fn set_machine_ssh(target: String, settings: daemon::SshSettings) -> Result<(), String> {
    blocking(move || daemon::set_machine_ssh(&target, settings)).await
}

/// The key pairs in the user's ~/.ssh (daemon::ssh_keys).
#[cfg(unix)]
#[tauri::command]
async fn ssh_keys() -> Vec<daemon::SshKey> {
    blocking(daemon::ssh_keys).await
}

#[cfg(not(unix))]
#[tauri::command]
async fn machine_ssh(target: String) -> Result<(), String> {
    let _ = target;
    Err("remote machines need the session daemon, which this platform lacks".into())
}

#[cfg(not(unix))]
#[tauri::command]
async fn set_machine_ssh(target: String, settings: serde_json::Value) -> Result<(), String> {
    let _ = (target, settings);
    Err("remote machines need the session daemon, which this platform lacks".into())
}

#[cfg(not(unix))]
#[tauri::command]
async fn ssh_keys() -> Vec<()> {
    vec![]
}

/// The version of thel on a machine, and of this one.
#[derive(serde::Serialize)]
struct Versions {
    there: String,
    here: String,
}

/// Reaches thel on the machine at SSH target `target` and returns its version.
#[tauri::command]
async fn test_machine(target: String) -> Result<Versions, String> {
    #[cfg(unix)]
    return blocking(move || daemon::test_machine(&target)).await.map(|there| Versions { there, here: version() });
    #[cfg(not(unix))]
    {
        let _ = target;
        Err("remote machines need the session daemon, which this platform lacks".into())
    }
}

/// CPU time, memory and listening ports of each terminal's process tree.
/// Sampled only while the usage panel is open; the /proc walk runs off the
/// main thread, where it would compete with terminal input.
#[tauri::command]
async fn session_usage(
    machine: Option<String>,
    ids: Vec<String>,
) -> std::collections::HashMap<String, pty::TabUsage> {
    blocking(move || pty::usage(machine.as_deref(), &ids)).await
}

/// Stops (SIGTERM) a process listening on a port in `terminal`'s tree, from the
/// session usage dialog. Errors when the pid no longer listens there.
#[tauri::command]
async fn stop_port_process(machine: Option<String>, terminal: String, pid: u32) -> Result<(), String> {
    blocking(move || pty::stop_listener(machine.as_deref(), &terminal, pid)).await
}

/// Has the daemon send this GUI its `thel session` events: the terminals it
/// starts (`thel-session-adopt`), the sandboxed callers' requests to ask about
/// (`thel-session-approve`, `thel-session-resolved`) and notes changes
/// (`thel-session-note`). Each call also replays what still waits, so a window
/// that just opened sees it.
#[tauri::command(async)]
fn watch_sessions(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(unix)]
    return daemon::watch(notes_dir(&app)?, app);
    #[cfg(not(unix))]
    {
        let _ = app;
        Ok(())
    }
}

/// The user's answer to a `thel session` request it was asked about.
#[tauri::command(async)]
fn answer_session(req: u64, allow: bool, remember: bool) -> Result<(), String> {
    #[cfg(unix)]
    return daemon::answer(req, allow, remember);
    #[cfg(not(unix))]
    {
        let _ = (req, allow, remember);
        Ok(())
    }
}

/// Tells the daemon whether programs in thel's terminals may use `thel
/// session`, the user's setting.
#[tauri::command(async)]
fn allow_session_cli(enabled: bool) -> Result<(), String> {
    #[cfg(unix)]
    return daemon::allow_session_cli(enabled);
    #[cfg(not(unix))]
    {
        let _ = enabled;
        Ok(())
    }
}

/// Tells the daemon which sessions the calling window shows, so `thel
/// session` can find and list them.
#[tauri::command(async)]
fn report_sessions(window: tauri::Window, sessions: Vec<session::DirSession>) -> Result<(), String> {
    #[cfg(unix)]
    return daemon::report_sessions(window.label().to_string(), sessions);
    #[cfg(not(unix))]
    {
        let _ = (window, sessions);
        Ok(())
    }
}

/// Tells the browser page what the calling window shows: its profile, and its
/// sessions with their groups, tabs and splits. None forgets the window.
#[tauri::command]
fn report_window(window: tauri::Window, report: Option<serde_json::Value>) {
    #[cfg(all(unix, feature = "browser-access"))]
    web::report_window(window.label().to_string(), report);
    #[cfg(not(all(unix, feature = "browser-access")))]
    let _ = (window, report);
}

/// Permanently destroy a terminal (the user closed the tab, or its window).
#[tauri::command]
async fn kill_terminal_window(machine: Option<String>, id: String) {
    blocking(move || pty::kill_window(machine.as_deref(), &id)).await
}

/// Where a terminal's shell currently is, so a new terminal can open there.
/// Means a round trip to the daemon over the socket.
#[tauri::command]
async fn terminal_cwd(machine: Option<String>, id: String) -> Option<String> {
    blocking(move || pty::cwd(machine.as_deref(), &id)).await
}

/// (Re)build the native macOS menu bar from the frontend's current profile list.
/// No-op off macOS, where the in-app title bar carries these actions instead.
#[tauri::command]
fn update_app_menu(app: tauri::AppHandle, profiles: Vec<menu::ProfileItem>, current: String) {
    #[cfg(target_os = "macos")]
    if let Err(e) = menu::build_and_set(&app, &profiles, &current) {
        eprintln!("[thel] failed to set app menu: {e}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, profiles, current);
}

/// Error text for browser-access commands compiled without the feature or daemon.
#[cfg(not(all(unix, feature = "browser-access")))]
fn browser_access_unavailable() -> String {
    if cfg!(unix) {
        "browser access is disabled in this build".into()
    } else {
        "browser access needs the thel daemon (Linux, macOS)".into()
    }
}

/// Turns on browser access: serves the page on loopback and this machine's
/// Tailscale addresses, and returns its status (web::WebStatus).
#[tauri::command]
async fn web_start(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        let assets = app.asset_resolver();
        let dir = web_dir(&app)?;
        let notes = notes_dir(&app)?;
        let notify = Box::new(move |window: Option<String>, event: &'static str, payload: serde_json::Value| {
            let _ = match window {
                Some(label) => tauri::Emitter::emit_to(&app, label.as_str(), event, payload),
                None => tauri::Emitter::emit(&app, event, payload),
            };
        });
        let status = web::start(
            Box::new(move |path: &str| assets.get(path.to_string()).map(|a| (a.bytes, a.mime_type))),
            notify,
            dir,
            notes,
        )
        .await?;
        serde_json::to_value(status).map_err(|e| e.to_string())
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        let _ = app;
        Err(browser_access_unavailable())
    }
}

/// Where browser access keeps its HTTPS certificate and linked devices. A
/// dev run shares them with the installed app: both serve the same machine.
#[cfg(all(unix, feature = "browser-access"))]
fn web_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// Gets an HTTPS certificate for this machine's Tailscale name, asking for
/// the user's password (web::get_cert). Browser access uses it once it
/// restarts.
#[tauri::command]
async fn web_get_cert(app: tauri::AppHandle, on_authorized: Channel<()>) -> Result<(), String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        web::get_cert(web_dir(&app)?, move || {
            let _ = on_authorized.send(());
        })
        .await
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        let _ = (app, on_authorized);
        Err(browser_access_unavailable())
    }
}

/// Turns off browser access, ending the terminals open on the page, and
/// waits for its ports to free up.
#[tauri::command]
async fn web_stop() {
    #[cfg(all(unix, feature = "browser-access"))]
    web::stop_and_wait().await;
}

/// Starts linking a device: a one-time code for the QR, which with
/// `passkey` takes a device with a passkey only (web::link_start).
#[tauri::command]
fn web_link_start(passkey: bool) -> Result<String, String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        web::link_start(passkey)
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        let _ = passkey;
        Err(browser_access_unavailable())
    }
}

/// Starts linking a browser on this computer: the page's local address
/// with a one-time code, for the GUI to open (web::link_here).
#[tauri::command]
fn web_link_here() -> Result<String, String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        web::link_here()
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        Err(browser_access_unavailable())
    }
}

/// Links the device that asked, after the user checked its code.
#[tauri::command]
fn web_link_confirm(code: String) -> Result<(), String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        web::link_confirm(&code)
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        let _ = code;
        Err(browser_access_unavailable())
    }
}

/// Ends linking, refusing the device that asked.
#[tauri::command]
fn web_link_cancel() {
    #[cfg(all(unix, feature = "browser-access"))]
    web::link_cancel();
}

/// Forgets a linked device and ends its terminals on the page.
#[tauri::command]
fn web_unlink(id: String) -> Result<(), String> {
    #[cfg(all(unix, feature = "browser-access"))]
    {
        web::unlink(&id)
    }
    #[cfg(not(all(unix, feature = "browser-access")))]
    {
        let _ = id;
        Err(browser_access_unavailable())
    }
}

/// The computers on the tailnet that could run thel, for Settings >
/// Machines (web::tailnet_machines).
#[cfg(all(unix, feature = "browser-access"))]
#[tauri::command]
async fn tailnet_machines() -> Result<Vec<web::TailnetMachine>, String> {
    blocking(web::tailnet_machines).await
}

#[cfg(not(all(unix, feature = "browser-access")))]
#[tauri::command]
async fn tailnet_machines() -> Result<Vec<()>, String> {
    Err(if cfg!(unix) {
        "Tailscale lookups are disabled in this build"
    } else {
        "Tailscale lookups need the session daemon, which this platform lacks"
    }
    .into())
}

/// The user typed into a terminal in this window, which takes over from a
/// browser page's device that drove (web::window_typed).
#[tauri::command]
fn window_typed() {
    #[cfg(all(unix, feature = "browser-access"))]
    web::window_typed();
}

/// Sends a notification thel shows to the browser page's device that
/// drives, if one does (web::push_notification).
#[cfg(all(unix, feature = "browser-access"))]
#[tauri::command]
fn web_push(title: String, body: String, terminal: String) {
    web::push_notification(&title, &body, &terminal);
}

#[cfg(not(all(unix, feature = "browser-access")))]
#[tauri::command]
fn web_push(title: String, body: String, terminal: String) {
    let _ = (title, body, terminal);
}

#[cfg(all(unix, feature = "browser-access"))]
#[tauri::command]
fn web_status() -> web::WebStatus {
    web::status()
}

#[cfg(not(all(unix, feature = "browser-access")))]
#[tauri::command]
fn web_status() -> serde_json::Value {
    serde_json::json!({ "url": null, "local_url": null, "error": null, "https_until": null, "devices": [], "link_request": null })
}

/// Look at the running session daemon at startup (see daemon::Health). An older
/// one hands its terminals over to this build where it can.
#[cfg(unix)]
#[tauri::command]
async fn check_daemon() -> daemon::Health {
    blocking(daemon::check).await
}

#[cfg(not(unix))]
#[tauri::command]
fn check_daemon() -> serde_json::Value {
    serde_json::json!({ "state": "none", "exe": null, "error": null, "usable": true, "build": version() })
}

/// Have the running daemon hand its terminals over to `exe`, this program, as
/// check_daemon named it and the user confirmed.
#[tauri::command]
async fn hand_off_daemon(exe: std::path::PathBuf) -> Result<(), String> {
    blocking(move || {
        #[cfg(unix)]
        {
            daemon::hand_off(exe)
        }
        #[cfg(not(unix))]
        {
            let _ = exe;
            Ok(())
        }
    })
    .await
}

/// Kill an incompatible daemon so the current build can start a fresh one. Ends
/// any sessions the old daemon was hosting (the GUI warns first).
#[tauri::command]
async fn restart_daemon() -> Result<(), String> {
    blocking(|| {
        #[cfg(unix)]
        {
            daemon::restart()
        }
        #[cfg(not(unix))]
        {
            Ok(())
        }
    })
    .await
}

#[tauri::command]
fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

#[tauri::command]
fn home_dir() -> Option<String> {
    #[cfg(windows)]
    let key = "USERPROFILE";
    #[cfg(not(windows))]
    let key = "HOME";
    std::env::var(key).ok()
}

/// Whether a program is spawnable: a path (contains a separator) is checked
/// directly, a bare name is searched in PATH. Lets the GUI fail a no-shell
/// launcher with an error dialog instead of a silently dead tab. Windows
/// PATHEXT resolution is skipped (Linux-first); a bare name there may probe
/// the literal file only.
#[tauri::command]
async fn program_exists(name: String) -> bool {
    blocking(move || {
        use std::path::Path;
        #[cfg(unix)]
        fn is_exec(p: &Path) -> bool {
            use std::os::unix::fs::PermissionsExt;
            p.is_file()
                && p.metadata()
                    .map(|m| m.permissions().mode() & 0o111 != 0)
                    .unwrap_or(false)
        }
        #[cfg(not(unix))]
        fn is_exec(p: &Path) -> bool {
            p.is_file()
        }
        if name.contains('/') || (cfg!(windows) && name.contains('\\')) {
            return is_exec(Path::new(&name));
        }
        let Some(paths) = std::env::var_os("PATH") else {
            return false;
        };
        std::env::split_paths(&paths).any(|dir| is_exec(&dir.join(&name)))
    })
    .await
}

/// Launch a command detached in its own session, fire-and-forget. Used for
/// no-shell "app" launchers (e.g. `flatpak run <gui-app>`): they aren't
/// terminals, so they get no PTY/tab and must outlive thel and any tab close.
#[tauri::command]
fn spawn_detached(command: String, args: Vec<String>, cwd: Option<String>) -> Result<(), String> {
    use std::process::{Command, Stdio};
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Detach the target into its own session and reparent it to init, so it
        // outlives thel and any tab close, leaving no zombie here. We do it in a
        // pre_exec hook -- setsid(2) then a double fork -- rather than shelling
        // out to a `setsid` binary, which Linux has (util-linux) but macOS lacks.
        let mut cmd = Command::new(&command);
        cmd.args(&args);
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(|| {
                // Between fork and exec: async-signal-safe calls only. New session
                // (drops the controlling tty); the caller is a fresh child, not a
                // group leader, so setsid succeeds.
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                // Fork again and exit the intermediate, so the process that goes on
                // to exec the target has no living parent here and reparents to
                // init. thel is left with only the short-lived intermediate.
                match libc::fork() {
                    -1 => Err(std::io::Error::last_os_error()),
                    0 => Ok(()),             // grandchild: fall through to exec
                    _ => libc::_exit(0),     // intermediate: exit, target reparents
                }
            });
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to launch '{command}': {e}"))?;
        let _ = child.wait(); // reap the short-lived intermediate
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut cmd = Command::new(&command);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("failed to launch '{command}': {e}"))
    }
}

/// Whether the path exists and is a directory. Used to validate a typed folder
/// before anchoring a session to it.
#[tauri::command]
fn dir_exists(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

/// Directory-name completions for a partial path, like a shell's Tab. Splits the
/// input at the final separator and returns the full paths of subdirectories of
/// the parent whose name starts with the trailing segment. Directories only;
/// hidden entries are shown only when the segment itself begins with '.'.
#[tauri::command]
async fn complete_dir(input: String) -> Vec<String> {
    blocking(move || {
        let Some(i) = input.rfind(|c| c == '/' || c == '\\') else {
            return Vec::new();
        };
        let dir = &input[..=i]; // keeps the trailing separator
        let prefix = &input[i + 1..];
        let base = if dir.is_empty() { "/" } else { dir };
        let Ok(entries) = std::fs::read_dir(base) else {
            return Vec::new();
        };
        let want_hidden = prefix.starts_with('.');
        let mut out: Vec<String> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_dir())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| name.starts_with(prefix) && (want_hidden || !name.starts_with('.')))
            .map(|name| format!("{dir}{name}"))
            .collect();
        out.sort();
        // Cap the list; a completion menu only needs the first handful and some dirs
        // are huge.
        out.truncate(50);
        out
    })
    .await
}

#[derive(serde::Serialize)]
struct FontConfig {
    family: String,
    /// Point size from the desktop setting; the frontend converts to px.
    size_pt: Option<u16>,
}

/// The desktop's preferred monospace font, so the terminal can match the look
/// of the system terminal. Linux/GNOME only; returns None elsewhere or on any
/// failure (e.g. gsettings absent), and the frontend falls back to a stack.
#[tauri::command]
async fn monospace_font() -> Option<FontConfig> {
    blocking(|| {
        #[cfg(target_os = "linux")]
        {
            let out = std::process::Command::new("gsettings")
                .args(["get", "org.gnome.desktop.interface", "monospace-font-name"])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let raw = String::from_utf8(out.stdout).ok()?;
            // e.g. 'Adwaita Mono 11' -> family "Adwaita Mono", size 11.
            let s = raw.trim().trim_matches(|c| c == '\'' || c == '"').trim();
            if s.is_empty() {
                return None;
            }
            let (family, size_pt) = match s.rsplit_once(' ') {
                Some((fam, num)) if !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()) => {
                    (fam.trim().to_string(), num.parse::<u16>().ok())
                }
                _ => (s.to_string(), None),
            };
            Some(FontConfig { family, size_pt })
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
    })
    .await
}

/// Show a desktop notification, sent from Rust rather than the webview's Web
/// Notification API (unreliable under WebKitGTK). Linux shells out to
/// notify-send (so the binary skips notify-rust's zbus/async stack);
/// macOS/Windows use notify-rust. Both hit the same notification service with
/// the same text, so the banner is identical either way.
#[tauri::command]
fn notify(
    window: tauri::WebviewWindow,
    summary: String,
    body: String,
    // The session/terminal the notification is about, so a click can jump to it.
    // Absent for coalesced banners that span terminals.
    session_id: Option<String>,
    terminal_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        // notify-send hits the same org.freedesktop.Notifications service that
        // notify-rust used, with the same app name, summary, body, and a
        // "default" action, so the banner and click are identical, but it avoids
        // pulling notify-rust's zbus/async stack into the Linux build.
        //
        // Clicking the banner triggers the "default" action, which notify-send
        // prints on stdout; --wait blocks for the notification's lifetime, so
        // run it off-thread. On click we raise the window that posted it (each
        // profile is its own window) and tell its frontend which tab to show.
        //
        // The desktop-entry hint ties the banner to our .desktop file so GNOME
        // raises the app itself on click. Without it the compositor won't grant
        // the focus (Wayland focus-stealing prevention), the window stays hidden,
        // and the still-unfocused terminal posts a second notification.
        let label = window.label().to_string();
        let app = window.app_handle().clone();
        std::thread::spawn(move || {
            use std::io::Read;
            use std::os::unix::io::FromRawFd;
            use std::os::unix::process::CommandExt;

            // Pipe so notify-send can hand back the XDG activation token the
            // compositor grants on click. O_CLOEXEC keeps it out of unrelated
            // children; pre_exec re-exposes the write end at fd 3 for this child.
            let mut fds = [0 as libc::c_int; 2];
            let have_pipe = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } == 0;
            let (read_fd, write_fd) = (fds[0], fds[1]);

            let mut cmd = std::process::Command::new("notify-send");
            cmd.arg("--app-name=thel")
                .arg("--hint=string:desktop-entry:dev.thel.Thel")
                .arg("--wait")
                .arg("--action=default=Open");
            if have_pipe {
                cmd.arg("--activation-token-fd=3");
                unsafe {
                    cmd.pre_exec(move || {
                        // dup2 clears CLOEXEC on the copy, so fd 3 survives exec.
                        if libc::dup2(write_fd, 3) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
            }
            let result = cmd.arg("--").arg(&summary).arg(&body).output();

            // Drop our write end so the read end hits EOF once the child exits,
            // then read whatever token it wrote (empty if the daemon can't grant
            // one, in which case we just present without it).
            let mut token = String::new();
            if have_pipe {
                unsafe { libc::close(write_fd) };
                let mut r = unsafe { std::fs::File::from_raw_fd(read_fd) };
                let _ = r.read_to_string(&mut token);
            }

            match result {
                Ok(out) if out.status.success() => {
                    if String::from_utf8_lossy(&out.stdout).trim() == "default" {
                        let app2 = app.clone();
                        let label2 = label.clone();
                        let token = token.trim().to_string();
                        // GTK calls must run on the main thread.
                        let _ = app.run_on_main_thread(move || {
                            let t = (!token.is_empty()).then_some(token.as_str());
                            focus_window(&app2, &label2, t);
                        });
                        if let (Some(s), Some(t)) = (&session_id, &terminal_id) {
                            let _ = app.emit_to(
                                label.clone(),
                                "notification-activated",
                                NotifTarget {
                                    session_id: s.clone(),
                                    terminal_id: t.clone(),
                                },
                            );
                        }
                    }
                }
                // A non-zero exit can still mean the banner was shown (e.g. an
                // activation-token warning on click), so don't re-post here or
                // we'd double the banner. Just log; the user already saw it.
                Ok(out) => {
                    eprintln!(
                        "notify-send exited {}: {}",
                        out.status,
                        String::from_utf8_lossy(&out.stderr).trim()
                    );
                }
                Err(e) => eprintln!("notify-send unavailable: {e}"),
            }
        });
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        // macOS/Windows use notify-rust (no zbus there); the jump target is
        // unused since click handling is the DBus backend's.
        let _ = (&window, &session_id, &terminal_id);
        notify_rust::Notification::new()
            .summary(&summary)
            .body(&body)
            .appname("thel")
            .show()
            .map(|_| ())
            .map_err(|e| {
                eprintln!("notify failed: {e}");
                e.to_string()
            })
    }
}

/// Whether a URL may be handed to the desktop's opener. A named scheme is
/// required, so terminal output can't talk the opener into taking a bare path,
/// and the schemes whose payload *is* the URL are refused: those are handed to
/// something that executes them. Everything else is routed by the desktop to
/// whatever registered for it, which is how `file:` from `ls --hyperlink` and
/// `man:` from systemd's `--help` reach a reader. Opening still takes a
/// deliberate Ctrl-click on the link, which is the user's part of the bargain.
fn openable(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    let mut chars = scheme.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') {
        return false;
    }
    !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "javascript" | "data" | "vbscript"
    )
}

/// Open a URL in the user's default browser. The webview's window.open does
/// nothing useful under WebKitGTK, so the terminal's links route clicks here.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !openable(&url) {
        return Err("refusing to open non-http url".into());
    }
    if let Some(why) = opener::refusal(&url) {
        return Err(why);
    }
    #[cfg(target_os = "linux")]
    let mut cmd = std::process::Command::new("xdg-open");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer");
    cmd.arg(&url);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    // Reaped off the main thread, or every opened link leaves a zombie.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Where session notes live: thel's config dir. Debug builds get their own
/// folder for the same reason the store files are prefixed there, a dev run
/// shares the bundle id with the installed app.
fn notes_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = if cfg!(debug_assertions) {
        "dev-notes"
    } else {
        "notes"
    };
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join(dir))
}

/// A session's notes, empty when it has none yet.
#[tauri::command]
fn read_note(app: tauri::AppHandle, session_id: String) -> Result<String, String> {
    session::read_note(&session::note_file(&notes_dir(&app)?, &session_id)?)
}

/// Largest Markdown file the viewer reads.
const MARKDOWN_MAX: u64 = 2 << 20;

/// The text of the Markdown file at `path`, for the viewer. Refuses other
/// extensions, so the page can read nothing else, and files over
/// MARKDOWN_MAX. Invalid UTF-8 is replaced.
#[tauri::command]
async fn read_markdown(path: String) -> Result<String, String> {
    blocking(move || {
        let p = std::path::Path::new(&path);
        let ext = p.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
        if !matches!(ext.as_deref(), Some("md" | "markdown" | "mdx")) {
            return Err(format!("{path} is not a Markdown file"));
        }
        let f = std::fs::File::open(p).map_err(|e| format!("{path}: {e}"))?;
        if f.metadata().map_err(|e| e.to_string())?.len() > MARKDOWN_MAX {
            return Err(format!("{path} is over 2 MB"));
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(f, MARKDOWN_MAX), &mut bytes)
            .map_err(|e| format!("{path}: {e}"))?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
    .await
}

/// Save a session's notes. Emptying them removes the file. With `base`, what
/// the window last saw on disk, a note that changed since is left alone and
/// returned (see session::save_note).
#[tauri::command]
fn write_note(
    app: tauri::AppHandle,
    session_id: String,
    text: String,
    base: Option<String>,
) -> Result<Option<String>, String> {
    session::save_note(&session::note_file(&notes_dir(&app)?, &session_id)?, base.as_deref(), &text)
}

/// Puts `text` on the clipboard.
///
/// On Linux it goes through GTK, so it is offered on the clipboard of the
/// session thel's window is on. arboard, which the clipboard plugin uses,
/// falls back to X11 where the compositor has no data-control protocol
/// (GNOME), and Chromium on Wayland can't paste text that comes over that
/// bridge.
#[tauri::command]
fn copy_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        app.run_on_main_thread(move || {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_text(&text);
        })
        .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        app.clipboard().write_text(text).map_err(|e| e.to_string())
    }
}

/// The files on the clipboard (a file-manager "Copy"), as paths. Empty when
/// the clipboard holds no file list, so a paste can fall back to text.
#[tauri::command]
fn clipboard_files() -> Vec<String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.get().file_list())
        .map(|paths| {
            paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn print_help() {
    print!(
        "thel - Terminal helper built for AI coding agents and other long-running sessions

Usage:
  thel                Launch the app
  thel notify [MSG]   Post a desktop notification for the current terminal
                      (run from inside a thel terminal; MSG is optional)
  thel session CMD    Open, list, type into and take notes on sessions from
                      inside a thel terminal, e.g. from an agent
                      (see `thel session --help`)
  thel attach [TERM]  Show a running terminal in this one and type into it,
                      e.g. over SSH from a phone (see `thel attach --help`)
  thel bridge         Connect stdin and stdout to this machine's session
                      daemon, for a thel window on another machine that
                      runs it over SSH (run by hand to test that SSH works)

Options:
  -h, --help          Show this help and exit
  -V, --version       Show the version and exit
"
    );
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn spawn_detached_launches_a_process_without_the_setsid_binary() {
        // Regression: the old impl shelled out to `setsid`, which macOS does not
        // ship, so every no-shell app launcher failed there. Prove a real command
        // both returns Ok and actually executes -- have the detached process
        // create a file, then wait for it to appear.
        let dir = std::env::temp_dir();
        let marker = dir.join(format!("thel_detached_{}.marker", std::process::id()));
        let _ = std::fs::remove_file(&marker);

        let r = spawn_detached(
            "/bin/sh".into(),
            vec!["-c".into(), format!("touch {}", marker.display())],
            None,
        );
        assert!(r.is_ok(), "detached launch failed: {r:?}");

        let mut appeared = false;
        for _ in 0..100 {
            if marker.exists() {
                appeared = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = std::fs::remove_file(&marker);
        assert!(appeared, "detached process never ran (marker not created)");
    }

    #[test]
    fn spawn_detached_reports_a_missing_program() {
        let r = spawn_detached("/no/such/thel-test-binary".into(), vec![], None);
        assert!(r.is_err(), "expected an error for a missing program");
    }

    #[test]
    fn openable_defers_to_the_desktop_for_ordinary_schemes() {
        assert!(openable("https://example.com/a?b=1"));
        assert!(openable("http://example.com"));
        // What `ls --hyperlink` emits.
        assert!(openable("file:///home/u/notes.txt"));
        // What systemd's --help output emits, parentheses and all.
        assert!(openable("man:systemd-analyze(1)"));
        assert!(openable("mailto:someone@example.com"));
        assert!(openable("MAN:systemd-analyze(1)"));
    }

    #[test]
    fn openable_refuses_urls_that_are_their_own_payload() {
        assert!(!openable("javascript:alert(1)"));
        assert!(!openable("JavaScript:alert(1)"));
        assert!(!openable("data:text/html,<script>"));
        assert!(!openable("vbscript:msgbox"));
    }

    #[test]
    fn openable_needs_a_well_formed_scheme() {
        assert!(!openable("/etc/passwd"));
        assert!(!openable("no-scheme-at-all"));
        assert!(!openable(" https://example.com"));
        assert!(!openable("1http://example.com"));
        assert!(!openable("ht tp://example.com"));
        // A scheme with nothing after it names no target.
        assert!(!openable("man:"));
    }
}

/// The release version and, when built from git, the commit, as in
/// "0.9.0 (9ccf29d8)". `thel --version` prints it, and a window shows the
/// one a machine runs.
pub fn version() -> String {
    match env!("THEL_COMMIT") {
        "" => env!("THEL_VERSION").to_string(),
        commit => format!("{} ({commit})", env!("THEL_VERSION")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // CLI dispatch, handled before any GUI/daemon work so these exit immediately.
    let argv: Vec<String> = std::env::args().collect();
    match argv.get(1).map(String::as_str) {
        // `thel notify [message]`: post a notification for the current terminal.
        Some("notify") => {
            notify_cmd::run(&argv[2..]);
            return;
        }
        // `thel hook <agent>`: what thel's agent plugins run, not for people.
        Some("hook") => std::process::exit(argv.get(2).map_or(2, |a| agents::hook(a))),
        // `thel session ...`: drive sessions and their notes from a terminal.
        Some("session") => std::process::exit(session::run(&argv[2..])),
        // `thel attach [TERMINAL]`: show a running terminal here, e.g. over SSH.
        #[cfg(unix)]
        Some("attach") => std::process::exit(attach::run(&argv[2..])),
        #[cfg(not(unix))]
        Some("attach") => {
            eprintln!("thel attach needs the thel daemon (Linux, macOS)");
            std::process::exit(1);
        }
        // `thel bridge`: the daemon over stdin/stdout, for a window elsewhere.
        #[cfg(unix)]
        Some("bridge") => std::process::exit(daemon::bridge()),
        #[cfg(not(unix))]
        Some("bridge") => {
            eprintln!("thel bridge needs the thel daemon (Linux, macOS)");
            std::process::exit(1);
        }
        Some("-h" | "--help") => {
            print_help();
            return;
        }
        Some("-V" | "--version") => {
            println!("thel {}", version());
            return;
        }
        _ => {}
    }

    // Same binary, two modes: re-invoked with `__daemon`, become the session
    // daemon and never touch the webview (checked before any Tauri init).
    #[cfg(unix)]
    if daemon::is_daemon_arg() {
        daemon::run();
        return;
    }

    agents::write_plugins();

    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Each window, by label, reopens where it closed and at that size. It
        // is sized as it is created, so its terminals attach at that size and
        // programs never draw for the default one. Debug builds keep their own
        // file, as they do their notes.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filename(if cfg!(debug_assertions) {
                    ".dev-window-state.json"
                } else {
                    tauri_plugin_window_state::DEFAULT_FILENAME
                })
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .setup(|app| {
            #[cfg(unix)]
            if let Ok(dir) = app.path().app_config_dir() {
                daemon::set_machine_keys_dir(dir.join("machine-keys"));
            }
            // Without an app set, mac-notification-sys asks AppleScript for
            // the id of an app named "use_default" before the first
            // notification, and macOS shows a picker to find that app.
            #[cfg(target_os = "macos")]
            if let Err(e) = notify_rust::set_application(&app.config().identifier) {
                eprintln!("[thel] notifications: {e}");
            }
            // Paint the webview dark from the start so the window never flashes
            // white before the page loads. Matches the app's --background.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_background_color(Some(tauri::window::Color(9, 9, 11, 255)));
            }
            // Establish (spawning if needed) the daemon connection and hold it
            // open for this GUI's lifetime, so the daemon stays alive while a
            // window is open and lingers briefly after. Slice 1: prove the link.
            #[cfg(unix)]
            std::thread::spawn(|| match daemon::ensure() {
                Ok(build) => eprintln!("[thel] daemon connected (build {build})"),
                Err(e) => eprintln!("[thel] daemon connect failed: {e}"),
            });
            // Install a native menu bar up front so macOS has one before the
            // frontend hydrates; it refines the Profiles list via update_app_menu.
            #[cfg(target_os = "macos")]
            if let Err(e) = menu::build_and_set(app.handle(), &[], "") {
                eprintln!("[thel] failed to set initial app menu: {e}");
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            #[cfg(target_os = "macos")]
            menu::handle_event(app, event.id().0.as_str());
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        })
        .invoke_handler(tauri::generate_handler![
            build_features,
            agents::agy_plugin,
            agents::set_agy_plugin,
            create_session,
            write_session,
            resize_session,
            use_session_size,
            close_session,
            terminal_status,
            live_terminals,
            test_machine,
            tailnet_machines,
            machine_key_setup,
            web_push,
            window_typed,
            machine_ssh,
            set_machine_ssh,
            ssh_keys,
            connect_machine,
            session_usage,
            stop_port_process,
            watch_sessions,
            report_sessions,
            allow_session_cli,
            answer_session,
            kill_terminal_window,
            terminal_cwd,
            update_app_menu,
            check_daemon,
            web_start,
            web_get_cert,
            report_window,
            web_stop,
            web_status,
            web_link_start,
            web_link_here,
            web_link_confirm,
            web_link_cancel,
            web_unlink,
            restart_daemon,
            hand_off_daemon,
            default_shell,
            home_dir,
            dir_exists,
            program_exists,
            spawn_detached,
            complete_dir,
            monospace_font,
            notify,
            open_url,
            clipboard_files,
            copy_text,
            read_note,
            read_markdown,
            write_note,
            git::git_info,
            git::worktree_info,
            git::list_worktrees,
            git::branches,
            git::fetch_remote,
            git::branch_states,
            git::github_url,
            git::delete_merged_branch,
            git::update_base,
            git::fetch_pull,
            git::create_worktree,
            git::remove_worktree,
            git::create_folder,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_, event| {
            #[cfg(all(unix, feature = "browser-access"))]
            if let tauri::RunEvent::Exit = event {
                web::stop();
            }
            #[cfg(not(all(unix, feature = "browser-access")))]
            let _ = event;
        });
}
