//! The user's notification command (Settings > Notifications): a shell command
//! thel runs for each notification, e.g. a `curl` to a push service.
//!
//! The notification reaches the command only as `THEL_*` environment variables.
//! Their text comes from whatever printed into a terminal (an OSC 9 message, a
//! title set by OSC 2), so it is untrusted. The shell never re-parses the result
//! of expanding a variable, so `$THEL_BODY` can't run `$(...)` even unquoted.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Longest value passed in a variable, in bytes. Bounds what one notification
/// can push through a third-party service.
const MAX_VALUE: usize = 1024;

/// How long a real run may take before it and everything it started are
/// killed, so a stalled `curl` can't pile up processes.
pub const RUN_TIMEOUT: Duration = Duration::from_secs(60);

/// How long the Settings Test button waits.
pub const TEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Stderr lines an error reports.
const STDERR_LINES: usize = 5;

/// Values for the Test button, shaped like a real notification.
pub const SAMPLE: &[(&str, &str)] = &[
    ("THEL_TITLE", "thel › test"),
    ("THEL_KIND", "message"),
    ("THEL_BODY", "Test notification from thel"),
    ("THEL_SESSION", "test"),
    ("THEL_TERMINAL", "test"),
    ("THEL_COUNT", "1"),
    ("THEL_MACHINE", ""),
];

/// Keeps only names matching `THEL_[A-Z_]+`, drops control characters (C0,
/// DEL, C1, so no CR/LF header injection in a `curl -H`) and caps each value
/// at `MAX_VALUE` bytes on a char boundary.
pub fn env_vars(vars: &HashMap<String, String>) -> Vec<(String, String)> {
    vars.iter()
        .filter(|(k, _)| {
            k.strip_prefix("THEL_").is_some_and(|rest| {
                !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
            })
        })
        .map(|(k, v)| {
            let mut v: String = v.chars().filter(|c| !c.is_control()).collect();
            if v.len() > MAX_VALUE {
                let mut end = MAX_VALUE;
                while !v.is_char_boundary(end) {
                    end -= 1;
                }
                v.truncate(end);
            }
            (k.clone(), v)
        })
        .collect()
}

/// Runs `/bin/sh -c COMMAND` with `vars` in its environment and waits up to
/// `timeout`. Whatever the command started is killed once it exits or times
/// out. Ok when it exits 0; otherwise an error naming the exit status or the
/// timeout, followed by the first lines of its stderr.
pub fn run<K: AsRef<str>, V: AsRef<str>>(
    command_line: &str,
    vars: &[(K, V)],
    timeout: Duration,
) -> Result<(), String> {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(command_line)
        .envs(vars.iter().map(|(k, v)| (k.as_ref(), v.as_ref())))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // Own process group, so killing it also kills what the shell started.
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("could not run /bin/sh: {e}"))?;
    let pgid = libc::pid_t::try_from(child.id()).expect("a pid fits pid_t");
    let mut stderr = child.stderr.take().expect("stderr is piped");
    // Read on a thread so a chatty command can't fill the pipe and stall.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => break Err(format!("did not finish within {} s", timeout.as_secs())),
            Err(e) => break Err(format!("could not be waited for: {e}")),
        }
    };
    // Kill the group on every path: a background job the shell left behind
    // would otherwise live on and hold stderr open. A pgid is not reused while
    // any member is alive, and with none left this is a harmless ESRCH.
    // SAFETY: plain kill(2) on the group process_group(0) created.
    unsafe {
        libc::kill(-pgid, libc::SIGKILL);
    }
    let _ = child.wait();
    let what = match outcome {
        Ok(s) if s.success() => return Ok(()),
        Ok(s) => match s.code() {
            Some(code) => format!("exited with status {code}"),
            None => "was killed by a signal".to_string(),
        },
        Err(e) => e,
    };
    let err = rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
    let err = String::from_utf8_lossy(&err);
    let err: Vec<&str> = err
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(STDERR_LINES)
        .collect();
    Err(if err.is_empty() {
        what
    } else {
        format!("{what}: {}", err.join("\n"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        env_vars(
            &pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
    }

    fn test(command_line: &str, vars: &[(String, String)]) -> Result<(), String> {
        run(command_line, vars, TEST_TIMEOUT)
    }

    #[test]
    fn env_vars_drop_control_characters() {
        let v = vars(&[("THEL_TITLE", "a\r\nX-Injected: 1\x1b]9;x\x07\u{9b}b")]);
        assert_eq!(v, [("THEL_TITLE".into(), "aX-Injected: 1]9;xb".into())]);
    }

    #[test]
    fn env_vars_cap_length_on_a_char_boundary() {
        // One ASCII byte first puts byte MAX_VALUE inside a two-byte 'é'.
        let long = format!("a{}", "é".repeat(MAX_VALUE));
        let v = vars(&[("THEL_BODY", &long)]);
        assert_eq!(v[0].1.len(), MAX_VALUE - 1);
        assert!(v[0].1.starts_with("aé"));
    }

    #[test]
    fn env_vars_keep_only_thel_names() {
        let v = vars(&[
            ("PATH", "/evil"),
            ("LD_PRELOAD", "x"),
            ("THEL_x", "y"),
            ("THEL_", "z"),
            ("THEL_KIND", "bell"),
        ]);
        assert_eq!(v, [("THEL_KIND".into(), "bell".into())]);
    }

    #[test]
    fn a_crafted_body_is_data_not_code() {
        let body = "$(echo ran) `echo ran`; echo ran";
        let v = vars(&[("THEL_BODY", body)]);
        // Unquoted on purpose: the worst a user's command will do. Had the body
        // run, stderr would hold "ran" instead of the body itself.
        assert_eq!(
            test("echo $THEL_BODY >&2; exit 1", &v),
            Err(format!("exited with status 1: {body}"))
        );
    }

    #[test]
    fn run_reports_status_and_stderr() {
        let r = test("echo first >&2; echo second >&2; exit 3", &vars(&[]));
        assert_eq!(r, Err("exited with status 3: first\nsecond".to_string()));
    }

    #[test]
    fn run_gives_up_on_a_command_that_hangs() {
        let started = Instant::now();
        let r = run(
            "echo waiting >&2; sleep 30; true",
            SAMPLE,
            Duration::from_millis(300),
        );
        let err = r.unwrap_err();
        assert!(
            err.starts_with("did not finish within") && err.ends_with(": waiting"),
            "{err}"
        );
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn run_does_not_wait_for_a_background_job_and_kills_it() {
        let started = Instant::now();
        assert_eq!(test("sleep 30 & exit 0", &vars(&[])), Ok(()));
        assert!(started.elapsed() < Duration::from_secs(3));

        let err = test("sleep 30 & echo $! >&2; exit 1", &vars(&[])).unwrap_err();
        let pid: libc::pid_t = err.rsplit(' ').next().unwrap().parse().unwrap();
        // Reparented to init once killed; give it a moment to be reaped.
        let gone = (0..50).any(|_| {
            std::thread::sleep(Duration::from_millis(20));
            let alive = unsafe { libc::kill(pid, 0) } == 0;
            !alive
        });
        assert!(gone, "background job {pid} is still alive");
    }

    #[test]
    fn run_reports_success() {
        assert_eq!(test("true", &vars(&[])), Ok(()));
    }

    #[test]
    fn run_sees_the_variables() {
        let r = run(
            r#"[ "$THEL_KIND" = message ] && [ "$THEL_COUNT" = 1 ]"#,
            SAMPLE,
            TEST_TIMEOUT,
        );
        assert_eq!(r, Ok(()));
    }
}
