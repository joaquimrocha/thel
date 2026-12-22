import { useEffect } from "react";
import {
  SHORTCUTS,
  matchJumpDigit,
  matchSessionDigit,
  matchZoom,
  comboMatches,
  comboFromEvent,
} from "@/lib/keymap";
import {
  focusTerminalByIndex,
  focusSessionByIndex,
  zoomActiveTerminal,
  resetActiveTerminalZoom,
} from "@/lib/actions";
import { endSessionWalk } from "@/lib/sessionHistory";
import { useKeybindings, effectiveCombo } from "@/store/keybindings";
import { useUI } from "@/store/ui";
import { showShortcuts } from "@/lib/views";

function isTyping(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.isContentEditable ||
    !!el.closest(".xterm")
  );
}

function isInputFocused(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  // xterm holds focus on a hidden helper textarea; that's the normal terminal
  // state, not a form field, so shortcuts must still fire there.
  if (el.closest(".xterm")) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.isContentEditable
  );
}

function isModalOpen(): boolean {
  const ui = useUI.getState();
  return (
    ui.newSessionOpen ||
    ui.settingsOpen ||
    ui.launchersOpen ||
    ui.notificationsOpen ||
    ui.sessionsOpen ||
    ui.daemonUpdate !== null ||
    ui.paletteOpen ||
    ui.helpOpen ||
    ui.profileMenuOpen ||
    ui.sessionSettings !== null ||
    ui.addIconOpen ||
    ui.confirm !== null ||
    ui.initialScreenOpen
  );
}

/**
 * App-wide keyboard shortcuts. Listens in the capture phase so a matched
 * shortcut is handled (and stopped) before the focused terminal's xterm sees
 * it; everything unmatched flows through to the terminal.
 */
export function useGlobalShortcuts() {
  useEffect(() => {
    const lastRepeatRun = new Map<string, number>();
    const onKey = (e: KeyboardEvent) => {
      // While rebinding a shortcut, capture the next combo instead of acting.
      const recordingId = useKeybindings.getState().recordingId;
      if (recordingId) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") {
          useKeybindings.getState().setRecording(null);
          return;
        }
        const combo = comboFromEvent(e);
        if (combo) useKeybindings.getState().setBinding(recordingId, combo);
        return;
      }

      // Suppress hotkeys while typing in inputs or when a modal is active
      if (isInputFocused() || isModalOpen()) {
        return;
      }

      // Bare "?" opens the shortcuts panel, but not while typing.
      if (
        e.key === "?" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isTyping()
      ) {
        e.preventDefault();
        showShortcuts();
        return;
      }

      const digit = matchJumpDigit(e);
      if (digit !== null) {
        e.preventDefault();
        e.stopPropagation();
        focusTerminalByIndex(digit);
        return;
      }

      const sessionDigit = matchSessionDigit(e);
      if (sessionDigit !== null) {
        e.preventDefault();
        e.stopPropagation();
        focusSessionByIndex(sessionDigit);
        return;
      }

      const zoom = matchZoom(e);
      if (zoom) {
        e.preventDefault();
        e.stopPropagation();
        if (zoom === "reset") resetActiveTerminalZoom();
        else zoomActiveTerminal(zoom === "in" ? 1 : -1);
        return;
      }

      for (const s of SHORTCUTS) {
        // Terminal-scoped shortcuts (copy/paste) are handled in the focused
        // terminal; let the key flow through to xterm.
        if (s.terminalOnly) continue;
        const combo = effectiveCombo(s.id);
        if (combo && comboMatches(e, combo)) {
          e.preventDefault();
          e.stopPropagation();
          if (e.repeat && s.repeatThrottleMs) {
            const now = Date.now();
            const last = lastRepeatRun.get(s.id) ?? 0;
            if (now - last < s.repeatThrottleMs) return;
            lastRepeatRun.set(s.id, now);
          } else {
            lastRepeatRun.delete(s.id);
          }
          s.run();
          return;
        }
      }
    };
    // Releasing any modifier ends a previous-session walk; so does losing
    // focus, since the keyup then never arrives.
    const onKeyUp = (e: KeyboardEvent) => {
      if (/^(Control|Alt|Meta|OS)/.test(e.code)) endSessionWalk();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", endSessionWalk);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", endSessionWalk);
    };
  }, []);
}
