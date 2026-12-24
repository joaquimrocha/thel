//! Replacing the running daemon with a newer one while its terminals live on.
//!
//! The daemon saves its state to an unlinked file and `exec`s the new program
//! in place. The process stays the same, so the shells remain its children,
//! and the terminals and the socket stay open. The new program rebuilds the
//! rest from the file. Before that point of no return, the new program is run
//! once to load the same file, and anything it can't read cancels the handoff.
//!
//! docs/daemon.md describes when a window asks for this.

use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::os::fd::FromRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::Stdio;

use portable_pty::{ChildKiller, ExitStatus};

use super::*;

/// What `Hello::protocol` always says. Daemons from before DAEMON_VERSION
/// counted there up to 6 and refuse this.
pub(super) const HELLO_FORMAT: u32 = 7;

const CHECK_ARG: &str = "--check";
const TAKE_OVER_ARG: &str = "--take-over";

/// How long the new program may take to load the saved state. The terminals
/// stand still meanwhile.
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a window waits for the daemon's answer to a handoff request, and
/// then for the new daemon. Covers three checks: of the daemon's own path, of
/// the window's program, and of the state.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(40);

/// The most of an unfinished escape sequence that is kept (see `unfinished`).
/// Only an image or a clipboard copy gets longer, and the parser drops both.
const MAX_TAIL: usize = 4096;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Version {
    pub major: u32,
    pub minor: u32,
}

impl Version {
    /// Whether a daemon of this version can take over from one of `old`.
    fn succeeds(self, old: Version) -> bool {
        self.major == old.major && self.minor >= old.minor
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.major, self.minor)
    }
}

/// A client's request that the daemon hand over to the client's thel.
#[derive(Serialize, Deserialize, Default)]
pub(super) struct Ask {
    /// The program the user agreed to, as `HelloReply::confirm` named it.
    #[serde(default)]
    pub confirm: Option<PathBuf>,
}

/// The daemon's own program and socket.
pub(super) struct Own {
    /// Read at startup: once an update replaces the file, the system reports
    /// the deleted one.
    exe: Option<PathBuf>,
    listener: RawFd,
}

impl Own {
    pub(super) fn new(listener: &UnixListener) -> Own {
        Own { exe: std::env::current_exe().ok(), listener: listener.as_raw_fd() }
    }
}

// ---- command line -----------------------------------------------------------

/// What this process was started for.
pub(super) enum Mode {
    Start,
    /// Say which version this is, and whether it can load the state on the fd.
    Check(Option<RawFd>),
    /// Take over from the daemon this process was, with the state on the fd.
    TakeOver(RawFd),
}

pub(super) fn mode() -> Mode {
    let args: Vec<String> = std::env::args().skip_while(|a| a != DAEMON_ARG).skip(1).collect();
    let fd = args.get(1).and_then(|a| a.parse().ok());
    match (args.first().map(String::as_str), fd) {
        (Some(CHECK_ARG), fd) => Mode::Check(fd),
        (Some(TAKE_OVER_ARG), Some(fd)) => Mode::TakeOver(fd),
        _ => Mode::Start,
    }
}

/// What `print_check` prints. Like Hello, it only ever gains fields.
#[derive(Serialize, Deserialize)]
struct Checked {
    version: Version,
    build: String,
    error: Option<String>,
}

pub(super) fn print_check(state: Option<RawFd>) {
    let error = state.and_then(|fd| {
        load(fd).and_then(|(saved, bytes)| saved.rebuild_screens(&bytes).map(drop)).err()
    });
    let checked = Checked { version: DAEMON_VERSION, build: build_version(), error };
    println!("{}", serde_json::to_string(&checked).unwrap_or_default());
}

/// `exe` opened, with a path to run it by that names this very file while
/// the file stays open. An update that puts a new program at `exe` after
/// the check would otherwise be the one run, and might not load the state.
/// ponytail: Linux only; macOS runs `exe` by its path, as before.
fn pinned(exe: &Path) -> io::Result<(std::fs::File, PathBuf)> {
    let f = std::fs::File::open(exe)?;
    let run = if cfg!(target_os = "linux") { PathBuf::from(format!("/proc/self/fd/{}", f.as_raw_fd())) } else { exe.into() };
    Ok((f, run))
}

/// Runs `exe`, by `run` (see pinned), to ask its version and, with `state`,
/// whether it can load that. A thel from before handoffs prints nothing,
/// which is an error.
fn check_program(exe: &Path, run: &Path, state: Option<&std::fs::File>) -> Result<Checked, String> {
    let mut cmd = std::process::Command::new(run);
    cmd.arg0(exe).args([DAEMON_ARG, CHECK_ARG]);
    if let Some(f) = state {
        cmd.arg(f.as_raw_fd().to_string());
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("could not run {}: {e}", exe.display()))?;
    let mut line = String::new();
    if let Some(out) = child.stdout.take() {
        if readable_within(out.as_raw_fd(), CHECK_TIMEOUT) {
            let _ = BufReader::new(out.take(64 * 1024)).read_line(&mut line);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let checked: Checked = parse_json(line.as_bytes())
        .ok_or_else(|| format!("{} did not say it can take over", exe.display()))?;
    match checked.error {
        Some(e) => Err(format!("{} can't read this daemon's state: {e}", exe.display())),
        None => Ok(checked),
    }
}

// ---- saved state ------------------------------------------------------------

/// The daemon's state, as JSON in front of the tabs' bytes. A new field needs
/// `#[serde(default)]`, so the state of an older daemon still loads.
#[derive(Serialize, Deserialize)]
pub(super) struct Saved {
    version: Version,
    listener: RawFd,
    /// The open file limit that terminals get back, as (soft, hard).
    pub fd_limit: Option<(u64, u64)>,
    tabs: Vec<SavedTab>,
    adopts: Vec<SavedAdopt>,
    directory: Directory,
    /// Per terminal, the milliseconds until it may ask again and those of its
    /// last pause.
    denied: HashMap<String, (u64, u64)>,
    trusted: HashMap<String, (u32, u64)>,
    started: HashMap<String, String>,
    notes_dir: Option<PathBuf>,
    session_cli: bool,
}

#[derive(Serialize, Deserialize)]
struct SavedAdopt {
    adopt: Adopt,
    ended: bool,
    code: Option<i32>,
}

#[derive(Serialize, Deserialize)]
struct SavedTab {
    id: String,
    fd: RawFd,
    pid: u32,
    /// The exit code of a shell this daemon already reaped, which nobody can
    /// ask the system for again.
    exit: Option<u32>,
    cols: u16,
    rows: u16,
    lines: usize,
    cut: bool,
    busy: bool,
    idle: bool,
    ports: Vec<crate::pty::ListenPort>,
    alternate: bool,
    alt_image: bool,
    /// Lengths of the tab's parts in the bytes after the JSON, in this order:
    /// the raw scrollback, the escape codes that repaint the screen, and what
    /// waits to be typed.
    scrollback: usize,
    screen: usize,
    waiting: usize,
}

/// A tab's screen and queues, rebuilt from its saved bytes.
struct Rebuilt {
    parser: Parser,
    scrollback: Scrollback,
    tail: Vec<u8>,
    waiting: VecDeque<u8>,
}

impl Saved {
    /// The socket the daemon before listened on. Call it once: the listener
    /// closes the fd when dropped.
    pub(super) fn listener(&self) -> UnixListener {
        // SAFETY: the fd came through the exec for this, and nothing else in
        // this process owns it.
        let l = unsafe { UnixListener::from_raw_fd(self.listener) };
        set_cloexec(self.listener, true);
        l
    }

    /// rebuild_screens, or blank screens of each tab's size when that
    /// fails: the shells live on either way, which matters more than
    /// what they showed.
    fn screens_or_blank(&self, bytes: &[u8]) -> Vec<Rebuilt> {
        self.rebuild_screens(bytes).unwrap_or_else(|e| {
            eprintln!("[thel-daemon] cannot rebuild the terminals' screens: {e}");
            self.tabs
                .iter()
                .map(|t| Rebuilt {
                    parser: new_parser(t.rows, t.cols, PARSER_SCROLLBACK_LINES),
                    scrollback: Scrollback::new(t.lines),
                    tail: Vec::new(),
                    waiting: VecDeque::new(),
                })
                .collect()
        })
    }

    fn rebuild_screens(&self, bytes: &[u8]) -> Result<Vec<Rebuilt>, String> {
        let mut rest = bytes;
        let mut take = |n: usize| {
            let (part, after) = rest.split_at_checked(n).ok_or("the saved state is cut short")?;
            rest = after;
            Ok::<_, String>(part)
        };
        self.tabs
            .iter()
            .map(|t| {
                let (raw, screen, waiting) = (take(t.scrollback)?, take(t.screen)?, take(t.waiting)?);
                let mut parser = new_parser(t.rows, t.cols, PARSER_SCROLLBACK_LINES);
                let mut scrollback = Scrollback::new(t.lines);
                scrollback.push(raw);
                scrollback.cut = t.cut;
                parser.process(last_lines(raw, &scrollback));
                parser.process(screen);
                if parser.screen().alternate_screen() != t.alternate {
                    return Err(format!("the screen of terminal {} did not come back", t.id));
                }
                Ok(Rebuilt {
                    parser,
                    scrollback,
                    tail: unfinished(&[], screen),
                    waiting: waiting.iter().copied().collect(),
                })
            })
            .collect()
    }
}

/// The end of a tab's raw scrollback, from the start of a line. The parser
/// keeps only PARSER_SCROLLBACK_LINES and the screen, so parsing all of it in
/// every tab could take longer than CHECK_TIMEOUT. `scrollback` holds the same
/// bytes and knows where the images are, as half of one would print as text.
fn last_lines<'a>(raw: &'a [u8], scrollback: &Scrollback) -> &'a [u8] {
    let Some(skip) = raw.len().checked_sub(MIN_SCROLLBACK_BYTES).filter(|&n| n > 0) else {
        return raw;
    };
    let from = skip + raw[skip..].iter().position(|&b| b == b'\n').map_or(0, |at| at + 1);
    let image = scrollback.images.iter().find(|i| i.start < from && from < i.end);
    &raw[image.map_or(from, |i| i.end)..]
}

/// Reads the state a daemon left on `fd`.
pub(super) fn load(fd: RawFd) -> Result<(Saved, Vec<u8>), String> {
    // SAFETY: the fd was passed to this process for this, and nothing else in
    // it owns the fd.
    let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut read = || {
        f.seek(SeekFrom::Start(0))?;
        let mut len = [0u8; 8];
        f.read_exact(&mut len)?;
        let mut head = Vec::new();
        (&mut f).take(u64::from_le_bytes(len)).read_to_end(&mut head)?;
        let mut bytes = Vec::new();
        f.read_to_end(&mut bytes)?;
        Ok::<_, io::Error>((head, bytes))
    };
    let (head, bytes) = read().map_err(|e| format!("cannot read the saved state: {e}"))?;
    // The version alone first: the rest of another major may not parse.
    #[derive(Deserialize)]
    struct Head {
        version: Version,
    }
    let Head { version } = parse_json(&head).ok_or("the saved state has no version")?;
    if !DAEMON_VERSION.succeeds(version) {
        return Err(format!("it is of version {version}, this thel has daemon version {DAEMON_VERSION}"));
    }
    let saved = serde_json::from_slice(&head).map_err(|e| format!("cannot parse the saved state: {e}"))?;
    Ok((saved, bytes))
}

/// The end of `tail` followed by `data` that is an escape sequence or a UTF-8
/// character still missing its last bytes. `tail` is what the bytes before
/// `data` left unfinished. A string longer than MAX_TAIL loses its middle, so a
/// parser still knows it is inside of one.
pub(super) fn unfinished(tail: &[u8], data: &[u8]) -> Vec<u8> {
    let joined;
    let all = if tail.is_empty() {
        data
    } else {
        joined = [tail, data].concat();
        &joined
    };
    let kept = match open_sequence(all) {
        Some(at) => &all[at..],
        None => partial_char(all),
    };
    let mut kept = kept.to_vec();
    if kept.len() > MAX_TAIL {
        // A last ESC may be the start of the string's end.
        let esc = kept.last() == Some(&0x1b);
        kept.truncate(MAX_TAIL);
        kept.extend(esc.then_some(0x1b));
    }
    kept
}

/// Where the escape sequence that `all` ends inside of starts, if it does.
fn open_sequence(all: &[u8]) -> Option<usize> {
    let at = all.iter().rposition(|&b| b == 0x1b)?;
    let Some((kind, rest)) = all[at + 1..].split_first() else {
        // A last ESC starts a sequence, or the end of a string like a title.
        return Some(open_string(&all[..at]).unwrap_or(at));
    };
    let open = match kind {
        b'[' => !rest.iter().any(|b| (0x40..=0x7e).contains(b)),
        0x20..=0x2f => !rest.iter().any(|b| (0x30..=0x7e).contains(b)),
        _ => return open_string(all),
    };
    open.then_some(at)
}

/// Where the string sequence (OSC, DCS and the like) that `all` ends inside of
/// starts, if it does.
fn open_string(all: &[u8]) -> Option<usize> {
    let at = all.iter().rposition(|&b| b == 0x1b)?;
    let (kind, rest) = all[at + 1..].split_first()?;
    (matches!(kind, b']' | b'P' | b'X' | b'^' | b'_') && !rest.iter().any(|b| matches!(b, 0x07 | 0x18 | 0x1a)))
        .then_some(at)
}

/// The first bytes of a UTF-8 character that `all` ends inside of.
fn partial_char(all: &[u8]) -> &[u8] {
    for back in 1..=all.len().min(3) {
        let len = match all[all.len() - back] {
            0x80..=0xbf => continue,
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => 0,
        };
        return if len > back { &all[all.len() - back..] } else { &[] };
    }
    &[]
}

// ---- the daemon that hands over ---------------------------------------------

impl Daemon {
    /// Hands over to the thel that `hello` came from. Returns only when it did
    /// not, with why.
    pub(super) fn answer_handoff(&self, hello: &Hello, ask: &Ask, peer: &Peer, conn: RawFd) -> HelloReply {
        let refuse = |e: String| {
            eprintln!("[thel-daemon] no handoff: {e}");
            HelloReply::new(Some(e))
        };
        // Whoever asks names a program that would run outside its sandbox. A
        // confined daemon can't tell which peers are sandboxed.
        if peer.sandboxed || daemon_confined() {
            return refuse("thel refuses this from a sandboxed process".into());
        }
        if self.watchers.lock().iter().any(|w| peer_pid(w.conn.as_raw_fd()) != peer.pid) {
            return refuse("another copy of thel is still running; quit it first".into());
        }
        // The daemon's own path holds the new program after most updates.
        let updated = |exe: &Path| {
            let c = check_program(exe, exe, None)?;
            if Some(c.version) == hello.version && c.build == hello.build && c.version.succeeds(DAEMON_VERSION) {
                return Ok(());
            }
            Err(format!("{} is thel {} with daemon version {}", exe.display(), c.build, c.version))
        };
        let own = self.own.get().and_then(|o| o.exe.as_deref());
        if own.is_some_and(|exe| updated(exe).is_ok()) {
            return refuse(self.hand_over(own.expect("just checked")));
        }
        let theirs = peer.pid.and_then(|p| proc_exe(p as i32)).filter(|_| peer_alive(conn));
        let Some(exe) = theirs else {
            return refuse("cannot tell which program is asking".into());
        };
        if ask.confirm.as_ref() != Some(&exe) {
            return HelloReply { confirm: Some(exe), ..HelloReply::new(Some("the user has to confirm".into())) };
        }
        match updated(&exe) {
            Ok(()) => refuse(self.hand_over(&exe)),
            Err(e) => refuse(e),
        }
    }

    /// Becomes the daemon of `exe`. Returns only when that failed, with why,
    /// and then the terminals run on as before.
    fn hand_over(&self, exe: &Path) -> String {
        let _gate = self.gate.write();
        // Before the tabs: other paths lock these and then the tabs.
        let mut rest = match self.rest() {
            Ok(r) => r,
            Err(e) => return e,
        };
        // Held with the tabs, so the saved adopts are those of the saved
        // tabs. Before them, as an Open takes them.
        let adopts = self.adopts.lock();
        let tabs = self.tabs.lock();
        // Held to the end, so no shell is reaped after its state was saved.
        let mut children: Vec<_> = tabs.iter().map(|(id, t)| (id, t, t.child.lock())).collect();
        rest.adopts = adopts
            .iter()
            .map(|(a, end)| SavedAdopt { adopt: a.clone(), ended: end.is_some(), code: end.flatten() })
            .collect();
        let (saved, bytes) = match self.save(&mut children, rest) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let state = match write_state(&saved, &bytes) {
            Ok(f) => f,
            Err(e) => return format!("cannot save the state: {e}"),
        };
        set_cloexec(state.as_raw_fd(), false);
        let (_program, run) = match pinned(exe) {
            Ok(p) => p,
            Err(e) => return format!("could not open {}: {e}", exe.display()),
        };
        if let Err(e) = check_program(exe, &run, Some(&state)) {
            return e;
        }
        eprintln!("[thel-daemon] handing {} terminals over to {}", saved.tabs.len(), exe.display());
        let kept: Vec<RawFd> = saved.tabs.iter().map(|t| t.fd).chain([saved.listener]).collect();
        kept.iter().for_each(|&fd| set_cloexec(fd, false));
        let e = std::process::Command::new(&run)
            .arg0(exe)
            .args([DAEMON_ARG, TAKE_OVER_ARG, &state.as_raw_fd().to_string()])
            .exec();
        kept.iter().for_each(|&fd| set_cloexec(fd, true));
        format!("could not run {}: {e}", exe.display())
    }

    fn save(&self, tabs: &mut [LockedTab], mut rest: Saved) -> Result<(Saved, Vec<u8>), String> {
        let mut bytes = Vec::new();
        let mut saved = Vec::new();
        for (id, tab, child) in tabs {
            let sh = tab.shared.lock();
            let screen = repaint(&sh);
            let scrollback = sh.scrollback.kept();
            let waiting = tab.keys.waiting.lock();
            bytes.extend(&scrollback);
            bytes.extend(&screen);
            bytes.extend(waiting.iter());
            let (rows, cols) = sh.parser.screen().size();
            saved.push(SavedTab {
                id: id.to_string(),
                fd: tab.pty.0.as_raw_fd(),
                pid: child.process_id().ok_or("a terminal has no process")?,
                exit: child.try_wait().ok().flatten().map(|s| s.exit_code()),
                cols: cols.get(),
                rows: rows.get(),
                lines: sh.scrollback.lines,
                cut: sh.scrollback.cut,
                busy: sh.busy,
                idle: sh.idle,
                ports: sh.ports.clone(),
                alternate: sh.parser.screen().alternate_screen(),
                alt_image: sh.alt_image,
                scrollback: scrollback.len(),
                screen: screen.len(),
                waiting: waiting.len(),
            });
        }
        rest.tabs = saved;
        Ok((rest, bytes))
    }

    /// The state besides the tabs and the adopts. Each lock is taken and
    /// dropped on its own, never two at once, as paths that hold one may
    /// wait for another.
    fn rest(&self) -> Result<Saved, String> {
        let listener = self.own.get().ok_or("this daemon has no socket")?.listener;
        let now = Instant::now();
        let ms = |d: Duration| d.as_millis() as u64;
        let directory = self.directory.lock().clone();
        let denied = self
            .denied
            .lock()
            .iter()
            .map(|(id, (until, pause))| (id.clone(), (ms(until.saturating_duration_since(now)), ms(*pause))))
            .collect();
        let trusted = self.trusted.lock().clone();
        let started = self.started.lock().clone();
        let notes_dir = self.notes_dir.lock().clone();
        Ok(Saved {
            version: DAEMON_VERSION,
            listener,
            fd_limit: STARTING_FD_LIMIT.get().map(|l| (l.rlim_cur, l.rlim_max)),
            tabs: Vec::new(),
            adopts: Vec::new(),
            directory,
            denied,
            trusted,
            started,
            notes_dir,
            session_cli: self.session_cli.load(Ordering::SeqCst),
        })
    }

    /// Takes over the terminals and the rest of the state of the daemon this
    /// process was.
    pub(super) fn restore(self: &Arc<Self>, saved: Saved, bytes: Vec<u8>) {
        // The check before the exec loaded this very state.
        let screens = saved.screens_or_blank(&bytes);
        *self.adopts.lock() =
            saved.adopts.into_iter().map(|a| (a.adopt, a.ended.then_some(a.code))).collect();
        *self.directory.lock() = saved.directory;
        let now = Instant::now();
        *self.denied.lock() = saved
            .denied
            .into_iter()
            .map(|(id, (left, pause))| (id, (now + Duration::from_millis(left), Duration::from_millis(pause))))
            .collect();
        *self.trusted.lock() = saved.trusted;
        *self.started.lock() = saved.started;
        *self.notes_dir.lock() = saved.notes_dir;
        self.session_cli.store(saved.session_cli, Ordering::SeqCst);

        let mut tabs = self.tabs.lock();
        for (t, screen) in saved.tabs.into_iter().zip(screens) {
            set_cloexec(t.fd, true);
            // SAFETY: the fd came through the exec for this tab, and nothing
            // else in this process owns it.
            let pty = Pty(unsafe { std::fs::File::from_raw_fd(t.fd) });
            if t.alternate {
                // The saved screen lacks what vt100 doesn't report, such as
                // the scroll region, so have the program draw it again.
                pty.redraw();
            }
            let shared = Arc::new(Mutex::new(TabShared {
                parser: screen.parser,
                scrollback: screen.scrollback,
                subscribers: Vec::new(),
                busy: t.busy,
                ports: t.ports,
                idle: t.idle,
                ended: None,
                last_output: now,
                answerer: None,
                latest: None,
                alt_image: t.alt_image,
                tail: screen.tail,
            }));
            let child: Box<dyn Child + Send + Sync> =
                Box::new(KeptChild { pid: t.pid, exit: t.exit.map(ExitStatus::with_exit_code) });
            match self.run_tab(&t.id, pty, Arc::new(Mutex::new(child)), shared, screen.waiting) {
                Ok(tab) => {
                    tabs.insert(t.id, tab);
                }
                Err(e) => eprintln!("[thel-daemon] lost tab {}: {e}", t.id),
            }
        }
        eprintln!("[thel-daemon] took over {} terminals", tabs.len());
    }
}

/// A tab to save, with its child locked.
type LockedTab<'a> = (&'a String, &'a Tab, parking_lot::MutexGuard<'a, Box<dyn Child + Send + Sync>>);

/// The escape codes that, after the raw scrollback, bring a new parser to
/// where the tab's is.
fn repaint(sh: &TabShared) -> Vec<u8> {
    let screen = sh.parser.screen();
    let mut out = Vec::new();
    // The scrollback may end inside a sequence, which the repaint would
    // otherwise become part of. CAN ends any.
    out.push(0x18);
    if screen.alternate_screen() {
        out.extend(b"\x1b[?1049h");
    }
    out.extend(screen.contents_formatted().as_bytes());
    out.extend(screen.input_mode_formatted().as_bytes());
    out.extend(sh.parser.callbacks().modes_formatted().as_bytes());
    out.extend(sh.parser.callbacks().title_formatted());
    out.extend(&sh.tail);
    out
}

/// Writes the state to a file that only its open fd reaches.
fn write_state(saved: &Saved, bytes: &[u8]) -> io::Result<std::fs::File> {
    let path = runtime_dir().join(format!("handoff-{}", new_id()?));
    let mut f = std::fs::OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&path)?;
    std::fs::remove_file(&path)?;
    let head = serde_json::to_vec(saved)?;
    f.write_all(&(head.len() as u64).to_le_bytes())?;
    f.write_all(&head)?;
    f.write_all(bytes)?;
    Ok(f)
}

fn set_cloexec(fd: RawFd, on: bool) {
    // SAFETY: fcntl with these commands touches only the fd's flags.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        let flags = if on { flags | libc::FD_CLOEXEC } else { flags & !libc::FD_CLOEXEC };
        libc::fcntl(fd, libc::F_SETFD, flags);
    }
}

// ---- shells that came through an exec ------------------------------------------

/// A shell started by the daemon before. Still this process's child, since
/// the process is the same.
#[derive(Debug)]
struct KeptChild {
    pid: u32,
    exit: Option<ExitStatus>,
}

impl KeptChild {
    fn wait_with(&mut self, flags: libc::c_int) -> io::Result<Option<ExitStatus>> {
        while self.exit.is_none() {
            let mut status = 0;
            // SAFETY: waitpid only writes `status`.
            match unsafe { libc::waitpid(self.pid as libc::pid_t, &mut status, flags) } {
                0 => return Ok(None),
                n if n > 0 => self.exit = Some(std::process::ExitStatus::from_raw(status).into()),
                _ => {
                    let e = io::Error::last_os_error();
                    if e.kind() != io::ErrorKind::Interrupted {
                        return Err(e);
                    }
                }
            }
        }
        Ok(self.exit.clone())
    }
}

impl Child for KeptChild {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.wait_with(libc::WNOHANG)
    }

    fn wait(&mut self) -> io::Result<ExitStatus> {
        self.wait_with(0)?.ok_or_else(|| io::ErrorKind::Other.into())
    }

    fn process_id(&self) -> Option<u32> {
        Some(self.pid)
    }
}

impl ChildKiller for KeptChild {
    fn kill(&mut self) -> io::Result<()> {
        // A reaped shell's pid may be another process's by now.
        if self.try_wait()?.is_none() {
            // SAFETY: only sends a signal, to a child not reaped yet.
            unsafe { libc::kill(self.pid as libc::pid_t, libc::SIGKILL) };
        }
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(KeptChild { pid: self.pid, exit: self.exit.clone() })
    }
}

// ---- the window that asks ---------------------------------------------------

/// What a window finds out about the daemon when it starts.
#[derive(Serialize, Debug, PartialEq)]
pub struct Health {
    /// - "ok": this thel can use the daemon.
    /// - "none": no daemon to talk to yet.
    /// - "confirm": the daemon hands its terminals over to `exe` once the
    ///   user agrees (see [`hand_off`]).
    /// - "skew": the daemon can only be restarted, which ends its terminals.
    /// - "newer": the same, but updating this thel would keep them.
    pub state: &'static str,
    pub exe: Option<PathBuf>,
    /// Why the daemon did not hand over.
    pub error: Option<String>,
    /// The daemon works with this thel as it is, only its code is older.
    pub usable: bool,
    /// This thel's version, for the window to remember a "later" by.
    pub build: String,
}

impl Health {
    fn new(state: &'static str) -> Health {
        Health { state, exe: None, error: None, usable: !matches!(state, "skew" | "newer"), build: build_version() }
    }
}

/// How the daemon answered a handoff request.
enum Answer {
    /// The new daemon runs.
    Done,
    Confirm(PathBuf),
    Refused(String),
}

/// One window at a time asks, and the next finds the new daemon.
static ASKING: Mutex<()> = Mutex::new(());

/// Looks at the running daemon when a window starts, and has an older one hand
/// its terminals over to this thel. Development builds share one daemon
/// between checkouts, so they never do that without asking the user.
pub fn check() -> Health {
    let _one = ASKING.lock();
    let usable = match probe_existing() {
        Probe::Silent | Probe::None => return Health::new("none"),
        Probe::Ready(_, build) => {
            if cfg!(debug_assertions) || !newer_release(&build_version(), &build) {
                return Health::new("ok");
            }
            true
        }
        Probe::Skew(Some(v)) if DAEMON_VERSION.succeeds(v) => false,
        Probe::Skew(Some(v)) if v > DAEMON_VERSION => return Health::new("newer"),
        Probe::Skew(_) => return Health::new("skew"),
    };
    if cfg!(debug_assertions) {
        return Health { exe: std::env::current_exe().ok(), usable, ..Health::new("confirm") };
    }
    match ask_handoff(None) {
        Answer::Done => Health::new("ok"),
        Answer::Confirm(exe) => Health { exe: Some(exe), usable, ..Health::new("confirm") },
        Answer::Refused(e) if usable => {
            eprintln!("[thel] the running daemon stays: {e}");
            Health::new("ok")
        }
        Answer::Refused(e) => Health { error: Some(e), ..Health::new("skew") },
    }
}

/// Has the daemon hand its terminals over to `exe`, this window's program,
/// which the user agreed to.
pub fn hand_off(exe: PathBuf) -> Result<(), String> {
    let _one = ASKING.lock();
    // Another window may have asked already.
    if matches!(probe_existing(), Probe::Ready(_, build) if build == build_version()) {
        return Ok(());
    }
    match ask_handoff(Some(exe)) {
        Answer::Done => Ok(()),
        Answer::Confirm(exe) => Err(format!("this thel now runs from {}; restart it", exe.display())),
        Answer::Refused(e) => Err(e),
    }
}

fn ask_handoff(confirm: Option<PathBuf>) -> Answer {
    let hung_up = |e: io::Error| Answer::Refused(format!("cannot reach the thel daemon: {e}"));
    let mut stream = match UnixStream::connect(socket_path()) {
        Ok(s) => s,
        Err(e) => return hung_up(e),
    };
    let hello = Hello { handoff: Some(Ask { confirm }), ..Hello::new() };
    let sent = write_frame(&mut stream, CONTROL, &serde_json::to_vec(&hello).unwrap_or_default());
    if let Err(e) = sent.and_then(|()| stream.set_read_timeout(Some(ANSWER_TIMEOUT))) {
        return hung_up(e);
    }
    match read_frame(&mut stream) {
        Ok((_, p)) => match parse_json::<HelloReply>(&p) {
            Some(HelloReply { confirm: Some(exe), .. }) => Answer::Confirm(exe),
            Some(HelloReply { error: Some(e), .. }) => Answer::Refused(e),
            _ => Answer::Refused("the thel daemon gave no answer".into()),
        },
        Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => hung_up(e),
        // The exec closed the connection.
        Err(_) => {
            *client_cell(None).lock() = None;
            // It answers once it has rebuilt every terminal.
            let deadline = Instant::now() + ANSWER_TIMEOUT;
            loop {
                match probe_existing() {
                    Probe::Ready(_, build) if build == build_version() => return Answer::Done,
                    Probe::Silent if Instant::now() < deadline => {}
                    _ => return Answer::Refused("the new daemon did not start".into()),
                }
            }
        }
    }
}

/// Whether version string `a` names a later release than `b`. Only the numbers
/// count, so builds of one release are equal, and so is anything unreadable.
fn newer_release(a: &str, b: &str) -> bool {
    let numbers = |s: &str| -> Option<Vec<u32>> {
        let version = s.split([' ', '-', '+']).next()?;
        version.split('.').map(|n| n.parse().ok()).collect()
    };
    matches!((numbers(a), numbers(b)), (Some(a), Some(b)) if a > b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_what_the_program_has_not_finished_printing() {
        let left = |data: &[u8]| unfinished(&[], data);
        for done in [
            &b"plain"[..],
            b"\x1b[31mred",
            b"\x1b]0;title\x07",
            b"\x1b]0;title\x1b\\",
            b"\x1b(B",
            b"\x1b7",
            "caf\u{e9} \u{1f600}".as_bytes(),
        ] {
            assert_eq!(left(done), b"", "{done:?}");
        }
        assert_eq!(left(b"a\x1b"), b"\x1b");
        assert_eq!(left(b"a\x1b[38;5"), b"\x1b[38;5");
        assert_eq!(left(b"a\x1b("), b"\x1b(");
        assert_eq!(left(b"a\x1b]0;ti"), b"\x1b]0;ti");
        assert_eq!(left(b"a\x1b]0;title\x1b"), b"\x1b]0;title\x1b");
        assert_eq!(left(&"a\u{1f600}".as_bytes()[..4]), &"\u{1f600}".as_bytes()[..3]);
        assert_eq!(unfinished(b"\x1b[38", b";5;1mx"), b"");
        assert_eq!(unfinished(b"\x1b[38", b";5"), b"\x1b[38;5");
        assert_eq!(left(b"\x1bPq~~\x18"), b"");
        let image = [&b"\x1bPq"[..], &[b'~'; 2 * MAX_TAIL]].concat();
        let long = left(&image);
        assert_eq!(long, image[..MAX_TAIL]);
        let ending = unfinished(&long, b"~\x1b");
        assert!(ending.ends_with(b"~\x1b"));
        assert_eq!(unfinished(&ending, b"\\"), b"");
    }

    #[test]
    fn only_a_later_release_counts_as_newer() {
        assert!(newer_release("0.10.0 (abc)", "0.9.3 (def)"));
        assert!(!newer_release("0.9.3 (abc)", "0.9.3 (def)"));
        assert!(!newer_release("0.9.3", "0.10.0"));
        assert!(!newer_release("garbage", "0.9.3"));
    }

    #[test]
    fn a_daemon_takes_over_only_from_an_older_minor_version() {
        let v = |major, minor| Version { major, minor };
        assert!(v(1, 2).succeeds(v(1, 2)) && v(1, 2).succeeds(v(1, 0)));
        assert!(!v(1, 0).succeeds(v(1, 2)) && !v(2, 0).succeeds(v(1, 2)));
    }

    /// Saves a daemon with one tab that shows `output`, and loads it again.
    fn through_a_file(output: &[u8], change: impl Fn(&mut Saved)) -> Result<Rebuilt, String> {
        let (saved, bytes) = saved_state(output, change)?;
        Ok(saved.rebuild_screens(&bytes)?.remove(0))
    }

    /// through_a_file's state, loaded but not rebuilt.
    fn saved_state(output: &[u8], change: impl Fn(&mut Saved)) -> Result<(Saved, Vec<u8>), String> {
        let d = Daemon::new();
        let _ = d.own.set(Own { exe: None, listener: 0 });
        d.open("t", "sleep".into(), vec!["30".into()], None, None, 20, 4, None, None).unwrap();
        {
            let shared = d.tabs.lock()["t"].shared.clone();
            let mut sh = shared.lock();
            let normal = output.split(|&b| b == b'|').next().unwrap();
            sh.scrollback.push(normal);
            sh.parser.process(normal);
            sh.parser.process(&output[(normal.len() + 1).min(output.len())..]);
            sh.tail = unfinished(&[], output);
        }
        let saved = {
            let rest = d.rest();
            let tabs = d.tabs.lock();
            let mut locked: Vec<_> = tabs.iter().map(|(id, t)| (id, t, t.child.lock())).collect();
            rest.and_then(|r| d.save(&mut locked, r))
        };
        d.kill("t");
        let (mut saved, bytes) = saved?;
        change(&mut saved);
        std::fs::create_dir_all(runtime_dir()).unwrap();
        let f = write_state(&saved, &bytes).unwrap();
        load(std::os::fd::IntoRawFd::into_raw_fd(f))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_pinned_program_stays_the_one_opened_when_another_takes_its_path() {
        let dir = std::env::temp_dir().join(format!("thel-pin-{}", new_id().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("thel");
        std::fs::copy("/usr/bin/true", &exe).unwrap();
        let (_file, run) = pinned(&exe).unwrap();
        std::fs::copy("/usr/bin/false", dir.join("new")).unwrap();
        std::fs::rename(dir.join("new"), &exe).unwrap();
        assert!(!std::process::Command::new(&exe).status().unwrap().success(), "the path holds the new program");
        assert!(std::process::Command::new(&run).status().unwrap().success(), "the pinned one runs the old");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_tab_whose_screen_does_not_come_back_comes_back_blank() {
        let (saved, _) = saved_state(b"hello", |_| {}).unwrap();
        let screens = saved.screens_or_blank(&[]);
        assert_eq!(screens.len(), 1, "the terminal is kept");
        let (rows, cols) = screens[0].parser.screen().size();
        assert_eq!((rows.get(), cols.get()), (4, 20));
        assert!(screens[0].parser.screen().contents().trim().is_empty());
    }

    #[test]
    fn a_screen_comes_back_with_its_scrollback_modes_and_open_sequence() {
        let out = b"l1\r\nl2\r\nl3\r\nl4\r\nl5\x1b[?2004h\x1b[?1004h\x1b]2;title\x07\x1b[3";
        let mut back = through_a_file(out, |_| ()).unwrap();
        assert_eq!(back.parser.screen().contents(), "l2\nl3\nl4\nl5");
        assert_eq!(screen_text(&mut back.parser, Some(5)), "l1\nl2\nl3\nl4\nl5\n");
        assert!(back.parser.screen().bracketed_paste());
        assert!(back.parser.callbacks().focus_reports);
        assert_eq!(back.parser.callbacks().title, "title");
        assert_eq!(back.tail, b"\x1b[3");
        back.parser.process(b"1mX");
        assert_eq!(back.parser.screen().contents(), "l2\nl3\nl4\nl5X");
        assert_eq!(back.parser.screen().cell(3, 2).unwrap().fgcolor(), vt100::Color::Idx(1));
    }

    #[test]
    fn an_image_still_arriving_leaves_no_text() {
        let image = [&b"$ show\r\n\x1bPq"[..], &[b'~'; 3 * MAX_TAIL]].concat();
        let mut back = through_a_file(&image, |_| ()).unwrap();
        assert_eq!(back.scrollback.images.len(), 1);
        for rest in [&b"~~~"[..], b"\x1b\\done"] {
            back.parser.process(rest);
            back.scrollback.push(rest);
        }
        assert_eq!(back.parser.screen().contents().trim_end(), "$ show\ndone");
        assert_eq!(back.scrollback.kept(), [&image[..], b"~~~\x1b\\done"].concat());
    }

    #[test]
    fn the_shell_under_a_full_screen_program_comes_back() {
        let mut back = through_a_file(b"$ vim|\x1b[?1049h\x1b[2J\x1b[Hfile", |_| ()).unwrap();
        assert_eq!(back.parser.screen().contents(), "file");
        back.parser.process(b"\x1b[?1049l");
        assert_eq!(back.parser.screen().contents(), "$ vim");
    }

    #[test]
    fn only_the_end_of_a_long_scrollback_is_parsed() {
        let last = |raw: &[u8]| {
            let mut sb = Scrollback::new(MAX_SCROLLBACK_LINES);
            sb.push(raw);
            last_lines(raw, &sb).to_vec()
        };
        assert_eq!(last(b"short\nx"), b"short\nx");
        let image = [&b"text\n\x1bPq"[..], &b"~~~\n".repeat(MIN_SCROLLBACK_BYTES / 2), b"\x1b\\\r\nafter"].concat();
        assert_eq!(last(&image), b"\x1b\\\r\nafter");
        let long: Vec<u8> = (0..200_000).flat_map(|n| format!("{n}\r\n").into_bytes()).collect();
        let end = last(&long);
        assert!(end.len() <= MIN_SCROLLBACK_BYTES && end.len() > MIN_SCROLLBACK_BYTES - 16);
        assert!(long[..long.len() - end.len()].ends_with(b"\n") && end.ends_with(b"199999\r\n"));
    }

    #[test]
    fn state_of_another_major_version_or_cut_short_is_refused() {
        let error = |change: &dyn Fn(&mut Saved)| through_a_file(b"x", change).err().unwrap();
        assert!(error(&|s| s.version.major += 1).contains("of version"));
        assert!(error(&|s| s.version.minor += 1).contains("of version"));
        assert!(error(&|s| s.tabs[0].screen += 1).contains("cut short"));
    }
}
