import { useEffect, useState } from "react";
import { Bell, X } from "lucide-react";
import { pushOn, pushUnsupported, turnPushOff, turnPushOn } from "./api";

// A tapped notification opens its terminal in the page already open (sw.js).
navigator.serviceWorker?.addEventListener("message", (e: MessageEvent<{ open?: string }>) => {
  const url = e.data?.open;
  if (url?.startsWith("/#")) location.hash = url.slice(1);
});

const HIDE_KEY = "thel.page.notifyHint";

type State = "loading" | "off" | "on" | "denied" | "busy";

/** A line on the page's top screen to turn thel's notifications on for this
 * device, or off again. They come while this device is the one the user
 * typed into a terminal on last, for 15 minutes after. */
export function NotifyHint() {
  const unsupported = pushUnsupported();
  const [state, setState] = useState<State>("loading");
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(HIDE_KEY) === "off";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (unsupported) return;
    if (Notification.permission === "denied") return setState("denied");
    pushOn().then(
      (on) => setState(on ? "on" : "off"),
      () => setState("off"),
    );
  }, [unsupported]);

  const run = (task: () => Promise<State>) => {
    setState("busy");
    setError(null);
    task().then(setState, (e) => {
      setError(e instanceof Error ? e.message : String(e));
      setState("off");
    });
  };
  const on = () => run(async () => ((await turnPushOn()) ? "on" : "denied"));
  const off = () => run(async () => (await turnPushOff(), "off"));
  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem(HIDE_KEY, "off");
    } catch {
      // It shows again on the next load.
    }
  };

  if ((state === "loading" && !unsupported) || (hidden && state !== "on")) return null;
  const text = unsupported
    ? unsupported
    : state === "on"
      ? "Notifications come here while you use this device for thel, for 15 minutes after you last type."
      : state === "denied"
        ? "Notifications are blocked for this page in the browser's settings."
        : "Get thel's notifications here while you use this device for thel.";
  return (
    <div data-testid="notify-hint" className="flex items-center gap-2 rounded border border-border px-3 py-2 text-xs text-muted-foreground">
      <Bell className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        {text}
        {error && <span className="block text-destructive">{error}</span>}
      </span>
      {!unsupported && (state === "off" || state === "busy") && (
        <button className="shrink-0 rounded border border-border px-2 py-1 text-foreground" disabled={state === "busy"} onClick={on}>
          Turn on
        </button>
      )}
      {state === "on" && (
        <button className="shrink-0 rounded border border-border px-2 py-1 text-foreground" onClick={off}>
          Turn off
        </button>
      )}
      {state !== "on" && (
        <button aria-label="Hide" className="shrink-0 rounded p-1" onClick={hide}>
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}
