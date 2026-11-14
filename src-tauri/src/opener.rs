//! What `open_url` hands the desktop: any program can print a link or a path
//! in its output, so a `file:` URL that the default app would run instead of
//! show is refused.

use std::path::{Path, PathBuf};

// Extensions the desktop's default app runs or installs rather than shows:
// macOS apps, scripts and installers, Linux launchers, Java and Windows
// programs.
const RUNNABLE: &[&str] = &[
    "app",
    "command",
    "tool",
    "terminal",
    "workflow",
    "action",
    "scpt",
    "applescript",
    "pkg",
    "mpkg",
    "desktop",
    "appimage",
    "flatpakref",
    "jar",
    "exe",
    "msi",
    "bat",
    "cmd",
    "com",
    "ps1",
    "vbs",
    "scr",
    "lnk",
];

/// Why `url` must not be opened, or None when the desktop may open it. A
/// `file:` URL is refused when it is malformed or names something that would
/// run: a runnable extension, an executable file, or a symlink to either.
pub fn refusal(url: &str) -> Option<String> {
    let rest = url
        .get(..5)
        .filter(|s| s.eq_ignore_ascii_case("file:"))
        .map(|_| &url[5..])?;
    let Some(path) = file_url_path(rest) else {
        return Some("malformed file URL".into());
    };
    runs_when_opened(&path).then(|| format!("{} would run, not open", path.display()))
}

/// The local path after a URL's `file:`, percent-decoded. The host part is
/// dropped: `ls --hyperlink` puts the machine's own name there.
fn file_url_path(rest: &str) -> Option<PathBuf> {
    let path = match rest.strip_prefix("//") {
        Some(r) => &r[r.find('/')?..],
        None => rest,
    };
    if !path.starts_with('/') {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let bytes = percent_decode(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_vec(bytes)))
    }
    #[cfg(not(unix))]
    {
        String::from_utf8(bytes).ok().map(PathBuf::from)
    }
}

fn percent_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(out)
}

/// Whether the default app would run `path` instead of showing it. Symlinks
/// are followed, so `notes.txt` pointing at an app counts. A path that does
/// not exist is left to the desktop, which fails on it.
fn runs_when_opened(path: &Path) -> bool {
    let runnable = |p: &Path| {
        p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| RUNNABLE.iter().any(|r| e.eq_ignore_ascii_case(r)))
    };
    if runnable(path) {
        return true;
    }
    let Ok(real) = std::fs::canonicalize(path) else {
        return false;
    };
    if runnable(&real) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&real) {
            return meta.is_file() && meta.permissions().mode() & 0o111 != 0;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn url(p: &Path) -> String {
        format!("file://{}", p.display()).replace(' ', "%20")
    }

    #[test]
    fn other_schemes_and_plain_files_and_folders_open() {
        let dir = std::env::temp_dir().join(format!("thel_open_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("a folder")).unwrap();
        fs::write(dir.join("notes one.txt"), "x").unwrap();

        assert_eq!(refusal("https://example.com/a.exe"), None);
        assert_eq!(refusal("man:ls(1)"), None);
        assert_eq!(refusal(&url(&dir.join("a folder"))), None);
        assert_eq!(refusal(&url(&dir.join("notes one.txt"))), None);
        assert_eq!(
            refusal(
                &format!("file://myhost{}", dir.join("notes one.txt").display())
                    .replace(' ', "%20")
            ),
            None
        );
        assert_eq!(refusal("file:///no/such/file.txt"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn what_would_run_is_refused() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("thel_run_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("Foo.app")).unwrap();
        let tool = dir.join("tool");
        fs::write(&tool, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&tool, dir.join("notes.txt")).unwrap();
        symlink(dir.join("Foo.app"), dir.join("readme.md")).unwrap();

        for p in [
            "Foo.app",
            "tool",
            "notes.txt",
            "readme.md",
            "missing.JAR",
            "x.desktop",
        ] {
            assert!(
                refusal(&url(&dir.join(p))).is_some(),
                "{p} should be refused"
            );
        }
        assert!(refusal(&format!("FILE://{}", tool.display())).is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_file_urls_are_refused() {
        assert!(refusal("file://host-only").is_some());
        assert!(refusal("file:relative/a.txt").is_some());
        assert!(refusal("file:///a%2").is_some());
        assert!(refusal("file:///a%zz").is_some());
        assert_eq!(file_url_path("///a%20b?x#y"), Some(PathBuf::from("/a b")));
    }
}
