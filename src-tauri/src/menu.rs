//! Native application menu (macOS). On macOS the window is a normal native
//! window (traffic lights, native frame), so the actions that live in the custom
//! in-app title bar on Linux -- switching profiles, new/manage profiles, settings
//! -- move to the system menu bar here. The profile list is dynamic, so the
//! frontend pushes it in via `update_app_menu` whenever profiles change, and this
//! rebuilds and re-sets the menu. Selections are turned into a `menu-action`
//! event the focused window's frontend handles, reusing the same store actions
//! the Linux title-bar buttons call.

use serde::{Deserialize, Serialize};

/// One profile as the frontend knows it, for building the Profiles submenu.
/// Off macOS it only ever crosses the `update_app_menu` boundary and is dropped.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Deserialize)]
pub struct ProfileItem {
    pub id: String,
    pub name: String,
}

/// What a menu selection asks the frontend to do. `action` mirrors the in-app
/// intent ("settings", "new-profile", "manage-profiles", "switch-profile"); `id`
/// carries the profile id for a switch. Only ever built on macOS.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MenuAction {
    action: String,
    id: Option<String>,
}

#[cfg(target_os = "macos")]
pub fn build_and_set(
    app: &tauri::AppHandle,
    profiles: &[ProfileItem],
    current: &str,
) -> tauri::Result<()> {
    use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    // App menu (the bold "thel" menu): "About thel" opens our own settings dialog
    // on its About tab (not the system panel), Settings (Cmd+,) opens the same
    // dialog, then the standard hide/quit block so the app behaves like any other
    // Mac app.
    let about = MenuItemBuilder::with_id("about", "About thel").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…")
        .accelerator("Cmd+,")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "thel")
        .item(&about)
        .separator()
        .item(&settings)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    // Edit menu, so copy/paste and friends are reachable from the bar (and get
    // their standard accelerators) now that there's no in-app chrome for them.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    // Profiles: a checkable list (current one ticked) plus new/manage, mirroring
    // the in-app profile menu on Linux.
    let mut profiles_menu = SubmenuBuilder::new(app, "Profiles");
    for p in profiles {
        let item = CheckMenuItemBuilder::with_id(format!("profile:{}", p.id), &p.name)
            .checked(p.id == current)
            .build(app)?;
        profiles_menu = profiles_menu.item(&item);
    }
    let profiles_menu = profiles_menu
        .separator()
        .item(&MenuItemBuilder::with_id("new-profile", "New Profile…").build(app)?)
        .item(&MenuItemBuilder::with_id("manage-profiles", "Manage Profiles…").build(app)?)
        .build()?;

    // Window menu: native min/zoom/fullscreen/close, replacing the custom controls.
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .separator()
        .close_window()
        .build()?;

    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &profiles_menu, &edit, &window])
        .build()?;
    app.set_menu(menu)?;
    Ok(())
}

/// Translate a menu selection into a `menu-action` event for the focused window's
/// frontend. Unknown ids (the predefined items handle themselves) are ignored.
#[cfg(target_os = "macos")]
pub fn handle_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, id: &str) {
    use tauri::{Emitter, Manager};

    let action = if let Some(pid) = id.strip_prefix("profile:") {
        MenuAction {
            action: "switch-profile".into(),
            id: Some(pid.to_string()),
        }
    } else if matches!(id, "about" | "settings" | "new-profile" | "manage-profiles") {
        MenuAction {
            action: id.to_string(),
            id: None,
        }
    } else {
        return;
    };

    // Target the focused window so an action lands in the profile the user is
    // looking at, falling back to main if none reports focus.
    let target = app
        .webview_windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| app.get_webview_window("main"));
    // emit_to, not w.emit: Emitter::emit broadcasts to every window whatever
    // handle it's called on, so each profile window would act on the selection.
    if let Some(w) = target {
        let _ = app.emit_to(w.label(), "menu-action", &action);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::sync::{Arc, Mutex};
    use tauri::Listener;

    /// Regression: the selection went out with Emitter::emit, which reaches every
    /// window, so each profile window acted on one menu click. Only the target
    /// (here main: the mock runtime reports no window focused) may get it.
    #[test]
    fn a_menu_selection_reaches_only_the_target_window() {
        let app = tauri::test::mock_app();
        let got: Arc<Mutex<Vec<String>>> = Arc::default();
        for label in ["main", "profile-work"] {
            let w = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap();
            let got = got.clone();
            w.listen("menu-action", move |e| {
                got.lock().unwrap().push(format!("{label} {}", e.payload()));
            });
        }

        super::handle_event(app.handle(), "settings");
        super::handle_event(app.handle(), "profile:work");
        super::handle_event(app.handle(), "quit"); // predefined: not ours to forward

        assert_eq!(
            *got.lock().unwrap(),
            [
                r#"main {"action":"settings","id":null}"#,
                r#"main {"action":"switch-profile","id":"work"}"#,
            ]
        );
    }
}
