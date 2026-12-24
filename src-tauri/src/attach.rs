//! `thel attach`: show one of thel's terminals in the terminal you run it in,
//! such as an SSH session from a phone, and type into it. It is one more
//! client of the session daemon next to the GUI, so the terminal keeps
//! running and stays in its window.

use crate::daemon::{AttachEvent, Attached, TerminalInfo};
use std::fmt::Write as _;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const HELP: &str = "\
Usage: thel attach [TERMINAL]
       thel attach --list [--json]

Shows one of thel's running terminals here and types into it. Works from any
terminal on this machine, such as an SSH session from a phone.

TERMINAL is a number from --list, a terminal id or the start of one, or a
session name. With one terminal running, it can be left out.

--list --json prints [{\"id\", \"session\", \"title\", \"busy\"}]; session is
null for a terminal no window shows.

Ctrl+] detaches, also inside a paste. The terminal takes the size of where
you typed last: here, or a thel window that shows it.
";

/// Ctrl+], as a plain control byte, as the kitty keyboard protocol sends it,
/// and as xterm's modifyOtherKeys sends it.
const DETACH_KEYS: [&[u8]; 3] = [b"\x1d", b"\x1b[93;5u", b"\x1b[27;5;93~"];

/// Turns off what a program may have switched on in this terminal: the
/// alternate screen, a hidden cursor, mouse and focus reports, bracketed
/// paste, application keys and the kitty keyboard flags.
const RESET: &[u8] =
    b"\x1b[?1049l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b>\x1b[<u\x1b[0m";

/// How often the input loop wakes to check the terminal size, a signal and
/// the daemon connection.
const TICK: Duration = Duration::from_millis(200);

static STOP: AtomicBool = AtomicBool::new(false);

/// Runs `thel attach` with the arguments after `attach`, returning the exit
/// status.
pub fn run(args: &[String]) -> i32 {
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["-h" | "--help"] => {
            print!("{HELP}");
            0
        }
        ["-l" | "--list"] => print_list(format_list),
        ["-l" | "--list", "--json"] | ["--json", "-l" | "--list"] => {
            print_list(|list| format!("{:#}\n", serde_json::json!(list)))
        }
        [] => attach_to(None),
        [target] if !target.starts_with('-') => attach_to(Some(target)),
        _ => {
            eprintln!("thel attach: unexpected arguments\nRun `thel attach --help` for usage.");
            2
        }
    }
}

fn print_list(format: impl Fn(&[TerminalInfo]) -> String) -> i32 {
    match crate::daemon::terminals() {
        Ok(list) => {
            print!("{}", format(&list));
            0
        }
        Err(e) => fail(&e),
    }
}

fn fail(e: &str) -> i32 {
    eprintln!("thel attach: {e}");
    1
}

fn attach_to(target: Option<&str>) -> i32 {
    let list = match crate::daemon::terminals() {
        Ok(l) => l,
        Err(e) => return fail(&e),
    };
    // Shown in itself, a terminal would print its own output forever.
    let own = std::env::var("THEL_TERMINAL_ID").ok();
    let others: Vec<TerminalInfo> = list
        .iter()
        .filter(|t| Some(&t.id) != own.as_ref())
        .cloned()
        .collect();
    let picked = match target {
        None => pick(&others, None),
        Some(_) => pick(&list, target),
    };
    let id = match picked {
        Ok(id) if Some(&id) == own.as_ref() => return fail("that is the terminal you are in"),
        Ok(id) => id,
        Err(e) => {
            eprint!("thel attach: {e}\n{}", format_list(&list));
            return 2;
        }
    };
    // SAFETY: isatty only inspects the descriptor.
    let isatty = |fd| unsafe { libc::isatty(fd) } == 1;
    if !isatty(libc::STDIN_FILENO) || !isatty(libc::STDOUT_FILENO) {
        return fail("needs a terminal on stdin and stdout");
    }
    let end = {
        let _raw = match RawMode::enable() {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };
        let end = session(&id);
        let _ = std::io::stdout().write_all(RESET);
        end
    };
    let id = shown(&id);
    // Written, not printed: with the SSH session gone, stdout fails, and
    // there is no one left to tell.
    let mut out = std::io::stdout();
    match end {
        End::Detached => {
            let _ = writeln!(out, "\r\n[detached from {id}]");
            0
        }
        End::Exited(code) => {
            let status = code
                .map(|c| format!(" with status {c}"))
                .unwrap_or_default();
            let _ = writeln!(out, "\r\n[{id} exited{status}]");
            0
        }
        End::Failed(e) => {
            let _ = writeln!(out, "\r");
            fail(&e)
        }
        End::Lost => unreachable!("session attaches again after a lost connection"),
    }
}

/// The id `target` names in `list`: a 1-based number from the list, an id,
/// the start of one id, or the name of a session with one terminal. Without
/// a target, the only terminal.
fn pick(list: &[TerminalInfo], target: Option<&str>) -> Result<String, String> {
    let Some(target) = target else {
        return match list {
            [] => Err("no terminals are running".into()),
            [t] => Ok(t.id.clone()),
            _ => Err("several terminals are running; name one:".into()),
        };
    };
    if let Ok(n) = target.parse::<usize>() {
        if (1..=list.len()).contains(&n) {
            if list.iter().any(|t| t.id.starts_with(target)) {
                return Err(format!(
                    "{target:?} is both a number in the list and the start of an id:"
                ));
            }
            return Ok(list[n - 1].id.clone());
        }
    }
    let one = |found: Vec<&TerminalInfo>, what: &str| match found[..] {
        [t] => Some(Ok(t.id.clone())),
        [] => None,
        _ => Some(Err(format!("{what} {target:?} matches several terminals:"))),
    };
    let by_id: Vec<_> = list.iter().filter(|t| t.id == target).collect();
    let by_prefix: Vec<_> = list.iter().filter(|t| t.id.starts_with(target)).collect();
    let by_session: Vec<_> = list
        .iter()
        .filter(|t| t.session.as_deref() == Some(target))
        .collect();
    one(by_id, "id")
        .or_else(|| one(by_prefix, "id"))
        .or_else(|| one(by_session, "session"))
        .unwrap_or_else(|| Err(format!("no terminal matches {target:?}:")))
}

fn format_list(list: &[TerminalInfo]) -> String {
    if list.is_empty() {
        return "No terminals are running.\n".into();
    }
    let mut out = String::new();
    for (i, t) in list.iter().enumerate() {
        let session = t
            .session
            .as_deref()
            .map(shown)
            .unwrap_or_else(|| "-".into());
        let busy = if t.busy { "  (busy)" } else { "" };
        let _ = writeln!(
            out,
            "{:>3}  {session}  {}  {}{busy}",
            i + 1,
            shown(&t.title),
            shown(&t.id)
        );
    }
    out
}

/// `s` with control characters dropped, since a title comes from the program.
fn shown(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).collect()
}

enum End {
    Detached,
    Exited(Option<i32>),
    Failed(String),
    /// The daemon hung up after attaching. It drops a client that falls far
    /// behind, as one on a slow link can, so this attaches again.
    Lost,
}

/// Reconnects allowed within RETRY_WINDOW. Each one replays the scrollback,
/// so a link too slow for the terminal's output would replay it forever.
const MAX_RETRIES: usize = 3;
const RETRY_WINDOW: Duration = Duration::from_secs(60);

fn session(id: &str) -> End {
    let mut size = term_size();
    let mut lost: Vec<Instant> = Vec::new();
    loop {
        let mut conn = match crate::daemon::attach(None, id, size.0, size.1) {
            Ok(c) => c,
            Err(e) => return End::Failed(e),
        };
        let mut reader = match conn.reader() {
            Ok(r) => r,
            Err(e) => return End::Failed(e.to_string()),
        };
        let (tx, ended) = mpsc::channel();
        let shows = std::thread::spawn(move || {
            let mut out = std::io::stdout();
            let mut shown = false;
            let end = loop {
                match reader.next() {
                    Ok(AttachEvent::Output(data)) => {
                        shown = true;
                        if out.write_all(&data).and_then(|()| out.flush()).is_err() {
                            break End::Failed("could not write to this terminal".into());
                        }
                    }
                    Ok(AttachEvent::Exited(code)) => break End::Exited(code),
                    Ok(AttachEvent::Error(e)) => break End::Failed(e),
                    Ok(AttachEvent::Fit(_)) => {}
                    Err(_) if shown => break End::Lost,
                    Err(e) => break End::Failed(e),
                }
            };
            let _ = tx.send(end);
        });
        let end = pump(&mut conn, &ended, &mut size);
        // Closing the connection stops the reader; waiting for it keeps its
        // last output from landing after what the caller writes next.
        drop(conn);
        let _ = shows.join();
        if !matches!(end, End::Lost) {
            return end;
        }
        lost.retain(|at| at.elapsed() < RETRY_WINDOW);
        lost.push(Instant::now());
        if lost.len() > MAX_RETRIES {
            return End::Failed(
                "this terminal prints faster than the connection carries it".into(),
            );
        }
    }
}

/// Sends what is typed and size changes to `conn` until the session ends or
/// the connection is lost.
fn pump(conn: &mut Attached, ended: &mpsc::Receiver<End>, size: &mut (u16, u16)) -> End {
    let mut buf = [0u8; 4096];
    // The start of an escape sequence the last read cut off.
    let mut held: Vec<u8> = Vec::new();
    loop {
        if STOP.load(Ordering::SeqCst) {
            return End::Detached;
        }
        match ended.try_recv() {
            Ok(end) => return end,
            Err(mpsc::TryRecvError::Disconnected) => return End::Lost,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let now = term_size();
        if now != *size {
            *size = now;
            if conn.resize(size.0, size.1).is_err() {
                return End::Lost;
            }
        }
        if !stdin_ready(TICK) {
            // Nothing completed it, so it was keys, such as Alt+[.
            if !held.is_empty() && conn.input(&std::mem::take(&mut held)).is_err() {
                return End::Lost;
            }
            continue;
        }
        // Unbuffered, so nothing read waits in a buffer that poll can't see.
        // SAFETY: reads at most buf.len() bytes into buf.
        let n = unsafe { libc::read(libc::STDIN_FILENO, buf.as_mut_ptr().cast(), buf.len()) };
        let n = match n {
            0 => return End::Detached,
            n if n < 0 => {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return End::Detached;
            }
            n => n as usize,
        };
        held.extend_from_slice(&buf[..n]);
        let data = std::mem::take(&mut held);
        let (keys, detach) = split_detach(&data);
        let (frames, rest) = if detach {
            (vec![keys], &[][..])
        } else {
            frames(keys)
        };
        if frames.into_iter().any(|f| conn.input(f).is_err()) {
            return End::Lost;
        }
        if detach {
            return End::Detached;
        }
        held = rest.to_vec();
    }
}

/// The keys before a detach key in `data`, and whether there was one.
fn split_detach(data: &[u8]) -> (&[u8], bool) {
    let at = DETACH_KEYS
        .iter()
        .filter_map(|k| data.windows(k.len()).position(|w| w == *k))
        .min();
    match at {
        Some(i) => (&data[..i], true),
        None => (data, false),
    }
}

/// `data` cut into the frames to send: each reply to a terminal query in a
/// frame of its own, which the daemon needs to tell it from keys, and the
/// keys between. An escape sequence cut off at the end is returned apart, to
/// wait for the rest.
fn frames(data: &[u8]) -> (Vec<&[u8]>, &[u8]) {
    let mut out = Vec::new();
    let (mut start, mut i) = (0, 0);
    while i < data.len() {
        let len = match escape_len(&data[i..]) {
            None => {
                i += 1;
                continue;
            }
            Some(Some(len)) => len,
            Some(None) => {
                out.extend((start < i).then(|| &data[start..i]));
                return (out, &data[i..]);
            }
        };
        if crate::daemon::is_reply(&data[i..i + len]) {
            out.extend((start < i).then(|| &data[start..i]));
            out.push(&data[i..i + len]);
            start = i + len;
        }
        i += len;
    }
    out.extend((start < data.len()).then(|| &data[start..]));
    (out, &[])
}

/// The length of the CSI, OSC or DCS sequence `data` starts with: None when
/// it starts none, Some(None) when it is cut off.
fn escape_len(data: &[u8]) -> Option<Option<usize>> {
    if data.first() != Some(&0x1b) {
        return None;
    }
    match data.get(1)? {
        b'[' => Some(
            data[2..]
                .iter()
                .position(|b| (0x40..=0x7e).contains(b))
                .map(|n| n + 3),
        ),
        b']' | b'P' => Some((2..data.len()).find_map(|k| match data[k] {
            0x07 => Some(k + 1),
            0x1b if data.get(k + 1) == Some(&b'\\') => Some(k + 2),
            _ => None,
        })),
        _ => None,
    }
}

fn stdin_ready(timeout: Duration) -> bool {
    let mut fd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    let ms = timeout.as_millis() as libc::c_int;
    // SAFETY: one valid pollfd for the length passed.
    unsafe { libc::poll(&mut fd, 1, ms) > 0 }
}

/// This terminal's (cols, rows), or 80 x 24 when it can't say.
fn term_size() -> (u16, u16) {
    // SAFETY: winsize is plain integers, so all zeros is a valid value.
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    // SAFETY: TIOCGWINSZ fills the winsize it is given.
    let ok = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) } == 0;
    if ok && ws.ws_col > 0 && ws.ws_row > 0 {
        (ws.ws_col, ws.ws_row)
    } else {
        (80, 24)
    }
}

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

/// The terminal in raw mode, restored when dropped, also on a panic. SIGHUP
/// and SIGTERM end the session through STOP, so the drop still runs.
struct RawMode(libc::termios);

impl RawMode {
    fn enable() -> Result<RawMode, String> {
        // SAFETY: tcgetattr fills the termios it is given; the handler only
        // stores to an atomic, which is async-signal-safe.
        unsafe {
            let mut saved: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(libc::STDIN_FILENO, &mut saved) != 0 {
                return Err(format!(
                    "could not read the terminal mode: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let mut raw = saved;
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSAFLUSH, &raw) != 0 {
                return Err(format!(
                    "could not set the terminal mode: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
            libc::signal(libc::SIGHUP, handler);
            libc::signal(libc::SIGTERM, handler);
            Ok(RawMode(saved))
        }
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        // SAFETY: restores the termios tcgetattr filled.
        unsafe {
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSAFLUSH, &self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn term(id: &str, session: Option<&str>) -> TerminalInfo {
        TerminalInfo {
            id: id.into(),
            session: session.map(Into::into),
            title: String::new(),
            busy: false,
        }
    }

    #[test]
    fn a_target_is_a_number_an_id_a_prefix_or_a_session() {
        let list = [
            term("ab12", Some("web")),
            term("ab34", Some("api")),
            term("cd56", Some("api")),
        ];
        assert_eq!(pick(&list, Some("2")), Ok("ab34".into()));
        assert_eq!(pick(&list, Some("cd56")), Ok("cd56".into()));
        assert_eq!(pick(&list, Some("cd")), Ok("cd56".into()));
        assert_eq!(pick(&list, Some("web")), Ok("ab12".into()));
        assert!(pick(&list, Some("ab")).unwrap_err().contains("several"));
        assert!(pick(&list, Some("api")).unwrap_err().contains("several"));
        assert!(pick(&list, Some("9")).unwrap_err().contains("no terminal"));
        assert!(pick(&list, None).unwrap_err().contains("several"));
        assert_eq!(pick(&list[..1], None), Ok("ab12".into()));
        assert_eq!(pick(&[], None), Err("no terminals are running".into()));
    }

    #[test]
    fn a_full_id_wins_over_a_longer_id_it_starts() {
        let list = [term("ab", None), term("abc", None)];
        assert_eq!(pick(&list, Some("ab")), Ok("ab".into()));
    }

    #[test]
    fn a_number_that_also_starts_an_id_is_ambiguous() {
        let list = [term("2f", None), term("ab", None)];
        assert!(pick(&list, Some("2")).unwrap_err().contains("both"));
        assert_eq!(pick(&list, Some("1")), Ok("2f".into()));
    }

    #[test]
    fn replies_go_in_frames_of_their_own() {
        let (f, rest) = frames(b"ls\x1b[12;40Rx\x1b[A\x1b]11;rgb:0/0/0\x07");
        let want: [&[u8]; 4] = [b"ls", b"\x1b[12;40R", b"x\x1b[A", b"\x1b]11;rgb:0/0/0\x07"];
        assert_eq!((f, rest), (want.to_vec(), &b""[..]));
        let (f, rest) = frames(b"a\x1b[12;4");
        assert_eq!((f, rest), (vec![&b"a"[..]], &b"\x1b[12;4"[..]));
        let (f, rest) = frames(b"\x1b");
        assert_eq!((f, rest), (vec![&b"\x1b"[..]], &b""[..]));
        let (f, rest) = frames(b"\x1b]11;rgb:0/0/0\x1b");
        assert_eq!(
            (f, rest),
            (Vec::<&[u8]>::new(), &b"\x1b]11;rgb:0/0/0\x1b"[..])
        );
    }

    #[test]
    fn the_detach_key_ends_the_keys_in_any_encoding() {
        assert_eq!(split_detach(b"ls\r"), (&b"ls\r"[..], false));
        assert_eq!(split_detach(b"ab\x1dcd"), (&b"ab"[..], true));
        assert_eq!(split_detach(b"x\x1b[93;5u"), (&b"x"[..], true));
        assert_eq!(split_detach(b"\x1b[27;5;93~"), (&b""[..], true));
    }

    #[test]
    fn the_list_drops_control_characters_from_titles() {
        let mut t = term("ab12", Some("web"));
        t.title = "vim\x1b]0;x\x07".into();
        t.busy = true;
        assert_eq!(format_list(&[t]), "  1  web  vim]0;x  ab12  (busy)\n");
    }
}
