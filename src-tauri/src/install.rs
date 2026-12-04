//! `thel install TARGET...` and `thel uninstall TARGET...`: set up what lets
//! a program work with thel. A target is `PROGRAM` for all of a program's
//! items, or `PROGRAM:ITEM` for one.

use std::path::PathBuf;

type Step = fn() -> Result<PathBuf, String>;

// (target, what it is, install, uninstall)
const ITEMS: &[(&str, &str, Step, Step)] = &[(
    "claude:hook",
    "Claude Code hooks, so a terminal resumes its conversation after a restart",
    crate::claude_hook::install_hook,
    crate::claude_hook::uninstall_hook,
)];

fn help(verb: &str) -> String {
    let mut out = format!("Usage: thel {verb} TARGET...\n\nTargets (PROGRAM installs all of its items):\n");
    for (name, about, ..) in ITEMS {
        out += &format!("  {name:<14}{about}\n");
    }
    out
}

// The items `target` names, or None if it names none.
fn items(target: &str) -> Option<Vec<&'static (&'static str, &'static str, Step, Step)>> {
    let found: Vec<_> = ITEMS
        .iter()
        .filter(|(name, ..)| *name == target || name.split(':').next() == Some(target))
        .collect();
    (!found.is_empty()).then_some(found)
}

/// Runs `thel install` or, with `remove`, `thel uninstall`. `args` follow the
/// subcommand. Returns the exit code.
pub fn run(args: &[String], remove: bool) -> i32 {
    let verb = if remove { "uninstall" } else { "install" };
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        print!("{}", help(verb));
        return if args.is_empty() { 2 } else { 0 };
    }
    let mut steps = Vec::new();
    for target in args {
        match items(target) {
            Some(found) => steps.extend(found),
            None => {
                eprintln!("thel {verb}: unknown target {target:?}\n\n{}", help(verb));
                return 2;
            }
        }
    }
    let mut code = 0;
    for (name, _, install, uninstall) in steps {
        match if remove { uninstall() } else { install() } {
            Ok(path) => {
                let done = if remove { "Removed" } else { "Installed" };
                println!("{done} {name} ({})", path.display());
            }
            Err(e) => {
                eprintln!("thel {verb} {name}: {e}");
                code = 1;
            }
        }
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_names_all_its_items_and_an_item_names_itself() {
        let names = |t| items(t).map(|f| f.iter().map(|i| i.0).collect::<Vec<_>>());
        assert_eq!(names("claude"), Some(vec!["claude:hook"]));
        assert_eq!(names("claude:hook"), Some(vec!["claude:hook"]));
        assert_eq!(names("claude:nope"), None);
        assert_eq!(names("claud"), None);
    }
}
