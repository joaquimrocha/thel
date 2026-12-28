import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cn } from "@/lib/utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Titlebar } from "@/components/Titlebar";
import { ResizeHandles } from "@/components/ResizeHandles";
import { ProfileDialog } from "@/components/ProfileDialog";
import { SessionSidebar } from "@/components/SessionSidebar";
import { TerminalArea } from "@/components/TerminalSurface";
import { CommandPalette } from "@/components/CommandPalette";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { InitialScreen, showInitialScreenOnFirstRun } from "@/components/InitialScreen";
import { LaunchersDialog } from "@/components/LaunchersDialog";
import { NotificationsDialog } from "@/components/NotificationsDialog";
import { RemoteDialogs } from "@/components/RemoteDevices";
import { SessionsDialog } from "@/components/SessionsDialog";
import { DaemonUpdateDialog, putOff } from "@/components/DaemonUpdateDialog";
import { QuitSessionsDialog } from "@/components/QuitSessionsDialog";
import { ShortcutsDialog } from "@/components/ShortcutsDialog";
import { SessionSettingsDialog } from "@/components/SessionSettingsDialog";
import { UsageDialog } from "@/components/UsageDialog";
import { SessionNotesPanel } from "@/components/SessionNotesPanel";
import { MarkdownViewer } from "@/components/MarkdownViewer";
import { AddIconDialog } from "@/components/AddIconDialog";
import { SaveLayoutDialog } from "@/components/SaveLayoutDialog";
import { StatusBoardDialog } from "@/components/StatusBoardDialog";
import { WorktreesDialog } from "@/components/WorktreesDialog";
import { Toaster } from "@/components/ui/sonner";
import {
  hydrateSessions,
  startPersistence,
  flushSessions,
  startSessionMoves,
} from "@/lib/persistence";
import { startSessionBridge, withdrawSessions } from "@/lib/sessionBridge";
import { checkDaemon, killTerminalWindow } from "@/lib/pty";
import { listenPhoneStarts, startPhone, startWindowReports, withdrawWindow } from "@/lib/phone";
import { listenPageDriving } from "@/lib/pageDriving";
import { hydrateLaunchers, startLauncherPersistence, flushLaunchers } from "@/store/launchers";
import { hydrateKeybindings, startKeybindingPersistence, flushKeybindings } from "@/store/keybindings";
import { flushNotes, startSharedNoteSync } from "@/store/notes";
import { startIconSync } from "@/store/icons";
import { refreshMerged, refreshSessionGit } from "@/lib/launch";
import { useGlobalShortcuts } from "@/lib/useGlobalShortcuts";
import { initFocusTracking, appFocused } from "@/lib/focus";
import { useSessions, sessionTerminals } from "@/store/sessions";
import { activateNotification } from "@/store/notifications";
import { useUI } from "@/store/ui";
import { usePrefs, initPrefsSync } from "@/store/prefs";
import { hydrateBuildFeatures, useBuildFeatures } from "@/store/buildFeatures";
import { askQuitSessions } from "@/lib/quitPrompt";
import { takeCloseOrder, listenForCloseOrders } from "@/lib/closeAll";
import { CloseAllDialog } from "@/components/CloseAllDialog";
import {
  useProfiles,
  restoreOpenProfiles,
  releaseProfileWindow,
  windowStays,
} from "@/store/profiles";
import { isMac } from "@/lib/platform";
import { initNativeMenu } from "@/lib/nativeMenu";

export default function App() {
  const paletteOpen = useUI((s) => s.paletteOpen);
  const setPaletteOpen = useUI((s) => s.setPaletteOpen);
  const browserAccess = useBuildFeatures((s) => s.browserAccess);

  // Reflect the active session (and non-default profile) in the OS window title.
  const activeName = useSessions((s) =>
    s.sessions.find((x) => x.id === s.activeSessionId)?.name,
  );
  const profileName = useProfiles((s) => {
    const name = s.profiles.find((p) => p.id === s.currentId)?.name;
    // Keep the bare "thel" title for an uncustomized default profile.
    return name === "Default" ? undefined : name;
  });
  // The profile's accent color. On the custom title bar it tints the bottom
  // border; with the native window (macOS, or the native-title-bar preference)
  // there's no bar, so it becomes a thin strip at the top of the content below.
  const accent = useProfiles(
    (s) => s.profiles.find((p) => p.id === s.currentId)?.color,
  );
  useEffect(() => {
    const base = profileName ? `thel · ${profileName}` : "thel";
    getCurrentWindow()
      .setTitle(activeName ? `${base} >_ ${activeName}` : base)
      .catch((e) => console.error("setTitle failed", e));
  }, [activeName, profileName]);

  // Load the profile registry (for the title-bar menu and the window title),
  // then reopen the profile windows that were on screen when the app last quit.
  useEffect(() => {
    void useProfiles.getState().hydrate().then(restoreOpenProfiles);
  }, []);

  // Custom title bar means OS decorations off, and vice versa. Sync the window
  // on launch and whenever the preference changes.
  const customTitlebar = usePrefs((s) => s.customTitlebar);
  useEffect(() => {
    getCurrentWindow()
      .setDecorations(!customTitlebar)
      .catch((e) => console.error("setDecorations failed", e));
  }, [customTitlebar]);

  // macOS: drive the app-menu actions from the native menu bar, keeping its
  // Profiles list in sync with the store. No-op elsewhere.
  useEffect(() => initNativeMenu(), []);

  useGlobalShortcuts();

  useEffect(() => {
    void initFocusTracking();
    void initPrefsSync();
    void hydrateBuildFeatures();
  }, []);

  // A clicked OS notification raises this window (in Rust) and emits this with
  // the terminal it was about; switch to that tab.
  useEffect(() => {
    const unlisten = getCurrentWindow().listen<{
      sessionId: string;
      terminalId: string;
    }>("notification-activated", (e) =>
      activateNotification(e.payload.sessionId, e.payload.terminalId),
    );
    return () => void unlisten.then((f) => f());
  }, []);

  useEffect(() => {
    const unlisten = listenForCloseOrders();
    return () => void unlisten.then((f) => f());
  }, []);

  // Writes are debounced, so flush any pending change before the window closes
  // (e.g. a session created right before quitting). onCloseRequested awaits this
  // handler and destroys the window afterwards unless we preventDefault, which
  // is what lets the prompt below hold the close open. Needs the
  // window:allow-destroy capability.
  useEffect(() => {
    const unlisten = getCurrentWindow().onCloseRequested(async (event) => {
      await Promise.allSettled([
        flushSessions(),
        flushLaunchers(),
        flushKeybindings(),
        flushNotes(),
      ]);
      // Only this window's terminals, so another profile's window keeps its
      // own; a crash skips this entirely, which is what makes an interrupted
      // run recoverable.
      const live = useSessions
        .getState()
        .sessions.map((s) => sessionTerminals(s).filter((t) => !t.exited))
        .filter((ts) => ts.length);
      const terminals = live.flat();
      const order = takeCloseOrder();
      // Something running needs a decision first, since the window may yet stay.
      if (terminals.length) {
        const setting = usePrefs.getState().sessionsOnClose;
        const choice = order
          ? order.choice
          : setting === "ask"
            ? await askQuitSessions({
                terminals: terminals.length,
                sessions: live.length,
              })
            : setting;
        // Nothing has been stopped yet, so the window simply stays as it was.
        if (choice === "cancel") return event.preventDefault();
        if (choice === "stop")
          await Promise.allSettled(
            terminals.map((t) => killTerminalWindow(t.id)),
          );
      }
      // Every window is going, as on a quit: each stays in the list to reopen.
      if (order?.quit) return;
      // The window is closing for real now, so take it out of the list of
      // profiles to reopen on the next launch (a Close all order already did),
      // and its sessions out of what `thel session` and the browser page reach.
      if (order || (await releaseProfileWindow())) {
        const withdraw = [withdrawSessions()];
        if (useBuildFeatures.getState().browserAccess) withdraw.push(withdrawWindow());
        await Promise.all(withdraw);
      }
    });
    return () => void unlisten.then((f) => f());
  }, []);

  // Restore the saved layout, then start persisting changes. Subscribing only
  // after hydration avoids overwriting the saved file with empty state. First
  // look at the daemon a previous version may have left. When the user has to
  // decide about it, defer hydration (which would auto-start terminals against
  // it): the dialog reloads the window after that.
  useEffect(() => {
    let stopped = false;
    let unsubscribe = () => {};
    void (async () => {
      // A main window that's only here to reopen other profiles is about to go,
      // so it must not start this profile's terminals on the way out.
      if (!(await windowStays())) return;
      const health = await checkDaemon().catch(() => null);
      if (health?.state === "skew" || health?.state === "newer" || (health?.state === "confirm" && !putOff(health))) {
        useUI.getState().setDaemonUpdate(health);
        return;
      }
      const features = await hydrateBuildFeatures();
      // Errors show on the Phone settings tab.
      if (features.browserAccess && usePrefs.getState().phoneAccess) void startPhone().catch(() => {});
      const stopMoves = await startSessionMoves();
      await hydrateSessions();
      const stopPersistence = startPersistence();
      const stopBridge = startSessionBridge();
      const stopReports = features.browserAccess ? startWindowReports() : () => {};
      void showInitialScreenOnFirstRun();
      unsubscribe = () => {
        stopPersistence();
        stopMoves();
        stopBridge();
        stopReports();
      };
      // Cleaned up meanwhile, as StrictMode's second mount in dev does: the
      // mount that follows starts its own.
      if (stopped) unsubscribe();
      void Promise.all(useSessions.getState().sessions.map((s) => refreshSessionGit(s.id))).then(refreshMerged);
    })();
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, []);

  // Restore + persist launchers.
  useEffect(() => {
    let unsubscribe = () => {};
    hydrateLaunchers().finally(() => {
      unsubscribe = startLauncherPersistence();
    });
    return () => unsubscribe();
  }, []);

  // Restore + persist keyboard shortcut overrides.
  useEffect(() => {
    let unsubscribe = () => {};
    hydrateKeybindings().finally(() => {
      unsubscribe = startKeybindingPersistence();
    });
    return () => unsubscribe();
  }, []);

  // The phone page asks to start restored terminals no window started yet,
  // and says when one of its devices drives.
  useEffect(() => {
    if (!browserAccess) return;
    let unlisten = () => {};
    let stopped = false;
    void Promise.all([listenPhoneStarts(), listenPageDriving()]).then((us) => {
      const all = () => us.forEach((u) => u());
      if (stopped) all();
      else unlisten = all;
    });
    return () => {
      stopped = true;
      unlisten();
    };
  }, [browserAccess]);

  // Keep the icon library in sync across profile windows.
  useEffect(() => {
    let unlisten = () => {};
    startIconSync().then((u) => (unlisten = u));
    return () => unlisten();
  }, []);

  useEffect(() => {
    let unlisten = () => {};
    startSharedNoteSync().then((u) => (unlisten = u));
    return () => unlisten();
  }, []);

  // Keep the active session's git branch/dirty state fresh: immediately when it
  // changes, and on a light interval to catch edits made in its terminals.
  useEffect(() => {
    let prev = useSessions.getState().activeSessionId;
    let ticks = 0;
    const unsub = useSessions.subscribe((s) => {
      if (s.activeSessionId && s.activeSessionId !== prev) {
        prev = s.activeSessionId;
        void refreshSessionGit(s.activeSessionId).then(refreshMerged);
      }
    });
    const interval = setInterval(() => {
      // No need to spawn git while the user is in another app; refresh resumes
      // on the next tick after they return.
      if (!appFocused()) return;
      const id = useSessions.getState().activeSessionId;
      // A merge is noticed after a fetch or pull, so a minute is soon enough.
      if (id) void refreshSessionGit(id).then(++ticks % 12 === 0 ? refreshMerged : undefined);
    }, 5000);
    return () => {
      unsub();
      clearInterval(interval);
    };
  }, []);


  return (
    <TooltipProvider delayDuration={400} disableHoverableContent>
    <div
      className={cn(
        "flex h-full flex-col",
        // OS decorations off means no native frame, so the window edge vanishes
        // against a same-coloured desktop; a 1px border draws the outline.
        customTitlebar && "border border-black",
      )}
    >
      {/* With OS decorations off the WM gives no resize borders; add our own.
          macOS keeps resizing a borderless window itself, and its grips would
          only swallow the edge drags it handles natively. */}
      {customTitlebar && !isMac && <ResizeHandles />}
      {customTitlebar && <Titlebar />}
      {/* Native window has no custom title bar to carry the profile accent, so
          show it as a thin strip at the top of the content. */}
      {!customTitlebar && accent && (
        <div
          className="h-[3px] shrink-0"
          style={{ backgroundColor: accent }}
          aria-hidden
        />
      )}
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        <main className="min-h-0 min-w-0 flex-1">
          <TerminalArea />
        </main>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <NewSessionDialog />
      <ConfirmDialog />
      <SettingsDialog />
      <InitialScreen />
      <LaunchersDialog />
      <NotificationsDialog />
      {browserAccess && <RemoteDialogs />}
      <SessionsDialog />
      <DaemonUpdateDialog />
      <QuitSessionsDialog />
      <ShortcutsDialog />
      <SessionSettingsDialog />
      <UsageDialog />
      <SessionNotesPanel />
      <MarkdownViewer />
      <AddIconDialog />
      <CloseAllDialog />
      <SaveLayoutDialog />
      <StatusBoardDialog />
      <WorktreesDialog />
      <AppProfileDialog />
      <Toaster />
    </div>
    </TooltipProvider>
  );
}

// The "new profile" dialog, driven by the UI store so both the in-app profile
// menu (Linux) and the native menu bar (macOS) open the same instance. Kept in
// its own component so App doesn't re-render on open/close.
function AppProfileDialog() {
  const open = useUI((s) => s.profileDialogOpen);
  const setOpen = useUI((s) => s.setProfileDialogOpen);
  return <ProfileDialog open={open} onOpenChange={setOpen} />;
}
