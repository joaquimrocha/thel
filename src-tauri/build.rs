use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !s.is_empty()).then_some(s)
}

/// The top-level "version" of package.json, which releases bump. Cargo.toml
/// keeps a placeholder version.
fn package_version(json: &str) -> Option<String> {
    let rest = &json[json.find("\"version\"")? + "\"version\"".len()..];
    let rest = &rest[rest.find('"')? + 1..];
    Some(rest[..rest.find('"')?].to_string())
}

fn main() {
    println!("cargo:rerun-if-changed=../package.json");
    let json = std::fs::read_to_string("../package.json").unwrap_or_default();
    let version = package_version(&json).unwrap_or_else(|| std::env::var("CARGO_PKG_VERSION").unwrap());
    println!("cargo:rustc-env=THEL_VERSION={version}");

    // The commit, and -dirty when tracked files differ from it.
    // ponytail: -dirty is as of the last run of this script, which edits to
    // files outside src-tauri don't trigger.
    let commit = git(&["describe", "--always", "--dirty", "--abbrev=8", "--exclude=*"]).unwrap_or_default();
    println!("cargo:rustc-env=THEL_COMMIT={commit}");
    let mut watched = vec!["HEAD".to_string(), "index".into(), "packed-refs".into()];
    watched.extend(git(&["symbolic-ref", "-q", "HEAD"]));
    for path in watched {
        if let Some(p) = git(&["rev-parse", "--git-path", &path]) {
            println!("cargo:rerun-if-changed={p}");
        }
    }

    tauri_build::build()
}
