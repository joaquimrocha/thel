//! thel session daemon (Linux and macOS). One binary, two modes: the default
//! invocation boots the Tauri GUI; re-invoking with the hidden `__daemon`
//! argument runs this event loop and never touches the webview. The daemon owns
//! the PTYs so terminals outlive the GUI, and runs an authoritative terminal
//! emulator (`vt100`) per tab so reattach restores the *current screen state*
//! (alt-screen correct), not a byte replay.
//!
//! Tabs are keyed by the GUI's terminal id, so `open` means "attach if I already
//! have this tab, else spawn it", which is what lets a restarted GUI reattach to
//! a still-running shell using the id it already persists. Concurrency is plain
//! threads; the wire is typed, length-prefixed frames (JSON control + binary
//! output/input).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, BorrowedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, LazyLock, OnceLock, Weak};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex, RwLock};
use portable_pty::{Child, MasterPty};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::pty::{decode_utf8_stream, CreateOpts, TermMsg};
use crate::session::{Adopt, Approval, Closing, DirSession, Directory, NoteChange, Place, Reply, Request};

mod handoff;

pub use handoff::{check, hand_off, Health};
use handoff::{Version, HELLO_FORMAT};

/// The version of the daemon: of what it and its clients say to each other,
/// and of the state it hands to the daemon that replaces it (see handoff.rs).
///
/// - Minor: raise it when a message changes so that the two sides must match.
///   A window then has the running daemon hand its terminals over.
/// - Major: raise it only when this daemon can't read the state of the one
///   before. Every terminal then ends with the update, so convert the old
///   state instead wherever that is possible.
const DAEMON_VERSION: Version = Version { major: 1, minor: 0 };

const EMPTY_GRACE: Duration = Duration::from_secs(45);
// How often the daemon samples each tab's foreground state to push busy
// transitions. Foreground-pgroup changes have no kernel event, so this is a
// poll, but it lives here (in-process, no IPC) and the GUI only ever sees the
// resulting events.
const BUSY_POLL: Duration = Duration::from_millis(600);
// How often the daemon looks for listening ports to push. listen(2) has no
// event either. Linux has a cheap unchanged check, so it can look often;
// macOS runs lsof for every look.
const PORTS_POLL: Duration = if cfg!(target_os = "linux") {
    Duration::from_secs(2)
} else {
    Duration::from_secs(5)
};
// Looks in a row that may skip the process walk. The cheap check misses a
// socket handed to a forked child, so a full walk still runs this often.
const PORTS_RESCAN: u32 = 15;
// How often the daemon checks whether each tab runs nothing but its shell, and
// how long that must last before the tab is idle. Long enough that the gap
// between two commands never counts.
const IDLE_POLL: Duration = Duration::from_secs(10);
const IDLE_AFTER: Duration = Duration::from_secs(5 * 60);
const DAEMON_ARG: &str = "__daemon";
// How long a sandboxed caller's request waits for the user's answer. Long
// enough to notice the prompt and read it; the caller is blocked meanwhile.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
// How long a terminal's sandboxed programs can't ask again after the user
// says no, doubled on each no up to DENY_PAUSE_MAX, so a program can't wear
// the user down with the same question.
const DENY_PAUSE: Duration = Duration::from_secs(30);
const DENY_PAUSE_MAX: Duration = Duration::from_secs(30 * 60);
/// Takes the user's answer to a question: whether allowed, and whether for
/// good.
type AnswerTx = SyncSender<(bool, bool)>;
// How often a waiting approval checks whether its caller hung up.
const HANGUP_POLL: Duration = Duration::from_millis(250);
// How often a tab whose terminal closed checks whether its process ended.
const EXIT_POLL: Duration = Duration::from_millis(100);
// The most connections served at once. Each gets a thread, and a spawn past
// the system's limit would bring down the daemon with every terminal in it.
const MAX_CLIENTS: usize = 256;
// The most of those that sandboxed programs hold at once, so they can't take
// the slots the GUI and other programs need.
const MAX_SANDBOXED_CLIENTS: usize = 32;
// How long a new connection may take to say hello before it is dropped, so
// idle connections can't hold the slots.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
// The longest frame from anyone, and from a sandboxed program, which sends
// requests and notes, never terminal output.
const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_SANDBOXED_FRAME: usize = 1024 * 1024;
// The longest request the approval prompt shows, in bytes of its summary. A
// longer one is refused rather than cut, so the user sees all of what they
// allow.
const APPROVAL_SUMMARY_MAX: usize = 4096;
/// A tab's replayed scrollback never holds more bytes than this, whatever its
/// line count. 50,000 lines of colorful output fit in it.
const MAX_SCROLLBACK_BYTES: usize = 16 * 1024 * 1024;
/// Bytes a tab may keep per line of scrollback it is asked for, between a
/// floor and MAX_SCROLLBACK_BYTES. The bytes are not trimmed by newline: a
/// program that redraws in place, like an agent's spinner, sends dozens of
/// newlines a second that never become scrollback lines.
const SCROLLBACK_BYTES_PER_LINE: usize = 512;
const MIN_SCROLLBACK_BYTES: usize = 512 * 1024;
/// Lines of scrollback a tab keeps for a client that does not say, as the
/// GUI's default setting does.
const DEFAULT_SCROLLBACK_LINES: usize = 2000;
/// The most lines of scrollback a client may ask a tab to keep, the GUI's own
/// limit. It keeps a client's count from overflowing once the rows are added.
const MAX_SCROLLBACK_LINES: usize = 50_000;

/// Lines a tab's scrollback is sized for: the client's count, or the
/// default, plus the rows on screen.
fn kept_lines(scrollback: Option<usize>, rows: u16) -> usize {
    scrollback
        .unwrap_or(DEFAULT_SCROLLBACK_LINES)
        .min(MAX_SCROLLBACK_LINES)
        + usize::from(rows)
}

/// Lines a tab's screen parser keeps above the screen. A taller screen takes
/// them back, and `thel session read` reaches one screen into them, so this
/// is more rows than a screen should have. At 200 columns they take 1.3 MB
/// a tab at most, less for short lines. The replay to clients is kept apart.
const PARSER_SCROLLBACK_LINES: usize = 200;

/// The most snapshot bytes in one OUTPUT frame. A full scrollback alone is as
/// big as a frame may be, so a reattach sends it in pieces.
const SNAPSHOT_CHUNK: usize = 4 * 1024 * 1024;

// Frame types: [u8 type][u32 LE len][payload].
const CONTROL: u8 = 0; // JSON: Hello/HelloReply, Command (c→d), Event (d→c)
const OUTPUT: u8 = 1; // d→c: [u16 LE id_len][id][raw bytes]
const INPUT: u8 = 2; // c→d: [u16 LE id_len][id][raw bytes]

fn build_version() -> String {
    crate::version()
}

pub fn is_daemon_arg() -> bool {
    std::env::args().any(|a| a == DAEMON_ARG)
}

pub(crate) fn app_dir_name() -> &'static str {
    if cfg!(debug_assertions) {
        "thel-dev"
    } else {
        "thel"
    }
}

fn runtime_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(app_dir_name())
}

fn socket_path() -> PathBuf {
    runtime_dir().join("daemon.sock")
}

// The daemon's pid, written at startup so a newer GUI can kill an incompatible
// daemon by pid (protocol-independent, unlike a command it might not understand).
fn pid_path() -> PathBuf {
    runtime_dir().join("daemon.pid")
}

// ---- security (spec §8) ---------------------------------------------------

/// The runtime dir must be owned by us and mode 0700, else refuse to run rather
/// than blindly chmod-fixing a dir an attacker may have pre-created.
fn dir_is_safe(dir: &Path) -> bool {
    // symlink_metadata (lstat) so a symlink planted at the path is rejected on
    // its own perms rather than followed to a dir we'd wrongly trust. Matters
    // for the /tmp fallback when XDG_RUNTIME_DIR is unset.
    match std::fs::symlink_metadata(dir) {
        Ok(m) => m.is_dir() && m.uid() == unsafe { libc::geteuid() } && (m.mode() & 0o777) == 0o700,
        Err(_) => false,
    }
}

/// Reject any peer whose uid isn't ours (SO_PEERCRED). On platforms without a
/// peer-cred syscall the 0700 dir + 0600 socket are the only guard.
#[cfg(target_os = "linux")]
fn peer_uid_ok(fd: RawFd) -> bool {
    // SAFETY: geteuid has no preconditions.
    peer_cred(fd).is_some_and(|c| c.uid == unsafe { libc::geteuid() })
}

/// The peer's credentials as of its connect (SO_PEERCRED).
#[cfg(target_os = "linux")]
fn peer_cred(fd: RawFd) -> Option<libc::ucred> {
    // SAFETY: ucred is plain data, so zeroed is a valid value, and cred and
    // len are valid for writes of the size passed.
    unsafe {
        let mut cred: libc::ucred = std::mem::zeroed();
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let ret = libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            &mut cred as *mut _ as *mut libc::c_void,
            &mut len,
        );
        (ret == 0).then_some(cred)
    }
}

/// macOS peer check via LOCAL_PEERCRED (getsockopt on SOL_LOCAL) -- the BSD
/// analogue of SO_PEERCRED. The connecting socket must belong to our own uid.
#[cfg(target_os = "macos")]
fn peer_uid_ok(fd: RawFd) -> bool {
    unsafe {
        let mut cred: libc::xucred = std::mem::zeroed();
        let mut len = std::mem::size_of::<libc::xucred>() as libc::socklen_t;
        let ret = libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERCRED,
            &mut cred as *mut _ as *mut libc::c_void,
            &mut len,
        );
        ret == 0 && cred.cr_version == libc::XUCRED_VERSION && cred.cr_uid == libc::geteuid()
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn peer_uid_ok(_fd: RawFd) -> bool {
    true
}

/// Who is on the other end of a connection.
#[derive(Clone)]
struct Peer {
    pid: Option<u32>,
    /// The peer runs confined while the daemon does not: inside Landlock,
    /// seccomp, bubblewrap or Flatpak. It may still post notifications for and
    /// read state of its own terminal, but without the user's yes it must not
    /// get the daemon to start, type into or stop anything, which would run
    /// outside its sandbox.
    sandboxed: bool,
    /// For a sandboxed peer, the tab it runs in, found when it connected,
    /// while it was known to be alive. Its pid could later pass to a process
    /// in another tab. Held as that tab's state too, since a tab that ends
    /// can come back under its id (see own_tab).
    tab: Option<(String, Weak<Mutex<TabShared>>)>,
    /// For a sandboxed peer, the program it belongs to (see sandbox_program),
    /// found alongside its tab.
    program: Option<(u32, u64)>,
    /// The connection, to notice the peer hanging up.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    fd: RawFd,
}

impl Peer {
    fn of(fd: RawFd, daemon: &Daemon) -> Peer {
        let pid = peer_pid(fd);
        let sandboxed = peer_confined(fd, pid) && !daemon_confined();
        // A sandboxed program that can write to cgroupfs could move itself into
        // another tab's scope, so it is known by its ancestry only. Checked
        // alive after the walk, so a pid that passed to another process
        // meanwhile can't name that process's tab.
        let (tab, program) = match pid {
            Some(p) if sandboxed => {
                let chain = steady_ancestry(p).unwrap_or_default();
                let roots = daemon.roots();
                let tab = chain.iter().find_map(|(p, _)| roots.get(p).cloned()).and_then(|id| {
                    let shared = Arc::downgrade(&daemon.tabs.lock().get(&id)?.shared);
                    Some((id, shared))
                });
                let found = (tab, sandbox_program(&chain));
                if peer_alive(fd) { found } else { (None, None) }
            }
            _ => (None, None),
        };
        Peer { pid, sandboxed, tab, program, fd }
    }

    /// The id of the tab a sandboxed peer connected from, while that tab
    /// runs. A tab that ended and came back under the same id is another
    /// tab, so a program that outlived the first can't act for the second.
    fn own_tab(&self, daemon: &Daemon) -> Option<String> {
        let (id, shared) = self.tab.as_ref()?;
        let same = daemon.tabs.lock().get(id).is_some_and(|t| std::ptr::eq(shared.as_ptr(), Arc::as_ptr(&t.shared)));
        same.then(|| id.clone())
    }

    /// Whether the peer closed its end of the connection, even with bytes it
    /// sent still unread.
    #[cfg(target_os = "linux")]
    fn hung_up(&self) -> bool {
        let mut p = libc::pollfd { fd: self.fd, events: libc::POLLRDHUP, revents: 0 };
        // SAFETY: p is one valid pollfd, and a zero timeout keeps this from
        // blocking.
        let n = unsafe { libc::poll(&mut p, 1, 0) };
        n > 0 && p.revents & (libc::POLLRDHUP | libc::POLLHUP) != 0
    }

    /// Outside Linux a `thel session wait` runs to its timeout, and nothing
    /// reads as sandboxed, so no peer waits for an answer.
    #[cfg(not(target_os = "linux"))]
    fn hung_up(&self) -> bool {
        false
    }
}

/// Whether the daemon itself runs with no_new_privs. Read once: nothing in
/// the daemon sets the flag, and nothing can clear it.
fn daemon_confined() -> bool {
    static C: OnceLock<bool> = OnceLock::new();
    *C.get_or_init(|| no_new_privs(std::process::id()) == Some(true))
}

/// Whether the peer on `fd` runs with no_new_privs. On Linux a peer that
/// can't be checked counts as confined: one that exited right after
/// connecting has no status left to read, and must not pass for unconfined.
/// Elsewhere there is no flag to check.
fn peer_confined(fd: RawFd, pid: Option<u32>) -> bool {
    let Some(pid) = pid else { return cfg!(target_os = "linux") };
    // The status read was the peer's only if the peer outlived it: once
    // reaped, its pid can go to another process.
    no_new_privs(pid) != Some(false) || !peer_alive(fd)
}

/// Whether the process that connected on `fd` still runs. The kernel keeps
/// the peer from connect time, so this can't mistake a process that got its
/// pid later for it. Kernels before 6.5 have no peer pidfd, and there a
/// reused pid goes unnoticed.
#[cfg(target_os = "linux")]
fn peer_alive(fd: RawFd) -> bool {
    match peer_pidfd(fd) {
        Ok(pidfd) => pidfd_alive(&pidfd),
        Err(errno) => errno == libc::ENOPROTOOPT,
    }
}

#[cfg(not(target_os = "linux"))]
fn peer_alive(_fd: RawFd) -> bool {
    true
}

/// A pidfd for the process that connected on `fd`, or the errno.
#[cfg(target_os = "linux")]
fn peer_pidfd(fd: RawFd) -> Result<std::os::fd::OwnedFd, i32> {
    use std::os::fd::FromRawFd;
    let mut pidfd: libc::c_int = -1;
    let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: pidfd and len are valid for writes of the size passed.
    let ret = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERPIDFD,
            &mut pidfd as *mut _ as *mut libc::c_void,
            &mut len,
        )
    };
    if ret != 0 {
        return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
    }
    // SAFETY: the kernel just opened this fd for us and nothing else owns it.
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(pidfd) })
}

#[cfg(target_os = "linux")]
fn pidfd_alive(pidfd: &std::os::fd::OwnedFd) -> bool {
    use std::os::fd::AsRawFd;
    // SAFETY: signal 0 only checks that the process exists; a null siginfo is
    // allowed.
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd.as_raw_fd(),
            0,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        ) == 0
    }
}

#[cfg(target_os = "linux")]
fn peer_pid(fd: RawFd) -> Option<u32> {
    peer_cred(fd).filter(|c| c.pid > 0).map(|c| c.pid as u32)
}

#[cfg(target_os = "macos")]
fn peer_pid(fd: RawFd) -> Option<u32> {
    // SAFETY: pid and len are valid for writes of the size passed.
    unsafe {
        let mut pid: libc::pid_t = 0;
        let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        let ret = libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            &mut pid as *mut _ as *mut libc::c_void,
            &mut len,
        );
        (ret == 0 && pid > 0).then_some(pid as u32)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn peer_pid(_fd: RawFd) -> Option<u32> {
    None
}

/// Whether `pid` runs with no_new_privs, which Landlock and seccomp require
/// and bubblewrap and Flatpak set. Confinement that doesn't set it (AppArmor,
/// a container without no-new-privileges) goes unseen. macOS has no such flag,
/// so nothing reads as confined there.
#[cfg(target_os = "linux")]
fn no_new_privs(pid: u32) -> Option<bool> {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .map(|s| status_no_new_privs(&s))
}

#[cfg(not(target_os = "linux"))]
fn no_new_privs(_pid: u32) -> Option<bool> {
    Some(false)
}

/// `pid` and its ancestors with their start times, nearest first, as
/// `ancestors` walks them. None unless the walk still holds once done: each
/// process kept its start time and its parent. A process that exits mid-walk
/// can pass its pid to an unrelated one, which would splice that one's
/// ancestors into the chain.
#[cfg(target_os = "linux")]
fn steady_ancestry(pid: u32) -> Option<Vec<(u32, u64)>> {
    // Each process with its start time and parent, from one read of its stat.
    let seen = std::cell::RefCell::new(Vec::new());
    let n = crate::session::ancestors(pid, |p| {
        let (parent, start) = proc_stat(p)?;
        seen.borrow_mut().push((p, start, parent));
        Some(parent)
    })
    .count();
    let chain = seen.into_inner();
    let holds = chain.len() == n && chain.iter().all(|&(p, start, parent)| proc_stat(p) == Some((parent, start)));
    holds.then(|| chain.into_iter().map(|(p, start, _)| (p, start)).collect())
}

/// Only Linux has sandboxed peers.
#[cfg(not(target_os = "linux"))]
fn steady_ancestry(_pid: u32) -> Option<Vec<(u32, u64)>> {
    None
}

/// The sandboxed program at the start of `chain` (see steady_ancestry) is
/// part of: its topmost ancestor that runs with no_new_privs, as its pid and
/// start time, so a reused pid is another program.
fn sandbox_program(chain: &[(u32, u64)]) -> Option<(u32, u64)> {
    let mut it = chain.iter().copied();
    let first = it.next()?;
    Some(it.take_while(|&(p, _)| no_new_privs(p) == Some(true)).last().unwrap_or(first))
}

/// `pid`'s parent, and when it started in clock ticks since boot.
#[cfg(target_os = "linux")]
fn proc_stat(pid: u32) -> Option<(u32, u64)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields = crate::pty::stat_fields(&stat)?;
    // Fields 4 and 22 of /proc/<pid>/stat, counted from the state field after comm.
    Some((fields.get(1)?.parse().ok()?, fields.get(19)?.parse().ok()?))
}

/// When `pid` started, in clock ticks since boot.
#[cfg(target_os = "linux")]
fn start_time(pid: u32) -> Option<u64> {
    proc_stat(pid).map(|(_, start)| start)
}

/// The executable of the program that started at `start` as `pid`, while it
/// runs. Read before the start time is checked, so a pid that passed to
/// another process meanwhile names nothing.
#[cfg(target_os = "linux")]
fn exe_of(pid: u32, start: u64) -> Option<String> {
    let exe = proc_exe(pid as i32)?;
    (start_time(pid) == Some(start)).then(|| exe.to_string_lossy().into_owned())
}

#[cfg(not(target_os = "linux"))]
fn exe_of(_pid: u32, _start: u64) -> Option<String> {
    None
}

#[cfg(any(target_os = "linux", test))]
fn status_no_new_privs(status: &str) -> bool {
    status
        .lines()
        .find_map(|l| l.strip_prefix("NoNewPrivs:"))
        .is_some_and(|v| v.trim() == "1")
}

// ---- wire protocol --------------------------------------------------------

/// A client's first frame. Daemons and clients of any two versions must be
/// able to read each other's, so Hello and HelloReply only ever gain fields
/// the other side may ignore.
#[derive(Serialize, Deserialize)]
struct Hello {
    /// HELLO_FORMAT. Daemons from before DAEMON_VERSION refuse any but theirs.
    protocol: u32,
    build: String,
    #[serde(default)]
    version: Option<Version>,
    /// Asks the daemon to hand its terminals to the client's thel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    handoff: Option<handoff::Ask>,
}

impl Hello {
    fn new() -> Hello {
        Hello { protocol: HELLO_FORMAT, build: build_version(), version: Some(DAEMON_VERSION), handoff: None }
    }
}

#[derive(Serialize, Deserialize)]
struct HelloReply {
    protocol: u32,
    build: String,
    ok: bool,
    error: Option<String>,
    /// The daemon's version, None before DAEMON_VERSION existed.
    #[serde(default)]
    version: Option<Version>,
    /// To a handoff request: the client's program, which the user has to
    /// confirm since the daemon was not started from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    confirm: Option<PathBuf>,
}

impl HelloReply {
    fn new(error: Option<String>) -> HelloReply {
        HelloReply {
            protocol: HELLO_FORMAT,
            build: build_version(),
            ok: error.is_none(),
            error,
            version: Some(DAEMON_VERSION),
            confirm: None,
        }
    }
}

/// What a client attaching to a running tab gets of its past output.
#[derive(Clone, Copy, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Replay {
    /// The scrollback and screen, for a client that shows the tab.
    #[default]
    Screen,
    /// Only the title, for a client that just watches the tab's state.
    Title,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Command {
    Open {
        id: String,
        command: String,
        #[serde(default)]
        args: Vec<String>,
        cwd: Option<String>,
        env: Option<HashMap<String, String>>,
        cols: u16,
        rows: u16,
        #[serde(default)]
        replay: Replay,
        /// Lines of scrollback the client keeps; the tab keeps as many for a
        /// reattach, plus a screen. None leaves the tab's count as it is.
        #[serde(default)]
        scrollback: Option<usize>,
    },
    Resize {
        id: String,
        cols: u16,
        rows: u16,
    },
    Detach {
        id: String,
    },
    Kill {
        id: String,
    },
    /// Post a notification for a tab, addressed by id. Lets `thel notify` deliver
    /// out-of-band (a program's hook may have no controlling tty to write the OSC
    /// to); the daemon forwards it to the tab's GUI as a TabNotify event.
    Notify {
        id: String,
        message: String,
        /// "finished" or "asking" when an agent's hook reports its turn, as
        /// agents::Agent::attention does. Empty for `thel notify`.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        turn: String,
    },
    /// Busy state of every tab the daemon owns (foreground pgrp != shell). The
    /// reply is a StatusReply; used for the GUI's working-dot poll.
    Status,
    /// CPU time, memory and listening ports of every tab the daemon owns. The
    /// reply is a UsageReply; asked for on demand by the GUI's usage panel, so
    /// nothing samples CPU or memory in the background.
    Usage,
    /// Where one tab's shell currently is, for opening a new terminal there.
    /// The reply is a CwdReply.
    Cwd {
        id: String,
    },
    /// SIGTERM to `pid` if it listens on a port in the tab's process tree, as
    /// a fresh sample shows. The reply is a StopReply.
    StopListener {
        id: String,
        pid: u32,
    },
    /// A `thel session` request from a program in one of the tabs. The reply
    /// is a session::Reply.
    Session {
        req: Request,
    },
    /// A GUI asks for the terminals started for `thel session`: each one comes
    /// as an Adopt event, now for those waiting and later for new ones. It
    /// also says where session notes live, for `thel session note`.
    Watch {
        notes_dir: PathBuf,
    },
    /// A GUI window's sessions, for `thel session` to find and list them.
    Directory {
        window: String,
        sessions: Vec<DirSession>,
    },
    /// The user's answer to an Approval. `remember` allows every later
    /// request from the same sandboxed program, until its terminal ends.
    Answer {
        req: u64,
        allow: bool,
        remember: bool,
    },
    /// Whether the user lets programs in the tabs use `thel session`, as the
    /// GUI's setting says. Off until a GUI says otherwise.
    SessionCli {
        enabled: bool,
    },
    /// The client's user is back at tab `id`: the tab takes the client's size,
    /// as when it types there.
    Use {
        id: String,
    },
    /// `thel attach`: subscribe to a running tab at the client's size. Unlike
    /// Open, an unknown id is an Error, never a new tab.
    Attach {
        id: String,
        cols: u16,
        rows: u16,
    },
    /// Every running tab, with its session name when a window reported one.
    /// The reply is a TerminalsReply.
    Terminals,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum Event {
    TabExited { id: String, code: Option<i32> },
    // A tab's foreground state changed (or a heartbeat while busy). The GUI uses
    // this to drive the working animation and the "command finished" heuristic.
    TabBusy { id: String, busy: bool },
    // An out-of-band notification for a tab (from `thel notify`), delivered to the
    // GUI regardless of the caller's tty.
    TabNotify {
        id: String,
        message: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        turn: String,
    },
    // The TCP listeners in a tab's process tree changed. Also sent on attach
    // when the tab has any.
    TabPorts { id: String, ports: Vec<crate::pty::ListenPort> },
    // The tab became idle (nothing but its shell for IDLE_AFTER) or stopped
    // being idle. Also sent on attach when the tab is idle.
    TabIdle { id: String, idle: bool },
    // Whether the tab has this client's size, or another client's. Sent to
    // each client that told a size, when that changes.
    TabFit { id: String, fits: bool },
    Error { id: String, message: String },
    // A terminal started for `thel session`, for a GUI window to show.
    Adopt { adopt: Adopt },
    // An adopted terminal no longer waits for a window: one opened it, or it
    // was closed. Windows that held it back for a session on its way drop it.
    Claimed { terminal: String },
    // A request for the user to allow or deny.
    Approve { approval: Approval },
    // An Approval was answered or timed out; windows still showing it close it.
    Resolved { req: u64 },
    // `thel session note` changed a session's notes to `text` by `edit`.
    Note(NoteChange),
    // `thel session close` or `close-session`, for the window showing it to close.
    Close(Closing),
}

/// Reply to Command::Status: tab id -> a foreground command is running.
#[derive(Serialize, Deserialize)]
struct StatusReply {
    busy: HashMap<String, bool>,
}

/// Reply to Command::Usage: tab id -> its process tree's CPU time and memory,
/// and the listening ports of the tabs that have any. A daemon from before
/// ports were added sends none.
#[derive(Serialize, Deserialize)]
struct UsageReply {
    usage: HashMap<String, crate::pty::Usage>,
    #[serde(default)]
    ports: HashMap<String, Vec<crate::pty::ListenPort>>,
}

/// Reply to Command::Cwd: the tab's working directory, absent if it has gone.
#[derive(Serialize, Deserialize)]
struct CwdReply {
    cwd: Option<String>,
}

/// Reply to Command::Terminals.
#[derive(Serialize, Deserialize)]
struct TerminalsReply {
    terminals: Vec<TerminalInfo>,
    #[serde(default)]
    error: Option<String>,
}

/// A running tab, as `thel attach` lists it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TerminalInfo {
    /// The id `thel attach` and `thel session` name it by.
    pub id: String,
    /// The name of the session a window shows it in, if any window does.
    pub session: Option<String>,
    /// The title the program set (OSC 0 or 2).
    pub title: String,
    /// A command runs in it, not just its shell.
    pub busy: bool,
}

/// Reply to Command::StopListener: why the process was not signalled, if not.
#[derive(Serialize, Deserialize)]
struct StopReply {
    error: Option<String>,
}

fn frame_bytes(ty: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(5 + payload.len());
    f.push(ty);
    f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    f.extend_from_slice(payload);
    f
}

fn write_frame<W: Write>(w: &mut W, ty: u8, payload: &[u8]) -> io::Result<()> {
    w.write_all(&frame_bytes(ty, payload))?;
    w.flush()
}

fn read_frame<R: Read>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    read_frame_max(r, MAX_FRAME)
}

/// read_frame for frames of at most `max` bytes, checked before allocating.
fn read_frame_max<R: Read>(r: &mut R, max: usize) -> io::Result<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head)?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame of {len} bytes is over the limit of {max}"),
        ));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok((head[0], payload))
}

fn control_json<T: Serialize>(msg: &T) -> Vec<u8> {
    frame_bytes(CONTROL, &serde_json::to_vec(msg).unwrap_or_default())
}

fn parse_json<T: DeserializeOwned>(payload: &[u8]) -> Option<T> {
    serde_json::from_slice(payload).ok()
}

/// `[u16 id_len][id][data]`: the OUTPUT/INPUT payload layout.
fn id_payload(id: &str, data: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(2 + id.len() + data.len());
    p.extend_from_slice(&(id.len() as u16).to_le_bytes());
    p.extend_from_slice(id.as_bytes());
    p.extend_from_slice(data);
    p
}

fn parse_id_payload(p: &[u8]) -> Option<(String, &[u8])> {
    if p.len() < 2 {
        return None;
    }
    let n = u16::from_le_bytes([p[0], p[1]]) as usize;
    if p.len() < 2 + n {
        return None;
    }
    Some((String::from_utf8_lossy(&p[2..2 + n]).into_owned(), &p[2 + n..]))
}

// Bounded outbound queue per client, in frames. A steady PTY chunk is <= 8 KiB,
// so this bounds a wedged client to a few MB before we give up on it; the
// reattach snapshot is one larger frame that still fits.
const CLIENT_QUEUE_CAP: usize = 512;

// What a tab may have waiting to be typed into it, in bytes. A program that
// stops reading would otherwise let send-keys grow the daemon without end.
const MAX_QUEUED_KEYS: usize = 1024 * 1024;

// How long the client that answered a terminal query keeps the say over
// replies. Two terminals answer the same query within milliseconds; a
// terminal that stopped showing the tab is silent for longer.
const ANSWER_WINDOW: Duration = Duration::from_secs(2);

/// A connected GUI client. Output is pushed to a bounded queue drained by a
/// dedicated writer thread, so a slow client can't stall the PTY reader
/// (head-of-line blocking): the reader enqueues and moves on. If the client
/// falls far enough behind that the queue fills, we drop the connection so it
/// reconnects and gets a fresh snapshot, rather than a corrupted, gap-filled
/// stream (dropping frames mid-stream would desync its terminal).
struct Client {
    tx: SyncSender<Arc<Vec<u8>>>,
    // A handle on the connection, to force-close it on overflow so the client's
    // read loop ends and it reconnects.
    conn: UnixStream,
    dropped: AtomicBool,
}

impl Client {
    /// Set up the outbound queue and spawn the writer thread that drains it to
    /// the socket. The writer owns the only write handle; the caller keeps its
    /// own handle for reading. None if the socket can't be cloned.
    fn spawn(conn: &UnixStream) -> Option<Arc<Client>> {
        let mut wconn = conn.try_clone().ok()?;
        let sconn = conn.try_clone().ok()?;
        let (tx, rx) = sync_channel::<Arc<Vec<u8>>>(CLIENT_QUEUE_CAP);
        std::thread::spawn(move || {
            for frame in rx {
                if wconn.write_all(&frame[..]).is_err() || wconn.flush().is_err() {
                    break; // client gone; its read loop cleans up subscriptions
                }
            }
        });
        Some(Arc::new(Client {
            tx,
            conn: sconn,
            dropped: AtomicBool::new(false),
        }))
    }

    /// Queue a frame for delivery. Never blocks the caller (the PTY reader): a
    /// full queue means the client has fallen too far behind, so drop it.
    fn enqueue(&self, frame: Arc<Vec<u8>>) {
        if self.dropped.load(Ordering::Relaxed) {
            return;
        }
        match self.tx.try_send(frame) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => self.drop_conn(),
            // Writer thread already exited (write error); cleanup is underway.
            Err(TrySendError::Disconnected(_)) => {}
        }
    }

    fn drop_conn(&self) {
        if self.dropped.swap(true, Ordering::Relaxed) {
            return;
        }
        eprintln!("[thel-daemon] dropping a client that fell behind");
        let _ = self.conn.shutdown(Shutdown::Both);
    }
}

// ---- daemon state ---------------------------------------------------------

#[derive(Clone)]
struct Subscriber {
    client: Arc<Client>,
    count: usize,
    /// The client's terminal size as (cols, rows), once it told one. The tab
    /// takes the size of the subscriber used last (see fit).
    size: Option<(u16, u16)>,
    /// Whether the client was last told the tab has its size (see fit).
    fits: Option<bool>,
}

struct TabShared {
    parser: Parser,
    // Raw output captured while on the normal screen, replayed on reattach so the
    // client has scrollback. Alt-screen output is excluded (it has no scrollback
    // and the VTE snapshot covers it).
    scrollback: Scrollback,
    // The program drew an image on the alternate screen it is on, which the
    // VTE snapshot can't bring back (see redraw_images).
    alt_image: bool,
    subscribers: Vec<Subscriber>,
    // Busy state as last sampled by busy_monitor, for a client that attaches.
    busy: bool,
    // Listeners as last pushed by ports_monitor, for a client that attaches.
    ports: Vec<crate::pty::ListenPort>,
    // Idle state as last pushed by idle_monitor, for a client that attaches.
    idle: bool,
    // Set with the exit code once the tab has ended, so a client that attaches
    // after that gets the exit rather than waiting for one.
    ended: Option<Option<i32>>,
    // When the program last printed, for `thel session wait`.
    last_output: Instant,
    // The client whose replies to terminal queries reach the program, by its
    // address, and when it last replied (see Daemon::may_answer).
    answerer: Option<(usize, Instant)>,
    // The client that last showed or typed into the tab, by its address. The
    // tab takes its size (see fit).
    latest: Option<usize>,
    // The start of an escape sequence or character the program has not
    // finished printing, which a parser that takes over needs.
    tail: Vec<u8>,
}

/// A tab's screen parser.
type Parser = vt100::Parser<Tracked>;

fn nz(n: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(n).unwrap_or(std::num::NonZeroU16::MIN)
}

fn new_parser(rows: u16, cols: u16, scrollback: usize) -> Parser {
    vt100::Parser::new_with_callbacks(nz(rows), nz(cols), scrollback, Tracked::default())
}

/// What a tab's parser keeps besides the screen: the title, and modes vt100
/// ignores but a client needs restored. They are terminal-wide, as in xterm.
// ponytail: a reset (RIS or DECSTR) leaves these as they were.
#[derive(Default)]
struct Tracked {
    title: String,
    no_wrap: bool,
    insert: bool,
    focus_reports: bool,
}

impl vt100::Callbacks for Tracked {
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = String::from_utf8_lossy(title).into_owned();
    }

    fn unhandled_csi(&mut self, _: &mut vt100::Screen, i1: Option<u8>, _: Option<u8>, params: &[&[u16]], c: char) {
        let on = match c {
            'h' => true,
            'l' => false,
            _ => return,
        };
        for p in params.iter().filter_map(|p| p.first()) {
            match (i1, p) {
                (Some(b'?'), 7) => self.no_wrap = !on,
                (Some(b'?'), 1004) => self.focus_reports = on,
                (None, 4) => self.insert = on,
                _ => {}
            }
        }
    }
}

impl Tracked {
    /// Escape codes that set a terminal's tracked modes to these.
    fn modes_formatted(&self) -> String {
        let hl = |on| if on { 'h' } else { 'l' };
        format!("\x1b[?7{}\x1b[?1004{}\x1b[4{}", hl(!self.no_wrap), hl(self.focus_reports), hl(self.insert))
    }

    fn title_formatted(&self) -> Vec<u8> {
        if self.title.is_empty() {
            return Vec::new();
        }
        format!("\x1b]2;{}\x07", self.title).into_bytes()
    }
}

/// The text on `parser`'s screen without trailing blanks, or its last `lines`
/// lines, reaching back at most one screen into the scrollback.
fn screen_text(parser: &mut Parser, lines: Option<usize>) -> String {
    let (rows, cols) = parser.screen().size();
    let (rows, cols) = (rows.get(), cols.get());
    let was = parser.screen().scrollback();
    let mut out: Vec<String> = Vec::new();
    // Blank rows below the cursor don't count, so with `lines` take up to a
    // whole screen back and cut after trimming.
    let back = lines.map_or(0, |n| n.min(rows as usize));
    if back > 0 {
        parser.screen_mut().set_scrollback(back);
        let got = parser.screen().scrollback();
        out.extend(parser.screen().rows(0, cols).take(got));
        parser.screen_mut().set_scrollback(0);
    }
    out.extend(parser.screen().rows(0, cols));
    parser.screen_mut().set_scrollback(was);
    let end = out.iter().rposition(|l| !l.trim_end().is_empty()).map_or(0, |i| i + 1);
    let start = lines.map_or(0, |n| end.saturating_sub(n));
    out[start..end].iter().map(|l| format!("{}\n", l.trim_end())).collect()
}

/// Whether `replay` alone leaves a new terminal showing `screen`.
fn draws_screen(replay: &[u8], screen: &vt100::Screen) -> bool {
    let (rows, cols) = screen.size();
    let mut fresh = new_parser(rows.get(), cols.get(), 0);
    fresh.process(replay);
    fresh.screen().contents_formatted() == screen.contents_formatted()
}

/// What to send a (re)attaching client of `rows` x `cols`: the raw
/// scrollback, which is the normal screen, plus the authoritative VTE snapshot
/// when the tab is on the alternate screen (where raw replay would be the thing
/// that breaks).
///
/// A cut scrollback can start inside a program's redraw, which only rewrites
/// the cells that changed, so its raw bytes can leave most of the screen blank.
/// The VTE screen then follows too. It drops attributes vt100 does not keep,
/// like links and strikethrough, so an uncut scrollback is left as it is, and a client
/// of another size gets none: the program redraws on the resize that follows.
/// The repaint clears the screen in place, which keeps the scrollback but
/// loses the images on screen, so with images it is left out when the raw
/// bytes draw the same screen without it.
fn snapshot(sh: &TabShared, rows: u16, cols: u16) -> Vec<u8> {
    let screen = sh.parser.screen();
    let cut = sh.scrollback.cut;
    let mut out = strip_queries(&sh.scrollback.kept());
    if screen.alternate_screen() {
        // The scrollback still has to go first, and the switch has to be
        // explicit: contents_formatted() is only grid contents, no mode change.
        // Without the 1049h the client paints the alt screen into its normal
        // buffer and keeps it there when the program exits and restores that
        // buffer, leaving a dead pager's text under the shell prompt.
        out.extend_from_slice(b"\x1b[?1049h");
        out.extend_from_slice(screen.contents_formatted().as_bytes());
    } else if cut
        && screen.size() == (nz(rows), nz(cols))
        && !(!sh.scrollback.images.is_empty() && draws_screen(&out, screen))
    {
        out.extend_from_slice(screen.contents_formatted().as_bytes());
    }
    if cut || screen.alternate_screen() {
        out.extend_from_slice(screen.input_mode_formatted().as_bytes());
        out.extend_from_slice(sh.parser.callbacks().modes_formatted().as_bytes());
        // The client gets the rest of it live.
        out.extend_from_slice(&sh.tail);
    }
    out
}

/// Whether `data` is a terminal telling the program it gained or lost focus
/// (ESC [ I, ESC [ O), which a window sends when the user leaves it too.
fn is_focus_report(data: &[u8]) -> bool {
    matches!(data, b"\x1b[I" | b"\x1b[O")
}

/// Whether `data`, from a client, is the user's typing: neither a terminal's
/// reply to a program's query nor a focus change, which come with no key.
#[cfg(any(test, feature = "browser-access"))]
pub(crate) fn is_typing(data: &[u8]) -> bool {
    !is_reply(data) && !is_focus_report(data)
}

/// Whether `data` is only a terminal's replies to a program's queries: status
/// and cursor reports (CSI ... n/R), device attributes (CSI ? or > ... c),
/// mode reports (CSI ... $y), keyboard flags (CSI ? ... u), window reports
/// (CSI ... t), graphics reports (CSI ? ... S), and any OSC or DCS string. Keys never send OSC or DCS. The
/// one clash is a modified F3, which some terminals send as CSI 1;5R. A
/// reply split across frames, or sent with keys, doesn't count, so clients
/// send each reply in a frame of its own.
pub(crate) fn is_reply(data: &[u8]) -> bool {
    let mut i = 0;
    while i < data.len() {
        if data[i] != 0x1b || i + 1 >= data.len() {
            return false;
        }
        match data[i + 1] {
            b'[' => {
                let body = i + 2;
                let Some(n) = data[body..].iter().position(|b| (0x40..=0x7e).contains(b)) else { return false };
                let (params, last) = (&data[body..body + n], data[body + n]);
                let reply = match last {
                    b'n' | b'R' | b't' => true,
                    b'c' => matches!(params.first(), Some(b'?' | b'>')),
                    b'y' => params.last() == Some(&b'$'),
                    b'u' | b'S' => params.first() == Some(&b'?'),
                    _ => false,
                };
                if !reply {
                    return false;
                }
                i = body + n + 1;
            }
            b']' | b'P' => {
                let rest = &data[i + 2..];
                let end = (0..rest.len()).find_map(|k| match rest[k] {
                    0x07 => Some(k + 1),
                    0x1b if rest.get(k + 1) == Some(&b'\\') => Some(k + 2),
                    _ => None,
                });
                let Some(end) = end else { return false };
                i += 2 + end;
            }
            _ => return false,
        }
    }
    !data.is_empty()
}

/// Remove terminal *query* sequences (DSR/CPR `ESC[…n`, DA `ESC[…c`, DECRQM
/// `ESC[…$p`, size `ESC[14t`, `16t` and `18t`, graphics `ESC[?…S`, OSC color/etc
/// queries containing `?`) from replayed scrollback. They produce no
/// visible output; their only effect is to make the reattaching xterm answer and
/// send the reply as INPUT to the live shell, which lands as gibberish on the
/// prompt (`11;rgb:…`, a stray CPR `R`). Their answers only mattered when the
/// program first asked, so dropping them on replay is always safe.
fn strip_queries(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == 0x1b && i + 1 < input.len() {
            match input[i + 1] {
                b'[' => {
                    // CSI: params/intermediates then a final byte 0x40..=0x7e.
                    let mut j = i + 2;
                    while j < input.len() && !(0x40..=0x7e).contains(&input[j]) {
                        j += 1;
                    }
                    if j < input.len() {
                        // `$p` is DECRQM (mode query, e.g. the ?2026 sync-output
                        // probe); xterm answers it with `…$y` on replay. j >= i+2,
                        // so j-1 is at worst the `[`.
                        let drop = input[j] == b'n'
                            || input[j] == b'c'
                            || (input[j] == b'p' && input[j - 1] == b'$')
                            || (input[j] == b'S' && input[i + 2] == b'?')
                            || (input[j] == b't'
                                && matches!(input[i + 2..j].split(|b| *b == b';').next(), Some(b"14" | b"16" | b"18")));
                        if !drop {
                            out.extend_from_slice(&input[i..=j]);
                        }
                        i = j + 1;
                        continue;
                    } else {
                        // Incomplete CSI sequence at end of chunk: preserve intact.
                        out.extend_from_slice(&input[i..]);
                        break;
                    }
                }
                b']' => {
                    // OSC: body up to BEL or ST (ESC \). Drop color/status
                    // QUERIES, whose parameter is a bare `?` so the body ends in
                    // ";?" (e.g. OSC 11;? for background), and clipboard writes
                    // (OSC 52), which would otherwise re-set the user's
                    // clipboard from stale history every time a tab reattaches.
                    // Keep every other OSC, including hyperlinks (OSC 8, URL may
                    // contain `?`) and titles, whose payload can legitimately
                    // contain `?`.
                    let mut j = i + 2;
                    let mut term_len = 0usize;
                    while j < input.len() {
                        if input[j] == 0x07 {
                            term_len = 1;
                            j += 1;
                            break;
                        }
                        if input[j] == 0x1b && j + 1 < input.len() && input[j + 1] == b'\\' {
                            term_len = 2;
                            j += 2;
                            break;
                        }
                        j += 1;
                    }
                    if term_len == 0 {
                        // Incomplete OSC sequence at end of chunk: preserve intact.
                        out.extend_from_slice(&input[i..]);
                        break;
                    }
                    let body_end = j.saturating_sub(term_len);
                    let body = &input[i + 2..body_end];
                    let drop = body.ends_with(b";?") || body.starts_with(b"52;");
                    if !drop {
                        out.extend_from_slice(&input[i..j]);
                    }
                    i = j;
                    continue;
                }
                _ => {}
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

/// What waits to be typed into a tab, shared with the tab's own typing thread,
/// so a program that reads nothing blocks only that thread.
#[derive(Default)]
struct Keys {
    waiting: Mutex<VecDeque<u8>>,
    changed: Condvar,
    closed: AtomicBool,
}

/// The daemon's end of a tab's terminal.
struct Pty(std::fs::File);

impl Pty {
    fn of(master: &(dyn MasterPty + Send)) -> io::Result<Pty> {
        let fd = master.as_raw_fd().ok_or(io::ErrorKind::Unsupported)?;
        // SAFETY: `master` keeps fd open during the call.
        Ok(Pty(unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?.into()))
    }

    fn resize(&self, cols: u16, rows: u16) {
        let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
        // SAFETY: TIOCSWINSZ only reads `ws`. It fails only on a terminal that
        // is gone, which needs no size.
        unsafe { libc::ioctl(self.0.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) };
    }

    /// The process group in the terminal's foreground.
    fn foreground(&self) -> Option<libc::pid_t> {
        // SAFETY: tcgetpgrp only reads the terminal's state.
        Some(unsafe { libc::tcgetpgrp(self.0.as_raw_fd()) }).filter(|&p| p > 0)
    }

    /// Has the program in the foreground draw its screen again.
    fn redraw(&self) {
        // kill(-1) would signal every process of the user.
        if let Some(group) = self.foreground().filter(|&g| g > 1) {
            // SAFETY: only sends a signal, to that process group.
            unsafe { libc::kill(-group, libc::SIGWINCH) };
        }
    }
}

struct Tab {
    pty: Pty,
    keys: Arc<Keys>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    shared: Arc<Mutex<TabShared>>,
}

impl Drop for Tab {
    fn drop(&mut self) {
        self.keys.closed.store(true, Ordering::SeqCst);
        // Under the lock, so the typing thread can't miss it between its look
        // and its wait.
        let _waiting = self.keys.waiting.lock();
        self.keys.changed.notify_all();
    }
}

struct Daemon {
    /// Held for reading by whoever moves a tab's bytes or starts a program,
    /// and for writing by a handoff, which must see neither halfway. Taken
    /// before `tabs`, never while holding it.
    gate: RwLock<()>,
    /// This daemon's own program and socket, once it listens.
    own: OnceLock<handoff::Own>,
    tabs: Mutex<HashMap<String, Tab>>,
    clients: AtomicUsize,
    generation: AtomicU64,
    /// GUI clients that sent Watch.
    watchers: Mutex<Vec<Arc<Client>>>,
    /// Terminals started for `thel session` that no GUI has opened yet,
    /// running or ended, with the exit of those that ended. Every GUI that
    /// watches is told about each. A GUI opening one that ended gets its
    /// exit, not a second run of its command.
    adopts: Mutex<Vec<(Adopt, Option<Option<i32>>)>>,
    /// The sessions each GUI window last reported. Kept after the GUI leaves,
    /// so a request still finds its session while no window is open.
    directory: Mutex<Directory>,
    /// Requests waiting for the user's answer, and where to send it.
    approvals: Mutex<Vec<(Approval, AnswerTx)>>,
    next_approval: AtomicU64,
    /// Terminals whose programs the user said no to, with when they may ask
    /// again and how long the last pause was.
    denied: Mutex<HashMap<String, (std::time::Instant, Duration)>>,
    /// The sandboxed program in each terminal the user allowed everything
    /// from (see sandbox_program), until the terminal ends.
    trusted: Mutex<HashMap<String, (u32, u64)>>,
    /// Connections from sandboxed programs (see MAX_SANDBOXED_CLIENTS).
    sandboxed_clients: AtomicUsize,
    /// The terminal of the sandboxed caller that started each terminal, so
    /// its list shows what it started, until the caller's terminal ends.
    started: Mutex<HashMap<String, String>>,
    /// How long a sandboxed caller's request waits for the user's answer.
    approval_timeout: Duration,
    /// Where session notes live, as the last watching GUI said.
    notes_dir: Mutex<Option<PathBuf>>,
    /// Whether `thel session` may be used at all (see Command::SessionCli).
    session_cli: AtomicBool,
}

pub fn run() {
    let takeover = match handoff::mode() {
        handoff::Mode::Check(fd) => return handoff::print_check(fd),
        handoff::Mode::TakeOver(fd) => match handoff::load(fd) {
            Ok(saved) => Some(saved),
            Err(e) => {
                eprintln!("[thel-daemon] cannot take over: {e}");
                return;
            }
        },
        handoff::Mode::Start => None,
    };
    // Detach: own session (no controlling tty) + ignore SIGHUP. Safe: startup,
    // main thread, not a group leader, so setsid succeeds.
    unsafe {
        libc::setsid();
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
    if let Some(lim) = takeover.as_ref().and_then(|(saved, _)| saved.fd_limit) {
        let _ = STARTING_FD_LIMIT.set(libc::rlimit { rlim_cur: lim.0, rlim_max: lim.1 });
    }
    raise_fd_limit();

    let dir = runtime_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    if !dir_is_safe(&dir) {
        eprintln!(
            "[thel-daemon] {} has unsafe owner/perms; refusing to start",
            dir.display()
        );
        return;
    }

    let sock = socket_path();
    let listener = match takeover.as_ref().map(|(saved, _)| saved.listener()).or_else(|| bind_socket(&sock)) {
        Some(l) => l,
        None => return,
    };
    let _ = std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600));
    if std::fs::write(pid_path(), std::process::id().to_string()).is_ok() {
        let _ = std::fs::set_permissions(&pid_path(), std::fs::Permissions::from_mode(0o600));
    }
    eprintln!(
        "[thel-daemon] listening on {} (build {})",
        sock.display(),
        build_version()
    );

    let daemon = Daemon::new();
    let _ = daemon.own.set(handoff::Own::new(&listener));
    if let Some((saved, bytes)) = takeover {
        daemon.restore(saved, bytes);
    }
    daemon.maybe_schedule_exit();
    if daemon_confined() {
        eprintln!(
            "[thel-daemon] running with no_new_privs, as a sandboxed program would: \
             no caller can be told apart as sandboxed, so none is asked about"
        );
    }

    std::thread::spawn({
        let daemon = daemon.clone();
        move || busy_monitor(daemon)
    });
    std::thread::spawn({
        let daemon = daemon.clone();
        move || ports_monitor(daemon)
    });
    std::thread::spawn({
        let daemon = daemon.clone();
        move || idle_monitor(daemon)
    });

    for stream in listener.incoming().flatten() {
        if daemon.clients.load(Ordering::SeqCst) >= MAX_CLIENTS {
            eprintln!("[thel-daemon] refused a connection: {MAX_CLIENTS} already open");
            continue;
        }
        let daemon = daemon.clone();
        if let Err(e) = std::thread::Builder::new().spawn(move || handle_client(stream, daemon)) {
            eprintln!("[thel-daemon] refused a connection: {e}");
        }
    }
}

/// Push each tab's foreground busy state to its subscribers. Emits every tick
/// while busy (a heartbeat, so the GUI's "busy age" stays fresh for a long quiet
/// command) and once when it drops to idle; a steadily-idle tab sends nothing.
fn busy_monitor(daemon: Arc<Daemon>) {
    loop {
        std::thread::sleep(BUSY_POLL);
        // Snapshot (id, busy, subscribers) under the tabs lock, then send after
        // releasing it so a slow/dead peer can't stall the sampling. Also catch
        // a shell that exited while a grandchild kept the pts open, so tab_reader
        // never saw EOF (e.g. Ctrl+D with a `sleep 300 &` still running).
        let mut exited: Vec<(String, Option<i32>)> = Vec::new();
        let snap: Vec<(String, bool, bool, Vec<Arc<Client>>)> = {
            let tabs = daemon.tabs.lock();
            tabs.iter()
                .map(|(id, t)| {
                    if let Ok(Some(status)) = t.child.lock().try_wait() {
                        exited.push((id.clone(), Some(status.exit_code() as i32)));
                    }
                    let busy = tab_busy(t);
                    // Stored and the subscribers read under one lock, so a
                    // client attaching meanwhile either gets this state from
                    // reattach or is among those sent the next change.
                    let mut sh = t.shared.lock();
                    let was = std::mem::replace(&mut sh.busy, busy);
                    let subs = sh.subscribers.iter().map(|s| s.client.clone()).collect();
                    (id.clone(), busy, was, subs)
                })
                .collect()
        };
        // finish_tab kills the process group, which closes the pts and lets the
        // stuck tab_reader unwind. Done after releasing the tabs lock.
        for (id, code) in exited {
            finish_tab(&daemon, &id, code);
        }
        for (id, busy, was, subs) in snap {
            if busy || was {
                let ev = Arc::new(control_json(&Event::TabBusy { id, busy }));
                for c in &subs {
                    c.enqueue(ev.clone());
                }
            }
        }
    }
}

/// Keep each tab's listening ports, and push them to its subscribers when they
/// change. Tabs no window shows are looked at too, for the usage panel's other
/// profiles, but only while some window is attached. A look skips the process
/// walk while the set of listening sockets and of tabs is unchanged, up to
/// PORTS_RESCAN looks in a row.
fn ports_monitor(daemon: Arc<Daemon>) {
    let (mut last_sockets, mut last_roots) = (None, Vec::new());
    let mut skipped = 0;
    loop {
        std::thread::sleep(PORTS_POLL);
        let tabs = tab_roots(&daemon, false);
        if !tabs.iter().any(|(_, _, sh)| !sh.lock().subscribers.is_empty()) {
            last_roots.clear();
            continue;
        }
        let mut roots: Vec<(String, u32)> = tabs.iter().map(|(id, pid, _)| (id.clone(), *pid)).collect();
        roots.sort_unstable();
        let sockets = crate::pty::listen_fingerprint();
        if sockets.is_some() && sockets == last_sockets && roots == last_roots && skipped < PORTS_RESCAN {
            skipped += 1;
            continue;
        }
        skipped = 0;
        let mut ports = crate::pty::process_tree_ports(&roots);
        (last_sockets, last_roots) = (sockets, roots);
        for (id, _, shared) in tabs {
            let now = ports.remove(&id).unwrap_or_default();
            push_on_change(&shared, |sh| {
                (sh.ports != now).then(|| {
                    sh.ports = now.clone();
                    Event::TabPorts { id, ports: now }
                })
            });
        }
    }
}

/// Blocks until the tab behind `shared` has printed nothing for `idle`, or
/// has ended, and says which: `idle`, or `exited` and its code. Fails after
/// `timeout`, or once `hung_up` says the caller left.
fn wait_quiet(
    shared: &Mutex<TabShared>,
    idle: Duration,
    timeout: Duration,
    hung_up: impl Fn() -> bool,
) -> Result<String, String> {
    let deadline = Instant::now().checked_add(timeout).ok_or("the timeout is too long")?;
    loop {
        {
            let sh = shared.lock();
            match sh.ended {
                Some(Some(code)) => return Ok(format!("exited {code}\n")),
                Some(None) => return Ok("exited\n".into()),
                None if sh.last_output.elapsed() >= idle => return Ok("idle\n".into()),
                None => {}
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("the terminal was still busy after {}s", timeout.as_secs()));
        }
        if hung_up() {
            return Err("the caller left".into());
        }
        std::thread::sleep(EXIT_POLL);
    }
}

/// Push each tab's idle state to its subscribers when it changes. A tab is
/// idle once it has run nothing but its shell for IDLE_AFTER.
fn idle_monitor(daemon: Arc<Daemon>) {
    let mut since: HashMap<String, Instant> = HashMap::new();
    loop {
        std::thread::sleep(IDLE_POLL);
        let tabs = tab_roots(&daemon, false);
        let roots: Vec<(String, u32)> = tabs.iter().map(|(id, pid, _)| (id.clone(), *pid)).collect();
        let shell_only = crate::pty::process_tree_shell_only(&roots);
        let now = Instant::now();
        // Also drops tabs that went away, so `since` can't grow unbounded.
        since.retain(|id, _| shell_only.get(id) == Some(&true));
        for (id, _, shared) in tabs {
            if shell_only.get(&id) == Some(&true) {
                since.entry(id.clone()).or_insert(now);
            }
            let idle = since.get(&id).is_some_and(|&at| now - at >= IDLE_AFTER);
            push_on_change(&shared, |sh| {
                (sh.idle != idle).then(|| {
                    sh.idle = idle;
                    Event::TabIdle { id, idle }
                })
            });
        }
    }
}

/// Each tab's id, child pid and shared state, only the tabs with a subscriber
/// when `attached_only`. Tabs whose child has no pid are left out.
fn tab_roots(daemon: &Daemon, attached_only: bool) -> Vec<(String, u32, Arc<Mutex<TabShared>>)> {
    let tabs = daemon.tabs.lock();
    tabs.iter()
        .filter(|(_, t)| !attached_only || !t.shared.lock().subscribers.is_empty())
        .filter_map(|(id, t)| Some((id.clone(), t.child.lock().process_id()?, t.shared.clone())))
        .collect()
}

/// Run `update` under the tab's lock and send the event it returns, if any, to
/// the tab's subscribers after the lock is released.
fn push_on_change(shared: &Mutex<TabShared>, update: impl FnOnce(&mut TabShared) -> Option<Event>) {
    let (ev, subs): (Event, Vec<Arc<Client>>) = {
        let mut sh = shared.lock();
        let Some(ev) = update(&mut sh) else { return };
        (ev, sh.subscribers.iter().map(|s| s.client.clone()).collect())
    };
    let ev = Arc::new(control_json(&ev));
    for c in &subs {
        c.enqueue(ev.clone());
    }
}

fn bind_socket(sock: &Path) -> Option<UnixListener> {
    match UnixListener::bind(sock) {
        Ok(l) => Some(l),
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            if UnixStream::connect(sock).is_ok() {
                None
            } else {
                let _ = std::fs::remove_file(sock);
                UnixListener::bind(sock).ok()
            }
        }
        Err(_) => None,
    }
}

fn handle_client(stream: UnixStream, daemon: Arc<Daemon>) {
    // Counted before the handshake, so a connection cancels any pending
    // idle-exit grace right away. Otherwise the 45s grace could fire
    // mid-handshake and drop the client.
    let _counted = Counted::new(daemon.clone());
    serve_client(stream, &daemon);
}

/// A connected client in the daemon's count, until dropped: when serving it
/// ends, however it ends, a panic included.
struct Counted(Arc<Daemon>);

impl Counted {
    fn new(daemon: Arc<Daemon>) -> Self {
        daemon.generation.fetch_add(1, Ordering::SeqCst);
        let n = daemon.clients.fetch_add(1, Ordering::SeqCst) + 1;
        eprintln!("[thel-daemon] client connected ({n} now)");
        Counted(daemon)
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        let left = self.0.clients.fetch_sub(1, Ordering::SeqCst) - 1;
        eprintln!("[thel-daemon] client disconnected ({left} left)");
        self.0.maybe_schedule_exit();
    }
}

/// Checks the peer, then serves it (see serve_peer). May return on any
/// failure; handle_client owns the client count, so the balance holds no
/// matter where this returns.
fn serve_client(stream: UnixStream, daemon: &Arc<Daemon>) {
    // Reject a peer that isn't this user before honoring anything (free hardening
    // some terminals omit).
    if !peer_uid_ok(stream.as_raw_fd()) {
        eprintln!("[thel-daemon] rejected connection: peer uid mismatch");
        return;
    }
    let peer = Peer::of(stream.as_raw_fd(), daemon);
    if !peer.sandboxed {
        return serve_peer(stream, daemon, &peer);
    }
    eprintln!(
        "[thel-daemon] pid {} is sandboxed: it may notify, read state, and ask through `thel session`",
        peer.pid.unwrap_or(0)
    );
    let open = daemon.sandboxed_clients.fetch_add(1, Ordering::SeqCst);
    let _slot = Slot(&daemon.sandboxed_clients);
    if open < MAX_SANDBOXED_CLIENTS {
        serve_peer(stream, daemon, &peer);
    } else {
        eprintln!("[thel-daemon] refused a sandboxed connection: {MAX_SANDBOXED_CLIENTS} already open");
    }
}

/// One of the sandboxed connection slots, given back when dropped, so also
/// when a request panics.
struct Slot<'a>(&'a AtomicUsize);

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Handshake, then read commands until the client disconnects.
fn serve_peer(stream: UnixStream, daemon: &Arc<Daemon>, peer: &Peer) {
    // This thread reads commands from `conn`; the handshake replies are written
    // directly here, before the Client's writer thread takes over the write side.
    let mut conn = stream;
    let max = if peer.sandboxed { MAX_SANDBOXED_FRAME } else { MAX_FRAME };
    // A connection whose timeout can't be set is served without one.
    let _ = conn.set_read_timeout(Some(HELLO_TIMEOUT));
    let hello: Hello = match read_frame_max(&mut conn, max) {
        Ok((CONTROL, p)) => match parse_json(&p) {
            Some(h) => h,
            None => return,
        },
        _ => return,
    };
    if let Some(ask) = &hello.handoff {
        let reply = daemon.answer_handoff(&hello, ask, peer, conn.as_raw_fd());
        let _ = conn.write_all(&control_json(&reply)).and_then(|()| conn.flush());
        return;
    }
    if hello.version != Some(DAEMON_VERSION) {
        let theirs = hello.version.map_or("an older version".into(), |v| v.to_string());
        let reply = HelloReply::new(Some(format!("version mismatch: daemon {DAEMON_VERSION}, client {theirs}")));
        let _ = conn.write_all(&control_json(&reply)).and_then(|()| conn.flush());
        return;
    }
    let reply = control_json(&HelloReply::new(None));
    if conn.write_all(&reply).is_err() || conn.flush().is_err() || conn.set_read_timeout(None).is_err() {
        return;
    }

    // Handshake done: hand the write side to a dedicated queue+writer so a slow
    // client can't stall PTY drain. From here this thread only reads commands.
    let client = match Client::spawn(&conn) {
        Some(c) => c,
        None => return,
    };
    let _leaving = Leaving { daemon, client: client.clone() };

    loop {
        match read_frame_max(&mut conn, max) {
            Ok((CONTROL, p)) => {
                if let Some(cmd) = parse_json::<Command>(&p) {
                    if peer.sandboxed && !cmd.harmless(peer.own_tab(daemon).as_deref()) {
                        refuse(cmd, &client);
                    } else {
                        dispatch(daemon, cmd, &client, peer);
                    }
                }
            }
            Ok((INPUT, p)) if !peer.sandboxed => {
                if let Some((id, data)) = parse_id_payload(&p) {
                    if is_reply(data) {
                        if !daemon.may_answer(&id, &client) {
                            continue;
                        }
                    } else if !is_focus_report(data) {
                        daemon.typed(&id, &client);
                    }
                    // A GUI's keystrokes to a tab that just ended go nowhere,
                    // and the tab's exit tells it so. Those to a tab that reads
                    // nothing are dropped once it has MAX_QUEUED_KEYS waiting.
                    let _ = daemon.input(&id, data);
                }
            }
            Ok((INPUT, _)) => {}
            _ => break,
        }
    }
}

/// A served client, taken out of the tabs it watches and of the watchers
/// when dropped: when its connection ends, or a request panics.
struct Leaving<'a> {
    daemon: &'a Arc<Daemon>,
    client: Arc<Client>,
}

impl Drop for Leaving<'_> {
    fn drop(&mut self) {
        let client = &self.client;
        for (id, t) in self.daemon.tabs.lock().iter() {
            let mut sh = t.shared.lock();
            let before = sh.subscribers.len();
            sh.subscribers.retain(|s| !Arc::ptr_eq(&s.client, client));
            if sh.subscribers.len() != before {
                left(id, &t.pty, &mut sh, client);
            }
        }
        self.daemon.watchers.lock().retain(|w| !Arc::ptr_eq(w, client));
    }
}

impl Command {
    /// Whether a sandboxed peer in tab `own` may send this: it neither runs,
    /// types into nor stops anything, and what it names is its own terminal.
    /// A Session request applies its own rule for sandboxed callers (see
    /// Daemon::session).
    fn harmless(&self, own: Option<&str>) -> bool {
        match self {
            Command::Notify { id, .. } | Command::Cwd { id } => own == Some(id.as_str()),
            Command::Session { .. } => true,
            _ => false,
        }
    }
}

/// Answers a sandboxed peer's refused command, so a client waiting on a reply
/// gets an error instead of hanging. Every command is named, so a new one that
/// waits for a reply can't be missed here.
fn refuse(cmd: Command, client: &Arc<Client>) {
    let message = "thel refuses this from a sandboxed process".to_string();
    let reply = match cmd {
        Command::Open { id, .. } => control_json(&Event::Error { id, message }),
        Command::StopListener { .. } => control_json(&StopReply { error: Some(message) }),
        Command::Cwd { .. } => control_json(&CwdReply { cwd: None }),
        Command::Status => control_json(&StatusReply { busy: HashMap::new() }),
        Command::Usage => control_json(&UsageReply { usage: HashMap::new(), ports: HashMap::new() }),
        Command::Attach { id, .. } => control_json(&Event::Error { id, message }),
        Command::Terminals => control_json(&TerminalsReply { terminals: Vec::new(), error: Some(message) }),
        Command::Resize { .. }
        | Command::Use { .. }
        | Command::Detach { .. }
        | Command::Kill { .. }
        | Command::Notify { .. }
        | Command::Session { .. }
        | Command::Watch { .. }
        | Command::Directory { .. }
        | Command::Answer { .. }
        | Command::SessionCli { .. } => return,
    };
    client.enqueue(Arc::new(reply));
}

fn dispatch(daemon: &Arc<Daemon>, cmd: Command, client: &Arc<Client>, peer: &Peer) {
    match cmd {
        Command::Open {
            id,
            command,
            args,
            cwd,
            env,
            cols,
            rows,
            replay,
            scrollback,
        } => {
            // A terminal started for `thel session` runs once: a GUI opening it
            // attaches to it, or gets its exit when it already ended. Under the
            // adopts lock, which a tab that ends records its exit under before
            // it leaves the tabs, so this finds the tab or its exit. A killed
            // tab leaves first, with no exit code to find, and reads as
            // exited with none.
            let waiting = {
                let mut adopts = daemon.adopts.lock();
                adopts.iter().position(|(a, _)| a.terminal == id).map(|i| {
                    let (_, exited) = adopts.remove(i);
                    (exited, daemon.tabs.lock().get(&id).map(|t| t.shared.clone()))
                })
            };
            if let Some((exited, shared)) = waiting {
                daemon.broadcast(&Event::Claimed { terminal: id.clone() });
                match shared {
                    Some(shared) => {
                        let mut sh = shared.lock();
                        if scrollback.is_some() {
                            sh.scrollback.set_lines(kept_lines(scrollback, rows));
                        }
                        reattach(&mut sh, &id, client, replay, (rows, cols))
                    }
                    None => {
                        let ev = Event::TabExited { id, code: exited.flatten() };
                        client.enqueue(Arc::new(control_json(&ev)));
                        return;
                    }
                }
            } else if let Err(message) = daemon.open(&id, command, args, cwd, env, cols, rows, scrollback, Some((client, replay))) {
                client.enqueue(Arc::new(control_json(&Event::Error { id, message })));
                return;
            }
            // A window's pane opens at its size. A title watcher's size is a
            // placeholder, and it opens once no pane shows the tab, so the
            // window's size no longer counts.
            let size = (replay == Replay::Screen).then_some((cols.max(1), rows.max(1)));
            daemon.note_size(&id, size, client);
        }
        Command::Resize { id, cols, rows } => daemon.resize(&id, cols, rows, client),
        Command::Use { id } => daemon.typed(&id, client),
        Command::Detach { id } => daemon.detach(&id, client),
        Command::Kill { id } => daemon.kill(&id),
        Command::Notify { id, message, turn } => daemon.notify_tab(&id, message, turn),
        Command::Status => {
            let busy = daemon.statuses();
            client.enqueue(Arc::new(control_json(&StatusReply { busy })));
        }
        Command::Usage => {
            let usage = daemon.usages();
            let ports = daemon.ports();
            client.enqueue(Arc::new(control_json(&UsageReply { usage, ports })));
        }
        Command::Cwd { id } => {
            let cwd = daemon.cwd(&id);
            client.enqueue(Arc::new(control_json(&CwdReply { cwd })));
        }
        Command::StopListener { id, pid } => {
            let error = daemon.stop_listener(&id, pid).err();
            client.enqueue(Arc::new(control_json(&StopReply { error })));
        }
        Command::Session { req } => {
            let reply = daemon.session(peer, req);
            client.enqueue(Arc::new(control_json(&reply)));
        }
        Command::Watch { notes_dir } => {
            *daemon.notes_dir.lock() = Some(notes_dir);
            // Held across the replay: what is added meanwhile is broadcast once
            // the lock is free, so it reaches this watcher instead of falling
            // between the replay and the registration.
            let mut watchers = daemon.watchers.lock();
            for (adopt, _) in daemon.adopts.lock().iter().cloned() {
                client.enqueue(Arc::new(control_json(&Event::Adopt { adopt })));
            }
            for (approval, _) in daemon.approvals.lock().iter() {
                let approval = approval.clone();
                client.enqueue(Arc::new(control_json(&Event::Approve { approval })));
            }
            if !watchers.iter().any(|w| Arc::ptr_eq(w, client)) {
                watchers.push(client.clone());
            }
        }
        Command::Directory { window, sessions } => daemon.report(window, sessions),
        Command::Answer { req, allow, remember } => daemon.answer(req, allow, remember),
        Command::SessionCli { enabled } => daemon.session_cli.store(enabled, Ordering::SeqCst),
        Command::Attach { id, cols, rows } => {
            if let Err(message) = daemon.attach(&id, cols, rows, client) {
                client.enqueue(Arc::new(control_json(&Event::Error { id, message })));
            }
        }
        Command::Terminals => {
            let terminals = daemon.terminals();
            client.enqueue(Arc::new(control_json(&TerminalsReply { terminals, error: None })));
        }
    }
}

/// Subscribe `client` to an existing tab. The snapshot, the tab's ports and
/// its idle state are queued before the subscriber is added, all under the
/// caller's lock on `sh`, so they precede any live output (tab_reader clones
/// the subscriber list under the same lock).
fn reattach(sh: &mut TabShared, id: &str, client: &Arc<Client>, replay: Replay, size: (u16, u16)) {
    if let Some(code) = sh.ended {
        let ev = Event::TabExited { id: id.to_string(), code };
        client.enqueue(Arc::new(control_json(&ev)));
        return;
    }
    let snap = match replay {
        Replay::Screen => snapshot(sh, size.0, size.1),
        Replay::Title => sh.parser.callbacks().title_formatted(),
    };
    if snap.is_empty() {
        client.enqueue(Arc::new(frame_bytes(OUTPUT, &id_payload(id, &snap))));
    }
    for chunk in snap.chunks(SNAPSHOT_CHUNK) {
        client.enqueue(Arc::new(frame_bytes(OUTPUT, &id_payload(id, chunk))));
    }
    // Always sent: a client that kept the tab's state across a detach must
    // hear that it went idle meanwhile.
    client.enqueue(Arc::new(control_json(&Event::TabBusy { id: id.to_string(), busy: sh.busy })));
    if !sh.ports.is_empty() {
        let ports = sh.ports.clone();
        client.enqueue(Arc::new(control_json(&Event::TabPorts { id: id.to_string(), ports })));
    }
    if sh.idle {
        client.enqueue(Arc::new(control_json(&Event::TabIdle { id: id.to_string(), idle: true })));
    }
    subscriber(sh, client).count += 1;
}

/// `client`'s entry in the tab's subscribers, added with no subscriptions if
/// it has none.
fn subscriber<'a>(sh: &'a mut TabShared, client: &Arc<Client>) -> &'a mut Subscriber {
    match sh.subscribers.iter().position(|s| Arc::ptr_eq(&s.client, client)) {
        Some(i) => &mut sh.subscribers[i],
        None => {
            sh.subscribers.push(Subscriber { client: client.clone(), count: 0, size: None, fits: None });
            sh.subscribers.last_mut().expect("just pushed")
        }
    }
}

/// `client`'s entry in the tab's subscribers, if it is one.
fn subscribed<'a>(sh: &'a mut TabShared, client: &Arc<Client>) -> Option<&'a mut Subscriber> {
    sh.subscribers.iter_mut().find(|s| Arc::ptr_eq(&s.client, client))
}

/// Sizes the tab to the subscriber used last, as tmux's `window-size latest`
/// does: a program has one size, and the client the user is at gets it. A
/// client is used when it shows the tab or types into it; resizing doesn't
/// count, so a layout change in one window can't take the tab from another.
/// Once that client leaves, the smallest of the others, so each shows it whole.
/// Each client that told a size then learns whether the tab has it.
fn fit(id: &str, pty: &Pty, sh: &mut TabShared) {
    let latest = sh.subscribers.iter().find(|s| sh.latest == Some(Arc::as_ptr(&s.client) as usize)).and_then(|s| s.size);
    let smallest = || sh.subscribers.iter().filter_map(|s| s.size).reduce(|a, b| (a.0.min(b.0), a.1.min(b.1)));
    if let Some(size) = latest.or_else(smallest) {
        set_size(pty, sh, size);
    }
    let now = sh.parser.screen().size();
    for s in &mut sh.subscribers {
        let Some((cols, rows)) = s.size else { continue };
        let fits = (nz(rows), nz(cols)) == now;
        if s.fits != Some(fits) {
            s.fits = Some(fits);
            s.client.enqueue(Arc::new(control_json(&Event::TabFit { id: id.to_string(), fits })));
        }
    }
}

/// Makes `client` the tab's latest, if it subscribes to it.
fn used(sh: &mut TabShared, client: &Arc<Client>) {
    if subscribed(sh, client).is_some() {
        sh.latest = Some(Arc::as_ptr(client) as usize);
    }
}

fn set_size(pty: &Pty, sh: &mut TabShared, (cols, rows): (u16, u16)) {
    if sh.parser.screen().size() == (nz(rows), nz(cols)) {
        return;
    }
    pty.resize(cols, rows);
    sh.parser.set_size(nz(rows), nz(cols));
}

/// Asks a program that drew images on the alternate screen to draw it again,
/// for a client that just got the snapshot, which has none. It is told the
/// terminal was resized, which full-screen programs redraw on.
fn redraw_images(pty: &Pty, sh: &TabShared) {
    if sh.alt_image && sh.ended.is_none() {
        pty.redraw();
    }
}

/// Forgets what `client`, which no longer subscribes to the tab, left
/// behind: the right to answer its queries, and its size.
fn left(id: &str, pty: &Pty, sh: &mut TabShared, client: &Arc<Client>) {
    if sh.answerer.is_some_and(|(who, _)| who == Arc::as_ptr(client) as usize) {
        sh.answerer = None;
    }
    if sh.latest == Some(Arc::as_ptr(client) as usize) {
        sh.latest = None;
    }
    fit(id, pty, sh);
}

/// A foreground command is running when the tab's PTY foreground process group
/// isn't the shell itself (mirrors the direct-PTY check in pty.rs).
fn tab_busy(t: &Tab) -> bool {
    match (t.pty.foreground(), t.child.lock().process_id()) {
        (Some(leader), Some(pid)) => leader as i64 != pid as i64,
        _ => false,
    }
}

impl Daemon {
    fn new() -> Arc<Daemon> {
        Arc::new(Daemon {
            gate: RwLock::new(()),
            own: OnceLock::new(),
            tabs: Mutex::new(HashMap::new()),
            clients: AtomicUsize::new(0),
            generation: AtomicU64::new(0),
            watchers: Mutex::new(Vec::new()),
            adopts: Mutex::new(Vec::new()),
            directory: Mutex::new(HashMap::new()),
            approvals: Mutex::new(Vec::new()),
            next_approval: AtomicU64::new(first_approval_id()),
            denied: Mutex::new(HashMap::new()),
            trusted: Mutex::new(HashMap::new()),
            sandboxed_clients: AtomicUsize::new(0),
            started: Mutex::new(HashMap::new()),
            approval_timeout: APPROVAL_TIMEOUT,
            notes_dir: Mutex::new(None),
            session_cli: AtomicBool::new(false),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn open(
        self: &Arc<Self>,
        id: &str,
        command: String,
        args: Vec<String>,
        cwd: Option<String>,
        env: Option<HashMap<String, String>>,
        cols: u16,
        rows: u16,
        scrollback: Option<usize>,
        client: Option<(&Arc<Client>, Replay)>,
    ) -> Result<Arc<Mutex<TabShared>>, String> {
        // Already have this tab: reattach. Snapshot the current screen and
        // subscribe under one lock so the snapshot precedes any live output.
        let existing = self.tabs.lock().get(id).map(|t| t.shared.clone());
        if let Some(shared) = existing {
            eprintln!("[thel-daemon] reattach tab {id}");
            let mut sh = shared.lock();
            if scrollback.is_some() {
                sh.scrollback.set_lines(kept_lines(scrollback, rows));
            }
            if let Some((client, replay)) = client {
                reattach(&mut sh, id, client, replay, (rows, cols));
            }
            drop(sh);
            return Ok(shared);
        }

        // New tab: spawn the PTY + child, wire the VTE, attach the opener. The
        // parser needs the floored size too, so compute it here.
        let (cols, rows) = (cols.max(1), rows.max(1));
        let _pass = self.gate.read();
        let (master, child) = crate::pty::spawn_pty(
            &command,
            &args,
            cwd.as_deref(),
            env.as_ref(),
            cols,
            rows,
            id,
        )?;
        let pty = Pty::of(&*master).map_err(|e| e.to_string())?;
        drop(master);

        let shared = Arc::new(Mutex::new(TabShared {
            parser: new_parser(rows, cols, PARSER_SCROLLBACK_LINES),
            scrollback: Scrollback::new(kept_lines(scrollback, rows)),
            alt_image: false,
            subscribers: Vec::new(),
            busy: false,
            ports: Vec::new(),
            idle: false,
            ended: None,
            last_output: Instant::now(),
            answerer: None,
            latest: None,
            tail: Vec::new(),
        }));
        let child = Arc::new(Mutex::new(child));

        let mut tabs = self.tabs.lock();
        if let Some(existing_tab) = tabs.get(id) {
            // Concurrent open call raced and created this tab first.
            // Kill extra child process and reattach to existing tab.
            kill_session_and_reap(&child);
            let shared = existing_tab.shared.clone();
            drop(tabs);
            if let Some((client, replay)) = client {
                reattach(&mut shared.lock(), id, client, replay, (rows, cols));
            }
            return Ok(shared);
        }

        let tab = match self.run_tab(id, pty, child.clone(), shared.clone(), VecDeque::new()) {
            Ok(tab) => tab,
            Err(e) => {
                kill_session_and_reap(&child);
                return Err(e);
            }
        };
        if let Some((client, replay)) = client {
            reattach(&mut shared.lock(), id, client, replay, (rows, cols));
        }
        tabs.insert(id.to_string(), tab);
        drop(tabs);
        self.generation.fetch_add(1, Ordering::SeqCst);
        eprintln!("[thel-daemon] spawned tab {id} ('{command}')");
        Ok(shared)
    }

    /// Starts the threads that read tab `id` and type into it, with `waiting`
    /// typed first.
    fn run_tab(
        self: &Arc<Self>,
        id: &str,
        pty: Pty,
        child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
        shared: Arc<Mutex<TabShared>>,
        waiting: VecDeque<u8>,
    ) -> Result<Tab, String> {
        // Neither thread may block while it holds the gate.
        set_nonblocking(pty.0.as_raw_fd()).map_err(|e| e.to_string())?;
        let dup = || pty.0.try_clone().map_err(|e| e.to_string());
        let (reader, writer) = (dup()?, dup()?);
        let keys = Arc::new(Keys { waiting: Mutex::new(waiting), ..Keys::default() });
        std::thread::spawn({
            let (id, shared, child, daemon) = (id.to_string(), shared.clone(), child.clone(), self.clone());
            move || tab_reader(id, reader, shared, child, daemon)
        });
        std::thread::spawn({
            let (keys, daemon) = (keys.clone(), self.clone());
            move || tab_typist(writer, &keys, &daemon)
        });
        Ok(Tab { pty, keys, child, shared })
    }

    fn detach(&self, id: &str, client: &Arc<Client>) {
        if let Some(t) = self.tabs.lock().get(id) {
            let mut sh = t.shared.lock();
            if let Some(pos) = sh.subscribers.iter().position(|s| Arc::ptr_eq(&s.client, client)) {
                sh.subscribers[pos].count = sh.subscribers[pos].count.saturating_sub(1);
                if sh.subscribers[pos].count == 0 {
                    sh.subscribers.swap_remove(pos);
                    left(id, &t.pty, &mut sh, client);
                }
            }
        }
    }

    /// Sets or, with None, forgets `client`'s size for tab `id`, and fits the
    /// tab to its clients.
    fn note_size(&self, id: &str, size: Option<(u16, u16)>, client: &Arc<Client>) {
        if let Some(t) = self.tabs.lock().get(id) {
            let mut sh = t.shared.lock();
            if let Some(s) = subscribed(&mut sh, client) {
                s.size = size;
            }
            if size.is_some() {
                used(&mut sh, client);
            }
            fit(id, &t.pty, &mut sh);
            if size.is_some() {
                redraw_images(&t.pty, &sh);
            }
        }
    }

    /// Gives tab `id` the size of `client`, which typed into it.
    fn typed(&self, id: &str, client: &Arc<Client>) {
        if let Some(t) = self.tabs.lock().get(id) {
            let mut sh = t.shared.lock();
            if sh.latest != Some(Arc::as_ptr(client) as usize) {
                used(&mut sh, client);
                fit(id, &t.pty, &mut sh);
            }
        }
    }

    /// Subscribes `client` to running tab `id` at its size, which counts
    /// before the snapshot so the snapshot is drawn at the size it shows.
    fn attach(&self, id: &str, cols: u16, rows: u16, client: &Arc<Client>) -> Result<(), String> {
        let tabs = self.tabs.lock();
        let t = tabs.get(id).ok_or("no terminal with that id")?;
        let mut sh = t.shared.lock();
        if sh.ended.is_none() {
            subscriber(&mut sh, client).size = Some((cols.max(1), rows.max(1)));
            used(&mut sh, client);
            fit(id, &t.pty, &mut sh);
        }
        reattach(&mut sh, id, client, Replay::Screen, (rows.max(1), cols.max(1)));
        redraw_images(&t.pty, &sh);
        Ok(())
    }

    /// Whether `client`'s reply to one of tab `id`'s terminal queries goes to
    /// the program. Every attached terminal answers a query it sees, and a
    /// program that gets two replies reads the second as typed keys. So the
    /// client that answered last keeps answering, and another takes over only
    /// once it has been silent for ANSWER_WINDOW. A window that doesn't show
    /// the tab has no terminal to answer with, so the phone's replies then go.
    fn may_answer(&self, id: &str, client: &Arc<Client>) -> bool {
        let tabs = self.tabs.lock();
        let Some(t) = tabs.get(id) else { return true };
        let mut sh = t.shared.lock();
        let me = Arc::as_ptr(client) as usize;
        let now = Instant::now();
        let ok = sh.answerer.is_none_or(|(who, at)| who == me || now.duration_since(at) > ANSWER_WINDOW);
        if ok {
            sh.answerer = Some((me, now));
        }
        ok
    }

    fn terminals(&self) -> Vec<TerminalInfo> {
        let mut out: Vec<TerminalInfo> = self
            .tabs
            .lock()
            .iter()
            .map(|(id, t)| {
                let sh = t.shared.lock();
                TerminalInfo { id: id.clone(), session: None, title: sh.parser.callbacks().title.clone(), busy: sh.busy }
            })
            .collect();
        let dir = self.directory.lock();
        for t in &mut out {
            t.session = crate::session::session_of(&dir, &t.id).map(|(_, s)| s.name.clone());
        }
        out.sort_by(|a, b| (a.session.is_none(), &a.session, &a.id).cmp(&(b.session.is_none(), &b.session, &b.id)));
        out
    }

    // Forward an out-of-band notification to a tab's GUI subscribers. No-op if the
    // tab is unknown (e.g. a stale id). Mirrors busy_monitor's send: snapshot the
    // subscribers under the tabs lock, then enqueue.
    fn notify_tab(&self, id: &str, message: String, turn: String) {
        let subs = match self.tabs.lock().get(id) {
            Some(t) => t.shared.lock().subscribers.iter().map(|s| s.client.clone()).collect::<Vec<_>>(),
            None => return,
        };
        let ev = Arc::new(control_json(&Event::TabNotify {
            id: id.to_string(),
            message,
            turn,
        }));
        for c in &subs {
            c.enqueue(ev.clone());
        }
    }

    /// Queues `data` for tab `id` to read. Fails, without waiting, when the
    /// tab already holds MAX_QUEUED_KEYS it hasn't read.
    fn input(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let tabs = self.tabs.lock();
        let keys = &tabs.get(id).ok_or_else(|| format!("no terminal {id}"))?.keys;
        if keys.closed.load(Ordering::SeqCst) {
            return Err(format!("no terminal {id}"));
        }
        let mut waiting = keys.waiting.lock();
        // Against what waits already, so a long paste still reaches a tab
        // that reads.
        if !waiting.is_empty() && waiting.len() + data.len() > MAX_QUEUED_KEYS {
            return Err(format!("terminal {id} is not reading what is typed into it"));
        }
        waiting.extend(data);
        keys.changed.notify_all();
        Ok(())
    }

    /// Records `client`'s size for tab `id` and fits the tab to its clients.
    /// A client that isn't subscribed sizes the tab only while no one is.
    fn resize(&self, id: &str, cols: u16, rows: u16, client: &Arc<Client>) {
        let size = (cols.max(1), rows.max(1));
        let tabs = self.tabs.lock();
        let Some(t) = tabs.get(id) else { return };
        let mut sh = t.shared.lock();
        if let Some(s) = subscribed(&mut sh, client) {
            s.size = Some(size);
            fit(id, &t.pty, &mut sh);
        } else if sh.subscribers.is_empty() {
            set_size(&t.pty, &mut sh, size);
        }
    }

    fn kill(self: &Arc<Self>, id: &str) {
        // Take the tab out from under the tabs lock first, so the blocking wait()
        // in kill_session_and_reap doesn't hold the global lock across it.
        let removed = self.tabs.lock().remove(id);
        if let Some(t) = removed {
            // finish_tab won't find it, so a `thel session wait` learns here.
            t.shared.lock().ended.get_or_insert(None);
            kill_session_and_reap(&t.child);
            // A GUI closes a terminal no window was shown when it closed the
            // terminal's session, so none waits for it.
            let claimed = {
                let mut adopts = self.adopts.lock();
                let before = adopts.len();
                adopts.retain(|(a, _)| a.terminal != id);
                adopts.len() < before
            };
            if claimed {
                self.broadcast(&Event::Claimed { terminal: id.to_string() });
            }
            self.forget_tab(id);
        }
        self.maybe_schedule_exit();
    }

    /// Keeps the exit of tab `id`, which just ended, for the GUI that opens it
    /// if it still waits for one.
    fn keep_exit(&self, id: &str, code: Option<i32>) {
        // Under the adopts lock, so a GUI opening it meanwhile finds the exit.
        if let Some((_, exit)) = self.adopts.lock().iter_mut().find(|(a, _)| a.terminal == id) {
            exit.get_or_insert(code);
        }
    }

    /// Forgets tab `id`, once it's out of the tabs: its trust, its pause and
    /// its open questions go. After the removal, so a question or trust added
    /// meanwhile, which checks the tab is there, is found here.
    fn forget_tab(&self, id: &str) {
        let asked: Vec<u64> =
            self.approvals.lock().iter().filter(|(a, _)| a.caller == id).map(|(a, _)| a.req).collect();
        // Dropping the answer's sender tells the waiting request the terminal closed.
        for req in asked {
            self.resolve(req, false);
        }
        self.trusted.lock().remove(id);
        self.denied.lock().remove(id);
        self.started.lock().retain(|_, caller| caller != id);
    }

    fn statuses(&self) -> HashMap<String, bool> {
        self.tabs
            .lock()
            .iter()
            .map(|(id, t)| (id.clone(), tab_busy(t)))
            .collect()
    }

    fn usages(&self) -> HashMap<String, crate::pty::Usage> {
        // Snapshot the pids under the lock and walk /proc outside it: the walk is
        // slow enough that holding `tabs` would stall the PTY readers.
        let roots: Vec<(String, u32)> = {
            let tabs = self.tabs.lock();
            tabs.iter()
                .filter_map(|(id, t)| Some((id.clone(), t.child.lock().process_id()?)))
                .collect()
        };
        crate::pty::process_tree_usage(&roots)
    }

    /// The listening ports ports_monitor last found, for the tabs with any.
    fn ports(&self) -> HashMap<String, Vec<crate::pty::ListenPort>> {
        self.tabs
            .lock()
            .iter()
            .filter_map(|(id, t)| {
                let ports = t.shared.lock().ports.clone();
                (!ports.is_empty()).then(|| (id.clone(), ports))
            })
            .collect()
    }

    fn stop_listener(&self, id: &str, pid: u32) -> Result<(), String> {
        let root = self.tabs.lock().get(id).and_then(|t| t.child.lock().process_id());
        crate::pty::stop_tree_listener(root.ok_or("That terminal has no running process")?, pid)
    }

    /// Carries out a `thel session` request for the program behind `peer`.
    fn session(self: &Arc<Self>, peer: &Peer, req: Request) -> Reply {
        self.try_session(peer, req).unwrap_or_else(|e| Reply { error: Some(e), ..Reply::default() })
    }

    fn try_session(self: &Arc<Self>, peer: &Peer, req: Request) -> Result<Reply, String> {
        let outside = "thel session works only from inside a thel terminal";
        let caller = if peer.sandboxed {
            peer.tab.as_ref().ok_or(outside)?;
            peer.own_tab(self).ok_or("the caller's terminal closed")?
        } else {
            peer.pid.and_then(|p| self.tab_of_pid(p)).ok_or(outside)?
        };
        if !self.session_cli.load(Ordering::SeqCst) {
            return Err(SESSION_CLI_OFF.into());
        }
        // A sandboxed program may list sessions, but anything that starts or
        // types needs the user's yes, which runs it outside the sandbox. A
        // close always asks, whoever the caller.
        let trusted = peer.program.is_some() && self.trusted.lock().get(&caller) == peer.program.as_ref();
        // Its own terminal shows a sandboxed program nothing it couldn't see
        // already. One it started runs outside the sandbox, so that one asks.
        let own = matches!(&req, Request::Read { terminal, .. } | Request::Wait { terminal, .. } if *terminal == caller);
        let asks = req.closes() || (peer.sandboxed && req != (Request::List { all: false }) && !trusted && !own);
        req.check()?;
        let req = if asks {
            // Before the lookups, so a request that can't be asked fails the
            // same way whatever it names.
            self.may_ask(&self.approvals.lock(), &caller)?;
            let (req, session) = self.pin_session(&caller, req.resolved()?)?;
            self.ask(peer, &caller, &req, session.as_deref())?;
            req
        } else {
            req
        };
        self.carry_out(&caller, req, peer, asks)
    }

    /// Notes that `caller` started `terminal`, for its list, if it's sandboxed.
    fn mark_started(&self, terminal: &str, caller: &str, sandboxed: bool) {
        if sandboxed {
            self.started.lock().insert(terminal.to_string(), caller.to_string());
        }
    }

    /// Records the sessions `window` shows. A window that leaves hands the
    /// questions it was showing to another, which asks them again.
    fn report(&self, window: String, sessions: Vec<crate::session::DirSession>) {
        let left = sessions.is_empty();
        let to = {
            let mut dir = self.directory.lock();
            crate::session::report(&mut dir, window.clone(), sessions);
            dir.keys().min().cloned()
        };
        if !left {
            return;
        }
        let moved: Vec<Approval> = self
            .approvals
            .lock()
            .iter_mut()
            .filter(|(a, _)| a.window.as_deref() == Some(window.as_str()))
            .map(|(a, _)| {
                a.window = to.clone();
                a.clone()
            })
            .collect();
        for approval in moved {
            self.broadcast(&Event::Approve { approval });
        }
    }

    /// The GUI window that shows tab `tab`.
    fn window_of(&self, tab: &str) -> Option<String> {
        crate::session::session_of(&self.directory.lock(), tab).map(|(w, _)| w.to_string())
    }

    /// Carries out `req` for tab `caller`, with its session `pinned` to an id
    /// by pin_session.
    fn carry_out(self: &Arc<Self>, caller: &str, req: Request, peer: &Peer, pinned: bool) -> Result<Reply, String> {
        let sandboxed = peer.sandboxed;
        match req {
            Request::New { name, cwd, command } => {
                let name = name.unwrap_or_else(|| crate::session::name_for_dir(&cwd));
                // The window the caller is in, so the session shows up beside it.
                let window = self.window_of(caller);
                let terminal = self.start(command, cwd, Place::NewSession { name, window }, sandboxed)?;
                self.mark_started(&terminal, caller, sandboxed);
                Ok(Reply { terminal: Some(terminal), ..Reply::default() })
            }
            Request::Terminal { session, cwd, command } => {
                let (id, _) = self.session_id(caller, session.as_deref(), pinned)?;
                let terminal = self.start(command, cwd, Place::Session { id }, sandboxed)?;
                self.mark_started(&terminal, caller, sandboxed);
                Ok(Reply { terminal: Some(terminal), ..Reply::default() })
            }
            Request::List { all } => {
                let running: HashMap<String, TerminalInfo> =
                    self.terminals().into_iter().map(|t| (t.id.clone(), t)).collect();
                let alive = running.keys().cloned().collect();
                let dir = self.directory.lock();
                let mut sessions = crate::session::list(&dir, &alive, self.adopts.lock().iter().map(|(a, _)| a));
                // Without asking, a sandboxed program sees only its own session
                // and those it started: the others' names can be private.
                if sandboxed && !all {
                    let own = crate::session::session_of(&dir, caller).map(|(_, s)| s.id.as_str());
                    let started = self.started.lock();
                    sessions.retain(|l| {
                        (l.id.is_some() && l.id.as_deref() == own)
                            || l.terminals.iter().any(|t| started.get(&t.id).is_some_and(|c| c == caller))
                    });
                }
                for t in sessions.iter_mut().flat_map(|l| &mut l.terminals) {
                    let Some(info) = running.get(&t.id) else { continue };
                    t.busy = info.busy;
                    // A title can show what a program works on, so like the
                    // screen of another terminal it takes a yes.
                    if !sandboxed || all || t.id == caller {
                        t.title = Some(info.title.clone());
                    }
                }
                Ok(Reply { sessions, ..Reply::default() })
            }
            Request::SendKeys { terminal, data } => {
                self.input(&terminal, &data)?;
                Ok(Reply::default())
            }
            Request::Read { terminal, lines } => {
                let shared = self.shared_of(&terminal)?;
                let text = screen_text(&mut shared.lock().parser, lines);
                Ok(Reply { output: Some(text), ..Reply::default() })
            }
            Request::Wait { terminal, idle, timeout } => {
                let shared = self.shared_of(&terminal)?;
                let output =
                    wait_quiet(&shared, Duration::from_secs(idle), Duration::from_secs(timeout), || peer.hung_up())?;
                Ok(Reply { output: Some(output), ..Reply::default() })
            }
            Request::Note { session, edit } => {
                let (id, _) = self.session_id(caller, session.as_deref(), pinned)?;
                // Held to the end, so edits from programs running at once
                // apply one after another and the GUIs hear them in order.
                let dir = self.notes_dir.lock();
                let dir = dir.as_ref().ok_or("no thel window has opened yet")?;
                let path = crate::session::note_file(dir, &id)?;
                let _lock = crate::session::lock_notes(dir)?;
                let text = crate::session::read_note(&path)?;
                // An edit's reply leaves the notes out: a yes to an edit is
                // not a yes to reading them.
                let Some(edit) = edit else { return Ok(Reply { note: Some(text), ..Reply::default() }) };
                let text = edit.apply(&text);
                crate::session::write_note(&path, &text)?;
                self.broadcast(&Event::Note(NoteChange { session: id, text, edit }));
                Ok(Reply::default())
            }
            Request::Close { terminal } => {
                if !self.tabs.lock().contains_key(&terminal) {
                    return Err("that terminal closed already".into());
                }
                // A window that shows it closes it as its close button does;
                // one no window shows is ended here.
                let shown = crate::session::session_of(&self.directory.lock(), &terminal).is_some();
                if shown && !self.watchers.lock().is_empty() {
                    self.broadcast(&Event::Close(Closing::Terminal { id: terminal }));
                } else {
                    self.kill(&terminal);
                }
                Ok(Reply::default())
            }
            Request::CloseSession { session } => {
                let (id, _) = self.session_id(caller, session.as_deref(), pinned)?;
                if self.watchers.lock().is_empty() {
                    return Err(NO_WINDOW_TO_CLOSE.into());
                }
                self.broadcast(&Event::Close(Closing::Session { id }));
                Ok(Reply::default())
            }
        }
    }

    fn shared_of(&self, id: &str) -> Result<Arc<Mutex<TabShared>>, String> {
        self.tabs.lock().get(id).map(|t| t.shared.clone()).ok_or_else(|| NO_TERMINAL.into())
    }

    /// The id and name of the session `key` names, or of the one showing
    /// `caller`. A `pinned` key is an id only: the session the user allowed
    /// a request for, which mustn't turn into another one named like it.
    fn session_id(&self, caller: &str, key: Option<&str>, pinned: bool) -> Result<(String, String), String> {
        let dir = self.directory.lock();
        let found = match key {
            Some(key) if pinned => crate::session::session_by_id(&dir, key)
                .ok_or("the session this was allowed for closed")?,
            Some(key) => crate::session::find_session(&dir, key)?,
            None => crate::session::session_of(&dir, caller)
                .ok_or("this terminal's session is unknown; pass -t SESSION")?,
        };
        Ok((found.1.id.clone(), found.1.name.clone()))
    }

    /// `req` with its session pinned to the id it names now, and how the
    /// prompt names that session, so it names the one the request acts on.
    fn pin_session(&self, caller: &str, req: Request) -> Result<(Request, Option<String>), String> {
        Ok(match req {
            Request::Terminal { session, cwd, command } => {
                let (id, label) = self.pinned(caller, session.as_deref())?;
                (Request::Terminal { session: Some(id), cwd, command }, Some(label))
            }
            Request::Note { session, edit } => {
                let (id, label) = self.pinned(caller, session.as_deref())?;
                (Request::Note { session: Some(id), edit }, Some(label))
            }
            Request::CloseSession { .. } if self.watchers.lock().is_empty() => return Err(NO_WINDOW_TO_CLOSE.into()),
            Request::CloseSession { session } => {
                let (id, label) = self.pinned(caller, session.as_deref())?;
                (Request::CloseSession { session: Some(id) }, Some(label))
            }
            // Asked about only while it is there to close or read.
            Request::Close { terminal } | Request::Read { terminal, .. } | Request::Wait { terminal, .. }
                if !self.tabs.lock().contains_key(&terminal) =>
            {
                return Err(NO_TERMINAL.into())
            }
            other => (other, None),
        })
    }

    /// The id of the session `key` names, and how the prompt names it.
    fn pinned(&self, caller: &str, key: Option<&str>) -> Result<(String, String), String> {
        // A sandboxed caller's list hides the sessions it didn't start, so a
        // failed lookup mustn't tell it their names or ids.
        let (id, name) = self
            .session_id(caller, key, false)
            .map_err(|e| if key.is_some() { "no session by that name or id".to_string() } else { e })?;
        let label = crate::session::session_label(&self.directory.lock(), &id, &name);
        Ok((id, label))
    }

    /// Asks the watching GUIs to allow `req` from a program in tab `caller`,
    /// and waits for the answer. Fails on a no, or when nobody
    /// answers in time.
    fn ask(&self, peer: &Peer, caller: &str, req: &Request, session: Option<&str>) -> Result<(), String> {
        let summary = crate::session::describe(req, session.unwrap_or_default());
        if summary.len() > APPROVAL_SUMMARY_MAX {
            return Err(format!(
                "this request is too long to ask about ({} bytes; at most {APPROVAL_SUMMARY_MAX})",
                summary.len()
            ));
        }
        let target = match req {
            Request::SendKeys { terminal, .. }
            | Request::Read { terminal, .. }
            | Request::Wait { terminal, .. }
            | Request::Close { terminal } => Some(terminal.clone()),
            _ => None,
        };
        let (caller_session, target_session, own_session) = {
            let dir = self.directory.lock();
            let label = |t: &str| {
                crate::session::session_of(&dir, t).map(|(_, s)| crate::session::session_label(&dir, &s.id, &s.name))
            };
            let session_id = |t: &str| crate::session::session_of(&dir, t).map(|(_, s)| s.id.clone());
            // pin_session already turned a session name into its id.
            let acts_on = match req {
                Request::SendKeys { terminal, .. } | Request::Close { terminal } => session_id(terminal),
                Request::Terminal { session, .. } | Request::Note { session, .. } | Request::CloseSession { session } => {
                    session.clone()
                }
                _ => None,
            };
            let own = session_id(caller);
            (label(caller), target.as_deref().and_then(label), own.is_some() && acts_on == own)
        };
        let approval = Approval {
            req: self.next_approval.fetch_add(1, Ordering::Relaxed),
            caller: caller.to_string(),
            caller_session,
            summary,
            target_session,
            target,
            window: self.window_of(caller),
            program: peer.program.and_then(|(pid, start)| exe_of(pid, start)),
            sandboxed: peer.sandboxed,
            once: req.closes(),
            own_session,
        };
        let (tx, rx) = sync_channel(1);
        {
            // One question per terminal at a time, so a program can't bury the
            // user in prompts.
            let mut approvals = self.approvals.lock();
            self.may_ask(&approvals, caller)?;
            // Under the approvals lock, so a tab that ends after this check
            // finds the question when its end settles them.
            if !self.tabs.lock().contains_key(caller) {
                return Err("the caller's terminal closed".into());
            }
            approvals.push((approval.clone(), tx));
        }
        self.broadcast(&Event::Approve { approval: approval.clone() });
        // A caller that gives up (Ctrl-C) takes its question with it, so a
        // later yes can't run what nobody waits for anymore.
        let deadline = std::time::Instant::now() + self.approval_timeout;
        let answer = loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left.min(HANGUP_POLL)) {
                Ok((true, _)) if peer.hung_up() => break Err("the caller hung up".to_string()),
                Ok(answer) => break Ok(answer),
                Err(RecvTimeoutError::Disconnected) => break Err("the caller's terminal closed".to_string()),
                Err(_) if peer.hung_up() => break Err("the caller hung up".to_string()),
                Err(_) if left.is_zero() => {
                    break Err(format!(
                        "no answer in thel within {} s; is a thel window open?",
                        self.approval_timeout.as_secs()
                    ))
                }
                Err(_) => {}
            }
        };
        match answer {
            Ok((true, remember)) => {
                // A yes for good needs the program the prompt named, and a
                // request the prompt offered one for.
                let lasting = remember && approval.program.is_some() && !approval.once;
                if let Some(program) = peer.program.filter(|_| lasting) {
                    // Checked under the trusted lock, so a tab that ends
                    // meanwhile drops the trust again when its end takes it.
                    let mut trusted = self.trusted.lock();
                    if self.tabs.lock().contains_key(caller) {
                        trusted.insert(caller.to_string(), program);
                    }
                }
                self.denied.lock().remove(caller);
                Ok(())
            }
            Ok((false, _)) => Err("denied in thel".into()),
            Err(e) => {
                // A question withdrawn while shown pauses too, so a program
                // can't swap it for another under the user's click. So does
                // one the user allowed as its caller hung up.
                if self.resolve(approval.req, true).is_none() {
                    let _approvals = self.approvals.lock();
                    if self.tabs.lock().contains_key(caller) {
                        self.lengthen_pause(caller);
                    }
                }
                Err(e)
            }
        }
    }

    /// Whether tab `caller` may ask now: with no question of its own waiting
    /// and no pause after a no. Called under the approvals lock, which a
    /// question's pause is set under as it goes, so no request slips in
    /// between the two.
    fn may_ask(&self, approvals: &[(Approval, AnswerTx)], caller: &str) -> Result<(), String> {
        // One question per terminal at a time, so a program can't bury the
        // user in prompts.
        if approvals.iter().any(|(a, _)| a.caller == caller) {
            return Err("a request from this terminal is already waiting for an answer".into());
        }
        if let Some((until, _)) = self.denied.lock().get(caller) {
            let left = until.saturating_duration_since(std::time::Instant::now());
            if !left.is_zero() {
                return Err(format!("denied in thel; ask again in {} s", left.as_secs() + 1));
            }
        }
        Ok(())
    }

    /// The user's answer to approval `req`.
    fn answer(&self, req: u64, allow: bool, remember: bool) {
        if let Some((_, tx)) = self.resolve(req, !allow) {
            let _ = tx.try_send((allow, remember));
        }
    }

    /// Drops approval `req` and tells the GUIs it's settled. With `longer`
    /// (a no, or a question withdrawn or timed out) its terminal's pause
    /// doubles. A withdrawn question counts too, so a program can't ask and
    /// give up over and over to stay at the shortest pause. A yes lifts the
    /// pause only once its request goes ahead (see ask).
    fn resolve(&self, req: u64, longer: bool) -> Option<(Approval, AnswerTx)> {
        let mut approvals = self.approvals.lock();
        let i = approvals.iter().position(|(a, _)| a.req == req)?;
        let found = approvals.remove(i);
        if longer {
            self.lengthen_pause(&found.0.caller);
        }
        drop(approvals);
        self.broadcast(&Event::Resolved { req });
        Some(found)
    }

    /// Doubles the pause of tab `caller`'s sandboxed programs, or starts it.
    /// Called under the approvals lock, which ask reads the pause under.
    fn lengthen_pause(&self, caller: &str) {
        let mut denied = self.denied.lock();
        let p = denied.get(caller).map_or(DENY_PAUSE, |(_, p)| (*p * 2).min(DENY_PAUSE_MAX));
        denied.insert(caller.to_string(), (std::time::Instant::now() + p, p));
    }

    /// Starts a terminal with no GUI attached and hands it to the watching
    /// GUIs to show at `place`, for a sandboxed program if `sandboxed`.
    /// Returns its id.
    fn start(
        self: &Arc<Self>,
        command: Vec<String>,
        cwd: String,
        place: Place,
        sandboxed: bool,
    ) -> Result<String, String> {
        let (command, args) = match command.split_first() {
            Some((c, a)) => (c.clone(), a.to_vec()),
            None => (crate::default_shell(), Vec::new()),
        };
        // A pty given a missing folder starts in $HOME instead.
        if !Path::new(&cwd).is_dir() {
            return Err(format!("no folder {cwd}"));
        }
        let id = new_id().map_err(|e| format!("no terminal id: {e}"))?;
        let adopt = Adopt { terminal: id.clone(), command, args, cwd, place, sandboxed };
        // The GUI resizes it to its pane when it shows it.
        let a = &adopt;
        let shared = self.open(&id, a.command.clone(), a.args.clone(), Some(a.cwd.clone()), None, 80, 24, None, None)?;
        {
            // Listed only once its tab exists, so no Watch replay or Open finds
            // the entry first. A tab that ends marks itself ended before it
            // looks for its entry under this lock, so its exit is kept either way.
            let mut adopts = self.adopts.lock();
            let ended = shared.lock().ended;
            adopts.push((adopt.clone(), ended));
        }
        self.broadcast(&Event::Adopt { adopt });
        Ok(id)
    }

    /// Sends `ev` to every watching GUI.
    fn broadcast(&self, ev: &Event) {
        let ev = Arc::new(control_json(ev));
        for w in self.watchers.lock().iter() {
            w.enqueue(ev.clone());
        }
    }

    /// Each tab's shell pid, and the tab.
    fn roots(&self) -> HashMap<u32, String> {
        self.tabs.lock().iter().filter_map(|(id, t)| Some((t.child.lock().process_id()?, id.clone()))).collect()
    }

    /// The tab whose processes include `pid`: by ancestry, or on Linux by the
    /// tab's cgroup scope, which also holds processes that left its tree.
    fn tab_of_pid(&self, pid: u32) -> Option<String> {
        let roots = self.roots();
        crate::session::tab_of(pid, &roots, parent_pid).or_else(|| tab_by_scope(pid, &roots))
    }

    /// Where one tab's shell is now, for opening a new terminal alongside it.
    fn cwd(&self, id: &str) -> Option<String> {
        let pid = self.tabs.lock().get(id)?.child.lock().process_id()?;
        crate::pty::process_cwd(pid)
    }

    /// Idle-exit when nothing uses the daemon: no clients AND no tabs. A live tab
    /// with no client attached keeps it up (the whole point). Cancels itself if a
    /// client/tab shows up during the grace window.
    fn maybe_schedule_exit(self: &Arc<Self>) {
        if self.clients.load(Ordering::SeqCst) != 0 || !self.tabs.lock().is_empty() {
            return;
        }
        let gen = self.generation.load(Ordering::SeqCst);
        let me = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(EMPTY_GRACE);
            if me.clients.load(Ordering::SeqCst) == 0
                && me.tabs.lock().is_empty()
                && me.generation.load(Ordering::SeqCst) == gen
            {
                eprintln!("[thel-daemon] idle past grace, exiting");
                std::process::exit(0);
            }
        });
    }
}

/// A random start for approval ids, so an answer meant for a daemon that
/// ended can't settle a request of the one after it. Under 2^53, which a
/// JavaScript number holds exactly.
fn first_approval_id() -> u64 {
    // Without /dev/urandom the ids start at 1, which only loses that guard.
    urandom().map_or(1, |b| (u64::from_le_bytes(b) >> 12).max(1))
}

/// A fresh terminal id: 128 random bits in hex.
fn new_id() -> std::io::Result<String> {
    Ok(urandom::<16>()?.iter().map(|x| format!("{x:02x}")).collect())
}

fn urandom<const N: usize>() -> std::io::Result<[u8; N]> {
    let mut b = [0u8; N];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
    Ok(b)
}

/// The tab, among `roots` (root pid to tab id), whose cgroup scope holds
/// `pid`. A scope the daemon shares (it runs in a thel terminal, and tabs that
/// got no scope of their own inherit it) says nothing about which tab.
#[cfg(target_os = "linux")]
fn tab_by_scope(pid: u32, roots: &HashMap<u32, String>) -> Option<String> {
    let scope = crate::cgroup::scope_of(pid)
        .filter(|s| crate::cgroup::scope_of(std::process::id()).as_ref() != Some(s))?;
    roots
        .iter()
        .find(|(&root, _)| crate::cgroup::scope_of(root).as_ref() == Some(&scope))
        .map(|(_, id)| id.clone())
}

#[cfg(not(target_os = "linux"))]
fn tab_by_scope(_pid: u32, _roots: &HashMap<u32, String>) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn parent_pid(pid: u32) -> Option<u32> {
    proc_stat(pid).map(|(parent, _)| parent)
}

#[cfg(target_os = "macos")]
fn parent_pid(pid: u32) -> Option<u32> {
    // SAFETY: proc_bsdinfo is plain data, so all zeroes is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: info is valid for writes of `size` bytes.
    let n = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        )
    };
    (n == size).then_some(info.pbi_ppid)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn parent_pid(_pid: u32) -> Option<u32> {
    None
}

/// SIGKILL every process in the shell's session -- foreground and background
/// jobs alike, whatever process group they're in -- then reap the shell so it
/// isn't a zombie. Killing the session (not just the process group) is what
/// reaches a job-control background job like `sleep 300 &`, which the shell puts
/// in its own group; killing them also closes the pts so a stuck tab_reader
/// unwinds. PTY children are session leaders (setsid), so the session id is the
/// child's pid.
fn kill_session_and_reap(child: &Arc<Mutex<Box<dyn Child + Send + Sync>>>) {
    let mut child = child.lock();
    if let Some(pid) = child.process_id() {
        kill_session(pid as i32);
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// SIGKILL every process whose session id is `sid`. kill() only reaches our own
/// processes (same uid), and only this shell's descendants share its session, so
/// this can't touch the daemon or another tab (each pty child is its own
/// session). A job that detached with setsid/nohup left the session and is
/// spared, matching a normal terminal.
fn kill_session(sid: i32) {
    // Never touch sessions 0/1 (kernel/init): a stray getsid() returning one of
    // those must not be read as a match and wipe out unrelated processes.
    if sid <= 1 {
        return;
    }
    for pid in all_pids() {
        if pid <= 1 {
            continue;
        }
        let session_id = unsafe { libc::getsid(pid) };
        if session_id > 0 && session_id == sid {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
}

/// Every process id on the system, the basis for the session-kill and
/// stray-daemon scans. Linux reads `/proc`; macOS asks the kernel via
/// `proc_listallpids`. Other unixes have no portable enumeration, so the scans
/// there become no-ops (the direct `child.kill()` still reaps the shell itself).
#[cfg(target_os = "linux")]
fn all_pids() -> Vec<i32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(|s| s.parse::<i32>().ok()))
        .collect()
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<i32> {
    // proc_listallpids(NULL, 0) reports how many pids exist; then we fetch them
    // into a buffer. Over-allocate a little since the set can grow between the
    // sizing call and the fetch.
    let n = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if n <= 0 {
        return Vec::new();
    }
    let cap = n as usize + 64;
    let mut pids = vec![0i32; cap];
    let bytes = (cap * std::mem::size_of::<i32>()) as libc::c_int;
    let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, bytes) };
    if got <= 0 {
        return Vec::new();
    }
    pids.truncate(got as usize);
    pids.retain(|&p| p > 0);
    pids
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn all_pids() -> Vec<i32> {
    Vec::new()
}

/// Tear a tab down once: remove it, kill its process group + reap, and tell
/// subscribers it exited. Guarded by the tabs-map removal, so the three paths
/// that can end a tab -- tab_reader's read EOF, the busy poller catching a shell
/// that exited while a grandchild held the pts, and an explicit Kill -- can all
/// call it and only the first wins.
fn finish_tab(daemon: &Arc<Daemon>, id: &str, code: Option<i32>) {
    // Before keep_exit, for a terminal `start` lists meanwhile.
    if let Some(t) = daemon.tabs.lock().get(id) {
        t.shared.lock().ended.get_or_insert(code);
    }
    // Before the tab goes, so a GUI opening it meanwhile finds either the tab
    // or its exit.
    daemon.keep_exit(id, code);
    let removed = daemon.tabs.lock().remove(id);
    let Some(t) = removed else {
        return; // already finished by another path
    };
    daemon.forget_tab(id);
    kill_session_and_reap(&t.child);
    let subs = t.shared.lock().subscribers.iter().map(|s| s.client.clone()).collect::<Vec<_>>();
    let ev = Arc::new(control_json(&Event::TabExited {
        id: id.to_string(),
        code,
    }));
    for c in &subs {
        c.enqueue(ev.clone());
    }
    daemon.maybe_schedule_exit();
}

/// Types what waits in `keys` into the tab until the tab is gone.
fn tab_typist(mut pty: std::fs::File, keys: &Keys, daemon: &Daemon) {
    loop {
        {
            let mut waiting = keys.waiting.lock();
            while waiting.is_empty() && !keys.closed.load(Ordering::SeqCst) {
                keys.changed.wait(&mut waiting);
            }
        }
        if keys.closed.load(Ordering::SeqCst) {
            return;
        }
        wait_ready(pty.as_raw_fd(), libc::POLLOUT);
        let _pass = daemon.gate.read();
        let mut waiting = keys.waiting.lock();
        match pty.write(waiting.as_slices().0) {
            Ok(n) => {
                waiting.drain(..n);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            // The terminal said it had room and took nothing: don't spin.
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                drop((waiting, _pass));
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                keys.closed.store(true, Ordering::SeqCst);
                return;
            }
        }
    }
}

fn set_nonblocking(fd: RawFd) -> io::Result<()> {
    // SAFETY: fcntl with these commands touches only the fd's flags.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Blocks until `fd` is ready for `events`, or its other end is gone.
fn wait_ready(fd: RawFd, events: libc::c_short) {
    let mut p = libc::pollfd { fd, events, revents: 0 };
    // SAFETY: p is one valid pollfd for the duration of the call.
    unsafe { libc::poll(&mut p, 1, -1) };
}

fn tab_reader(
    id: String,
    mut pty: std::fs::File,
    shared: Arc<Mutex<TabShared>>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    daemon: Arc<Daemon>,
) {
    let fd = pty.as_raw_fd();
    let mut buf = [0u8; 8192];
    loop {
        wait_ready(fd, libc::POLLIN);
        let _pass = daemon.gate.read();
        match pty.read(&mut buf) {
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
            Ok(0) | Err(_) => break,
            Ok(mut n) => {
                // A busy program arrives as many tiny reads; whatever else is
                // already readable joins this one, each costing a parse, a
                // frame and a write to every client otherwise.
                while n < buf.len() && readable_now(fd) {
                    match pty.read(&mut buf[n..]) {
                        Ok(0) | Err(_) => break,
                        Ok(k) => n += k,
                    }
                }
                // Update authoritative state and snapshot the subscriber list
                // under one lock; broadcast outside it.
                let subs = {
                    let mut sh = shared.lock();
                    // Capture normal-screen output for scrollback; skip while on
                    // the alt screen (the VTE snapshot covers that on reattach).
                    let was_alt = sh.parser.screen().alternate_screen();
                    sh.parser.process(&buf[..n]);
                    sh.last_output = Instant::now();
                    sh.tail = handoff::unfinished(&std::mem::take(&mut sh.tail), &buf[..n]);
                    let alt = sh.parser.screen().alternate_screen();
                    if !was_alt && !alt {
                        sh.scrollback.push(&buf[..n]);
                    }
                    sh.alt_image = alt && (sh.alt_image || starts_image(&buf[..n]));
                    sh.subscribers.iter().map(|s| s.client.clone()).collect::<Vec<_>>()
                };
                let frame = Arc::new(frame_bytes(OUTPUT, &id_payload(&id, &buf[..n])));
                for c in &subs {
                    c.enqueue(frame.clone());
                }
            }
        }
    }
    // Polled: wait() would hold the child's lock, which busy_monitor takes
    // under the tabs lock, while a process that closed its terminal runs on.
    let code = loop {
        match child.lock().try_wait() {
            Ok(Some(status)) => break Some(status.exit_code() as i32),
            Ok(None) => std::thread::sleep(EXIT_POLL),
            Err(_) => break None,
        }
    };
    eprintln!("[thel-daemon] tab {id} exited (code {code:?})");
    finish_tab(&daemon, &id, code);
}

/// Where a byte stream is, for finding the images in it.
#[derive(Clone, Copy, PartialEq)]
enum Scan {
    Text,
    Esc,
    /// In an OSC, with this many bytes of IIP matched.
    Osc(usize),
    /// In an image; `osc` when it is an iTerm2 one, which BEL ends too.
    Image { osc: bool },
}

/// What follows `ESC ]` in an iTerm2 inline image.
const IIP: &[u8] = b"1337;File=";

/// Whether `data` starts an inline image: iTerm2's, or any DCS string, as
/// sixel is. A start split between two chunks is missed.
fn starts_image(data: &[u8]) -> bool {
    data.windows(2).enumerate().any(|(i, w)| w == b"\x1bP" || (w == b"\x1b]" && data[i + 2..].starts_with(IIP)))
}

/// A tab's raw normal-screen output for a reattach: its newest bytes, no
/// more than `cap()` for `lines` lines of scrollback and the images in them.
struct Scrollback {
    bytes: VecDeque<u8>,
    lines: usize,
    // Output was dropped from the front, so the bytes may start inside a
    // program's redraw or after it set its input modes.
    cut: bool,
    // How many bytes were dropped from the front: the offset of bytes[0].
    start: usize,
    scan: Scan,
    // The images in `bytes`, by offset. One still arriving is the last, and
    // ends where the bytes do.
    images: VecDeque<std::ops::Range<usize>>,
}

impl Scrollback {
    fn new(lines: usize) -> Self {
        Self { bytes: VecDeque::new(), lines, cut: false, start: 0, scan: Scan::Text, images: VecDeque::new() }
    }

    /// Appends `data`, then drops the oldest bytes past the cap. Room is made
    /// first and growth stops at the cap, so a full tab holds the cap, not up
    /// to twice it.
    fn push(&mut self, data: &[u8]) {
        self.find_images(data);
        self.make_room(data.len());
        let max = self.cap();
        let skip = data.len().saturating_sub(max);
        self.cut |= skip > 0;
        self.start += skip;
        let data = &data[skip..];
        let need = self.bytes.len() + data.len();
        if need > self.bytes.capacity() {
            let cap = (self.bytes.capacity() * 2).clamp(need, max);
            self.bytes.reserve_exact(cap - self.bytes.len());
        }
        self.bytes.extend(data);
    }

    fn find_images(&mut self, data: &[u8]) {
        let base = self.start + self.bytes.len();
        for (i, &b) in data.iter().enumerate() {
            let at = base + i;
            let in_image = matches!(self.scan, Scan::Image { .. });
            let next = match (self.scan, b) {
                (_, 0x1b) => Scan::Esc,
                (Scan::Esc, b'P') => {
                    self.images.push_back(at - 1..at);
                    Scan::Image { osc: false }
                }
                (Scan::Esc, b']') => Scan::Osc(0),
                (Scan::Osc(n), b) if b == IIP[n] => {
                    if n + 1 < IIP.len() {
                        Scan::Osc(n + 1)
                    } else {
                        self.images.push_back(at - IIP.len() - 1..at);
                        Scan::Image { osc: true }
                    }
                }
                // CAN and SUB abort a string.
                (Scan::Image { .. }, 0x18 | 0x1a) | (Scan::Image { osc: true }, 0x07) => Scan::Text,
                (Scan::Image { osc }, _) => Scan::Image { osc },
                _ => Scan::Text,
            };
            if in_image && !matches!(next, Scan::Image { .. }) {
                if let Some(image) = self.images.back_mut() {
                    // The ESC of the `ESC \` that ends it is left out.
                    image.end = if b == 0x1b { at } else { at + 1 };
                }
            }
            self.scan = next;
        }
        if let (Scan::Image { .. }, Some(image)) = (self.scan, self.images.back_mut()) {
            image.end = base + data.len();
        }
    }

    /// Drops the oldest bytes until `more` new ones fit. An image goes whole,
    /// so the text before and after it keeps its share.
    fn make_room(&mut self, more: usize) {
        loop {
            let excess = (self.bytes.len() + more).saturating_sub(self.cap()).min(self.bytes.len());
            if excess == 0 {
                return;
            }
            let n = match self.images.front() {
                Some(i) if i.start <= self.start => i.end - self.start,
                Some(i) => excess.min(i.start - self.start),
                None => excess,
            };
            self.drop_front(n.min(self.bytes.len()));
        }
    }

    fn set_lines(&mut self, lines: usize) {
        self.lines = lines;
        self.make_room(0);
    }

    /// The most bytes this tab keeps, for its line count. Images come on top,
    /// so one bigger than all the lines' share is kept, and a few don't push
    /// the text out.
    fn cap(&self) -> usize {
        let images: usize = self.images.iter().map(|i| i.end - i.start.max(self.start)).sum();
        self.lines
            .saturating_mul(SCROLLBACK_BYTES_PER_LINE)
            .clamp(MIN_SCROLLBACK_BYTES, MAX_SCROLLBACK_BYTES)
            .saturating_add(images)
            .min(MAX_SCROLLBACK_BYTES)
    }

    fn drop_front(&mut self, n: usize) {
        self.cut |= n > 0;
        self.bytes.drain(..n);
        self.start += n;
        let arriving = matches!(self.scan, Scan::Image { .. });
        while self.images.front().is_some_and(|i| i.end <= self.start) && !(arriving && self.images.len() == 1) {
            self.images.pop_front();
        }
    }

    /// The bytes to replay, without the rest of an image whose start was
    /// dropped, which would show as text.
    fn kept(&self) -> Vec<u8> {
        let skip = match self.images.front() {
            Some(i) if i.start < self.start => i.end.saturating_sub(self.start),
            _ => 0,
        };
        self.bytes.iter().skip(skip).copied().collect()
    }
}

// ---- GUI side: one multiplexed connection per machine's daemon -------------

/// The machine a GUI call is for: None for this one, else an SSH target as
/// `ssh` takes it (a host or an alias from `~/.ssh/config`).
pub type Machine<'a> = Option<&'a str>;

struct DaemonClient {
    write: Mutex<Box<dyn Write + Send>>,
    routes: Arc<Mutex<HashMap<String, Channel<TermMsg>>>>,
    build: String,
    /// The `ssh` carrying a remote machine's connection.
    _ssh: Option<Ssh>,
}

impl DaemonClient {
    fn send_frame(&self, ty: u8, payload: &[u8]) -> Result<(), String> {
        let mut w = self.write.lock();
        write_frame(&mut *w, ty, payload).map_err(|e| e.to_string())
    }
}

/// An `ssh ... thel bridge` process, killed when dropped, which ends the
/// connection it carries.
struct Ssh(std::process::Child);

impl Drop for Ssh {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

type ClientCell = Arc<Mutex<Option<Arc<DaemonClient>>>>;

/// The machine's slot for its client. Each machine has its own lock, so an
/// `ssh` that hangs while connecting holds up only that machine.
fn client_cell(machine: Machine) -> ClientCell {
    static C: LazyLock<Mutex<HashMap<Option<String>, ClientCell>>> = LazyLock::new(Default::default);
    C.lock().entry(machine.map(String::from)).or_default().clone()
}

/// The machine's client, connecting first if it has none. Locally that also
/// starts the daemon when none runs.
fn client(machine: Machine) -> Result<Arc<DaemonClient>, String> {
    let cell = client_cell(machine);
    let mut g = cell.lock();
    if let Some(c) = g.as_ref() {
        return Ok(c.clone());
    }
    let c = match machine {
        None => {
            let (stream, build) = connect_or_spawn()?;
            let reader = stream.try_clone().map_err(|e| e.to_string())?;
            let c = start_client(reader, Box::new(stream), build, None, None);
            for cmd in SESSION_REPLAY.lock().commands() {
                // A failed send leaves this connection broken, and the next call
                // that uses it drops it and reconnects, which replays again.
                let _ = c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default());
            }
            c
        }
        // No session replay: the notes dir, window directory and session CLI
        // setting are this machine's.
        Some(target) => {
            if let Some((at, e)) = FAILED.lock().get(target) {
                if at.elapsed() < FAIL_FAST {
                    return Err(e.clone());
                }
            }
            let (r, w, build, ssh) = ssh_connect(target).inspect_err(|e| {
                FAILED.lock().insert(target.to_string(), (Instant::now(), e.clone()));
            })?;
            FAILED.lock().remove(target);
            let c = start_client(r, Box::new(w), build, machine, Some(ssh));
            for id in PENDING_KILLS.lock().remove(target).unwrap_or_default() {
                let cmd = Command::Kill { id };
                let _ = c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default());
            }
            c
        }
    };
    *g = Some(c.clone());
    Ok(c)
}

/// How long a failed connect to a machine answers every other open with its
/// error at once. The opens of a restore queue up behind one another, and
/// each would otherwise wait out its own `ssh` to a machine that is down.
const FAIL_FAST: Duration = Duration::from_secs(2);

/// The last failed connect per machine: when it ended, and its error.
static FAILED: LazyLock<Mutex<HashMap<String, (Instant, String)>>> = LazyLock::new(Default::default);

/// Tabs closed while their machine was unreachable, killed on the next connect.
static PENDING_KILLS: LazyLock<Mutex<HashMap<String, Vec<String>>>> = LazyLock::new(Default::default);

/// Kills sent to each machine lately, with when. A link that died is only
/// noticed after LINK_SILENCE, and a kill sent into it is lost: link_lost
/// queues these again. A kill of a tab that is gone does nothing.
static SENT_KILLS: LazyLock<Mutex<HashMap<String, Vec<(String, Instant)>>>> = LazyLock::new(Default::default);

fn kill_sent(machine: &str, id: &str) {
    let mut sent = SENT_KILLS.lock();
    let list = sent.entry(machine.to_string()).or_default();
    list.retain(|(_, at)| at.elapsed() < 2 * LINK_SILENCE);
    list.push((id.to_string(), Instant::now()));
}

/// Connects to `target`'s daemon if not connected yet, for the window to
/// reattach that machine's tabs. Returns the thel version running there.
/// Unlike an open, it always tries: the user may have asked for it.
pub fn connect(target: &str) -> Result<String, String> {
    FAILED.lock().remove(target);
    Ok(client(Some(target))?.build.clone())
}

/// Called when `machine`'s link ends: drops its client if `routes` are still
/// that client's, and tells each terminal routed through it.
fn link_lost(machine: &str, routes: &Arc<Mutex<HashMap<String, Channel<TermMsg>>>>) {
    let cell = client_cell(Some(machine));
    let gone = {
        let mut g = cell.lock();
        if g.as_ref().is_some_and(|c| Arc::ptr_eq(&c.routes, routes)) {
            g.take()
        } else {
            None
        }
    };
    if gone.is_some() {
        // The shared connection under a dead link is dead too, but lives on
        // until ssh's keepalive gives up, and the next connect would wait on
        // it. This closes thel's own one only, which may be left from before
        // the machine switched to ~/.ssh/config's, and never the user's.
        let target = machine.to_string();
        std::thread::spawn(move || control_shared_ssh(&target, "exit"));
    }
    drop(gone);
    if let Some(sent) = SENT_KILLS.lock().remove(machine) {
        let again = sent.into_iter().filter(|(_, at)| at.elapsed() < 2 * LINK_SILENCE).map(|(id, _)| id);
        PENDING_KILLS.lock().entry(machine.to_string()).or_default().extend(again);
    }
    let lost: Vec<_> = routes.lock().drain().map(|(_, ch)| ch).collect();
    for ch in lost {
        let _ = ch.send(TermMsg::Lost);
    }
}

/// The client for a call other than opening a terminal. Locally that is
/// [`client`]. A remote machine is only connected by [`open`], so a dead link
/// doesn't start an `ssh` per keystroke.
fn client_in_use(machine: Machine) -> Result<Arc<DaemonClient>, String> {
    match machine {
        None => client(None),
        Some(m) => client_cell(machine).lock().clone().ok_or_else(|| format!("not connected to {m}")),
    }
}

fn start_client(
    reader: impl Read + AsRawFd + Send + 'static,
    write: Box<dyn Write + Send>,
    build: String,
    machine: Machine,
    ssh: Option<Ssh>,
) -> Arc<DaemonClient> {
    let routes: Arc<Mutex<HashMap<String, Channel<TermMsg>>>> = Arc::new(Mutex::new(HashMap::new()));
    let read_routes = routes.clone();
    let remote = machine.is_some();
    let machine = machine.map(String::from);
    let silence = remote.then_some(LINK_SILENCE);
    std::thread::spawn(move || client_read_loop(reader, read_routes, BURST_WINDOW, machine, silence));
    let c = Arc::new(DaemonClient {
        write: Mutex::new(write),
        routes,
        build,
        _ssh: ssh,
    });
    if remote {
        let weak = Arc::downgrade(&c);
        std::thread::spawn(move || ping_link(weak));
    }
    c
}

/// How often a link to another machine is pinged, so a dead one goes quiet
/// in time for [`LINK_SILENCE`].
const LINK_PING: Duration = Duration::from_secs(5);

/// How long a link to another machine may stay silent before it counts as
/// lost. ssh's own keepalive takes about 45 s; typing into a dead link before
/// then is lost.
const LINK_SILENCE: Duration = Duration::from_secs(10);

/// Asks the daemon at the end of `client`'s link for something every
/// [`LINK_PING`] until the client is gone. Any query will do: the reply,
/// which the read loop ignores, is what keeps the link from looking silent.
/// The empty id names no tab, so the daemon only answers that it has none.
fn ping_link(client: std::sync::Weak<DaemonClient>) {
    let ping = serde_json::to_vec(&Command::Cwd { id: String::new() }).unwrap_or_default();
    loop {
        std::thread::sleep(LINK_PING);
        let Some(c) = client.upgrade() else { return };
        if c.send_frame(CONTROL, &ping).is_err() {
            return;
        }
    }
}

/// What [`handshake`] says when the other end stayed silent and printed
/// nothing. A `thel bridge` from this build prints why it is stuck, so
/// silence means it never started.
const NO_ANSWER: &str = "no answer from thel there, and nothing printed. Install the same thel build there as \
                         here: an older one may print nothing. If the builds match, a shell startup file there may \
                         read the input before thel starts";

/// What [`handshake`] says when the other end closed without an answer or
/// a word.
const CLOSED: &str = "the connection to thel there closed without an answer. Check that `thel --help` there \
                      lists bridge";

/// Sends the hello on a fresh connection and reads the answer: the daemon's
/// build, or why it refused, for the user. With `wait`, gives up when no
/// answer starts within it.
fn handshake<R: Read + AsRawFd>(r: &mut R, w: &mut impl Write, wait: Option<Duration>) -> Result<String, String> {
    write_frame(w, CONTROL, &serde_json::to_vec(&Hello::new()).unwrap_or_default()).map_err(|_| CLOSED.to_string())?;
    if wait.is_some_and(|wait| !readable_within(r.as_raw_fd(), wait)) {
        return Err(NO_ANSWER.into());
    }
    let (ty, p) = read_frame(r).map_err(|_| CLOSED.to_string())?;
    match (ty, parse_json::<HelloReply>(&p)) {
        (CONTROL, Some(reply)) if reply.ok => Ok(reply.build),
        (CONTROL, Some(reply)) if reply.version != Some(DAEMON_VERSION) => Err(format!(
            "thel there is {} with daemon version {}, this window needs {DAEMON_VERSION}; \
             update thel so both match",
            reply.build,
            reply.version.map_or("older than 1.0".into(), |v| v.to_string()),
        )),
        _ => Err("the thel daemon refused the connection".into()),
    }
}

/// How long `ssh` may take to reach a machine before giving up.
const SSH_CONNECT_TIMEOUT_SECS: u32 = 10;

/// How long the remote daemon may take to answer the hello: the SSH connect,
/// then starting the daemon there if none runs.
const BRIDGE_ANSWER: Duration = Duration::from_secs(20);

type Bridged = (std::process::ChildStdout, std::process::ChildStdin, String, Ssh);

// A non-login shell may not have where thel is installed on its PATH:
// ~/.local/bin, Homebrew's bins, or inside the macOS app. Unquoted, so it
// also fits inside the command="" of an authorized_keys line; an assignment
// is not split on spaces anyway.
const BRIDGE_COMMAND: &str =
    "PATH=$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/thel.app/Contents/MacOS exec thel bridge";

static MACHINE_KEYS: OnceLock<PathBuf> = OnceLock::new();

/// Sets the folder of thel's own SSH keys, one per machine (see
/// machine_key_setup). Called once at startup.
pub fn set_machine_keys_dir(dir: PathBuf) {
    let _ = MACHINE_KEYS.set(dir);
}

/// thel's key for `target` in `dir`, named after the target.
fn machine_key_in(dir: &Path, target: &str) -> PathBuf {
    dir.join(target.chars().map(|c| if c.is_ascii_alphanumeric() || "._@-".contains(c) { c } else { '_' }).collect::<String>())
}

/// The key thel logs in to a machine with: what ssh picks from the user's
/// config and agent, thel's own key (see machine_key_setup), or a key file.
#[derive(Serialize, Deserialize, Debug, PartialEq, Clone)]
#[serde(tag = "kind", content = "path", rename_all = "lowercase")]
pub enum KeyChoice {
    Ssh,
    Own,
    File(String),
}

/// How thel logs in to a machine: the key, a port when not ssh's, whether to
/// reuse `~/.ssh/config`'s ControlPath, and any extra environment variables
/// for terminals opened there.
#[derive(Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SshSettings {
    /// None when never chosen: thel's own key once it exists, else ssh's.
    #[serde(default)]
    pub key: Option<KeyChoice>,
    #[serde(default)]
    pub port: Option<u16>,
    /// Skip thel's private ControlMaster/ControlPath so `ssh` reuses an open
    /// shared connection from `~/.ssh/config` (only applies with `KeyChoice::Ssh`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub use_ssh_control_path: bool,
    /// Extra environment variables sent in thel's `Open` command (not via SSH
    /// `SetEnv`) when spawning terminals on this machine.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

/// A machine's SSH settings, with the key resolved, and whether thel's own
/// key for it exists.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MachineSsh {
    key: KeyChoice,
    port: Option<u16>,
    use_ssh_control_path: bool,
    env: BTreeMap<String, String>,
    own: bool,
}

/// Whether `s` reuses `~/.ssh/config`'s shared connection instead of thel's
/// private ControlPath. Only applies when using `KeyChoice::Ssh`.
fn uses_ssh_control_path(s: &SshSettings) -> bool {
    s.use_ssh_control_path && matches!(s.key, None | Some(KeyChoice::Ssh))
}

/// Whether `name` is a valid POSIX environment variable name.
fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false };
    (first.is_ascii_alphabetic() || first == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether `name` is reserved for thel's own terminal markers (`THEL`, `THEL_*`).
fn reserved_env_name(name: &str) -> bool {
    name == "THEL" || name.starts_with("THEL_")
}

fn settings_file_in(dir: &Path, target: &str) -> PathBuf {
    let mut p = machine_key_in(dir, target).into_os_string();
    p.push(".json");
    p.into()
}

fn ssh_settings_in(dir: &Path, target: &str) -> SshSettings {
    let mut s: SshSettings = std::fs::read(settings_file_in(dir, target))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if !cfg!(feature = "ssh-key-setup") && s.key == Some(KeyChoice::Own) {
        s.key = None;
    }
    if s.key.is_none() {
        let own = cfg!(feature = "ssh-key-setup") && machine_key_in(dir, target).exists();
        s.key = Some(if own { KeyChoice::Own } else { KeyChoice::Ssh });
    }
    s
}

/// Validates and normalizes `s` for `target`. A key file may start with `~/`
/// and must exist.
fn validate_ssh_settings(target: &str, mut s: SshSettings) -> Result<SshSettings, String> {
    if target.is_empty() || target.starts_with('-') || target.chars().any(char::is_whitespace) {
        return Err(format!("not an SSH host: {target:?}"));
    }
    if s.port == Some(0) {
        return Err("port 0 is not a port".into());
    }
    if !cfg!(feature = "ssh-key-setup") && matches!(s.key, Some(KeyChoice::Own)) {
        return Err("SSH key setup is disabled in this build".into());
    }
    if let Some(KeyChoice::File(p)) = &s.key {
        let p = p.trim();
        let p = match p.strip_prefix("~/") {
            Some(rest) => format!("{}/{rest}", std::env::var("HOME").map_err(|_| "HOME is not set")?),
            None => p.to_string(),
        };
        if !p.starts_with('/') {
            return Err(format!("{p}: give the key file's full path"));
        }
        if !Path::new(&p).is_file() {
            return Err(format!("{p}: no such file"));
        }
        s.key = Some(KeyChoice::File(p));
    }
    if !matches!(s.key, None | Some(KeyChoice::Ssh)) {
        s.use_ssh_control_path = false;
    }
    for (k, v) in &s.env {
        if !valid_env_name(k) {
            return Err(format!("not an environment variable name: {k:?}"));
        }
        if reserved_env_name(k) {
            return Err(format!("{k}: THEL and THEL_* are reserved for thel"));
        }
        if v.contains('\0') {
            return Err(format!("{k}: value cannot contain a NUL byte"));
        }
    }
    Ok(s)
}

/// Persists validated SSH settings `s` for `target` under `dir` (mode `0700`).
fn write_ssh_settings_in(dir: &Path, target: &str, s: &SshSettings) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("can't make {}: {e}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let json = serde_json::to_vec(s).map_err(|e| e.to_string())?;
    std::fs::write(settings_file_in(dir, target), json).map_err(|e| format!("can't save the SSH settings: {e}"))
}

/// Validates and saves `s` for `target` under `dir`.
#[cfg(test)]
fn set_ssh_settings_in(dir: &Path, target: &str, s: SshSettings) -> Result<(), String> {
    let s = validate_ssh_settings(target, s)?;
    write_ssh_settings_in(dir, target, &s)
}

/// The `-p` and `-i` options `ssh` needs to log in to `target` using `s`.
fn ssh_login_args_for(dir: &Path, target: &str, s: &SshSettings) -> Vec<String> {
    let mut args = vec![];
    if let Some(port) = s.port {
        args.extend(["-p".to_string(), port.to_string()]);
    }
    let key = match &s.key {
        Some(KeyChoice::Own) if cfg!(feature = "ssh-key-setup") => Some(machine_key_in(dir, target)).filter(|k| k.exists()),
        Some(KeyChoice::File(p)) => Some(PathBuf::from(p)),
        _ => None,
    };
    if let Some(key) = key {
        args.extend(["-o".into(), "IdentitiesOnly=yes".into(), "-i".into(), key.display().to_string()]);
    }
    args
}

/// The ssh options that log in to `target` as its settings say: the port,
/// and the key file, if any.
fn ssh_login_args(target: &str) -> Vec<String> {
    let Some(dir) = MACHINE_KEYS.get() else { return vec![] };
    ssh_login_args_for(dir, target, &ssh_settings_in(dir, target))
}

/// `target`'s SSH settings (see SshSettings).
pub fn machine_ssh(target: &str) -> Result<MachineSsh, String> {
    let dir = MACHINE_KEYS.get().ok_or("thel's config folder is not known")?;
    let s = ssh_settings_in(dir, target);
    let own = cfg!(feature = "ssh-key-setup") && machine_key_in(dir, target).exists();
    let use_ssh_control_path = uses_ssh_control_path(&s);
    Ok(MachineSsh {
        key: s.key.unwrap_or(KeyChoice::Ssh),
        port: s.port,
        use_ssh_control_path,
        env: s.env,
        own,
    })
}

/// Whether changing from `old` to `new` should stop thel's own private shared
/// SSH connection. When `old` already reused `~/.ssh/config`'s ControlPath,
/// thel has no private connection to stop.
fn should_stop_private_ssh(
    old: &SshSettings,
    old_args: &[String],
    new: &SshSettings,
    new_args: &[String],
    own_key_exists: bool,
) -> bool {
    if uses_ssh_control_path(old) {
        return false;
    }
    let setting_up = new.key == Some(KeyChoice::Own) && !own_key_exists;
    setting_up || old_args != new_args || uses_ssh_control_path(new)
}

/// Makes thel log in to `target` as `s` says from now on. A shared
/// connection already open keeps its login, so it stops taking new ones
/// when the port, key, or control-path mode changes.
pub fn set_machine_ssh(target: &str, s: SshSettings) -> Result<(), String> {
    let dir = MACHINE_KEYS.get().ok_or("thel's config folder is not known")?;
    let s = validate_ssh_settings(target, s)?;
    let old = ssh_settings_in(dir, target);
    let old_args = ssh_login_args_for(dir, target, &old);
    let new_args = ssh_login_args_for(dir, target, &s);
    let own_key_exists = machine_key_in(dir, target).exists();
    if should_stop_private_ssh(&old, &old_args, &s, &new_args, own_key_exists) {
        control_shared_ssh(target, "stop");
    }
    write_ssh_settings_in(dir, target, &s)
}

// Room OpenSSH needs under a ControlPath directory for "/ssh-%C" plus its
// 17-byte ".<16-random>" temporary bind suffix and the trailing NUL:
// "/ssh-" (5) + %C (40) + "." (1) + 16 + NUL (1) = 63 bytes.
const SSH_CONTROL_SUFFIX_BYTES: usize = 5 + 40 + 17 + 1;

/// Maximum length of a Unix domain socket path on this platform, including NUL.
fn sun_path_max() -> usize {
    // SAFETY: sockaddr_un is a plain C struct; zeroing it is valid.
    let dummy: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    dummy.sun_path.len()
}

/// Whether `dir` leaves room for OpenSSH's `ssh-%C.<16-rand>` socket bind.
fn ssh_control_dir_fits(dir: &Path, sun_path_len: usize) -> bool {
    dir.as_os_str().len().saturating_add(SSH_CONTROL_SUFFIX_BYTES) <= sun_path_len
}

/// Pure helper for [`ssh_control_dir`]: uses `runtime` when it fits within
/// `max_len`, else uses `fallback` (creating it mode `0700` when `create` is
/// true) and verifies ownership/permissions with [`dir_is_safe`].
fn ssh_control_dir_in(runtime: PathBuf, fallback: PathBuf, max_len: usize, create: bool) -> Option<PathBuf> {
    if ssh_control_dir_fits(&runtime, max_len) {
        return dir_is_safe(&runtime).then_some(runtime);
    }
    if !ssh_control_dir_fits(&fallback, max_len) {
        return None;
    }
    if create {
        use std::os::unix::fs::DirBuilderExt;
        let _ = std::fs::DirBuilder::new().mode(0o700).create(&fallback);
        if !dir_is_safe(&fallback) {
            eprintln!("[thel] {} has unsafe owner/perms; skipping private SSH ControlPath", fallback.display());
            return None;
        }
        return Some(fallback);
    }
    dir_is_safe(&fallback).then_some(fallback)
}

/// Directory for thel's private `ssh-%C` ControlPath sockets, verified owned by
/// us with mode `0700`. Uses `runtime_dir()` when short enough (e.g. Linux's
/// `/run/user/<uid>/thel`); falls back to `/tmp/<app>-<euid>` when `runtime_dir()`
/// would exceed `sockaddr_un.sun_path` (such as macOS's `/var/folders/.../T/thel`).
fn ssh_control_dir(create: bool) -> Option<PathBuf> {
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    // A fixed name, so each `ssh -O` finds it again with no state kept.
    // Another user who makes it first gets nothing: dir_is_safe refuses it,
    // and thel logs in without a shared connection.
    let fallback = PathBuf::from(format!("/tmp/{}-{uid}", app_dir_name()));
    ssh_control_dir_in(runtime_dir(), fallback, sun_path_max(), create)
}

/// Sends `op` ("stop" or "exit", see ssh's -O) to the shared SSH connection
/// to `target`. Fails when none is open, which is fine.
fn control_shared_ssh(target: &str, op: &str) {
    if let Some(dir) = ssh_control_dir(false) {
        let _ = std::process::Command::new("ssh")
            .args(["-O", op, "-o", "BatchMode=yes", "-o"])
            .arg(format!("ControlPath={}", dir.join("ssh-%C").display()))
            .args(ssh_login_args(target))
            .arg("--")
            .arg(target)
            .output();
    }
}

/// A key pair in the user's `~/.ssh`: the private half's path, its type, its
/// comment, and whether it needs a touch (a security key).
#[derive(Serialize, Debug, PartialEq)]
pub struct SshKey {
    path: String,
    kind: String,
    comment: String,
    touch: bool,
}

/// The key pairs in `~/.ssh`: each file with a `.pub` beside it.
pub fn ssh_keys() -> Vec<SshKey> {
    std::env::var("HOME").map(|h| ssh_keys_in(&Path::new(&h).join(".ssh"))).unwrap_or_default()
}

fn ssh_keys_in(dir: &Path) -> Vec<SshKey> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut keys: Vec<SshKey> = entries
        .filter_map(|e| {
            let path = e.ok()?.path();
            let private = PathBuf::from(path.to_str()?.strip_suffix(".pub")?);
            let public = std::fs::read_to_string(&path).ok()?;
            if !private.is_file() {
                return None;
            }
            let mut fields = public.split_whitespace();
            let kind = fields.next()?.to_string();
            fields.next()?;
            Some(SshKey {
                path: private.display().to_string(),
                touch: kind.starts_with("sk-"),
                kind,
                comment: fields.collect::<Vec<_>>().join(" "),
            })
        })
        .collect();
    keys.sort_by(|a, b| a.path.cmp(&b.path));
    keys
}

/// What setting up thel's key for a machine takes: the key's file, and the
/// command that puts its public half on the machine.
#[cfg(feature = "ssh-key-setup")]
#[derive(Serialize, Debug)]
pub struct KeySetup {
    pub key: String,
    /// The program and its arguments, to run in a terminal where the user
    /// answers ssh's own prompts: a password, a security key's touch, or
    /// trusting the machine's host key.
    pub command: Vec<String>,
}

// Reads the authorized_keys line from stdin on the machine and adds it,
// unless it is there already. $1 is the line, $2 the SSH target, $3 its
// port or empty.
#[cfg(feature = "ssh-key-setup")]
const INSTALL_SCRIPT: &str = r#"printf '%s\n' "$1" | ssh -T -o ControlPath=none -o RemoteCommand=none ${3:+-p "$3"} -- "$2" 'umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && read -r l && { grep -qxF "$l" ~/.ssh/authorized_keys || printf "%s\n" "$l" >> ~/.ssh/authorized_keys; }' && printf '\nDone: thel can now reach %s. Back in thel, press Test connection.\n' "$2""#;

/// Makes thel's own key for `target` in `dir`, unless it exists, and says how
/// to install it there. The key has no passphrase, so thel can log in
/// unattended, and the machine runs only `thel bridge` for it: no other
/// command, forwarding or terminal. It is used for every connection to that
/// target from then on.
#[cfg(feature = "ssh-key-setup")]
pub fn machine_key_setup(target: &str) -> Result<KeySetup, String> {
    let dir = MACHINE_KEYS.get().ok_or("thel's config folder is not known")?;
    key_setup_in(dir, target)
}

#[cfg(feature = "ssh-key-setup")]
fn key_setup_in(dir: &Path, target: &str) -> Result<KeySetup, String> {
    if target.is_empty() || target.starts_with('-') || target.chars().any(char::is_whitespace) {
        return Err(format!("not an SSH host: {target:?}"));
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("can't make {}: {e}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let key = machine_key_in(dir, target);
    if !key.exists() {
        let out = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "thel bridge", "-f"])
            .arg(&key)
            .output()
            .map_err(|e| format!("can't run ssh-keygen: {e}"))?;
        if !out.status.success() {
            return Err(format!("ssh-keygen failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
    }
    let public = std::fs::read_to_string(format!("{}.pub", key.display()))
        .map_err(|e| format!("can't read the key's public half: {e}"))?;
    let line = format!("restrict,command=\"{BRIDGE_COMMAND}\" {}", public.trim());
    let port = ssh_settings_in(dir, target).port.map(|p| p.to_string()).unwrap_or_default();
    Ok(KeySetup {
        key: key.display().to_string(),
        command: ["sh", "-c", INSTALL_SCRIPT, "thel-key-setup", &line, target, &port].map(String::from).into(),
    })
}

/// Reaches the daemon on `target` once, through its own `thel bridge`, and
/// returns the thel version running there, or why it could not.
pub fn test_machine(target: &str) -> Result<String, String> {
    ssh_connect(target).map(|(_, _, build, _)| build)
}

/// How `ssh_connect` multiplexes its SSH connection.
#[derive(Clone, Copy)]
enum ControlMode<'a> {
    /// Use thel's own ControlMaster socket inside `dir`.
    Private(&'a Path),
    /// Reuse an already-open ControlMaster from `~/.ssh/config`; never create
    /// one or prompt a security key when none is open.
    ReuseSshConfig,
    /// Leave Control* options to ssh's defaults (fallback when no safe,
    /// short-enough private socket directory is available).
    Default,
}

/// The arguments passed to `ssh` to run `thel bridge` on `target`.
fn ssh_connect_args(target: &str, control: ControlMode<'_>, login_args: Vec<String>) -> Vec<String> {
    let mut args = vec!["-T".to_string()];
    let timeout = format!("ConnectTimeout={SSH_CONNECT_TIMEOUT_SECS}");
    for opt in [
        "BatchMode=yes",
        // Ignore a RemoteCommand in ~/.ssh/config so ssh runs `thel bridge`.
        "RemoteCommand=none",
        "ServerAliveInterval=15",
        "ServerAliveCountMax=3",
        // Tabs not on screen still get all their output, which compresses well.
        "Compression=yes",
        timeout.as_str(),
    ] {
        args.extend(["-o".into(), opt.into()]);
    }
    match control {
        // One SSH connection carries the window's link and every query; it goes
        // in thel's private socket dir (see ssh_control_dir).
        ControlMode::Private(dir) => {
            let path = format!("ControlPath={}", dir.join("ssh-%C").display());
            for opt in ["ControlMaster=auto", "ControlPersist=60", path.as_str()] {
                args.extend(["-o".into(), opt.into()]);
            }
        }
        // Only attach to an open master from ~/.ssh/config: never become the
        // master (thel kills its ssh children) and fail fast without prompting
        // a security key if none is open yet.
        ControlMode::ReuseSshConfig => {
            for opt in ["ControlMaster=no", "PreferredAuthentications=none"] {
                args.extend(["-o".into(), opt.into()]);
            }
        }
        ControlMode::Default => {}
    }
    args.extend(login_args);
    args.extend(["--".into(), target.into(), BRIDGE_COMMAND.into()]);
    args
}

/// Runs `thel bridge` on `target` over SSH and handshakes through it. OpenSSH
/// does the auth, from the user's keys and `~/.ssh/config`; a key with a
/// passphrase must be in the agent, as nothing can ask for it.
fn ssh_connect(target: &str) -> Result<Bridged, String> {
    if target.is_empty() || target.starts_with('-') {
        return Err(format!("not an SSH host: {target:?}"));
    }
    let settings = MACHINE_KEYS.get().map(|dir| (dir, ssh_settings_in(dir, target)));
    let reuse = settings.as_ref().is_some_and(|(_, s)| uses_ssh_control_path(s));
    let control_dir = if reuse { None } else { ssh_control_dir(true) };
    let control = if reuse {
        ControlMode::ReuseSshConfig
    } else if let Some(dir) = control_dir.as_deref() {
        ControlMode::Private(dir)
    } else {
        ControlMode::Default
    };
    let login_args = match &settings {
        Some((dir, s)) => ssh_login_args_for(dir, target, s),
        None => vec![],
    };
    let mut cmd = std::process::Command::new("ssh");
    cmd.args(ssh_connect_args(target, control, login_args));
    let how = settings.as_ref().map(|(_, s)| login_note(s)).unwrap_or_default();
    bridge_over(cmd, BRIDGE_ANSWER).map_err(|e| {
        let e = if matches!(control, ControlMode::ReuseSshConfig) && e == NO_ANSWER {
            format!(
                "no answer over your shared SSH connection; if the network dropped, close it with `ssh -O exit {target}` and log in again, or check that the same thel build is installed there"
            )
        } else {
            e
        };
        format!("{target}{how}: {e}")
    })
}

/// The SSH setup thel logged in with, for an error: the port, key, or shared
/// connection mode when set in SSH setup, as " (port 221, thel's own key)",
/// else "".
fn login_note(s: &SshSettings) -> String {
    let key = match &s.key {
        Some(KeyChoice::Own) => Some("thel's own key".to_string()),
        Some(KeyChoice::File(p)) => Some(format!("key {p}")),
        _ if uses_ssh_control_path(s) => Some("SSH config's shared connection".to_string()),
        _ => None,
    };
    let parts: Vec<String> = s.port.map(|p| format!("port {p}")).into_iter().chain(key).collect();
    if parts.is_empty() { String::new() } else { format!(" ({})", parts.join(", ")) }
}

/// Runs `cmd`, which must end in a `thel bridge`, and handshakes through it,
/// waiting up to `wait` for the answer. Fails with ssh's own message (what it
/// printed on stderr) when the bridge never answers.
fn bridge_over(mut cmd: std::process::Command, wait: Duration) -> Result<Bridged, String> {
    use io::BufRead;
    use std::process::Stdio;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("could not run ssh: {e}"))?;
    let (Some(mut w), Some(mut r)) = (child.stdin.take(), child.stdout.take()) else {
        return Err("could not run ssh".into());
    };
    // Read for the whole life of the process, so ssh never blocks on a full
    // pipe or dies on a closed one. The start is kept to explain a failure.
    let why = Arc::new(Mutex::new(String::new()));
    let (ended, wait_end) = std::sync::mpsc::channel::<()>();
    if let Some(stderr) = child.stderr.take() {
        let why = why.clone();
        std::thread::spawn(move || {
            for line in io::BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[thel] ssh: {line}");
                let mut why = why.lock();
                if why.len() < 2048 {
                    why.push_str(&line);
                    why.push('\n');
                }
            }
            drop(ended);
        });
    }
    let ssh = Ssh(child);
    match handshake(&mut r, &mut w, Some(wait)) {
        Ok(build) => Ok((r, w, build, ssh)),
        Err(e) => {
            drop(ssh);
            // A process ssh left behind (a shared-connection master) can hold
            // stderr open, so don't wait for its end for long.
            let _ = wait_end.recv_timeout(Duration::from_millis(500));
            let why = why.lock().trim().to_string();
            Err(if (e == NO_ANSWER || e == CLOSED) && !why.is_empty() { why } else { e })
        }
    }
}

/// On a write/connection error, drop the machine's client `c` so the next
/// call reconnects (and locally, respawns the daemon if it died). A newer
/// client that already took its place stays.
fn on_client_error(machine: Machine, c: &Arc<DaemonClient>, res: Result<(), String>) -> Result<(), String> {
    if res.is_err() {
        let cell = client_cell(machine);
        let mut g = cell.lock();
        if g.as_ref().is_some_and(|now| Arc::ptr_eq(now, c)) {
            *g = None;
        }
    }
    res
}

/// Establish the daemon connection at GUI startup (spawning if needed) and keep
/// it open for the GUI's lifetime. Returns the daemon's build string.
pub fn ensure() -> Result<String, String> {
    Ok(client(None)?.build.clone())
}

/// Merges a remote machine's saved environment variables underneath `opts_env`,
/// so terminal-specific variables (such as `THEL_PORT`) still take precedence.
fn merge_machine_env(
    machine: Machine,
    keys_dir: Option<&Path>,
    opts_env: Option<&HashMap<String, String>>,
) -> Option<HashMap<String, String>> {
    let mut merged: HashMap<String, String> = match (machine, keys_dir) {
        (Some(target), Some(dir)) => ssh_settings_in(dir, target)
            .env
            .into_iter()
            .filter(|(k, v)| valid_env_name(k) && !reserved_env_name(k) && !v.contains('\0'))
            .collect(),
        _ => HashMap::new(),
    };
    if let Some(env) = opts_env {
        merged.extend(env.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    (!merged.is_empty()).then_some(merged)
}

/// Open (or reattach to) a tab for `opts.id` on `opts.machine`, routing its
/// output to `on_data`.
pub fn open(opts: &CreateOpts, on_data: Channel<TermMsg>) -> Result<(), String> {
    let machine = opts.machine.as_deref();
    let c = client(machine)?;
    c.routes.lock().insert(opts.id.clone(), on_data);
    let env = merge_machine_env(machine, MACHINE_KEYS.get().map(PathBuf::as_path), opts.env.as_ref());
    let cmd = Command::Open {
        id: opts.id.clone(),
        command: opts.command.clone(),
        args: opts.args.clone(),
        cwd: opts.cwd.clone(),
        env,
        cols: opts.cols,
        rows: opts.rows,
        replay: opts.replay,
        scrollback: opts.scrollback,
    };
    let res = c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default());
    if res.is_err() {
        c.routes.lock().remove(&opts.id);
    }
    on_client_error(machine, &c, res)
}

pub fn input(machine: Machine, id: &str, data: &[u8]) -> Result<(), String> {
    let c = client_in_use(machine)?;
    on_client_error(machine, &c, c.send_frame(INPUT, &id_payload(id, data)))
}

pub fn resize(machine: Machine, id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let c = client_in_use(machine)?;
    let cmd = Command::Resize {
        id: id.to_string(),
        cols,
        rows,
    };
    on_client_error(machine, &c, c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default()))
}

/// The user is back at tab `id` in this window, which gives the tab the
/// window's size again.
pub fn use_size(machine: Machine, id: &str) -> Result<(), String> {
    let c = client_in_use(machine)?;
    let cmd = Command::Use { id: id.to_string() };
    on_client_error(machine, &c, c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default()))
}

/// Stop receiving a tab's output but leave it running (pane unmount / app quit).
pub fn detach(machine: Machine, id: &str) -> Result<(), String> {
    let c = client_in_use(machine)?;
    c.routes.lock().remove(id);
    let cmd = Command::Detach { id: id.to_string() };
    on_client_error(machine, &c, c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default()))
}

/// Terminate a tab's process and forget it (the user closed the tab, or the
/// window it belonged to). Without an established connection there is no daemon
/// holding the tab, so this is a no-op rather than a reason to spawn one.
/// A remote tab closed while its machine is unreachable is killed on the
/// next connect to it.
pub fn kill(machine: Machine, id: &str) -> Result<(), String> {
    let cached = client_cell(machine).lock().clone();
    let Some(c) = cached else {
        if let Some(m) = machine {
            PENDING_KILLS.lock().entry(m.to_string()).or_default().push(id.to_string());
        }
        return Ok(());
    };
    c.routes.lock().remove(id);
    let cmd = Command::Kill { id: id.to_string() };
    let sent = c.send_frame(CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default());
    match (&sent, machine) {
        (Err(_), Some(m)) => PENDING_KILLS.lock().entry(m.to_string()).or_default().push(id.to_string()),
        (Ok(()), Some(m)) => kill_sent(m, id),
        _ => {}
    }
    on_client_error(machine, &c, sent)
}

/// Connect, handshake, send one command. A short-lived connection of its own
/// (like probe_existing) so a reply doesn't have to be correlated against the
/// long-lived client's multiplexed output stream. Errors carry a message for
/// the user.
fn query_send(cmd: &Command) -> Result<UnixStream, String> {
    let hung_up = |_| "the thel daemon hung up".to_string();
    let mut stream =
        UnixStream::connect(socket_path()).map_err(|_| "no thel daemon to talk to; is thel running?")?;
    let hello = serde_json::to_vec(&Hello::new()).unwrap_or_default();
    write_frame(&mut stream, CONTROL, &hello).map_err(hung_up)?;
    match read_frame(&mut stream) {
        // A daemon speaking another protocol rejects the hello, so this returns
        // rather than waiting on a reply it would never send. The GUI's skew
        // prompt is what resolves that.
        Ok((CONTROL, p)) => match parse_json::<HelloReply>(&p) {
            Some(r) if r.ok => {}
            Some(HelloReply { error: Some(e), .. }) => return Err(format!("{e}; restart thel to update its daemon")),
            _ => return Err("the thel daemon refused the connection".into()),
        },
        _ => return Err("the thel daemon hung up".into()),
    }
    let payload = serde_json::to_vec(cmd).unwrap_or_default();
    write_frame(&mut stream, CONTROL, &payload).map_err(hung_up)?;
    Ok(stream)
}

/// Ask the daemon one command and decode the reply it sends back.
fn query<T: DeserializeOwned>(cmd: &Command) -> Result<T, String> {
    let mut stream = query_send(cmd)?;
    match read_frame(&mut stream) {
        Ok((CONTROL, p)) => parse_json::<T>(&p).ok_or_else(|| "garbled reply".into()),
        _ => Err("the thel daemon hung up".into()),
    }
}

/// [`query`] on `machine`. A remote machine must be connected already, so a
/// poll of one that is down doesn't start an `ssh` each time.
// ponytail: one `ssh` per remote query, cheap over the shared SSH connection;
// a second long-lived link per machine if the usage panel's poll shows up.
fn query_on<T: DeserializeOwned>(machine: Machine, cmd: &Command) -> Result<T, String> {
    let Some(target) = machine else { return query(cmd) };
    if client_cell(machine).lock().is_none() {
        return Err(format!("not connected to {target}"));
    }
    let (mut r, mut w, _, _ssh) = ssh_connect(target)?;
    write_frame(&mut w, CONTROL, &serde_json::to_vec(cmd).unwrap_or_default()).map_err(|e| e.to_string())?;
    match read_frame(&mut r) {
        Ok((CONTROL, p)) => parse_json::<T>(&p).ok_or_else(|| "garbled reply".into()),
        _ => Err(format!("thel on {target} hung up")),
    }
}

/// Busy state of every daemon tab, for the GUI's working-dot poll. Empty on any
/// error rather than failing the whole status poll.
pub fn statuses(machine: Machine) -> std::collections::HashMap<String, bool> {
    query_on::<StatusReply>(machine, &Command::Status)
        .map(|r| r.busy)
        .unwrap_or_default()
}

/// CPU time and memory of every daemon tab, and the listening ports of the tabs
/// with any, for the GUI's usage panel. Empty on any error, so the panel shows
/// the terminals without numbers rather than failing.
pub fn usages(
    machine: Machine,
) -> (
    std::collections::HashMap<String, crate::pty::Usage>,
    std::collections::HashMap<String, Vec<crate::pty::ListenPort>>,
) {
    query_on::<UsageReply>(machine, &Command::Usage)
        .map(|r| (r.usage, r.ports))
        .unwrap_or_default()
}

/// Where a daemon-owned tab's shell currently is.
pub fn cwd(machine: Machine, id: &str) -> Option<String> {
    query_on::<CwdReply>(machine, &Command::Cwd { id: id.to_string() }).ok()?.cwd
}

/// Stops (SIGTERM) `pid` if it listens on a port in tab `id`'s process tree.
/// Errors carry a message for the user.
pub fn stop_listener(machine: Machine, id: &str, pid: u32) -> Result<(), String> {
    let cmd = Command::StopListener { id: id.to_string(), pid };
    let reply = query_on::<StopReply>(machine, &cmd).map_err(|_| "The terminal daemon did not answer")?;
    reply.error.map_or(Ok(()), Err)
}

/// Why a session can't close: sessions and their notes are the windows'.
const NO_TERMINAL: &str = "no terminal by that id";
const NO_WINDOW_TO_CLOSE: &str = "no thel window is open to close it";

/// What `thel session` answers while the user has it turned off.
const SESSION_CLI_OFF: &str =
    "thel session is off. Turn on \"Let programs in terminals use thel session\" in thel's Settings > Sessions";

/// What this GUI told the daemon for `thel session`. A daemon that was
/// restarted, or that dropped the old connection, knows none of it, so each new
/// connection sends it again.
#[derive(Default)]
struct SessionReplay {
    notes_dir: Option<PathBuf>,
    /// Each window's last report. A window that left keeps its empty one, so
    /// a daemon that missed it still drops that window's sessions.
    directory: Directory,
    session_cli: bool,
}

impl SessionReplay {
    fn commands(&self) -> Vec<Command> {
        let mut cmds: Vec<Command> = self
            .directory
            .iter()
            .map(|(window, sessions)| Command::Directory {
                window: window.clone(),
                sessions: sessions.clone(),
            })
            .collect();
        cmds.extend(self.notes_dir.clone().map(|notes_dir| Command::Watch { notes_dir }));
        // Off too: a daemon that kept running may still have it on.
        cmds.push(Command::SessionCli { enabled: self.session_cli });
        cmds
    }
}

static SESSION_REPLAY: LazyLock<Mutex<SessionReplay>> = LazyLock::new(Default::default);

/// The app the GUI's connection hands `thel session` events to.
static SESSION_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

fn session_event(name: &'static str, payload: impl Serialize) {
    if let (Some(app), Ok(v)) = (SESSION_APP.get(), serde_json::to_value(payload)) {
        // Fails only once the app is shutting down, when no window is left to
        // show it; the daemon keeps what waits for the next start.
        let _ = tauri::Emitter::emit(app, name, v);
    }
}

/// Sends `cmd` on the GUI's connection.
fn send_command(cmd: &Command) -> Result<(), String> {
    let c = client(None)?;
    on_client_error(None, &c, c.send_frame(CONTROL, &serde_json::to_vec(cmd).unwrap_or_default()))
}

/// Has the daemon send this GUI `thel session` events: every terminal started
/// for it, every approval to ask (the waiting ones first) and every notes
/// change. `notes_dir` is where the GUI keeps session notes. The first call's
/// `app` gets them all; later calls just replay what is waiting.
pub fn watch(notes_dir: PathBuf, app: tauri::AppHandle) -> Result<(), String> {
    // Already set by an earlier call, which keeps getting them.
    let _ = SESSION_APP.set(app);
    SESSION_REPLAY.lock().notes_dir = Some(notes_dir.clone());
    send_command(&Command::Watch { notes_dir })
}

/// Passes on the user's answer to a sandboxed caller's request.
pub fn answer(req: u64, allow: bool, remember: bool) -> Result<(), String> {
    send_command(&Command::Answer { req, allow, remember })
}

/// Reports a window's sessions, so `thel session` can find and list them.
pub fn report_sessions(window: String, sessions: Vec<DirSession>) -> Result<(), String> {
    // Sent under the replay lock, so two reports reach the daemon in the order
    // they were recorded and the last one wins on both sides. The client
    // comes first: a reconnect takes the replay lock after the client's.
    let c = client(None)?;
    let mut replay = SESSION_REPLAY.lock();
    replay.directory.insert(window.clone(), sessions.clone());
    let res = c.send_frame(CONTROL, &serde_json::to_vec(&Command::Directory { window, sessions }).unwrap_or_default());
    drop(replay);
    on_client_error(None, &c, res)
}

/// Tells the daemon whether programs in the tabs may use `thel session`.
pub fn allow_session_cli(enabled: bool) -> Result<(), String> {
    // Sent under the replay lock, for the same reason as report_sessions.
    let c = client(None)?;
    let mut replay = SESSION_REPLAY.lock();
    replay.session_cli = enabled;
    let res = c.send_frame(CONTROL, &serde_json::to_vec(&Command::SessionCli { enabled }).unwrap_or_default());
    drop(replay);
    // It says what programs may do, so a failed send reconnects now, which
    // sends it again, rather than with whatever the GUI sends next.
    on_client_error(None, &c, res).or_else(|e| client(None).map(drop).map_err(|_| e))
}

/// Send a `thel session` request and wait for the daemon's answer.
pub fn session_request(req: &Request) -> Result<Reply, String> {
    query(&Command::Session { req: req.clone() })
}

/// How long `thel attach` waits for the daemon's first answer. A daemon that
/// predates attach ignores the command and never answers.
const ATTACH_REPLY_TIMEOUT: Duration = Duration::from_secs(5);

const OLD_DAEMON: &str = "the thel daemon did not answer; it may predate `thel attach`, so restart thel to update it";

/// The daemon's first frame after a command `thel attach` sent, which an
/// old daemon never sends.
fn first_frame(fd: RawFd, r: &mut impl Read) -> Result<(u8, Vec<u8>), String> {
    if !readable_within(fd, ATTACH_REPLY_TIMEOUT) {
        return Err(OLD_DAEMON.into());
    }
    read_frame(r).map_err(|_| "the thel daemon hung up".to_string())
}

/// Every running tab, for `thel attach`. Never starts a daemon.
pub fn terminals() -> Result<Vec<TerminalInfo>, String> {
    let mut stream = query_send(&Command::Terminals)?;
    match first_frame(stream.as_raw_fd(), &mut stream)? {
        (CONTROL, p) => match parse_json::<TerminalsReply>(&p) {
            Some(TerminalsReply { error: Some(e), .. }) => Err(e),
            Some(r) => Ok(r.terminals),
            None => Err("garbled reply".into()),
        },
        _ => Err("garbled reply".into()),
    }
}

/// A `thel attach` connection to one tab. Dropping it detaches; the tab
/// then fits the clients left.
pub struct Attached {
    to: Box<dyn Write + Send>,
    from: Option<Box<dyn Link>>,
    end: Ending,
    id: String,
}

/// What an attached tab reads from.
trait Link: Read + AsRawFd + Send {}
impl<T: Read + AsRawFd + Send> Link for T {}

/// What ends an attached tab's connection, and with it the reader's wait.
enum Ending {
    Here(UnixStream),
    There { _ssh: Ssh },
}

/// What an attached tab sends that `thel attach` acts on.
pub enum AttachEvent {
    /// Bytes the program printed; the first ones redraw its screen.
    Output(Vec<u8>),
    /// The program ended, with its exit status if it had one.
    Exited(Option<i32>),
    /// The daemon refused the attach, e.g. for an id it doesn't run.
    Error(String),
    /// Whether the tab has this client's size, or another client's.
    #[cfg_attr(not(feature = "browser-access"), allow(dead_code))]
    Fit(bool),
}

/// Subscribes to running tab `id` on `machine` at `cols` x `rows`. Never
/// starts a daemon. Another machine must be one the window is connected to.
pub fn attach(machine: Machine, id: &str, cols: u16, rows: u16) -> Result<Attached, String> {
    let cmd = Command::Attach { id: id.to_string(), cols, rows };
    let Some(target) = machine else {
        let stream = query_send(&cmd)?;
        let clone = |s: &UnixStream| s.try_clone().map_err(|e| e.to_string());
        let (to, from) = (Box::new(clone(&stream)?), Box::new(clone(&stream)?));
        return Ok(Attached { to, from: Some(from), end: Ending::Here(stream), id: id.to_string() });
    };
    // As in query_on: a machine the window lost is not dialed again from here.
    if client_cell(machine).lock().is_none() {
        return Err(format!("not connected to {target}"));
    }
    let (r, w, _, ssh) = ssh_connect(target)?;
    attach_over(r, w, ssh, &cmd, id).map_err(|_| format!("thel on {target} hung up"))
}

fn attach_over(r: impl Link + 'static, mut w: impl Write + Send + 'static, ssh: Ssh, cmd: &Command, id: &str) -> io::Result<Attached> {
    write_frame(&mut w, CONTROL, &serde_json::to_vec(cmd).unwrap_or_default())?;
    Ok(Attached { to: Box::new(w), from: Some(Box::new(r)), end: Ending::There { _ssh: ssh }, id: id.to_string() })
}

impl Attached {
    /// Types `data` into the tab.
    pub fn input(&mut self, data: &[u8]) -> io::Result<()> {
        write_frame(&mut self.to, INPUT, &id_payload(&self.id, data))
    }

    /// Tells the daemon this client's new size; see fit for how it counts.
    pub fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        let cmd = Command::Resize { id: self.id.clone(), cols, rows };
        write_frame(&mut self.to, CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default())
    }

    /// Gives the tab this client's size again, as typing would.
    #[cfg(feature = "browser-access")]
    pub fn use_size(&mut self) -> io::Result<()> {
        let cmd = Command::Use { id: self.id.clone() };
        write_frame(&mut self.to, CONTROL, &serde_json::to_vec(&cmd).unwrap_or_default())
    }

    /// The handle that reads what the tab sends, for another thread. Err
    /// once taken.
    pub fn reader(&mut self) -> io::Result<AttachReader> {
        let stream = self.from.take().ok_or_else(|| io::Error::other("the reader was taken"))?;
        Ok(AttachReader { stream, id: self.id.clone(), answered: false })
    }
}

impl Drop for Attached {
    fn drop(&mut self) {
        // Dropping an Ssh kills it, which ends the reader's wait too.
        if let Ending::Here(s) = &self.end {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
}

/// Reads an attached tab's output and its end.
pub struct AttachReader {
    stream: Box<dyn Link>,
    id: String,
    answered: bool,
}

impl AttachReader {
    /// The next output or end of the tab, skipping events attach doesn't
    /// show. Err when the daemon hangs up, or doesn't answer at first.
    pub fn next(&mut self) -> Result<AttachEvent, String> {
        loop {
            let frame = if self.answered {
                read_frame(&mut self.stream).map_err(|_| "the thel daemon hung up".to_string())?
            } else {
                first_frame(self.stream.as_raw_fd(), &mut self.stream)?
            };
            self.answered = true;
            match frame {
                (OUTPUT, p) => match parse_id_payload(&p) {
                    Some((id, data)) if id == self.id => return Ok(AttachEvent::Output(data.to_vec())),
                    _ => {}
                },
                (CONTROL, p) => match parse_json::<Event>(&p) {
                    Some(Event::TabExited { id, code }) if id == self.id => return Ok(AttachEvent::Exited(code)),
                    Some(Event::Error { id, message }) if id == self.id => return Ok(AttachEvent::Error(message)),
                    Some(Event::TabFit { id, fits }) if id == self.id => return Ok(AttachEvent::Fit(fits)),
                    _ => {}
                },
                _ => {}
            }
        }
    }
}

/// Post a notification for `id` through the daemon (out-of-band, no tty needed).
/// Returns whether it was handed off, which says the daemon accepted the frame,
/// not that it owns the tab. Used by `thel notify` when a daemon is running.
pub fn send_notify(id: &str, message: &str) -> bool {
    send_agent_notify(id, message, "")
}

/// Like [`send_notify`], for an agent's hook that reports its turn `event`
/// (see Command::Notify). A daemon too old to know events shows `message`.
pub fn send_agent_notify(id: &str, message: &str, event: &str) -> bool {
    query_send(&Command::Notify {
        id: id.to_string(),
        message: message.to_string(),
        turn: event.to_string(),
    })
    .is_ok()
}

// Output one IPC message carries at most, and the read buffer's size. Each
// message costs the webview an eval, plus a fetch once it is over 8 KB, and a
// burst arrives as tiny PTY reads: `seq` alone made over 100k messages a second.
const COALESCE_MAX: usize = 256 * 1024;

// How long output that follows a send within this window may wait for more.
// Output after a pause, such as the echo of a keystroke, still goes at once.
const BURST_WINDOW: Duration = Duration::from_millis(1);

/// Whether `buf` starts with a whole frame, so reading it cannot block.
fn whole_frame_buffered(buf: &[u8]) -> bool {
    buf.len() >= 5 && buf.len() - 5 >= u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize
}

/// Whether `fd` is readable without waiting.
fn readable_now(fd: RawFd) -> bool {
    let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    // SAFETY: p is one valid pollfd for the duration of the call.
    unsafe { libc::poll(&mut p, 1, 0) > 0 && p.revents & libc::POLLIN != 0 }
}

/// Whether `fd` turns readable within `timeout`, rounded up to a millisecond.
fn readable_within(fd: RawFd, timeout: Duration) -> bool {
    let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    let ms = timeout.as_millis().clamp(1, i32::MAX as u128) as i32;
    // SAFETY: p is one valid pollfd for the duration of the call.
    unsafe { libc::poll(&mut p, 1, ms) > 0 }
}

/// A link's reader that fails with TimedOut once it has had nothing to
/// read for `silence`, mid-frame too.
struct Quiet<R> {
    r: R,
    silence: Option<Duration>,
    /// The machine at the other end, for the log.
    name: String,
}

impl<R: Read + AsRawFd> Read for Quiet<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(s) = self.silence.filter(|&s| !readable_within(self.r.as_raw_fd(), s)) {
            eprintln!("[thel] {} silent for {s:?}; its link counts as lost", self.name);
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.r.read(buf)
    }
}

/// Routes one daemon connection's frames to its terminals until it ends.
/// `machine` is the SSH target for another machine's daemon, None for this
/// one's.
fn client_read_loop(
    r: impl Read + AsRawFd,
    routes: Arc<Mutex<HashMap<String, Channel<TermMsg>>>>,
    window: Duration,
    machine: Option<String>,
    silence: Option<Duration>,
) {
    let local = machine.is_none();
    let fd = r.as_raw_fd();
    let name = machine.clone().unwrap_or_default();
    let mut r = io::BufReader::with_capacity(COALESCE_MAX, Quiet { r, silence, name });
    let mut last_flush = Instant::now() - window;
    let mut first_pending = Instant::now();
    // Per-tab UTF-8 carry: tabs interleave on this one connection, so a
    // multibyte char split across OUTPUT frames must be reassembled per id.
    let mut carries: HashMap<String, Vec<u8>> = HashMap::new();
    // Output read but not sent yet, per tab, with the channel the tab had
    // when its first frame came. It goes out once no whole frame is left in
    // the buffer and no burst is on, and before any event, so a tab's output
    // still comes before its exit.
    let mut pending: Vec<(String, Channel<TermMsg>, String)> = Vec::new();
    let mut pending_len = 0;
    loop {
        let frame = read_frame(&mut r);
        if let Ok((OUTPUT, p)) = &frame {
            if let Some((id, data)) = parse_id_payload(p) {
                let text = decode_utf8_stream(carries.entry(id.clone()).or_default(), data);
                if !text.is_empty() {
                    pending_len += text.len();
                    if pending.is_empty() {
                        first_pending = Instant::now();
                    }
                    if let Some((_, _, buf)) = pending.iter_mut().find(|(i, _, _)| *i == id) {
                        buf.push_str(&text);
                    } else if let Some(ch) = routes.lock().get(&id) {
                        pending.push((id, ch.clone(), text));
                    }
                }
            }
            if pending_len < COALESCE_MAX && whole_frame_buffered(r.buffer()) {
                continue;
            }
            // Mid-burst (a flush went out under a window ago), wait out the
            // window for more output.
            if pending_len > 0 && pending_len < COALESCE_MAX && first_pending.duration_since(last_flush) < window {
                let left = window.saturating_sub(first_pending.elapsed());
                if !left.is_zero() && (!r.buffer().is_empty() || readable_within(fd, left)) {
                    continue;
                }
            }
        }
        if !pending.is_empty() {
            last_flush = Instant::now();
        }
        for (_, ch, data) in pending.drain(..) {
            let _ = ch.send(TermMsg::Data { data });
        }
        pending_len = 0;
        match frame {
            Ok((OUTPUT, _)) => {}
            Ok((CONTROL, p)) => match parse_json::<Event>(&p) {
                Some(Event::TabExited { id, code }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Exit { code });
                    }
                    routes.lock().remove(&id);
                    carries.remove(&id);
                }
                Some(Event::TabBusy { id, busy }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Busy { busy });
                    }
                }
                Some(Event::TabNotify { id, message, turn }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Notify { message, event: turn });
                    }
                }
                Some(Event::TabPorts { id, ports }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Ports { ports });
                    }
                }
                Some(Event::TabIdle { id, idle }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Idle { idle });
                    }
                }
                Some(Event::TabFit { id, fits }) => {
                    if let Some(ch) = routes.lock().get(&id) {
                        let _ = ch.send(TermMsg::Fit { fits });
                    }
                }
                Some(Event::Error { id, message }) => {
                    eprintln!("[thel] daemon error for {id}: {message}");
                }
                // `thel session` is this machine's alone; another machine's
                // events would name sessions and notes this window doesn't have.
                Some(
                    Event::Adopt { .. }
                    | Event::Claimed { .. }
                    | Event::Approve { .. }
                    | Event::Resolved { .. }
                    | Event::Note(_)
                    | Event::Close(_),
                ) if !local => {}
                Some(Event::Adopt { adopt }) => session_event("thel-session-adopt", adopt),
                Some(Event::Claimed { terminal }) => session_event("thel-session-claimed", terminal),
                Some(Event::Approve { approval }) => session_event("thel-session-approve", approval),
                Some(Event::Resolved { req }) => session_event("thel-session-resolved", req),
                Some(Event::Note(change)) => session_event("thel-session-note", change),
                Some(Event::Close(closing)) => session_event("thel-session-close", closing),
                None => {}
            },
            _ => break, // EOF / error: daemon gone
        }
    }
    if let Some(m) = machine {
        link_lost(&m, &routes);
    }
}

/// Result of probing the running daemon (if any) with a handshake.
enum Probe {
    /// A compatible daemon accepted us; carries the live connection + its build.
    Ready(UnixStream, String),
    /// A daemon of another version is running; None is one from before
    /// DAEMON_VERSION.
    Skew(Option<Version>),
    /// A daemon took the connection but did not answer within
    /// [`HELLO_TIMEOUT`]. It still holds the socket, so starting another
    /// would not help.
    Silent,
    /// No daemon reachable.
    None,
}

fn probe_existing() -> Probe {
    let Ok(mut stream) = UnixStream::connect(socket_path()) else {
        return Probe::None;
    };
    let hello = serde_json::to_vec(&Hello::new()).unwrap_or_default();
    if write_frame(&mut stream, CONTROL, &hello).is_err() || stream.set_read_timeout(Some(HELLO_TIMEOUT)).is_err() {
        return Probe::None;
    }
    match read_frame(&mut stream) {
        Ok((CONTROL, p)) => match parse_json::<HelloReply>(&p) {
            Some(reply) if reply.ok && stream.set_read_timeout(None).is_ok() => Probe::Ready(stream, reply.build),
            Some(reply) if reply.version != Some(DAEMON_VERSION) => Probe::Skew(reply.version),
            _ => Probe::None,
        },
        Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => Probe::Silent,
        _ => Probe::None,
    }
}

/// Why a daemon that is running can't be used: see [`Probe::Silent`].
const SILENT_DAEMON: &str = "the thel daemon did not answer in 5 s";

fn connect_or_spawn() -> Result<(UnixStream, String), String> {
    match probe_existing() {
        Probe::Ready(s, build) => return Ok((s, build)),
        // Don't spawn over an incompatible daemon (it holds the socket); the GUI
        // resolves this via the restart prompt.
        Probe::Skew(_) => return Err("thel daemon version mismatch".into()),
        Probe::Silent => return Err(SILENT_DAEMON.into()),
        Probe::None => {}
    }
    spawn_daemon()?;
    for _ in 0..100 {
        std::thread::sleep(Duration::from_millis(30));
        match probe_existing() {
            Probe::Ready(s, build) => return Ok((s, build)),
            Probe::Silent => return Err(SILENT_DAEMON.into()),
            _ => {}
        }
    }
    Err("thel daemon did not become ready".into())
}

/// `thel bridge`: starts the daemon if none runs, then passes bytes both ways
/// between stdin/stdout and a fresh connection to it. A thel window on
/// another machine runs this over SSH and speaks the frame protocol through
/// it, handshake included, so a version mismatch reaches that window as is.
/// Returns the process exit code.
pub fn bridge() -> i32 {
    let ready = match probe_existing() {
        Probe::None => connect_or_spawn().map(|_| ()),
        Probe::Silent => Err(SILENT_DAEMON.to_string()),
        Probe::Ready(..) | Probe::Skew(_) => Ok(()),
    };
    if let Err(e) = ready {
        eprintln!("thel bridge: {e}");
        return 1;
    }
    let sock = match UnixStream::connect(socket_path()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("thel bridge: {e}");
            return 1;
        }
    };
    use std::os::fd::AsFd;
    // Files on fds 0 and 1, not io::Stdout, which holds bytes back until a
    // newline.
    let (Ok(input), Ok(output)) = (io::stdin().as_fd().try_clone_to_owned(), io::stdout().as_fd().try_clone_to_owned())
    else {
        return 1;
    };
    let came_in = Arc::new(AtomicBool::new(false));
    let went_out = Arc::new(AtomicBool::new(false));
    let (i, o) = (came_in.clone(), went_out.clone());
    std::thread::spawn(move || {
        std::thread::sleep(BRIDGE_QUIET);
        if !i.load(Ordering::Relaxed) {
            eprintln!(
                "thel bridge: nothing came in over SSH in {} s. A shell startup file here may read the input",
                BRIDGE_QUIET.as_secs()
            );
        } else if !o.load(Ordering::Relaxed) {
            eprintln!("thel bridge: the thel daemon did not answer in {} s", BRIDGE_QUIET.as_secs());
        }
    });
    let input = Seen(std::fs::File::from(input), came_in);
    let output = Seen(std::fs::File::from(output), went_out);
    pipe(input, output, sock);
    0
}

/// How long `thel bridge` waits for the first bytes each way before it says
/// which end is silent. Below the window's wait for an answer, which also
/// covers the SSH connect, so the window gets the reason.
const BRIDGE_QUIET: Duration = Duration::from_secs(8);

/// A file that notes when bytes first pass through it.
struct Seen(std::fs::File, Arc<AtomicBool>);

impl Read for Seen {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        if n > 0 {
            self.1.store(true, Ordering::Relaxed);
        }
        Ok(n)
    }
}

impl Write for Seen {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.0.write(buf)?;
        if n > 0 {
            self.1.store(true, Ordering::Relaxed);
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// Copies `input` to `sock` and `sock` to `output` until the daemon closes.
/// The end of `input` half-closes `sock`, so the daemon sees its client
/// leave and closes in turn.
fn pipe(mut input: impl Read + Send + 'static, mut output: impl Write, sock: UnixStream) {
    let Ok(mut w) = sock.try_clone() else { return };
    std::thread::spawn(move || {
        let _ = copy_plain(&mut input, &mut w);
        let _ = w.shutdown(Shutdown::Write);
    });
    let _ = copy_plain(&mut &sock, &mut output);
}

/// Copies `r` to `w` until `r` ends, with plain reads and writes. Between
/// a socket and a pipe, std's io::copy uses Linux splice, which holds the
/// pipe's lock while it waits for more from the socket: a reply already in
/// the pipe can't be read until the daemon sends something else.
fn copy_plain(r: &mut impl Read, w: &mut impl Write) -> io::Result<()> {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match r.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => w.write_all(&buf[..n])?,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

/// Kill the running daemon by its pid and clear its socket so a fresh one can
/// bind. Closing the daemon hangs up its PTYs, ending the running sessions, which
/// is why the GUI warns before calling this.
pub fn restart() -> Result<(), String> {
    if let Ok(s) = std::fs::read_to_string(pid_path()) {
        if let Ok(pid) = s.trim().parse::<i32>() {
            // Only signal it if it's actually our daemon, so a recycled pid in a
            // stale file can't get killed.
            if is_thel_daemon(pid) {
                unsafe { libc::kill(pid, libc::SIGTERM) };
                let mut alive = true;
                for _ in 0..40 {
                    std::thread::sleep(Duration::from_millis(50));
                    if unsafe { libc::kill(pid, 0) } != 0 {
                        alive = false; // process is gone
                        break;
                    }
                }
                // Only force-kill if it's still alive AND still our daemon:
                // during the grace it may have exited and the pid been recycled
                // to an unrelated process, which we must not SIGKILL.
                if alive && is_thel_daemon(pid) {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
    }
    // Fallback for a missing/stale pid file (e.g. a daemon started before pid
    // files existed): kill any of our daemons found by scanning processes.
    kill_stray_daemons();
    let _ = std::fs::remove_file(socket_path());
    let _ = std::fs::remove_file(pid_path());
    *client_cell(None).lock() = None; // force a fresh connect/spawn next time
    Ok(())
}

/// Kill any process running THIS binary as the daemon. Covers a missing/stale pid
/// file; across a real update the old daemon runs a different binary, so the pid
/// file (not this) handles that case.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn kill_stray_daemons() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    for pid in all_pids() {
        if proc_exe(pid).as_deref() == Some(exe.as_path()) && is_thel_daemon(pid) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn kill_stray_daemons() {}

/// The executable path a pid is running, for matching a daemon against our own
/// binary. Linux reads `/proc/<pid>/exe`; macOS asks `proc_pidpath`.
#[cfg(target_os = "linux")]
fn proc_exe(pid: i32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn proc_exe(pid: i32) -> Option<PathBuf> {
    let mut buf = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe {
        libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32)
    };
    if n <= 0 {
        return None;
    }
    let s = std::str::from_utf8(&buf[..n as usize]).ok()?;
    Some(PathBuf::from(s))
}

/// Confirm a pid is a thel daemon (its argv contains `__daemon`) before killing.
#[cfg(target_os = "linux")]
fn is_thel_daemon(pid: i32) -> bool {
    std::fs::read(format!("/proc/{pid}/cmdline"))
        .map(|c| c.split(|&b| b == 0).any(|a| a == DAEMON_ARG.as_bytes()))
        .unwrap_or(false)
}

/// macOS argv via sysctl `KERN_PROCARGS2`. The blob is `[i32 argc][exec path\0]
/// [padding][argv0\0 argv1\0 ...][env...]`; splitting on NUL and matching the
/// `__daemon` token mirrors the Linux `/proc/<pid>/cmdline` check. Reading argv
/// of another user's process is denied, but every thel daemon shares our uid.
#[cfg(target_os = "macos")]
fn is_thel_daemon(pid: i32) -> bool {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    // First call sizes the buffer.
    if unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size == 0
    {
        return false;
    }
    let mut buf = vec![0u8; size];
    if unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
    {
        return false;
    }
    buf.truncate(size);
    buf.split(|&b| b == 0).any(|a| a == DAEMON_ARG.as_bytes())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn is_thel_daemon(_pid: i32) -> bool {
    true // best-effort elsewhere; restart is only offered after a live probe
}

/// The open file limit the daemon started with, which its terminals get back
/// (see `restore_fd_limit`). Unset when the daemon kept that limit.
static STARTING_FD_LIMIT: OnceLock<libc::rlimit> = OnceLock::new();

/// Each terminal holds a few fds, so the usual soft limit of 1024 runs out at
/// about 340 terminals. The hard limit is the ceiling the system allows.
fn raise_fd_limit() {
    let mut lim = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit only writes into `lim`.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } != 0 {
        return;
    }
    let raised = libc::rlimit {
        rlim_cur: fd_ceiling(lim.rlim_max),
        rlim_max: lim.rlim_max,
    };
    if raised.rlim_cur <= lim.rlim_cur {
        return;
    }
    // SAFETY: setrlimit only reads `raised`.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } == 0 {
        let _ = STARTING_FD_LIMIT.set(lim);
    } else {
        eprintln!(
            "[thel-daemon] cannot raise the open file limit: {}",
            std::io::Error::last_os_error()
        );
    }
}

/// macOS refuses a soft limit above OPEN_MAX (10240, from <sys/syslimits.h>)
/// even when the hard limit is unlimited.
#[cfg(target_os = "macos")]
fn fd_ceiling(hard: libc::rlim_t) -> libc::rlim_t {
    hard.min(10240)
}

#[cfg(not(target_os = "macos"))]
fn fd_ceiling(hard: libc::rlim_t) -> libc::rlim_t {
    hard
}

/// Gives the terminal process `pid` the open file limit the daemon started
/// with. A soft limit in the hundreds of thousands breaks programs that use
/// select() past fd 1024 and slows ones that close every fd up to it.
///
/// It runs just after the spawn, so the shell may exec with the raised limit,
/// but every program it starts after this gets the usual one. macOS has no
/// prlimit, and its ceiling there is only 10240.
#[cfg(target_os = "linux")]
pub(crate) fn restore_fd_limit(pid: u32) {
    if let Some(lim) = STARTING_FD_LIMIT.get() {
        // SAFETY: prlimit only reads `lim`; a pid that already exited fails
        // with ESRCH, which leaves nothing to fix.
        unsafe {
            libc::prlimit(
                pid as libc::pid_t,
                libc::RLIMIT_NOFILE,
                lim,
                std::ptr::null_mut(),
            );
        }
    }
}

fn spawn_daemon() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(runtime_dir());
    let stderr = if cfg!(debug_assertions) {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(runtime_dir().join("daemon.log"))
            .map(std::process::Stdio::from)
            .unwrap_or_else(|_| std::process::Stdio::null())
    } else {
        std::process::Stdio::null()
    };
    let mut child = std::process::Command::new(exe)
        .arg(DAEMON_ARG)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(stderr)
        .spawn()
        .map_err(|e| format!("failed to spawn thel daemon: {e}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[cfg(target_os = "linux")]
    #[test]
    fn a_terminal_gets_the_starting_fd_limit_back() {
        let mut lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit only writes into `lim`.
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) }, 0);
        let start = libc::rlimit {
            rlim_cur: lim.rlim_cur.min(512),
            rlim_max: lim.rlim_max,
        };
        let _ = STARTING_FD_LIMIT.set(start);
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        restore_fd_limit(child.id());
        let limits = std::fs::read_to_string(format!("/proc/{}/limits", child.id())).unwrap();
        let _ = child.kill();
        let _ = child.wait();
        let soft = limits
            .lines()
            .find(|l| l.starts_with("Max open files"))
            .and_then(|l| l.split_whitespace().nth(3))
            .unwrap();
        assert_eq!(soft, STARTING_FD_LIMIT.get().unwrap().rlim_cur.to_string());
    }

    #[test]
    fn strips_query_replies_keeps_content() {
        // OSC color queries + CPR query interleaved with real output.
        let input =
            b"hi\x1b]11;?\x07there\x1b[6n\x1b[0mdone\x1b]10;?\x1b\\!\x1b[c".to_vec();
        let out = strip_queries(&input);
        assert_eq!(out, b"hithere\x1b[0mdone!");
    }

    #[test]
    fn strips_decrqm_mode_queries_keeps_other_p_finals() {
        // The synchronized-output probe (DECRQM): replaying it makes xterm
        // answer `ESC[?2026;0$y` into the live shell.
        let input = b"a\x1b[?2026$pb\x1b[4$pc".to_vec();
        assert_eq!(strip_queries(&input), b"abc");
        // DECSTR (soft reset, `!p`) is not a query and must survive.
        let reset = b"\x1b[!pok".to_vec();
        assert_eq!(strip_queries(&reset), reset);
    }

    #[test]
    fn strips_size_and_graphics_queries_keeps_other_window_operations() {
        let input = b"a\x1b[14tb\x1b[16tc\x1b[18td\x1b[14;2te\x1b[?2;1;0Sf".to_vec();
        assert_eq!(strip_queries(&input), b"abcdef");
        // Saving the title, a resize and a scroll are not queries.
        let kept = b"\x1b[22;0t\x1b[8;24;80t\x1b[3S\x1b[tok".to_vec();
        assert_eq!(strip_queries(&kept), kept);
    }

    fn sixel(len: usize) -> Vec<u8> {
        [b"\x1bPq", &vec![b'~'; len][..], b"\x1b\\"].concat()
    }

    /// Prints `data` into the tab in chunks, as tab_reader does.
    fn print(sh: &mut TabShared, data: &[u8]) {
        for chunk in data.chunks(8192) {
            sh.parser.process(chunk);
            sh.scrollback.push(chunk);
        }
    }

    #[test]
    fn an_image_on_screen_stays_in_the_replay_of_a_full_scrollback() {
        let mut sh = blank_tab();
        print(&mut sh, &b"some old line of output\r\n".repeat(60_000));
        assert!(sh.scrollback.cut);
        // Bigger than all the text the tab keeps.
        let image = sixel(3 * sh.scrollback.cap());
        print(&mut sh, &image);
        print(&mut sh, b"\r\n$ ");
        let snap = snapshot(&sh, 24, 80);
        let end = [&image[..], b"\r\n$ "].concat();
        let at = snap.len() - end.len() - sh.parser.screen().input_mode_formatted().len()
            - sh.parser.callbacks().modes_formatted().len();
        assert!(snap[at..].starts_with(&end), "nothing repaints over the image");
        assert!(at > 500_000, "the text before it is kept: {at}");
        // The image goes once enough text follows, and takes no text with it.
        print(&mut sh, &b"some new line of output\r\n".repeat(60_000));
        assert!(sh.scrollback.images.is_empty());
        assert!(!snapshot(&sh, 24, 80).contains(&b'~'));
        assert_eq!(sh.scrollback.bytes.len(), sh.scrollback.cap());
    }

    #[test]
    fn an_image_in_a_cut_redraw_still_gets_the_repaint() {
        let mut sh = cut_mid_redraw();
        print(&mut sh, &sixel(10));
        let mut client = new_parser(24, 80, 100);
        client.process(&snapshot(&sh, 24, 80));
        assert!(client.screen().contents().contains("project: thel"));
    }

    #[test]
    fn finds_images_split_between_chunks() {
        let iip = b"\x1b]1337;File=inline=1:iVBO\x07";
        let out = [b"a\x1b]0;title\x07", &sixel(5)[..], b"b", iip, b"c\x1b]1337;CurrentDir=/\x07"].concat();
        for size in 1..out.len() {
            let mut sb = Scrollback::new(DEFAULT_SCROLLBACK_LINES);
            out.chunks(size).for_each(|c| sb.push(c));
            let found: Vec<&[u8]> = sb.images.iter().map(|i| &out[i.clone()]).collect();
            // Without the `ESC \\` that ends the sixel.
            assert_eq!(found, [&b"\x1bPq~~~~~"[..], iip], "{size}");
        }
        assert!(starts_image(&sixel(5)) && starts_image(iip));
        assert!(!starts_image(b"\x1b]1337;CurrentDir=/\x07\x1b[0m"));
    }

    #[test]
    fn an_image_too_big_to_keep_leaves_no_data_in_the_replay() {
        let mut sh = blank_tab();
        let mut data = sixel(MAX_SCROLLBACK_BYTES + 100_000);
        let tail = data.split_off(MAX_SCROLLBACK_BYTES + 50_000);
        print(&mut sh, &data);
        assert!(!sh.scrollback.kept().contains(&b'~'), "while it arrives");
        print(&mut sh, &tail);
        print(&mut sh, b"after\r\n");
        assert_eq!(sh.scrollback.kept(), b"\x1b\\after\r\n");
        assert!(sh.scrollback.bytes.len() <= MAX_SCROLLBACK_BYTES);
    }

    #[test]
    fn keeps_non_query_osc_and_csi() {
        // A title-set OSC and an SGR must survive untouched.
        let input = b"\x1b]0;title\x07\x1b[31mred\x1b[0m".to_vec();
        assert_eq!(strip_queries(&input), input);
    }

    #[test]
    fn keeps_osc_with_question_mark_that_is_not_a_query() {
        // A hyperlink URL and a title can contain '?' without being a color
        // query; only a bare "?" parameter (body ending ";?") is stripped.
        let link = b"\x1b]8;;https://e.com/p?q=1\x1b\\text\x1b]8;;\x1b\\".to_vec();
        assert_eq!(strip_queries(&link), link);
        let title = b"\x1b]0;ready?\x07ok".to_vec();
        assert_eq!(strip_queries(&title), title);
    }

    #[test]
    fn strips_clipboard_writes_from_replay() {
        // OSC 52 sets the clipboard. Replaying one would silently overwrite
        // whatever the user copied since, every time the tab reattaches.
        let input = b"a\x1b]52;c;aGVsbG8=\x07b\x1b]52;;d29ybGQ=\x1b\\c".to_vec();
        assert_eq!(strip_queries(&input), b"abc");
        // OSC 5-something-else is not a clipboard write and must survive.
        let other = b"\x1b]521;x\x07ok".to_vec();
        assert_eq!(strip_queries(&other), other);
    }

    #[test]
    fn preserves_incomplete_escape_sequences_at_chunk_boundaries() {
        // Truncated CSI sequence at end of chunk.
        let csi = b"hello\x1b[6".to_vec();
        assert_eq!(strip_queries(&csi), csi);

        // Truncated OSC sequence at end of chunk (no BEL or ST yet).
        let osc = b"hello\x1b]11;?".to_vec();
        assert_eq!(strip_queries(&osc), osc);

        let osc_title = b"hello\x1b]0;title".to_vec();
        assert_eq!(strip_queries(&osc_title), osc_title);
    }

    fn blank_tab() -> TabShared {
        TabShared {
            parser: new_parser(24, 80, 100),
            scrollback: Scrollback::new(DEFAULT_SCROLLBACK_LINES),
            alt_image: false,
            subscribers: Vec::new(),
            busy: false,
            ports: Vec::new(),
            idle: false,
            ended: None,
            last_output: Instant::now(),
            answerer: None,
            latest: None,
            tail: Vec::new(),
        }
    }

    fn tab_with(normal: &[u8], alt: &[u8]) -> TabShared {
        let mut sh = blank_tab();
        sh.parser.process(normal);
        sh.scrollback.push(normal);
        // Alt-screen output is deliberately kept out of the scrollback, as the
        // reader does.
        sh.parser.process(alt);
        sh
    }

    /// Byte offset of `needle` in `hay`.
    fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
        hay.windows(needle.len()).position(|w| w == needle)
    }

    #[test]
    fn alt_screen_snapshot_replays_scrollback_then_switches_screens() {
        let normal = b"$ ls\r\nnotes.txt\r\n$ less notes.txt\r\n";
        let sh = tab_with(normal, b"\x1b[?1049h\x1b[HPAGERTEXT");
        assert!(sh.parser.screen().alternate_screen());

        let snap = snapshot(&sh, 24, 80);
        let scrollback = find(&snap, normal).expect("scrollback replayed");
        let enter = find(&snap, b"\x1b[?1049h").expect("alt screen entered");
        let alt = find(&snap, b"PAGERTEXT").expect("alt screen contents");
        // Order matters: the client needs its normal buffer filled before the
        // switch, or exiting the pager restores the pager's own screen.
        assert!(scrollback < enter, "scrollback must precede the switch");
        assert!(enter < alt, "the switch must precede the alt contents");
    }

    #[test]
    fn scrollback_keeps_the_newest_bytes_in_no_more_than_the_cap() {
        let mut sb = Scrollback::new(usize::MAX);
        let mut written = Vec::new();
        for i in 0..8000u32 {
            let chunk: Vec<u8> = (0..(i % 7) * 1000 + 77).map(|j| (i + j) as u8).collect();
            sb.push(&chunk);
            written.extend_from_slice(&chunk);
        }
        assert_eq!(sb.bytes.len(), MAX_SCROLLBACK_BYTES);
        assert!(sb.bytes.capacity() <= MAX_SCROLLBACK_BYTES, "capacity {}", sb.bytes.capacity());
        assert!(sb.bytes.iter().eq(written[written.len() - MAX_SCROLLBACK_BYTES..].iter()));

        let big = vec![7u8; MAX_SCROLLBACK_BYTES + 10];
        sb.push(&big);
        assert_eq!(sb.bytes.len(), MAX_SCROLLBACK_BYTES);
        assert!(sb.bytes.iter().all(|&b| b == 7));
    }

    #[test]
    fn scrollback_bytes_follow_the_line_count() {
        let bar = b"\r[=====>    ] 50%".repeat(200_000);
        let mut sb = Scrollback::new(DEFAULT_SCROLLBACK_LINES);
        sb.push(&bar);
        assert_eq!(sb.bytes.len(), DEFAULT_SCROLLBACK_LINES * SCROLLBACK_BYTES_PER_LINE);
        assert!(sb.bytes.iter().eq(bar[bar.len() - sb.bytes.len()..].iter()));

        sb.set_lines(10);
        assert_eq!(sb.bytes.len(), MIN_SCROLLBACK_BYTES);
        sb.set_lines(MAX_SCROLLBACK_LINES);
        sb.push(&bar);
        assert_eq!(sb.bytes.len(), MAX_SCROLLBACK_BYTES.min(MIN_SCROLLBACK_BYTES + bar.len()));
    }

    #[test]
    fn redrawn_lines_do_not_push_history_out() {
        let history: Vec<u8> = (0..500).flat_map(|i| format!("history {i}\r\n").into_bytes()).collect();
        // A spinner redrawn in place: newlines, but no new scrollback lines.
        let spinner = b"\x1b[2A\r* Thinking\r\n\r\n".repeat(5000);
        let mut sb = Scrollback::new(DEFAULT_SCROLLBACK_LINES);
        sb.push(&history);
        sb.push(&spinner);
        assert!(history.len() + spinner.len() < sb.cap());
        assert_eq!(sb.bytes.len(), history.len() + spinner.len());
    }

    #[test]
    fn normal_screen_snapshot_is_scrollback_only() {
        let normal = b"$ echo hi\r\nhi\r\n";
        let sh = tab_with(normal, b"\x1b[?1049h\x1b[HPAGERTEXT\x1b[?1049l");
        assert!(!sh.parser.screen().alternate_screen());

        assert_eq!(snapshot(&sh, 24, 80), normal.to_vec());
    }

    /// A tab whose scrollback was cut inside a program's redraws: a banner,
    /// then frames that each rewrite only a counter, as a diffing renderer
    /// does, all from a program that turned on bracketed paste first.
    fn cut_mid_redraw() -> TabShared {
        let mut sh = blank_tab();
        let feed = |sh: &mut TabShared, b: &[u8]| {
            sh.parser.process(b);
            sh.scrollback.push(b);
        };
        feed(&mut sh, b"\x1b[?2004hClaude Code\r\nproject: thel\r\n\r\n");
        for i in 0..20u32 {
            feed(&mut sh, format!("\x1b[3;1H* Thinking {i}s").as_bytes());
        }
        let cut = sh.scrollback.bytes.len() - 40;
        sh.scrollback.drop_front(cut);
        sh
    }

    #[test]
    fn a_replay_cut_inside_a_redraw_still_shows_the_whole_screen() {
        let sh = cut_mid_redraw();
        let mut client = new_parser(24, 80, 100);
        client.process(&snapshot(&sh, 24, 80));
        assert_eq!(client.screen().contents(), sh.parser.screen().contents());
        assert!(client.screen().contents().contains("project: thel"));
        assert!(client.screen().bracketed_paste(), "bracketed paste lost with the cut");
    }

    #[test]
    fn alt_screen_snapshot_keeps_dim_text_the_title_and_modes_vt100_ignores() {
        let program = b"\x1b]2;prog\x07\x1b[?1049h\x1b[?1004h\x1b[?7l\x1b[4h\x1b[?2004h\x1b[?2004l\x1b[2mfaint";
        let sh = tab_with(b"$ prog\r\n", program);
        assert_eq!(sh.parser.callbacks().title_formatted(), b"\x1b]2;prog\x07");

        let mut client = new_parser(24, 80, 0);
        client.process(&snapshot(&sh, 24, 80));
        assert!(client.screen().cell(0, 0).unwrap().dim());
        let t = client.callbacks();
        assert!(t.focus_reports && t.no_wrap && t.insert);

        let mut sh = sh;
        sh.parser.process(b"\x1b[?1004l\x1b[?7h\x1b[4l");
        let mut client = new_parser(24, 80, 0);
        client.process(b"\x1b[?1004h\x1b[?7l\x1b[4h");
        client.process(&snapshot(&sh, 24, 80));
        let t = client.callbacks();
        assert!(!t.focus_reports && !t.no_wrap && !t.insert);
    }

    #[test]
    fn a_client_of_another_size_gets_no_repaint() {
        let sh = cut_mid_redraw();
        let snap = snapshot(&sh, 30, 100);
        assert!(find(&snap, b"project: thel").is_none());
        assert!(find(&snap, b"\x1b[?2004h").is_some());
    }

    /// A client of `d` over a socket pair, past the handshake.
    fn connect(d: &Arc<Daemon>) -> UnixStream {
        let (a, mut b) = UnixStream::pair().unwrap();
        let d = d.clone();
        std::thread::spawn(move || handle_client(a, d));
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let hello = Hello::new();
        write_frame(&mut b, CONTROL, &serde_json::to_vec(&hello).unwrap()).unwrap();
        let (_, p) = read_frame(&mut b).unwrap();
        assert!(parse_json::<HelloReply>(&p).unwrap().ok);
        b
    }

    fn send(c: &mut UnixStream, cmd: &Command) {
        write_frame(c, CONTROL, &serde_json::to_vec(cmd).unwrap()).unwrap();
    }

    fn type_into(c: &mut UnixStream, id: &str, data: &[u8]) {
        write_frame(c, INPUT, &id_payload(id, data)).unwrap();
    }

    fn until(what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// The tab's (rows, cols).
    fn size_of(d: &Daemon, id: &str) -> (u16, u16) {
        let (rows, cols) = d.tabs.lock()[id].shared.lock().parser.screen().size();
        (rows.get(), cols.get())
    }

    fn printed(d: &Daemon, id: &str) -> String {
        let bytes: Vec<u8> = d.tabs.lock()[id].shared.lock().scrollback.bytes.iter().copied().collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    /// A window's pane on tab `id` at `cols` x `rows`.
    fn open_pane(c: &mut UnixStream, id: &str, cols: u16, rows: u16) {
        send(
            c,
            &Command::Open {
                id: id.into(),
                command: "sh".into(),
                args: Vec::new(),
                cwd: None,
                env: None,
                cols,
                rows,
                replay: Replay::Screen,
                scrollback: None,
            },
        );
    }

    #[test]
    fn attach_names_a_running_tab_and_never_starts_one() {
        let d = Daemon::new();
        let mut c = connect(&d);
        send(&mut c, &Command::Attach { id: "nope".into(), cols: 80, rows: 24 });
        let (_, p) = read_frame(&mut c).unwrap();
        assert!(matches!(parse_json::<Event>(&p), Some(Event::Error { id, .. }) if id == "nope"));
        assert!(d.tabs.lock().is_empty());
    }

    /// A client of `d` through [`pipe`], as `thel bridge` gives a window on
    /// another machine: the window's ends of the bridge's stdin and stdout.
    fn bridged(d: &Arc<Daemon>) -> (UnixStream, UnixStream) {
        let (a, b) = UnixStream::pair().unwrap();
        let d = d.clone();
        std::thread::spawn(move || handle_client(a, d));
        let (stdin_w, stdin_r) = UnixStream::pair().unwrap();
        let (stdout_w, stdout_r) = UnixStream::pair().unwrap();
        std::thread::spawn(move || pipe(stdin_r, stdout_w, b));
        stdout_r.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        (stdin_w, stdout_r)
    }

    fn output_until(c: &mut UnixStream, text: &str) {
        let mut seen = Vec::new();
        while find(&seen, text.as_bytes()).is_none() {
            let (ty, p) = read_frame(c).unwrap_or_else(|e| panic!("waiting for {text:?}: {e}"));
            if let (OUTPUT, Some((_, data))) = (ty, parse_id_payload(&p)) {
                seen.extend_from_slice(data);
            }
        }
    }

    fn os_pipe() -> (std::fs::File, std::fs::File) {
        use std::os::fd::FromRawFd;
        let mut fds = [0; 2];
        // SAFETY: fds has room for the two fds pipe writes.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: pipe just opened both fds and nothing else owns them.
        unsafe { (std::fs::File::from_raw_fd(fds[0]), std::fs::File::from_raw_fd(fds[1])) }
    }

    #[test]
    fn the_bridge_answers_over_pipes_as_sshd_gives_them() {
        // sshd hands `thel bridge` pipes. A copy that holds a pipe's lock
        // while it waits leaves the reply in the pipe, unreadable.
        let d = Daemon::new();
        let (a, b) = UnixStream::pair().unwrap();
        std::thread::spawn(move || handle_client(a, d));
        let (stdin_r, mut stdin_w) = os_pipe();
        let (stdout_r, stdout_w) = os_pipe();
        std::thread::spawn(move || pipe(stdin_r, stdout_w, b));
        let hello = Hello::new();
        write_frame(&mut stdin_w, CONTROL, &serde_json::to_vec(&hello).unwrap()).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || tx.send(read_frame(&mut &stdout_r).map(|(_, p)| p)));
        let p = rx.recv_timeout(Duration::from_secs(5)).expect("the reply can't be read").unwrap();
        assert!(parse_json::<HelloReply>(&p).unwrap().ok);
    }

    #[test]
    fn a_window_through_the_bridge_shares_a_tab_with_a_local_one() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "read x; echo got-$x; sleep 30".to_string()];
        d.open("t", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        let (mut tx, mut rx) = bridged(&d);
        let hello = Hello::new();
        write_frame(&mut tx, CONTROL, &serde_json::to_vec(&hello).unwrap()).unwrap();
        let (_, p) = read_frame(&mut rx).unwrap();
        assert!(parse_json::<HelloReply>(&p).unwrap().ok);
        open_pane(&mut tx, "t", 80, 24);
        let mut local = connect(&d);
        open_pane(&mut local, "t", 80, 24);

        type_into(&mut tx, "t", b"hi\r");
        output_until(&mut rx, "got-hi");
        output_until(&mut local, "got-hi");

        // The remote window going away (its SSH closing stdin) ends the
        // bridge, and the tab keeps running for the local one.
        drop(tx);
        let end = loop {
            if let Err(e) = read_frame(&mut rx) {
                break e;
            }
        };
        assert_eq!(end.kind(), io::ErrorKind::UnexpectedEof);
        assert!(d.tabs.lock().contains_key("t"));
        d.kill("t");
    }

    #[test]
    fn a_remote_machine_gets_its_own_client_once_connected() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "read x; echo got-$x; sleep 30".to_string()];
        d.open("r", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        let mac = Some("test-mac");
        // Typing doesn't connect a remote machine; only opening a terminal does.
        assert!(input(mac, "r", b"x").unwrap_err().contains("not connected"));

        // What ssh_connect hands over, with the bridge standing in for ssh.
        let (mut tx, mut rx) = bridged(&d);
        let link = tx.try_clone().unwrap();
        let build = handshake(&mut rx, &mut tx, None).unwrap();
        rx.set_read_timeout(None).unwrap();
        *client_cell(mac).lock() = Some(start_client(rx, Box::new(tx), build, mac, None));
        let got = Arc::new(Mutex::new(String::new()));
        let sink = got.clone();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().push_str(&json);
            }
            Ok(())
        });
        let opts = CreateOpts {
            id: "r".into(),
            command: "sh".into(),
            args: Vec::new(),
            cwd: None,
            env: None,
            cols: 80,
            rows: 24,
            replay: Replay::Screen,
            scrollback: None,
            machine: mac.map(String::from),
        };
        open(&opts, ch).unwrap();
        input(mac, "r", b"hi\r").unwrap();
        until("the remote tab's output", || got.lock().contains("got-hi"));
        assert!(input(Some("another-mac"), "r", b"x").is_err());

        // The link breaks, as when ssh dies: the tab hears of it, the
        // machine is no longer connected, and the tab keeps running there.
        link.shutdown(std::net::Shutdown::Both).unwrap();
        until("the lost link", || got.lock().contains(r#"{"kind":"lost"}"#));
        assert!(client_cell(mac).lock().is_none());
        assert!(input(mac, "r", b"x").unwrap_err().contains("not connected"));
        assert!(d.tabs.lock().contains_key("r"));

        kill(mac, "r").unwrap();
        assert_eq!(PENDING_KILLS.lock().remove("test-mac"), Some(vec!["r".to_string()]));
        d.kill("r");
    }

    #[test]
    fn a_silent_link_to_another_machine_counts_as_lost() {
        let (r, _w) = UnixStream::pair().unwrap();
        let got = Arc::new(Mutex::new(String::new()));
        let sink = got.clone();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().push_str(&json);
            }
            Ok(())
        });
        let routes = Arc::new(Mutex::new(HashMap::from([("t".to_string(), ch)])));
        let started = Instant::now();
        client_read_loop(r, routes, BURST_WINDOW, Some("test-silent".into()), Some(Duration::from_millis(200)));
        assert!(started.elapsed() >= Duration::from_millis(200));
        assert!(got.lock().contains(r#"{"kind":"lost"}"#));
    }

    #[test]
    fn a_panic_while_serving_a_client_still_lets_it_go() {
        let d = Daemon::new();
        let (a, _b) = UnixStream::pair().unwrap();
        let client = Client::spawn(&a).unwrap();
        d.watchers.lock().push(client.clone());
        let served = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _counted = Counted::new(d.clone());
            let _leaving = Leaving { daemon: &d, client };
            assert_eq!(d.clients.load(Ordering::SeqCst), 1);
            panic!("a request panics");
        }));
        assert!(served.is_err());
        assert_eq!(d.clients.load(Ordering::SeqCst), 0, "counted out, so the daemon can still exit when idle");
        assert!(d.watchers.lock().is_empty(), "no longer sent events");
    }

    #[test]
    fn a_kill_sent_just_before_its_link_is_lost_waits_for_the_next_connect() {
        kill_sent("test-kill-mac", "k1");
        link_lost("test-kill-mac", &Arc::new(Mutex::new(HashMap::new())));
        assert_eq!(PENDING_KILLS.lock().remove("test-kill-mac"), Some(vec!["k1".to_string()]));
        link_lost("test-kill-mac", &Arc::new(Mutex::new(HashMap::new())));
        assert_eq!(PENDING_KILLS.lock().remove("test-kill-mac"), None, "once");
    }

    #[test]
    fn a_link_silent_in_the_middle_of_a_frame_counts_as_lost() {
        let (r, mut w) = UnixStream::pair().unwrap();
        // A frame's header and part of its payload, then nothing.
        let mut frame = Vec::new();
        write_frame(&mut frame, OUTPUT, b"t\0hello").unwrap();
        w.write_all(&frame[..frame.len() - 3]).unwrap();
        let got = Arc::new(Mutex::new(String::new()));
        let sink = got.clone();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().push_str(&json);
            }
            Ok(())
        });
        let routes = Arc::new(Mutex::new(HashMap::from([("t".to_string(), ch)])));
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            client_read_loop(r, routes, BURST_WINDOW, Some("test-silent-mid".into()), Some(Duration::from_millis(200)));
            let _ = done.send(());
        });
        assert!(finished.recv_timeout(Duration::from_secs(3)).is_ok(), "the read loop still waits for the frame's end");
        assert!(got.lock().contains(r#"{"kind":"lost"}"#));
        drop(w);
    }

    fn sh(script: &str) -> std::process::Command {
        let mut c = std::process::Command::new("sh");
        c.args(["-c", script]);
        c
    }

    #[test]
    fn an_error_names_the_port_and_key_from_ssh_setup() {
        let note = |key, port| login_note(&SshSettings { key, port, ..Default::default() });
        assert_eq!(note(None, None), "");
        assert_eq!(note(Some(KeyChoice::Ssh), None), "");
        assert_eq!(note(Some(KeyChoice::Own), Some(221)), " (port 221, thel's own key)");
        assert_eq!(note(Some(KeyChoice::File("/k".into())), None), " (key /k)");
        let shared = SshSettings { key: Some(KeyChoice::Ssh), use_ssh_control_path: true, ..Default::default() };
        assert_eq!(login_note(&shared), " (SSH config's shared connection)");
    }

    #[test]
    fn ssh_connect_overrides_remote_command_from_ssh_config() {
        let args = ssh_connect_args("box", ControlMode::Private(Path::new("/tmp/thel")), vec!["-p".into(), "2222".into()]);
        assert_eq!(args[0], "-T");
        assert!(args.windows(2).any(|w| w == ["-o", "RemoteCommand=none"]), "{args:?}");
        assert!(args.windows(2).any(|w| w == ["-o", "BatchMode=yes"]), "{args:?}");
        assert!(args.windows(2).any(|w| w == ["-p", "2222"]), "{args:?}");
        assert!(args.iter().any(|a| a.starts_with("ControlPath=")), "{args:?}");
        assert_eq!(&args[args.len() - 3..], ["--", "box", BRIDGE_COMMAND]);

        // Reuse mode attaches only to an already-open ~/.ssh/config master:
        // ControlMaster=no prevents becoming the master, PreferredAuthentications=none
        // fails fast without prompting a security key when none is open.
        let reused = ssh_connect_args("box", ControlMode::ReuseSshConfig, vec![]);
        assert!(!reused.iter().any(|a| a.starts_with("ControlPath=")), "{reused:?}");
        assert!(reused.windows(2).any(|w| w == ["-o", "ControlMaster=no"]), "{reused:?}");
        assert!(reused.windows(2).any(|w| w == ["-o", "PreferredAuthentications=none"]), "{reused:?}");
        assert!(reused.windows(2).any(|w| w == ["-o", "RemoteCommand=none"]), "{reused:?}");

        let plain = ssh_connect_args("box", ControlMode::Default, vec![]);
        assert!(!plain.iter().any(|a| a.starts_with("Control")), "{plain:?}");
    }

    #[test]
    fn ssh_control_dir_uses_short_fallback_when_runtime_exceeds_sun_path() {
        // Exact boundary at macOS's 104-byte sun_path (63 bytes reserved for
        // /ssh-%C.<16-rand> + NUL -> max directory length is 41 bytes).
        assert!(ssh_control_dir_fits(Path::new(&"a".repeat(41)), 104));
        assert!(!ssh_control_dir_fits(Path::new(&"a".repeat(42)), 104));
        let mac_tmp = Path::new("/var/folders/ab/0123456789abcdefghij0123456789/T/thel");
        assert!(!ssh_control_dir_fits(mac_tmp, 104));
        assert!(ssh_control_dir_fits(Path::new("/tmp/thel-501"), 104));
        assert!(ssh_control_dir_fits(Path::new("/tmp/thel-dev-4294967295"), 104));
        assert!(ssh_control_dir_fits(Path::new("/run/user/1000/thel"), 108));

        let root = crate::session::TestDir::new("thel-ctrl-dir");
        let short_rt = root.0.join("rt");
        std::fs::create_dir(&short_rt).unwrap();
        std::fs::set_permissions(&short_rt, std::fs::Permissions::from_mode(0o700)).unwrap();
        let fallback = root.0.join("fb");
        // Short runtime is used directly when max_len accommodates it.
        let large_limit = short_rt.as_os_str().len() + SSH_CONTROL_SUFFIX_BYTES;
        assert_eq!(ssh_control_dir_in(short_rt.clone(), fallback.clone(), large_limit, true), Some(short_rt.clone()));
        assert!(!fallback.exists());

        // Long runtime selects fallback: create=false does not create it,
        // create=true creates it mode 0700, and unsafe perms return None.
        let long_rt = root.0.join("a_very_long_runtime_directory_name_exceeding_limit");
        let fb_limit = fallback.as_os_str().len() + SSH_CONTROL_SUFFIX_BYTES;
        assert_eq!(ssh_control_dir_in(long_rt.clone(), fallback.clone(), fb_limit, false), None);
        assert!(!fallback.exists());
        assert_eq!(ssh_control_dir_in(long_rt.clone(), fallback.clone(), fb_limit, true), Some(fallback.clone()));
        assert!(dir_is_safe(&fallback));
        std::fs::set_permissions(&fallback, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(ssh_control_dir_in(long_rt, fallback, fb_limit, true), None);
    }

    #[test]
    fn dir_is_safe_requires_owned_0700_directory() {
        let dir = crate::session::TestDir::new("thel-safe-dir");
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(dir_is_safe(&dir.0));
        let file = dir.0.join("not-a-dir");
        std::fs::write(&file, "x").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!dir_is_safe(&file));
        let link = dir.0.join("symlink-to-dir");
        std::os::unix::fs::symlink(&dir.0, &link).unwrap();
        assert!(!dir_is_safe(&link));
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!dir_is_safe(&dir.0));
    }

    #[test]
    fn use_ssh_control_path_persists_only_for_ssh_key_choice() {
        let dir = crate::session::TestDir::new("thel-ssh-control");
        let target = "box";
        let s = SshSettings { key: Some(KeyChoice::Ssh), use_ssh_control_path: true, ..Default::default() };
        set_ssh_settings_in(&dir.0, target, s).unwrap();
        let raw_json = std::fs::read_to_string(settings_file_in(&dir.0, target)).unwrap();
        assert!(raw_json.contains(r#""useSshControlPath":true"#), "{raw_json}");
        let loaded = ssh_settings_in(&dir.0, target);
        assert!(uses_ssh_control_path(&loaded));
        // No key chosen is the user's SSH setup too.
        assert!(uses_ssh_control_path(&SshSettings { use_ssh_control_path: true, ..Default::default() }));

        // Switching to an explicit key file clears use_ssh_control_path.
        let key_file = dir.0.join("id_custom");
        std::fs::write(&key_file, "dummy").unwrap();
        let with_file = SshSettings {
            key: Some(KeyChoice::File(key_file.display().to_string())),
            use_ssh_control_path: true,
            ..Default::default()
        };
        set_ssh_settings_in(&dir.0, target, with_file).unwrap();
        let loaded_file = ssh_settings_in(&dir.0, target);
        assert!(!loaded_file.use_ssh_control_path);
        assert!(!uses_ssh_control_path(&loaded_file));

        // Even if hand-edited on disk with a File key, uses_ssh_control_path is false.
        std::fs::write(
            settings_file_in(&dir.0, "hand-file"),
            format!(r#"{{"key":{{"kind":"file","path":"{}"}},"useSshControlPath":true}}"#, key_file.display()),
        )
        .unwrap();
        let hand = ssh_settings_in(&dir.0, "hand-file");
        assert!(!uses_ssh_control_path(&hand));

        // Private-connection stop transitions.
        let priv_ssh = SshSettings { key: Some(KeyChoice::Ssh), ..Default::default() };
        let reuse_ssh = SshSettings { key: Some(KeyChoice::Ssh), use_ssh_control_path: true, ..Default::default() };
        let own_ssh = SshSettings { key: Some(KeyChoice::Own), ..Default::default() };
        let port_args = vec!["-p".into(), "2222".into()];
        assert!(!should_stop_private_ssh(&priv_ssh, &[], &priv_ssh, &[], false), "env-only change keeps private socket");
        assert!(should_stop_private_ssh(&priv_ssh, &[], &priv_ssh, &port_args, false), "port change stops private socket");
        assert!(should_stop_private_ssh(&priv_ssh, &[], &own_ssh, &[], false), "first Set up key stops private socket");
        assert!(should_stop_private_ssh(&priv_ssh, &[], &reuse_ssh, &[], false), "enabling reuse retires private socket");
        assert!(!should_stop_private_ssh(&reuse_ssh, &[], &priv_ssh, &[], false), "leaving reuse has no private socket");
        assert!(!should_stop_private_ssh(&reuse_ssh, &[], &reuse_ssh, &port_args, false), "reuse mode never stops private socket");
    }

    #[test]
    fn machine_env_is_validated_persisted_and_merged_under_terminal_env() {
        let dir = crate::session::TestDir::new("thel-machine-env");
        let target = "box";
        // Legacy settings files without `env` still read cleanly.
        std::fs::write(settings_file_in(&dir.0, target), r#"{"key":{"kind":"ssh"},"port":2222}"#).unwrap();
        let legacy = ssh_settings_in(&dir.0, target);
        assert!(legacy.env.is_empty());
        assert_eq!(legacy.port, Some(2222));

        // Invalid, reserved, and NUL-containing entries are rejected.
        for bad in ["", "1BAD", "A=B", "A B", "MY-VAR", "THEL", "THEL_TERMINAL_ID", "THEL_PORT"] {
            let env = BTreeMap::from([(bad.to_string(), "1".to_string())]);
            let s = SshSettings { key: Some(KeyChoice::Ssh), port: None, env, ..Default::default() };
            assert!(set_ssh_settings_in(&dir.0, target, s).is_err(), "{bad:?} should fail");
        }
        let nul = BTreeMap::from([("OK".to_string(), "a\0b".to_string())]);
        assert!(set_ssh_settings_in(&dir.0, target, SshSettings { env: nul, ..Default::default() }).is_err());

        // Valid variables (including empty values and `=`) persist and merge
        // underneath per-terminal env so per-terminal values win on conflict.
        let env = BTreeMap::from([
            ("CLEAR_ME".into(), "".into()),
            ("CUSTOM".into(), "from-machine".into()),
            ("FLAGS".into(), "a=b".into()),
        ]);
        let saved = SshSettings { key: Some(KeyChoice::Ssh), port: Some(2222), env: env.clone(), ..Default::default() };
        set_ssh_settings_in(&dir.0, target, saved).unwrap();
        assert_eq!(ssh_settings_in(&dir.0, target).env, env);

        let term_env = HashMap::from([
            ("CUSTOM".into(), "from-terminal".into()),
            ("THEL_PORT".into(), "3000".into()),
        ]);
        let merged = merge_machine_env(Some(target), Some(&dir.0), Some(&term_env)).unwrap();
        assert_eq!(merged.get("CLEAR_ME").map(String::as_str), Some(""));
        assert_eq!(merged.get("FLAGS").map(String::as_str), Some("a=b"));
        assert_eq!(merged.get("CUSTOM").map(String::as_str), Some("from-terminal"));
        assert_eq!(merged.get("THEL_PORT").map(String::as_str), Some("3000"));

        // Reserved names hand-edited into the settings file are skipped on use.
        std::fs::write(
            settings_file_in(&dir.0, "hand"),
            r#"{"env":{"THEL":"0","THEL_TERMINAL_ID":"fake","EDITOR":"vim"}}"#,
        )
        .unwrap();
        let hand = merge_machine_env(Some("hand"), Some(&dir.0), None).unwrap();
        assert_eq!(hand, HashMap::from([("EDITOR".into(), "vim".into())]));

        // Local terminals never inherit a remote machine's env.
        assert_eq!(merge_machine_env(None, Some(&dir.0), Some(&term_env)), Some(term_env));
        assert_eq!(merge_machine_env(None, Some(&dir.0), None), None);
        assert_eq!(merge_machine_env(Some("other"), Some(&dir.0), None), None);
    }

    #[test]
    fn a_bridge_that_fails_reports_what_ssh_printed() {
        let started = Instant::now();
        let e = bridge_over(sh("echo 'sh: thel: not found' >&2; exit 127"), Duration::from_secs(5)).err().unwrap();
        assert_eq!(e, "sh: thel: not found");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(feature = "ssh-key-setup")]
    #[test]
    fn a_machine_key_is_made_once_and_installed_once() {
        let mut template = std::env::temp_dir().join("thel-keys.XXXXXX").into_os_string().into_encoded_bytes();
        template.push(0);
        // SAFETY: template is a writable, NUL-terminated path ending in XXXXXX,
        // which mkdtemp replaces in place.
        assert!(!unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null());
        template.pop();
        let tmp = PathBuf::from(String::from_utf8(template).unwrap());
        let keys = tmp.join("keys");
        let home = tmp.join("home");
        let bin = tmp.join("bin");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        // Stands in for ssh: runs the remote command here, in a fake home.
        let ssh = bin.join("ssh");
        std::fs::write(&ssh, "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift 2\nexec sh -c \"$1\"\n").unwrap();
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();

        let first = key_setup_in(&keys, "me@laptop.tail0.ts.net").unwrap();
        assert!(first.key.ends_with("me@laptop.tail0.ts.net"), "{}", first.key);
        assert_eq!(std::fs::metadata(&keys).unwrap().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&first.key).unwrap().mode() & 0o777, 0o600);
        let again = key_setup_in(&keys, "me@laptop.tail0.ts.net").unwrap();
        assert_eq!(first.command, again.command, "an existing key is kept");
        assert!(key_setup_in(&keys, "-oProxyCommand=x").is_err());

        let target = "me@laptop.tail0.ts.net";
        let key = |t| ssh_settings_in(&keys, t).key.unwrap();
        assert_eq!(key(target), KeyChoice::Own, "an existing own key is used");
        set_ssh_settings_in(&keys, target, SshSettings { key: Some(KeyChoice::Ssh), port: Some(2222), ..Default::default() }).unwrap();
        assert_eq!(ssh_settings_in(&keys, target), SshSettings { key: Some(KeyChoice::Ssh), port: Some(2222), ..Default::default() });
        let file = |p: String| SshSettings { key: Some(KeyChoice::File(p)), port: None, ..Default::default() };
        assert!(set_ssh_settings_in(&keys, target, file(tmp.join("none").display().to_string())).is_err());
        assert!(set_ssh_settings_in(&keys, target, file("relative".into())).is_err());
        set_ssh_settings_in(&keys, target, file(first.key.clone())).unwrap();
        assert_eq!(key(target), KeyChoice::File(first.key.clone()));
        assert_eq!(key("other"), KeyChoice::Ssh);
        let found = ssh_keys_in(&keys);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!((found[0].path.as_str(), found[0].kind.as_str(), found[0].touch), (first.key.as_str(), "ssh-ed25519", false));

        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        for _ in 0..2 {
            let out = std::process::Command::new(&first.command[0])
                .args(&first.command[1..])
                .env("PATH", &path)
                .env("HOME", &home)
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }
        let auth = std::fs::read_to_string(home.join(".ssh/authorized_keys")).unwrap();
        let public = std::fs::read_to_string(format!("{}.pub", first.key)).unwrap();
        assert_eq!(auth, format!("restrict,command=\"{BRIDGE_COMMAND}\" {}\n", public.trim()));
        assert_eq!(std::fs::metadata(home.join(".ssh")).unwrap().mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(not(feature = "ssh-key-setup"))]
    #[test]
    fn a_build_without_ssh_key_setup_ignores_and_refuses_own_key() {
        let dir = crate::session::TestDir::new("thel-no-key-setup");
        let target = "box";
        // Even if a pre-existing key file or saved "own" setting is on disk,
        // thel falls back to the user's SSH setup and refuses saving KeyChoice::Own.
        std::fs::write(machine_key_in(&dir.0, target), "dummy").unwrap();
        std::fs::write(settings_file_in(&dir.0, target), r#"{"key":{"kind":"own"},"port":2222}"#).unwrap();
        assert_eq!(ssh_settings_in(&dir.0, target), SshSettings { key: Some(KeyChoice::Ssh), port: Some(2222), ..Default::default() });
        assert!(set_ssh_settings_in(&dir.0, target, SshSettings { key: Some(KeyChoice::Own), ..Default::default() }).is_err());
    }

    #[test]
    fn a_tab_attached_over_a_bridge_shows_output_and_takes_typing() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "echo ready; cat".to_string()];
        d.open("t", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        until("the tab's first output", || printed(&d, "t").contains("ready"));
        let link = connect(&d);
        let cmd = Command::Attach { id: "t".into(), cols: 80, rows: 24 };
        let ssh = Ssh(sh("exec sleep 30").spawn().unwrap());
        let mut attached = attach_over(link.try_clone().unwrap(), link, ssh, &cmd, "t").unwrap();
        let mut reader = attached.reader().unwrap();
        let mut seen = String::new();
        while !seen.contains("ready") {
            if let AttachEvent::Output(b) = reader.next().unwrap() {
                seen.push_str(&String::from_utf8_lossy(&b));
            }
        }
        attached.input(b"typed\n").unwrap();
        until("the typing", || printed(&d, "t").contains("typed"));
    }

    #[test]
    fn typing_is_neither_a_reply_nor_a_focus_change() {
        for keys in [&b"ls\r"[..], b"\x1b[A", b"\x1b[1;5A", b"\x03", b"\x1b[<0;10;5M"] {
            assert!(is_typing(keys), "{keys:?}");
        }
        for not in [&b"\x1b[I"[..], b"\x1b[O", b"\x1b[12;40R", b"\x1b[?1;2c", b"\x1b]11;rgb:0/0/0\x1b\\"] {
            assert!(!is_typing(not), "{not:?}");
        }
    }

    #[test]
    fn closing_a_tab_attached_over_ssh_ends_its_reader() {
        let mut child = sh("exec sleep 30").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
        let (r, w) = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
        let cmd = Command::Attach { id: "t".into(), cols: 80, rows: 24 };
        let mut attached = attach_over(r, w, Ssh(child), &cmd, "t").unwrap();
        let mut reader = attached.reader().unwrap();
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(reader.next().is_err()));
        drop(attached);
        assert_eq!(ended.recv_timeout(Duration::from_secs(3)), Ok(true));
    }

    #[test]
    fn a_bridge_that_never_answers_gives_up_in_time() {
        // A leftover process holding stdout and stderr open, as an ssh
        // connection master may, must not keep the window waiting.
        let started = Instant::now();
        let e = bridge_over(sh("(sleep 5) & echo 'banner' >&2; exec sleep 5"), Duration::from_millis(300)).err().unwrap();
        assert_eq!(e, "banner");
        let e = bridge_over(sh("(sleep 5) & exec sleep 5"), Duration::from_millis(300)).err().unwrap();
        assert_eq!(e, NO_ANSWER);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    /// The real thing: `THEL_TEST_SSH_HOST=mac cargo test --lib
    /// connects_to_a_real_host -- --ignored`, with thel built from this
    /// commit on that host.
    #[test]
    #[ignore]
    fn connects_to_a_real_host() {
        let host = std::env::var("THEL_TEST_SSH_HOST").expect("THEL_TEST_SSH_HOST");
        let (mut r, mut w, build, _ssh) = ssh_connect(&host).unwrap();
        assert!(!build.is_empty());
        write_frame(&mut w, CONTROL, &serde_json::to_vec(&Command::Usage).unwrap()).unwrap();
        let (ty, p) = read_frame(&mut r).unwrap();
        assert_eq!(ty, CONTROL);
        assert!(parse_json::<UsageReply>(&p).is_some());
    }

    #[test]
    fn a_tab_takes_the_size_of_the_client_used_last() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "sleep 30".to_string()];
        d.open("t", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        let mut pane = connect(&d);
        open_pane(&mut pane, "t", 120, 40);
        until("the window's first size", || size_of(&d, "t") == (40, 120));
        let mut phone = connect(&d);
        send(&mut phone, &Command::Attach { id: "t".into(), cols: 50, rows: 20 });
        until("the phone's size", || size_of(&d, "t") == (20, 50));
        // Typing in the window gives it its size back; typing on the phone
        // takes it again. A query reply is no typing.
        type_into(&mut pane, "t", b"x");
        until("the window's size", || size_of(&d, "t") == (40, 120));
        // The replies xterm.js makes on its own: cursor position, device
        // attributes 1 and 2, a mode report, a colour, and a DCS.
        for reply in [
            &b"\x1b[1;1R"[..],
            b"\x1b[?1;2c",
            b"\x1b[>0;276;0c",
            b"\x1b[?2004;1$y",
            b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\",
            b"\x1bP1$r0m\x1b\\",
        ] {
            type_into(&mut phone, "t", reply);
        }
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(size_of(&d, "t"), (40, 120));
        type_into(&mut phone, "t", b"y");
        until("the phone's size again", || size_of(&d, "t") == (20, 50));
        // Resizing the window, or it losing focus, is no use of it.
        send(&mut pane, &Command::Resize { id: "t".into(), cols: 100, rows: 30 });
        type_into(&mut pane, "t", b"\x1b[O");
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(size_of(&d, "t"), (20, 50));
        phone.shutdown(Shutdown::Both).unwrap();
        until("the window's size back", || size_of(&d, "t") == (30, 100));
        d.kill("t");
    }

    /// The next TabFit `c` hears for tab `id`, skipping output and other events.
    fn next_fit(c: &mut UnixStream, id: &str) -> bool {
        c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        loop {
            let (ty, p) = read_frame(c).expect("a TabFit in time");
            if ty != CONTROL {
                continue;
            }
            if let Some(Event::TabFit { id: tab, fits }) = parse_json::<Event>(&p) {
                if tab == id {
                    return fits;
                }
            }
        }
    }

    #[test]
    fn each_client_hears_whether_the_tab_has_its_size_and_can_take_it_back() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "sleep 30".to_string()];
        d.open("t", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        let mut pane = connect(&d);
        open_pane(&mut pane, "t", 120, 40);
        assert!(next_fit(&mut pane, "t"));
        let mut phone = connect(&d);
        send(&mut phone, &Command::Attach { id: "t".into(), cols: 50, rows: 20 });
        assert!(next_fit(&mut phone, "t"));
        assert!(!next_fit(&mut pane, "t"));
        // Coming back to the window takes the size without a key.
        send(&mut pane, &Command::Use { id: "t".into() });
        assert!(next_fit(&mut pane, "t"));
        assert!(!next_fit(&mut phone, "t"));
        assert_eq!(size_of(&d, "t"), (40, 120));
        send(&mut phone, &Command::Use { id: "t".into() });
        assert!(next_fit(&mut phone, "t"));
        assert!(!next_fit(&mut pane, "t"));
        phone.shutdown(Shutdown::Both).unwrap();
        assert!(next_fit(&mut pane, "t"));
        d.kill("t");
    }

    #[test]
    fn a_window_that_stops_showing_a_tab_stops_sizing_it() {
        let d = Daemon::new();
        let args = vec!["-c".to_string(), "sleep 30".to_string()];
        d.open("t", "sh".into(), args, None, None, 80, 24, None, None).unwrap();
        let mut window = connect(&d);
        open_pane(&mut window, "t", 50, 20);
        until("the window's first size", || size_of(&d, "t") == (20, 50));
        let mut phone = connect(&d);
        send(&mut phone, &Command::Attach { id: "t".into(), cols: 100, rows: 30 });
        until("the phone's size", || size_of(&d, "t") == (30, 100));
        type_into(&mut window, "t", b"x");
        until("the window's size", || size_of(&d, "t") == (20, 50));
        // The pane goes and the window's title watcher comes.
        send(&mut window, &Command::Detach { id: "t".into() });
        let watcher = Command::Open {
            id: "t".into(),
            command: "sh".into(),
            args: Vec::new(),
            cwd: None,
            env: None,
            cols: 80,
            rows: 24,
            replay: Replay::Title,
            scrollback: None,
        };
        send(&mut window, &watcher);
        until("the phone's size", || size_of(&d, "t") == (30, 100));
        // With no one showing the tab, it keeps the phone's size until a
        // pane opens it again.
        phone.shutdown(Shutdown::Both).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(size_of(&d, "t"), (30, 100));
        open_pane(&mut window, "t", 120, 40);
        until("the pane's size", || size_of(&d, "t") == (40, 120));
        d.kill("t");
    }

    #[test]
    fn a_program_with_an_image_on_the_alternate_screen_redraws_it_for_a_new_client() {
        let d = Daemon::new();
        let script = "n=0; trap 'n=$((n+1)); printf \"drawn $n \"' WINCH; printf \"$0\"; echo ready; \
                      while :; do sleep 0.05; done";
        let shown = |id: &str| d.tabs.lock()[id].shared.lock().parser.screen().contents();
        for (id, start) in [("img", "\\033[?1049h\\033Pq~~\\033\\\\"), ("txt", "\\033[?1049h")] {
            d.open(id, "sh".into(), vec!["-c".into(), script.into(), start.into()], None, None, 80, 24, None, None).unwrap();
            until("the program", || shown(id).contains("ready"));
            let mut pane = connect(&d);
            open_pane(&mut pane, id, 80, 24);
            if id == "img" {
                until("the redraw", || shown(id).contains("drawn 1"));
            } else {
                std::thread::sleep(Duration::from_millis(300));
                assert!(!shown(id).contains("drawn"), "no image, no redraw");
            }
            d.kill(id);
        }
    }

    #[test]
    fn one_client_answers_the_programs_queries() {
        let d = Daemon::new();
        let script = "stty -echo -icanon; echo ready; exec cat -v";
        d.open("q", "sh".into(), vec!["-c".into(), script.into()], None, None, 80, 24, None, None).unwrap();
        until("the program", || printed(&d, "q").contains("ready"));
        let mut pane = connect(&d);
        open_pane(&mut pane, "q", 80, 24);
        let mut phone = connect(&d);
        send(&mut phone, &Command::Attach { id: "q".into(), cols: 80, rows: 24 });
        until("the phone's subscription", || d.tabs.lock()["q"].shared.lock().subscribers.len() == 2);
        type_into(&mut pane, "q", b"\x1b[1;1R");
        until("the window's reply", || printed(&d, "q").contains("^[[1;1R"));
        type_into(&mut phone, "q", b"\x1b[5;5R");
        type_into(&mut phone, "q", b"x");
        type_into(&mut pane, "q", b"\x1b[2;2R");
        until("the keys and the second reply", || printed(&d, "q").contains('x') && printed(&d, "q").contains("^[[2;2R"));
        assert!(!printed(&d, "q").contains("^[[5;5R"), "{:?}", printed(&d, "q"));
        // Once the window has been silent long enough, the phone answers.
        if let Some((_, at)) = d.tabs.lock()["q"].shared.lock().answerer.as_mut() {
            *at = at.checked_sub(ANSWER_WINDOW * 2).expect("the clock is past the window");
        }
        type_into(&mut phone, "q", b"\x1b[6;6R");
        until("the phone's reply", || printed(&d, "q").contains("^[[6;6R"));
        // A client that leaves doesn't keep the say for its successor.
        phone.shutdown(Shutdown::Both).unwrap();
        until("the phone's answer forgotten", || d.tabs.lock()["q"].shared.lock().answerer.is_none());
        d.kill("q");
    }

    #[test]
    fn replies_to_queries_are_told_from_keys() {
        for reply in [
            &b"\x1b[12;40R"[..],
            b"\x1b[0n",
            b"\x1b[?62;22c",
            b"\x1b[>1;10;0c",
            b"\x1b[?2026;2$y",
            b"\x1b[?1u",
            b"\x1b[8;24;80t",
            b"\x1b[?1;0;256S",
            b"\x1b]11;rgb:0000/0000/0000\x07",
            b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
            b"\x1bP>|xterm(390)\x1b\\",
            b"\x1b[?62;22c\x1b[12;40R",
        ] {
            assert!(is_reply(reply), "{reply:?}");
        }
        for keys in [
            &b""[..],
            b"a",
            b"\x1b[A",
            b"\x1b[3~",
            b"\x1bOP",
            b"\x1b",
            b"\x1b[c",
            b"\x1b[12;40Rls\r",
            b"\x1b]11;rgb:0000/0000/0000",
            b"\x1b[97;5u",
            b"\x1b[1;5S",
        ] {
            assert!(!is_reply(keys), "{keys:?}");
        }
    }

    #[test]
    fn a_sandboxed_program_can_neither_list_nor_attach() {
        let (a, mut b) = UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        assert!(!Command::Terminals.harmless(None));
        assert!(!Command::Attach { id: "t".into(), cols: 1, rows: 1 }.harmless(Some("t")));
        refuse(Command::Terminals, &client);
        let (_, p) = read_frame(&mut b).unwrap();
        assert!(parse_json::<TerminalsReply>(&p).unwrap().error.unwrap().contains("sandboxed"));
        refuse(Command::Attach { id: "t".into(), cols: 1, rows: 1 }, &client);
        let (_, p) = read_frame(&mut b).unwrap();
        assert!(matches!(parse_json::<Event>(&p), Some(Event::Error { message, .. }) if message.contains("sandboxed")));
    }

    #[test]
    fn terminals_lists_running_tabs_with_their_sessions_first() {
        let d = Daemon::new();
        let sleep = || vec!["-c".to_string(), "sleep 30".to_string()];
        d.open("b", "sh".into(), sleep(), None, None, 80, 24, None, None).unwrap();
        d.open("a", "sh".into(), sleep(), None, None, 80, 24, None, None).unwrap();
        let s = crate::session::DirSession { id: "s1".into(), name: "web".into(), terminals: vec!["b".into()] };
        d.directory.lock().insert("w".into(), vec![s]);
        let list = d.terminals();
        let shown: Vec<_> = list.iter().map(|t| (t.id.as_str(), t.session.as_deref())).collect();
        assert_eq!(shown, [("b", Some("web")), ("a", None)]);
        d.kill("a");
        d.kill("b");
    }

    #[test]
    fn subscriber_ref_counting_handles_overlapping_attach_detach() {
        let (a, _b) = std::os::unix::net::UnixStream::pair().unwrap();
        let client = Client::spawn(&a).unwrap();

        let mut sh = blank_tab();

        // Attach from background listener (count 1).
        sh.subscribers.push(Subscriber {
            client: client.clone(),
            count: 1,
            size: None,
            fits: None,
        });
        assert_eq!(sh.subscribers.len(), 1);
        assert_eq!(sh.subscribers[0].count, 1);

        // Attach from active pane (count 2).
        if let Some(sub) = sh.subscribers.iter_mut().find(|s| Arc::ptr_eq(&s.client, &client)) {
            sub.count += 1;
        }
        assert_eq!(sh.subscribers.len(), 1);
        assert_eq!(sh.subscribers[0].count, 2);

        // Detach from background listener (count 1, remains subscribed).
        if let Some(pos) = sh.subscribers.iter().position(|s| Arc::ptr_eq(&s.client, &client)) {
            sh.subscribers[pos].count = sh.subscribers[pos].count.saturating_sub(1);
            if sh.subscribers[pos].count == 0 {
                sh.subscribers.swap_remove(pos);
            }
        }
        assert_eq!(sh.subscribers.len(), 1);
        assert_eq!(sh.subscribers[0].count, 1);

        // Detach from active pane (count 0, removed).
        if let Some(pos) = sh.subscribers.iter().position(|s| Arc::ptr_eq(&s.client, &client)) {
            sh.subscribers[pos].count = sh.subscribers[pos].count.saturating_sub(1);
            if sh.subscribers[pos].count == 0 {
                sh.subscribers.swap_remove(pos);
            }
        }
        assert_eq!(sh.subscribers.len(), 0);
    }

    /// A daemon the user lets programs drive with `thel session`.
    fn session_daemon() -> Arc<Daemon> {
        let d = Daemon::new();
        d.session_cli.store(true, Ordering::SeqCst);
        d
    }

    /// `thel session` does nothing while the user has it off, and says where
    /// to turn it on; a program outside any tab learns nothing more.
    #[test]
    fn thel_session_is_off_until_the_user_turns_it_on() {
        let d = Daemon::new();
        let pid = caller_tab(&d);
        let list = || Request::List { all: true };
        let inside = peer(&d, Some(pid), false);
        assert_eq!(d.session(&inside, list()).error.as_deref(), Some(SESSION_CLI_OFF));
        let sandboxed = peer(&d, Some(pid), true);
        assert_eq!(d.session(&sandboxed, list()).error.as_deref(), Some(SESSION_CLI_OFF));
        assert!(d.approvals.lock().is_empty(), "nothing was asked");
        let outside = peer(&d, Some(std::process::id()), false);
        assert!(d.session(&outside, list()).error.unwrap().contains("inside a thel terminal"));
        d.session_cli.store(true, Ordering::SeqCst);
        assert!(d.session(&inside, list()).error.is_none());
        d.kill("caller");
    }

    /// Opens tab "caller" running a shell, and returns its pid.
    fn caller_tab(d: &Arc<Daemon>) -> u32 {
        d.open("caller", "sh".into(), vec![], Some("/".into()), None, 80, 24, None, None).unwrap();
        d.tabs.lock()["caller"].child.lock().process_id().unwrap()
    }

    /// A peer `pid`, in `d`'s tab "caller" when `sandboxed`.
    fn peer(d: &Daemon, pid: Option<u32>, sandboxed: bool) -> Peer {
        let tab = sandboxed.then(|| ("caller".into(), Arc::downgrade(&d.tabs.lock()["caller"].shared)));
        Peer { pid, sandboxed, tab, program: None, fd: -1 }
    }

    /// A terminal started for `thel session` that ends before any GUI shows it
    /// stays on the waiting list, and the GUI opening it later gets its exit
    /// instead of a second run.
    #[test]
    fn an_unshown_terminal_that_ended_is_not_run_again() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        let inside = peer(&d, Some(pid), false);
        let req = Request::New { name: None, cwd: "/".into(), command: vec!["true".into()] };
        let id = d.session(&inside, req).terminal.expect("a terminal id");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        // The exit is kept before the tab goes, so wait for both.
        while d.adopts.lock().iter().all(|(_, exit)| exit.is_none()) || d.tabs.lock().contains_key(&id) {
            assert!(std::time::Instant::now() < deadline, "the terminal never ended");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(d.adopts.lock().iter().any(|(a, _)| a.terminal == id));

        let (a, mut b) = std::os::unix::net::UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        let open = Command::Open {
            id: id.clone(),
            command: "true".into(),
            args: vec![],
            cwd: None,
            env: None,
            cols: 80,
            rows: 24,
            replay: Replay::Screen,
            scrollback: None,
        };
        d.watchers.lock().push(client.clone());
        dispatch(&d, open, &client, &peer(&d, None, false));

        // Every window hears it is placed, so none holds it back to place again.
        let mut next = || parse_json::<Event>(&read_frame(&mut b).unwrap().1);
        assert!(matches!(next(), Some(Event::Claimed { terminal }) if terminal == id));
        match next() {
            Some(Event::TabExited { id: got, code }) => assert_eq!((got, code), (id.clone(), Some(0))),
            _ => panic!("expected TabExited"),
        }
        assert!(!d.tabs.lock().contains_key(&id), "ran again");
        assert!(d.adopts.lock().is_empty());
        // So does closing one no window opened yet.
        let req = Request::New { name: None, cwd: "/".into(), command: vec!["sleep".into(), "10".into()] };
        let id = d.session(&inside, req).terminal.expect("a terminal id");
        assert!(matches!(next(), Some(Event::Adopt { .. })));
        d.kill(&id);
        assert!(matches!(next(), Some(Event::Claimed { terminal }) if terminal == id));
        d.kill("caller");
    }

    #[test]
    fn a_usage_reply_without_ports_still_parses() {
        let r: UsageReply = serde_json::from_str(r#"{"usage":{}}"#).unwrap();
        assert!(r.ports.is_empty());
    }

    #[test]
    fn reattach_queues_the_busy_state_and_ports_after_the_snapshot() {
        let (a, mut b) = std::os::unix::net::UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        let port = crate::pty::ListenPort { port: 5173, pid: 42, name: "node".into() };
        let mut sh = TabShared { busy: true, ports: vec![port.clone()], ..blank_tab() };

        reattach(&mut sh, "t1", &client, Replay::Screen, (24, 80));

        let (ty, p) = read_frame(&mut b).unwrap();
        assert_eq!((ty, parse_id_payload(&p).map(|(id, _)| id)), (OUTPUT, Some("t1".into())));
        let (_, p) = read_frame(&mut b).unwrap();
        assert!(matches!(parse_json::<Event>(&p), Some(Event::TabBusy { busy: true, .. })));
        let (ty, p) = read_frame(&mut b).unwrap();
        assert_eq!(ty, CONTROL);
        match parse_json::<Event>(&p) {
            Some(Event::TabPorts { id, ports }) => assert_eq!((id.as_str(), ports), ("t1", vec![port])),
            _ => panic!("expected TabPorts after the snapshot"),
        }
        assert_eq!(sh.subscribers.len(), 1);
    }

    #[test]
    fn a_client_cannot_ask_for_more_scrollback_than_the_limit() {
        assert_eq!(kept_lines(None, 24), DEFAULT_SCROLLBACK_LINES + 24);
        assert_eq!(kept_lines(Some(100), 24), 124);
        assert_eq!(kept_lines(Some(usize::MAX), 24), MAX_SCROLLBACK_LINES + 24);
    }

    #[test]
    fn a_full_scrollback_reattaches_in_frames_the_client_reads() {
        let (a, mut b) = std::os::unix::net::UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        let mut sh = blank_tab();
        sh.scrollback.bytes.extend(std::iter::repeat(b'x').take(MAX_SCROLLBACK_BYTES));

        reattach(&mut sh, "t1", &client, Replay::Screen, (24, 80));

        let mut got = 0;
        while got < MAX_SCROLLBACK_BYTES {
            let (ty, p) = read_frame(&mut b).unwrap();
            assert_eq!(ty, OUTPUT);
            let (id, data) = parse_id_payload(&p).unwrap();
            assert_eq!(id, "t1");
            got += data.len();
        }
        assert_eq!(got, MAX_SCROLLBACK_BYTES);
    }

    #[test]
    fn kill_session_rejects_invalid_sids() {
        // Must safely return without attempting to signal PID 0 or PID 1.
        kill_session(-1);
        kill_session(0);
        kill_session(1);
    }

    /// A tab whose program reads nothing, or closed its terminal and runs on,
    /// holds up no other tab, and gets no more than it can hold.
    #[cfg(unix)]
    #[test]
    fn a_stuck_tab_stalls_no_other() {
        let d = Daemon::new();
        let sh = |script: &str| vec!["-c".to_string(), script.to_string()];
        // Not line by line: macOS takes and drops what a terminal in that mode
        // has no room for, so nothing would wait.
        d.open("quiet", "sh".into(), sh("stty -icanon -echo; echo ready; sleep 10"), None, None, 80, 24, None, None).unwrap();
        d.open("gone", "sh".into(), sh("echo ready; exec </dev/null >/dev/null 2>&1; sleep 10"), None, None, 80, 24, None, None)
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        for id in ["quiet", "gone"] {
            let tab = d.tabs.lock()[id].shared.clone();
            while !tab.lock().scrollback.bytes.iter().copied().collect::<Vec<u8>>().ends_with(b"ready\r\n") {
                assert!(std::time::Instant::now() < deadline, "the {id} tab never got ready");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let start = std::time::Instant::now();
        d.input("quiet", &vec![b'x'; 1 << 20]).unwrap();
        // What it doesn't read waits up to a limit, then typing fails at once.
        let more = d.input("quiet", &vec![b'y'; 1 << 20]).unwrap_err();
        assert!(more.contains("not reading"), "{more}");
        assert!(start.elapsed() < Duration::from_millis(500));
        // Its reader finds the terminal closed right after; one stuck on the
        // tab's exit would hold up every look at the tabs from then on.
        while start.elapsed() < Duration::from_secs(1) {
            let at = std::time::Instant::now();
            assert_eq!(d.roots().len(), 2);
            assert!(at.elapsed() < Duration::from_millis(500), "took {:?}", at.elapsed());
        }
        d.kill("quiet");
        d.kill("gone");
    }

    /// A program in one tab opens a session and a terminal, lists them and
    /// types into one; the same requests from outside any tab, or from a
    /// sandboxed program, are refused.
    #[test]
    fn a_program_in_a_tab_drives_sessions() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] }],
        );
        let inside = peer(&d, Some(pid), false);
        let ask = |peer: &Peer, req: Request| d.session(peer, req);

        let new = ask(&inside, Request::New { name: None, cwd: "/tmp".into(), command: vec![] });
        let new_id = new.terminal.expect("a terminal id");
        let term = ask(&inside, Request::Terminal { session: None, cwd: "/".into(), command: vec!["cat".into()] });
        let cat = term.terminal.expect("a terminal id");
        assert_eq!(
            d.adopts.lock().iter().map(|(a, _)| a.place.clone()).collect::<Vec<_>>(),
            [
                Place::NewSession { name: "tmp".into(), window: Some("main".into()) },
                Place::Session { id: "s1".into() },
            ]
        );
        assert!(d.adopts.lock().iter().all(|(a, _)| !a.sandboxed));

        let listed = ask(&inside, Request::List { all: false }).sessions;
        assert!(listed.iter().any(|l| l.id.as_deref() == Some("s1")
            && l.terminals.iter().any(|t| t.id == cat && t.state == crate::session::TerminalState::Starting)));
        assert!(ask(&inside, Request::SendKeys { terminal: cat.clone(), data: b"hi\r".to_vec() })
            .error
            .is_none());
        let err = |r: Reply| r.error.unwrap_or_default();
        assert_eq!(
            err(ask(&inside, Request::SendKeys { terminal: "nope".into(), data: vec![] })),
            "no terminal nope"
        );
        let nope = Request::Terminal { session: Some("nope".into()), cwd: "/".into(), command: vec![] };
        assert!(err(ask(&inside, nope)).contains("no session named or with id \"nope\""));

        let outside = peer(&d, Some(std::process::id()), false);
        assert!(ask(&outside, Request::List { all: false }).error.unwrap().contains("inside a thel terminal"));
        // A sandboxed program may list, but must ask for the rest (see
        // a_sandboxed_request_waits_for_the_users_answer).
        let sandboxed = peer(&d, Some(pid), true);
        assert!(ask(&sandboxed, Request::List { all: false }).error.is_none());

        for id in ["caller".to_string(), new_id, cat] {
            d.kill(&id);
        }
        assert!(d.adopts.lock().is_empty());
    }

    /// `thel session note` reads and edits the caller's session notes, or
    /// another's by name, and tells the watching GUIs what changed.
    #[test]
    fn a_program_in_a_tab_edits_session_notes() {
        use crate::session::NoteEdit;
        let d = session_daemon();
        let pid = caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![
                DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] },
                DirSession { id: "s2".into(), name: "web".into(), terminals: vec![] },
            ],
        );
        let inside = peer(&d, Some(pid), false);
        let note = |session: Option<&str>, edit: Option<NoteEdit>| {
            d.session(&inside, Request::Note { session: session.map(Into::into), edit })
        };

        assert!(note(None, None).error.unwrap().contains("no thel window"));
        let tmp = crate::session::TestDir::new("thel-notes");
        let dir = tmp.0.clone();
        *d.notes_dir.lock() = Some(dir.clone());

        assert_eq!(note(None, None).note.as_deref(), Some(""));
        let add = |t: &str| Some(NoteEdit::Append { text: t.into() });
        note(None, add("one"));
        assert_eq!(note(None, add("two")).note, None, "an edit doesn't read the notes back");
        assert_eq!(note(None, None).note.as_deref(), Some("one\ntwo\n"));
        assert_eq!(std::fs::read_to_string(dir.join("s1.md")).unwrap(), "one\ntwo\n");
        note(Some("web"), Some(NoteEdit::Set { text: "w".into() }));
        assert_eq!(note(Some("s2"), None).note.as_deref(), Some("w"));
        note(Some("web"), Some(NoteEdit::Set { text: String::new() }));
        assert!(!dir.join("s2.md").exists(), "cleared notes leave no file");
        assert!(note(Some("nope"), None).error.is_some());

        // Appends from programs running at once all land.
        std::thread::scope(|s| {
            for i in 0..8 {
                let note = &note;
                s.spawn(move || {
                    for j in 0..10 {
                        note(Some("web"), add(&format!("{i}.{j}")));
                    }
                });
            }
        });
        assert_eq!(note(Some("web"), None).note.unwrap().lines().count(), 80);

        d.kill("caller");
    }

    /// Sends `req` from `peer` on another thread, for one that waits for an
    /// answer.
    #[cfg(target_os = "linux")]
    fn ask_bg(d: &Arc<Daemon>, peer: &Peer, req: Request) -> std::thread::JoinHandle<Reply> {
        let (d, peer) = (d.clone(), peer.clone());
        std::thread::spawn(move || d.session(&peer, req))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_program_asks_before_reading_notes() {
        let d = session_daemon();
        caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![
                DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] },
                DirSession { id: "s2".into(), name: "web".into(), terminals: vec!["t2".into()] },
                DirSession { id: "s3".into(), name: "web".into(), terminals: vec![] },
            ],
        );
        let peer = peer(&d, None, true);
        let waiter = ask_bg(&d, &peer, Request::Note { session: Some("s2".into()), edit: None });
        // The prompt names the session the id stands for.
        let a = first_approval(&d);
        assert_eq!(a.summary, "read the notes of session \"web\" (id s2)");
        d.answer(a.req, false, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("denied in thel"));

        // An allowed request acts on the session it was allowed for, not on
        // one that took its place under a name like its id.
        d.denied.lock().clear();
        let waiter = ask_bg(&d, &peer, Request::Note { session: Some("s2".into()), edit: None });
        let a = first_approval(&d);
        d.directory.lock().get_mut("main").unwrap()[1] =
            DirSession { id: "s9".into(), name: "s2".into(), terminals: vec![] };
        d.answer(a.req, true, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("the session this was allowed for closed"));

        d.kill("caller");
    }

    /// A sandboxed program gets one question at a time per terminal, and a
    /// request too long to show in full is refused without asking.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_program_cant_flood_the_prompt() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        let peer = peer(&d, Some(pid), true);
        let long = Request::SendKeys { terminal: "caller".into(), data: vec![b'x'; APPROVAL_SUMMARY_MAX] };
        let err = d.session(&peer, long).error.unwrap();
        assert!(err.contains("too long"), "{err}");
        assert!(d.approvals.lock().is_empty());

        let keys = || Request::SendKeys { terminal: "caller".into(), data: b"ls".to_vec() };
        let waiter = ask_bg(&d, &peer, keys());
        let req = first_approval(&d).req;
        let err = d.session(&peer, keys()).error.unwrap();
        assert!(err.contains("already waiting"), "{err}");
        // Whatever it names, so a wait tells it nothing about what is there.
        let note = Request::Note { session: Some("nope".into()), edit: None };
        let folder = Request::New { name: None, cwd: "/nope".into(), command: vec![] };
        for req in [note, folder] {
            assert!(d.session(&peer, req).error.unwrap().contains("already waiting"));
        }
        d.answer(req, false, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("denied in thel"));
        d.kill("caller");
    }

    /// A question shown in a window that leaves is asked again in another.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_window_that_leaves_hands_on_its_questions() {
        let d = session_daemon();
        caller_tab(&d);
        let api = DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] };
        d.report("w1".into(), vec![api]);
        d.report("w2".into(), vec![DirSession { id: "s2".into(), name: "web".into(), terminals: vec![] }]);
        let peer = peer(&d, None, true);
        let waiter = ask_bg(&d, &peer, Request::SendKeys { terminal: "caller".into(), data: b"ls".to_vec() });
        assert_eq!(first_approval(&d).window.as_deref(), Some("w1"));
        d.report("w1".into(), vec![]);
        let a = first_approval(&d);
        assert_eq!(a.window.as_deref(), Some("w2"));
        d.answer(a.req, false, false);
        waiter.join().unwrap();
        d.kill("caller");
    }

    /// A terminal asked to start in a folder that isn't there doesn't start.
    #[test]
    fn a_terminal_starts_only_in_a_folder() {
        let d = session_daemon();
        let start = |cwd: &str| d.start(vec![], cwd.into(), Place::Session { id: "s1".into() }, false);
        assert_eq!(start("/nope").unwrap_err(), "no folder /nope");
        assert!(d.adopts.lock().is_empty());
    }

    /// A sandboxed list shows the caller's session and the ones it started
    /// without asking, and every session after a yes.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_list_shows_what_it_started_and_asks_for_the_rest() {
        let d = session_daemon();
        caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![
                DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] },
                DirSession { id: "s2".into(), name: "web".into(), terminals: vec!["t2".into()] },
            ],
        );
        let peer = peer(&d, None, true);
        let names = |r: Reply| r.sessions.into_iter().map(|l| l.name).collect::<Vec<_>>();
        let new = Request::New { name: Some("dev".into()), cwd: "/".into(), command: vec!["cat".into()] };
        let waiter = ask_bg(&d, &peer, new);
        d.answer(first_approval(&d).req, true, false);
        let dev = waiter.join().unwrap().terminal.expect("a terminal id");
        assert_eq!(names(d.session(&peer, Request::List { all: false })), ["api", "dev"]);

        // Once a window shows it, the session has an id and still lists.
        d.adopts.lock().clear();
        d.directory.lock().get_mut("main").unwrap().push(DirSession {
            id: "s3".into(),
            name: "dev".into(),
            terminals: vec![dev.clone()],
        });
        for (id, title) in [("caller", "mine"), (&dev, "theirs")] {
            let shared = d.tabs.lock()[id].shared.clone();
            let mut sh = shared.lock();
            sh.parser.process(format!("\x1b]2;{title}\x07").as_bytes());
            sh.busy = id == dev;
        }
        fn titles(r: &Reply) -> Vec<(&str, Option<&str>, bool)> {
            r.sessions.iter().flat_map(|l| &l.terminals).map(|t| (t.id.as_str(), t.title.as_deref(), t.busy)).collect()
        }
        let listed = d.session(&peer, Request::List { all: false });
        assert_eq!(titles(&listed), [("caller", Some("mine"), false), (&dev, None, true)]);
        assert_eq!(names(listed), ["api", "dev"]);

        let waiter = ask_bg(&d, &peer, Request::List { all: true });
        let a = first_approval(&d);
        assert_eq!(a.summary, "list every session and its terminals, with their titles");
        d.answer(a.req, true, false);
        let all = waiter.join().unwrap();
        assert_eq!(titles(&all), [("caller", Some("mine"), false), ("t2", None, false), (&dev, Some("theirs"), true)]);
        assert_eq!(names(all), ["api", "web", "dev"]);
        d.kill(&dev);
        d.kill("caller");
        assert!(d.started.lock().is_empty());
    }

    #[test]
    fn screen_text_reads_the_screen_and_reaches_back_one_screen() {
        let mut p = new_parser(3, 20, PARSER_SCROLLBACK_LINES);
        p.process(b"l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\nl7\r\nl8  \r\n");
        assert_eq!(screen_text(&mut p, None), "l7\nl8\n");
        assert_eq!(screen_text(&mut p, Some(1)), "l8\n");
        assert_eq!(screen_text(&mut p, Some(4)), "l5\nl6\nl7\nl8\n");
        // One screen back at most, and the view is left where it was.
        assert_eq!(screen_text(&mut p, Some(99)), "l4\nl5\nl6\nl7\nl8\n");
        assert_eq!(p.screen().scrollback(), 0);
    }

    #[test]
    fn a_taller_screen_shows_the_lines_above_it_again() {
        let mut p = new_parser(4, 20, PARSER_SCROLLBACK_LINES);
        for i in 0..10 {
            p.process(format!("line {i}\r\n").as_bytes());
        }
        p.process(b"$ ");
        p.set_size(nz(8), nz(20));
        let rows: Vec<_> = p.screen().rows(0, 20).collect();
        assert_eq!(rows, ["line 3", "line 4", "line 5", "line 6", "line 7", "line 8", "line 9", "$ "]);
    }

    /// Reads a tab the daemon opened itself, so it covers the parser real
    /// terminals get.
    #[test]
    fn reading_a_terminal_reaches_back_past_its_screen() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        let inside = peer(&d, Some(pid), false);
        let script = "i=0; while [ $i -lt 100 ]; do i=$((i+1)); echo $i; done; sleep 30";
        let command = vec!["sh".to_string(), "-c".to_string(), script.to_string()];
        let id = d
            .session(&inside, Request::New { name: None, cwd: "/".into(), command })
            .terminal
            .expect("a terminal id");
        let rows = d.tabs.lock().get(&id).unwrap().shared.lock().parser.screen().size().0.get() as usize;
        let lines = rows + 5;
        let want: String = (101 - lines..=100).map(|n| format!("{n}\n")).collect();
        let read = Request::Read { terminal: id.clone(), lines: Some(lines) };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let got = d.session(&inside, read.clone()).output;
            if got.as_deref() == Some(want.as_str()) {
                break;
            }
            assert!(Instant::now() < deadline, "read {got:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
        d.kill(&id);
        d.kill("caller");
    }

    /// A program in a thel terminal can wait on another until it goes quiet
    /// or ends, then read what it printed. A sandboxed one asks first, except
    /// about its own terminal and those it started.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_program_waits_on_another_terminal_and_reads_it() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        let inside = peer(&d, Some(pid), false);
        let sh = |script: &str| vec!["sh".to_string(), "-c".to_string(), script.to_string()];
        let req = Request::New { name: None, cwd: "/".into(), command: sh("echo hello; sleep 30") };
        let id = d.session(&inside, req).terminal.expect("a terminal id");
        let read = Request::Read { terminal: id.clone(), lines: None };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while d.session(&inside, read.clone()).output.as_deref() != Some("hello\n") {
            assert!(std::time::Instant::now() < deadline, "it never printed");
            std::thread::sleep(Duration::from_millis(10));
        }
        let wait = Request::Wait { terminal: id.clone(), idle: 1, timeout: 5 };
        assert_eq!(d.session(&inside, wait).output.as_deref(), Some("idle\n"));
        let busy = d.session(&inside, Request::Wait { terminal: id.clone(), idle: 30, timeout: 1 });
        assert_eq!(busy.error.as_deref(), Some("the terminal was still busy after 1s"));

        let sandboxed = peer(&d, None, true);
        let waiter = ask_bg(&d, &sandboxed, read);
        let a = first_approval(&d);
        assert_eq!(a.summary, format!("read the screen of terminal {id}"));
        assert_eq!(a.target.as_deref(), Some(id.as_str()));
        d.answer(a.req, true, false);
        assert_eq!(waiter.join().unwrap().output.as_deref(), Some("hello\n"));
        let own = Request::Read { terminal: "caller".into(), lines: None };
        assert!(d.session(&sandboxed, own).error.is_none());
        assert!(d.approvals.lock().is_empty(), "its own terminal needs no yes");

        // One it started runs outside its sandbox, so reading it asks.
        let new = Request::New { name: None, cwd: "/".into(), command: sh("echo out; sleep 30") };
        let waiter = ask_bg(&d, &sandboxed, new);
        d.answer(first_approval(&d).req, true, false);
        let started = waiter.join().unwrap().terminal.expect("a terminal id");
        let waiter = ask_bg(&d, &sandboxed, Request::Wait { terminal: started.clone(), idle: 1, timeout: 5 });
        assert_eq!(first_approval(&d).summary, format!("watch terminal {started} until it goes quiet"));
        d.answer(first_approval(&d).req, false, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("denied in thel"));
        d.kill(&started);

        // A terminal closed during a wait ends it.
        let waiter = {
            let (d, inside, id) = (d.clone(), inside.clone(), id.clone());
            std::thread::spawn(move || d.session(&inside, Request::Wait { terminal: id, idle: 30, timeout: 5 }))
        };
        std::thread::sleep(Duration::from_millis(200));
        d.kill(&id);
        assert_eq!(waiter.join().unwrap().output.as_deref(), Some("exited\n"));
        let req = Request::New { name: None, cwd: "/".into(), command: sh("sleep 1; exit 3") };
        let id = d.session(&inside, req).terminal.expect("a terminal id");
        let ended = d.session(&inside, Request::Wait { terminal: id, idle: 30, timeout: 5 });
        assert_eq!(ended.output.as_deref(), Some("exited 3\n"), "{ended:?}");
        d.kill("caller");
    }

    /// The first question waiting for an answer, once one comes in.
    #[cfg(target_os = "linux")]
    fn first_approval(d: &Daemon) -> Approval {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some((a, _)) = d.approvals.lock().first() {
                return a.clone();
            }
            assert!(std::time::Instant::now() < deadline, "no question came in");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// An allowed request acts on the session it was allowed for, not on one
    /// that took its place under a name like its id, and a sandboxed list
    /// shows only the caller's own session.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_request_acts_on_the_session_it_was_allowed_for() {
        let d = session_daemon();
        caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![
                DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] },
                DirSession { id: "s2".into(), name: "web".into(), terminals: vec!["t2".into()] },
            ],
        );
        let peer = peer(&d, None, true);
        // A name it can't see gets the same answer whether it exists or not.
        let nope = Request::Terminal { session: Some("nope".into()), cwd: "/".into(), command: vec![] };
        assert_eq!(d.session(&peer, nope).error.as_deref(), Some("no session by that name or id"));
        assert!(d.approvals.lock().is_empty());
        let req = Request::Terminal { session: Some("s2".into()), cwd: "/".into(), command: vec![] };
        let waiter = ask_bg(&d, &peer, req);
        let a = first_approval(&d);
        assert_eq!(a.summary, "open a terminal running a shell in /, in session \"web\"");
        assert_eq!(a.caller_session.as_deref(), Some("session \"api\""));
        d.directory.lock().get_mut("main").unwrap()[1] =
            DirSession { id: "s9".into(), name: "s2".into(), terminals: vec![] };
        d.answer(a.req, true, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("the session this was allowed for closed"));
        assert!(d.adopts.lock().is_empty());

        let listed = d.session(&peer, Request::List { all: false }).sessions;
        assert_eq!(listed.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["api"]);
        d.kill("caller");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_request_waits_for_the_users_answer() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        d.directory.lock().insert(
            "main".into(),
            vec![DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] }],
        );
        let peer = Peer { program: Some((pid, start_time(pid).unwrap())), ..peer(&d, Some(pid), true) };
        let keys = || Request::SendKeys { terminal: "caller".into(), data: b"ls\r".to_vec() };
        let asking = {
            let (d, peer) = (d.clone(), peer.clone());
            move |answer: Option<(bool, bool)>| {
                let waiter = ask_bg(&d, &peer, keys());
                let a = first_approval(&d);
                assert_eq!(a.target.as_deref(), Some("caller"));
                assert!(a.own_session);
                assert_eq!(a.window.as_deref(), Some("main"));
                // The terminal's process stands in for the sandboxed program.
                assert!(a.program.is_some_and(|p| p.starts_with('/')), "names the program");
                let req = a.req;
                if let Some((allow, remember)) = answer {
                    d.answer(req, allow, remember);
                    // A no's pause is set as the answer lands, before the
                    // request wakes.
                    assert!(allow || d.denied.lock().contains_key("caller"));
                }
                waiter.join().unwrap()
            }
        };

        assert_eq!(asking(Some((false, false))).error.as_deref(), Some("denied in thel"));
        // A no holds back the next question, longer after each no.
        let again = || d.session(&peer, keys()).error.unwrap_or_default();
        let pause_over = || d.denied.lock().get_mut("caller").unwrap().0 = std::time::Instant::now();
        assert_eq!(again(), "denied in thel; ask again in 30 s");
        pause_over();
        assert_eq!(asking(Some((false, false))).error.as_deref(), Some("denied in thel"));
        assert_eq!(again(), "denied in thel; ask again in 60 s");
        pause_over();
        assert!(asking(Some((true, false))).error.is_none());
        assert!(d.denied.lock().is_empty());
        assert!(d.approvals.lock().is_empty());
        // Allowed for good: the next request goes through without asking.
        assert!(asking(Some((true, true))).error.is_none());
        assert!(d.session(&peer, keys()).error.is_none());
        let new = d.session(&peer, Request::New { name: None, cwd: "/".into(), command: vec![] });
        assert!(d.adopts.lock().iter().all(|(a, _)| a.sandboxed));
        d.kill(&new.terminal.expect("a terminal id"));
        assert!(d.approvals.lock().is_empty());
        // For that program only: another one in the terminal still asks.
        let other = Peer { program: Some((pid, 2)), ..peer.clone() };
        // One the prompt can't name is allowed once at most.
        let waiter = ask_bg(&d, &other, keys());
        let a = first_approval(&d);
        assert_eq!(a.program, None);
        d.answer(a.req, true, true);
        assert!(waiter.join().unwrap().error.is_none());
        assert_eq!(d.trusted.lock().get("caller"), peer.program.as_ref());
        let waiter = ask_bg(&d, &other, keys());
        d.answer(first_approval(&d).req, false, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("denied in thel"));
        // Until the terminal ends.
        d.kill("caller");
        assert!(d.trusted.lock().is_empty());
    }

    /// A close asks the user whoever the caller, even a program allowed
    /// everything, and a yes holds once. The window showing what it closes
    /// does the closing; with none open, the daemon ends a terminal itself
    /// and can't close a session.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_close_always_asks_the_user() {
        let d = session_daemon();
        let pid = caller_tab(&d);
        d.open("other", "sh".into(), vec![], Some("/".into()), None, 80, 24, None, None).unwrap();
        d.directory.lock().insert(
            "main".into(),
            vec![DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into(), "other".into()] }],
        );
        let inside = peer(&d, Some(pid), false);
        let close = || Request::Close { terminal: "other".into() };
        let answer = |peer: &Peer, req: Request, allow: bool, remember: bool| {
            let waiter = ask_bg(&d, peer, req);
            let a = first_approval(&d);
            d.answer(a.req, allow, remember);
            d.denied.lock().clear();
            (a, waiter.join().unwrap())
        };
        let (gui_end, mut gui) = UnixStream::pair().unwrap();
        gui.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let next_close = |gui: &mut UnixStream| loop {
            let (_, p) = read_frame(gui).unwrap();
            if let Some(Event::Close(c)) = parse_json::<Event>(&p) {
                break c;
            }
        };

        assert_eq!(d.session(&inside, Request::Close { terminal: "nope".into() }).error.as_deref(), Some("no terminal by that id"));
        assert!(d.approvals.lock().is_empty(), "nothing to close, nothing asked");
        let (a, reply) = answer(&inside, close(), false, false);
        assert!(!a.sandboxed && a.once && a.own_session);
        assert_eq!((a.summary.as_str(), a.target.as_deref()), ("close terminal other", Some("other")));
        assert_eq!(reply.error.as_deref(), Some("denied in thel"));
        assert!(d.tabs.lock().contains_key("other"));

        let sandboxed = Peer { program: Some((pid, start_time(pid).unwrap())), ..peer(&d, Some(pid), true) };
        d.trusted.lock().insert("caller".into(), sandboxed.program.unwrap());
        let (a, reply) = answer(&sandboxed, close(), false, false);
        assert!(a.sandboxed && a.once, "asked though the program is allowed everything");
        assert_eq!(reply.error.as_deref(), Some("denied in thel"));
        d.trusted.lock().clear();

        d.watchers.lock().push(Client::spawn(&gui_end).unwrap());
        let (_, reply) = answer(&sandboxed, close(), true, true);
        assert!(reply.error.is_none());
        assert!(d.trusted.lock().is_empty(), "a yes to a close is not a yes for good");
        assert_eq!(next_close(&mut gui), Closing::Terminal { id: "other".into() });
        let (a, reply) = answer(&inside, Request::CloseSession { session: None }, true, false);
        assert_eq!(a.summary, "close session \"api\", with all its terminals and its notes");
        assert!(a.own_session);
        assert!(reply.error.is_none());
        assert_eq!(next_close(&mut gui), Closing::Session { id: "s1".into() });

        d.watchers.lock().clear();
        let reply = d.session(&inside, Request::CloseSession { session: None });
        assert_eq!(reply.error.as_deref(), Some(NO_WINDOW_TO_CLOSE));
        assert!(d.approvals.lock().is_empty(), "nothing to close it with, nothing asked");
        let (_, reply) = answer(&inside, close(), true, false);
        assert!(reply.error.is_none());
        assert!(!d.tabs.lock().contains_key("other"), "ended by the daemon");

        // Another session's terminal is not the caller's own.
        d.open("web", "sh".into(), vec![], Some("/".into()), None, 80, 24, None, None).unwrap();
        d.directory.lock().insert(
            "main".into(),
            vec![
                DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["caller".into()] },
                DirSession { id: "s2".into(), name: "web".into(), terminals: vec!["web".into()] },
            ],
        );
        let (a, _) = answer(&inside, Request::Close { terminal: "web".into() }, false, false);
        assert!(!a.own_session);
        d.kill("web");
        d.kill("caller");
    }

    /// A caller that hangs up while it waits takes its question with it, and
    /// one nobody answers gives up after the timeout.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_question_ends_with_its_caller_or_its_timeout() {
        let mut d = session_daemon();
        Arc::get_mut(&mut d).unwrap().approval_timeout = Duration::from_millis(300);
        caller_tab(&d);
        let keys = || Request::SendKeys { terminal: "caller".into(), data: b"ls".to_vec() };
        let (ours, theirs) = UnixStream::pair().unwrap();
        let peer = Peer { fd: ours.as_raw_fd(), ..peer(&d, None, true) };

        let waiter = ask_bg(&d, &peer, keys());
        first_approval(&d);
        // Bytes left unread don't hide the hangup.
        (&theirs).write_all(b"x").unwrap();
        drop(theirs);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("the caller hung up"));
        assert!(d.approvals.lock().is_empty());
        // And pauses the terminal, so it can't swap in another question at once.
        assert!(d.session(&peer, keys()).error.unwrap().contains("ask again in 30 s"));
        d.denied.lock().get_mut("caller").unwrap().0 = std::time::Instant::now();

        // Also when an Allow comes in before the daemon noticed: it doesn't
        // lift the pause, which goes on doubling.
        let (ours2, theirs) = UnixStream::pair().unwrap();
        let late = Peer { fd: ours2.as_raw_fd(), ..peer.clone() };
        let waiter = ask_bg(&d, &late, keys());
        let req = first_approval(&d).req;
        drop(theirs);
        d.answer(req, true, false);
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("the caller hung up"));
        assert!(d.session(&peer, keys()).error.unwrap().contains("ask again in 60 s"));

        // Each question that goes unanswered lengthens the pause, like a no.
        d.denied.lock().insert("caller".into(), (std::time::Instant::now(), DENY_PAUSE));
        let alone = Peer { fd: -1, ..peer };
        assert!(d.session(&alone, keys()).error.unwrap().contains("no answer in thel"));
        assert!(d.approvals.lock().is_empty());
        assert!(d.session(&alone, keys()).error.unwrap().contains("ask again in 60 s"));
        d.kill("caller");
    }

    /// A terminal that ends takes its questions with it, and a yes that lands
    /// after the end can't trust it, nor can a question from it be asked.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_question_ends_with_its_terminal() {
        let d = session_daemon();
        caller_tab(&d);
        let peer = peer(&d, None, true);
        let keys = || Request::SendKeys { terminal: "caller".into(), data: b"ls".to_vec() };
        let waiter = ask_bg(&d, &peer, keys());
        let req = first_approval(&d).req;
        d.kill("caller");
        assert_eq!(waiter.join().unwrap().error.as_deref(), Some("the caller's terminal closed"));
        assert!(d.approvals.lock().is_empty());
        d.answer(req, true, true);
        assert!(d.trusted.lock().is_empty());
        assert_eq!(d.session(&peer, keys()).error.as_deref(), Some("the caller's terminal closed"));
        // Nor once a new tab takes its id.
        caller_tab(&d);
        assert_eq!(d.session(&peer, keys()).error.as_deref(), Some("the caller's terminal closed"));
        assert!(d.approvals.lock().is_empty());
        d.kill("caller");
    }

    /// A client attaching to a tab that already ended gets its exit at once.
    #[test]
    fn reattach_to_an_ended_tab_gets_its_exit() {
        let (a, mut b) = UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        let mut sh = TabShared { ended: Some(Some(3)), ..blank_tab() };
        reattach(&mut sh, "t1", &client, Replay::Screen, (24, 80));
        let (ty, p) = read_frame(&mut b).unwrap();
        assert_eq!(ty, CONTROL);
        assert!(matches!(
            parse_json::<Event>(&p),
            Some(Event::TabExited { id, code: Some(3) }) if id == "t1"
        ));
        assert!(sh.subscribers.is_empty());
    }

    /// A refused command that waits for a reply gets one.
    #[test]
    fn refused_commands_that_wait_get_an_answer() {
        let (a, mut b) = UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        refuse(Command::StopListener { id: "t".into(), pid: 1 }, &client);
        let (_, p) = read_frame(&mut b).unwrap();
        let reply = parse_json::<StopReply>(&p).unwrap();
        assert!(reply.error.unwrap().contains("sandboxed"));
        refuse(Command::Cwd { id: "t".into() }, &client);
        let (_, p) = read_frame(&mut b).unwrap();
        assert_eq!(parse_json::<CwdReply>(&p).unwrap().cwd, None);
    }

    /// A new connection tells the daemon the windows' sessions, then watches
    /// again; a GUI that never watched sends no Watch.
    #[test]
    fn a_new_connection_replays_what_the_gui_told_the_daemon() {
        let mut r = SessionReplay::default();
        assert!(matches!(r.commands().as_slice(), [Command::SessionCli { enabled: false }]));
        let s = DirSession { id: "s1".into(), name: "api".into(), terminals: vec!["t1".into()] };
        r.directory.insert("main".into(), vec![s]);
        assert!(matches!(
            r.commands().as_slice(),
            [Command::Directory { window, sessions }, Command::SessionCli { .. }] if window == "main" && sessions[0].id == "s1"
        ));
        r.notes_dir = Some("/n".into());
        assert!(matches!(
            r.commands().as_slice(),
            [Command::Directory { .. }, Command::Watch { notes_dir }, Command::SessionCli { .. }] if notes_dir == Path::new("/n")
        ));
        // A window that closed for good is told again that it has nothing.
        r.directory.insert("main".into(), vec![]);
        assert!(matches!(
            r.commands().as_slice(),
            [Command::Directory { window, sessions }, Command::Watch { .. }, Command::SessionCli { enabled: false }]
                if window == "main" && sessions.is_empty()
        ));
        r.session_cli = true;
        assert!(matches!(
            r.commands().as_slice(),
            [Command::Directory { .. }, Command::Watch { .. }, Command::SessionCli { enabled: true }]
        ));
    }

    /// A program is known by its start time, which stays put while it runs
    /// and comes after its parent's.
    #[cfg(target_os = "linux")]
    #[test]
    fn reads_a_start_time_that_stays_put() {
        let me = std::process::id();
        let first = start_time(me).expect("readable");
        let busy = std::time::Instant::now();
        while busy.elapsed() < Duration::from_millis(100) {
            std::hint::black_box(first);
        }
        assert_eq!(start_time(me), Some(first));
        assert!(first >= start_time(parent_pid(me).unwrap()).unwrap());
        let chain = steady_ancestry(me).expect("a steady chain");
        assert_eq!(chain[0], (me, first));
        assert!(sandbox_program(&chain).is_some());
        assert_eq!(exe_of(me, first), std::env::current_exe().ok().map(|e| e.to_string_lossy().into_owned()));
        assert_eq!(exe_of(me, first + 1), None);
    }

    #[test]
    fn reads_no_new_privs_from_proc_status() {
        assert!(status_no_new_privs("Name:\tsh\nNoNewPrivs:\t1\nSeccomp:\t0\n"));
        assert!(!status_no_new_privs("Name:\tsh\nNoNewPrivs:\t0\n"));
        assert!(!status_no_new_privs("Name:\tsh\n"), "older kernels lack the line");
    }

    #[test]
    fn a_sandboxed_peer_may_only_notify_and_read() {
        let id = || "t".to_string();
        let own = Some("t");
        assert!(Command::Notify { id: id(), message: "m".into(), turn: String::new() }.harmless(own));
        assert!(Command::Cwd { id: id() }.harmless(own));
        // Only for its own terminal.
        assert!(!Command::Notify { id: "u".into(), message: "m".into(), turn: String::new() }.harmless(own));
        assert!(!Command::Cwd { id: "u".into() }.harmless(own));
        assert!(!Command::Cwd { id: id() }.harmless(None));
        assert!(!Command::Kill { id: id() }.harmless(own));
        // They show every terminal's activity.
        assert!(!Command::Status.harmless(own) && !Command::Usage.harmless(own));
        assert!(!Command::Detach { id: id() }.harmless(own));
        assert!(!Command::Resize { id: id(), cols: 1, rows: 1 }.harmless(own));
        // Otherwise it could approve its own requests, or misplace them.
        assert!(!Command::Answer { req: 1, allow: true, remember: true }.harmless(own));
        assert!(!Command::Directory { window: "main".into(), sessions: vec![] }.harmless(own));
        assert!(!Command::Watch { notes_dir: "/n".into() }.harmless(own));
        assert!(!Command::SessionCli { enabled: true }.harmless(own));
        let open = Command::Open {
            id: id(),
            command: "sh".into(),
            args: vec![],
            cwd: None,
            env: None,
            cols: 80,
            rows: 24,
            replay: Replay::Screen,
            scrollback: None,
        };
        assert!(!open.harmless(own));
    }

    /// The abstract socket address `name`, for a forked child to connect to
    /// with async-signal-safe calls only.
    #[cfg(target_os = "linux")]
    fn raw_abstract_addr(name: &str) -> (libc::sockaddr_un, libc::socklen_t) {
        // SAFETY: sockaddr_un is plain data, so all zeroes is a valid value.
        let mut sa: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        sa.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (d, s) in sa.sun_path[1..].iter_mut().zip(name.bytes()) {
            *d = s as libc::c_char;
        }
        let len = (std::mem::size_of::<libc::sa_family_t>() + 1 + name.len()) as libc::socklen_t;
        (sa, len)
    }

    /// A peer that connects and is gone before the daemon looks at it reads as
    /// confined; a live one reads as what it is.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_peer_gone_before_the_check_reads_as_confined() {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixListener};
        let name = format!("thel-test-peer-{}", std::process::id());
        let addr = || SocketAddr::from_abstract_name(&name).unwrap();
        let listener = UnixListener::bind_addr(&addr()).unwrap();

        let live = UnixStream::connect_addr(&addr()).unwrap();
        let (accepted, _) = listener.accept().unwrap();
        let me = no_new_privs(std::process::id()) == Some(true);
        assert_eq!(peer_confined(accepted.as_raw_fd(), peer_pid(accepted.as_raw_fd())), me);
        assert!(peer_alive(accepted.as_raw_fd()));
        drop(live);

        let (sa, len) = raw_abstract_addr(&name);
        // SAFETY: the child makes only async-signal-safe calls, then exits.
        unsafe {
            let child = libc::fork();
            if child == 0 {
                let s = libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0);
                libc::connect(s, &sa as *const _ as *const libc::sockaddr, len);
                libc::_exit(0);
            }
            libc::waitpid(child, std::ptr::null_mut(), 0);
        }
        let (accepted, _) = listener.accept().unwrap();
        assert!(peer_confined(accepted.as_raw_fd(), peer_pid(accepted.as_raw_fd())));
        let fd = accepted.as_raw_fd();
        assert!(!peer_alive(fd) || matches!(peer_pidfd(fd), Err(libc::ENOPROTOOPT)));
    }

    /// A live no_new_privs peer of an unconfined daemon reads as confined.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_no_new_privs_peer_reads_as_confined() {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixListener};
        if no_new_privs(std::process::id()) == Some(true) {
            eprintln!("the tests themselves run sandboxed; skipping");
            return;
        }
        let name = format!("thel-test-nnp-{}", std::process::id());
        let listener = UnixListener::bind_addr(&SocketAddr::from_abstract_name(&name).unwrap()).unwrap();
        let (sa, len) = raw_abstract_addr(&name);
        let mut hold = [0; 2];
        // SAFETY: hold has room for the two fds pipe writes.
        assert_eq!(unsafe { libc::pipe(hold.as_mut_ptr()) }, 0);
        // SAFETY: the child makes only async-signal-safe calls: it sets
        // no_new_privs, connects, then waits for the pipe to close and exits.
        let child = unsafe {
            let child = libc::fork();
            if child == 0 {
                libc::close(hold[1]);
                libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
                let s = libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0);
                libc::connect(s, &sa as *const _ as *const libc::sockaddr, len);
                let mut b = 0u8;
                libc::read(hold[0], &mut b as *mut u8 as *mut libc::c_void, 1);
                libc::_exit(0);
            }
            libc::close(hold[0]);
            child
        };
        let (accepted, _) = listener.accept().unwrap();
        let confined = peer_confined(accepted.as_raw_fd(), peer_pid(accepted.as_raw_fd()));
        // SAFETY: closing our end lets the child exit; then it is reaped.
        unsafe {
            libc::close(hold[1]);
            libc::waitpid(child, std::ptr::null_mut(), 0);
        }
        assert!(confined);
    }

    // ---- wire protocol framing: [u8 type][u32 LE len][payload] ----

    #[test]
    fn frame_round_trips_through_write_then_read() {
        let mut buf = Cursor::new(Vec::new());
        write_frame(&mut buf, OUTPUT, b"hello").unwrap();
        buf.set_position(0);
        let (ty, payload) = read_frame(&mut buf).unwrap();
        assert_eq!(ty, OUTPUT);
        assert_eq!(payload, b"hello");
    }

    #[test]
    fn frame_bytes_layout_is_type_then_le_len_then_payload() {
        assert_eq!(frame_bytes(CONTROL, b"ab"), vec![CONTROL, 2, 0, 0, 0, b'a', b'b']);
    }

    #[test]
    fn empty_payload_round_trips() {
        let mut buf = Cursor::new(Vec::new());
        write_frame(&mut buf, INPUT, b"").unwrap();
        buf.set_position(0);
        let (ty, payload) = read_frame(&mut buf).unwrap();
        assert_eq!(ty, INPUT);
        assert!(payload.is_empty());
    }

    #[test]
    fn read_frame_rejects_a_truncated_header() {
        // Only 3 of the 5 header bytes are present.
        let mut buf = Cursor::new(vec![OUTPUT, 0, 0]);
        assert!(read_frame(&mut buf).is_err());
    }

    #[test]
    fn read_frame_rejects_a_truncated_payload() {
        // Header declares 4 payload bytes but only 1 follows.
        let mut buf = Cursor::new(vec![OUTPUT, 4, 0, 0, 0, b'x']);
        assert!(read_frame(&mut buf).is_err());
    }

    #[test]
    fn read_frame_max_holds_a_frame_to_its_limit() {
        let frame = frame_bytes(CONTROL, &[b'x'; 10]);
        assert_eq!(read_frame_max(&mut Cursor::new(&frame), 10).unwrap().1.len(), 10);
        assert!(read_frame_max(&mut Cursor::new(&frame), 9).is_err());
    }

    #[test]
    fn read_frame_rejects_an_oversized_length_before_allocating() {
        // A 17 MB frame is over the 16 MB cap: reject on the header alone, with
        // no payload present (so this can't have allocated 17 MB first).
        let len: u32 = 17 * 1024 * 1024;
        let mut head = vec![OUTPUT];
        head.extend_from_slice(&len.to_le_bytes());
        let err = read_frame(&mut Cursor::new(head)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }

    // ---- id_payload: [u16 LE id_len][id][data], the OUTPUT/INPUT body ----

    #[test]
    fn a_title_replay_sends_the_title_and_no_scrollback() {
        let (a, mut b) = UnixStream::pair().unwrap();
        b.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let client = Client::spawn(&a).unwrap();
        let mut sh = tab_with(b"$ make\r\nlots of output\r\n\x1b]2;make\x07", b"");

        reattach(&mut sh, "t1", &client, Replay::Title, (24, 80));

        let (ty, p) = read_frame(&mut b).unwrap();
        let (_, data) = parse_id_payload(&p).unwrap();
        assert_eq!(ty, OUTPUT);
        let data = String::from_utf8_lossy(data);
        assert!(data.contains(";make\x07") && !data.contains("output"), "{data:?}");
        assert_eq!(sh.subscribers.len(), 1);
    }

    #[test]
    fn buffered_output_goes_out_merged_per_tab_and_before_the_exit() {
        let got: Arc<Mutex<Vec<(&str, String)>>> = Arc::default();
        let channel = |id: &'static str| {
            let got = got.clone();
            Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    got.lock().push((id, json));
                }
                Ok(())
            })
        };
        let routes = Arc::new(Mutex::new(HashMap::from([
            ("a".to_string(), channel("a")),
            ("b".to_string(), channel("b")),
        ])));
        let mut wire = Vec::new();
        // "é" split across two frames, so the merge has to go through the
        // per-tab UTF-8 carry.
        for (id, data) in [("a", &b"one \xc3"[..]), ("b", b"x"), ("a", b"\xa9 two")] {
            wire.extend(frame_bytes(OUTPUT, &id_payload(id, data)));
        }
        wire.extend(control_json(&Event::TabExited { id: "a".into(), code: Some(0) }));
        wire.extend(frame_bytes(OUTPUT, &id_payload("b", b"y")));
        let (mut w, r) = UnixStream::pair().unwrap();
        w.write_all(&wire).unwrap();
        drop(w);
        client_read_loop(r, routes, BURST_WINDOW, None, None);
        let got = got.lock();
        let data = |s: &str| format!(r#"{{"kind":"data","data":"{s}"}}"#);
        assert_eq!(
            *got,
            [
                ("a", data("one é two")),
                ("b", data("x")),
                ("a", r#"{"kind":"exit","code":0}"#.to_string()),
                ("b", data("y")),
            ]
        );
    }

    /// `cargo test --release --lib bench_output_burst -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_output_burst() {
        // About what `seq 1 3000000` reaches the client as: PTY reads of a
        // few hundred bytes, written as fast as the socket takes them.
        let mut lines = Vec::new();
        for i in 1..3_000_000u32 {
            lines.extend_from_slice(format!("{i}\r\n").as_bytes());
        }
        let frames: Vec<Vec<u8>> =
            lines.chunks(256).map(|c| frame_bytes(OUTPUT, &id_payload("a", c))).collect();
        let msgs = Arc::new(AtomicUsize::new(0));
        let n = msgs.clone();
        let ch = Channel::new(move |_| {
            n.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });
        let routes = Arc::new(Mutex::new(HashMap::from([("a".to_string(), ch)])));
        let (mut w, r) = UnixStream::pair().unwrap();
        let count = frames.len();
        let writer = std::thread::spawn(move || frames.iter().for_each(|f| w.write_all(f).unwrap()));
        let t = Instant::now();
        client_read_loop(r, routes, BURST_WINDOW, None, None);
        writer.join().unwrap();
        eprintln!(
            "[bench_output_burst] {} MB in {count} frames: {} webview messages, {:?}",
            lines.len() >> 20,
            msgs.load(Ordering::Relaxed),
            t.elapsed()
        );
    }

    #[test]
    fn output_after_a_pause_goes_at_once_and_a_burst_waits_for_more() {
        let got: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = got.clone();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().push(json);
            }
            Ok(())
        });
        let routes = Arc::new(Mutex::new(HashMap::from([("a".to_string(), ch)])));
        let (mut w, r) = UnixStream::pair().unwrap();
        // Wide, so a sleep that overruns, as on macOS CI, can't move a write
        // across it.
        let window = Duration::from_secs(1);
        let reader = std::thread::spawn(move || client_read_loop(r, routes, window, None, None));
        let mut send = |s: &str| w.write_all(&frame_bytes(OUTPUT, &id_payload("a", s.as_bytes()))).unwrap();
        let data = |s: &str| format!(r#"{{"kind":"data","data":"{s}"}}"#);
        send("1");
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(*got.lock(), [data("1")]);
        send("2");
        std::thread::sleep(Duration::from_millis(50));
        send("3");
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(got.lock().len(), 1, "mid-burst output went out before the window closed");
        // Past the window, and a window after its flush, so "4" is output after a pause.
        std::thread::sleep(window * 5 / 2);
        assert_eq!(*got.lock(), [data("1"), data("23")]);
        send("4");
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(got.lock().last(), Some(&data("4")));
        drop(w);
        reader.join().unwrap();
    }

    #[test]
    fn id_payload_round_trips_with_binary_data() {
        // Bound to a local: parse_id_payload borrows it and returns a slice into it.
        let p = id_payload("tab-1", b"\x00\x01data");
        let (id, data) = parse_id_payload(&p).unwrap();
        assert_eq!(id, "tab-1");
        assert_eq!(data, &b"\x00\x01data"[..]);
    }

    #[test]
    fn id_payload_round_trips_empty_id_and_data() {
        let p = id_payload("", b"");
        let (id, data) = parse_id_payload(&p).unwrap();
        assert_eq!(id, "");
        assert!(data.is_empty());
    }

    #[test]
    fn parse_id_payload_rejects_short_and_overlong_len() {
        // Fewer than 2 bytes: can't read the length prefix.
        assert!(parse_id_payload(&[0u8]).is_none());
        // id_len says 5 but only 3 id bytes follow.
        let mut p = 5u16.to_le_bytes().to_vec();
        p.extend_from_slice(b"abc");
        assert!(parse_id_payload(&p).is_none());
    }

    // ---- Hello / HelloReply handshake over a CONTROL frame ----

    #[test]
    fn hello_round_trips_over_a_control_frame() {
        let frame = control_json(&Hello { build: "test-build".into(), ..Hello::new() });
        let (ty, payload) = read_frame(&mut Cursor::new(frame)).unwrap();
        assert_eq!(ty, CONTROL);
        let hello: Hello = parse_json(&payload).unwrap();
        assert_eq!(hello.version, Some(DAEMON_VERSION));
        assert_eq!(hello.build, "test-build");
    }

    /// Windows and daemons from before DAEMON_VERSION send and read these.
    #[test]
    fn hello_and_its_reply_read_across_versions() {
        let old: Hello = parse_json(br#"{"protocol":6,"build":"0.8.0"}"#).unwrap();
        assert!(old.version.is_none() && old.handoff.is_none());
        let old: HelloReply =
            parse_json(br#"{"protocol":6,"build":"0.8.0","ok":false,"error":"protocol mismatch"}"#).unwrap();
        assert!(old.version.is_none() && !old.ok);
        let new: serde_json::Value = serde_json::to_value(Hello::new()).unwrap();
        assert_eq!(new["protocol"], 7, "an old daemon must read it and refuse it");
    }

    #[test]
    fn parse_json_returns_none_on_garbage() {
        assert!(parse_json::<Hello>(b"not json").is_none());
    }

    // ---- Client: bounded outbound queue with drop-on-overflow (B6) ----

    #[test]
    fn frames_reach_a_reading_client_in_order() {
        let (a, mut b) = std::os::unix::net::UnixStream::pair().unwrap();
        let client = Client::spawn(&a).unwrap();
        client.enqueue(std::sync::Arc::new(frame_bytes(OUTPUT, b"one")));
        client.enqueue(std::sync::Arc::new(frame_bytes(CONTROL, b"two")));
        // The writer thread drains the queue to the socket in FIFO order.
        let (t1, p1) = read_frame(&mut b).unwrap();
        let (t2, p2) = read_frame(&mut b).unwrap();
        assert_eq!(t1, OUTPUT);
        assert_eq!(p1, b"one");
        assert_eq!(t2, CONTROL);
        assert_eq!(p2, b"two");
    }

    // ---- process enumeration backing kill_session / stray-daemon cleanup ----

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn all_pids_includes_our_own_process() {
        // The scan must at least see ourselves; an empty list would mean
        // kill_session silently reaps nothing (the macOS bug this fixes).
        let me = std::process::id() as i32;
        let pids = all_pids();
        assert!(!pids.is_empty(), "process enumeration returned nothing");
        assert!(pids.contains(&me), "our own pid {me} missing from the scan");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn proc_exe_of_self_matches_current_exe() {
        // proc_exe underpins matching a stray daemon against our binary.
        let me = std::process::id() as i32;
        let want = std::env::current_exe().unwrap();
        assert_eq!(proc_exe(me).as_deref(), Some(want.as_path()));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn is_thel_daemon_false_for_the_test_runner() {
        // The test binary carries no `__daemon` arg, so the argv check must not
        // flag it -- otherwise restart() could SIGKILL the wrong pid.
        assert!(!is_thel_daemon(std::process::id() as i32));
    }

    #[test]
    fn a_wedged_client_is_dropped_not_blocked() {
        // The peer never reads, so the socket buffer fills and the writer thread
        // blocks. enqueue must stay non-blocking, and once the queue fills the
        // client is dropped rather than stalling the (simulated) PTY reader.
        let (a, b) = std::os::unix::net::UnixStream::pair().unwrap();
        let client = Client::spawn(&a).unwrap();
        let frame = std::sync::Arc::new(vec![0u8; 8192]);
        let mut dropped = false;
        // Far more than the queue cap + any socket buffer; if enqueue ever
        // blocked, this loop would hang instead of finishing.
        for _ in 0..(CLIENT_QUEUE_CAP + 20_000) {
            client.enqueue(frame.clone());
            if client.dropped.load(std::sync::atomic::Ordering::Relaxed) {
                dropped = true;
                break;
            }
        }
        assert!(dropped, "a client that never reads should be dropped, not block");
        drop(b);
    }
}
