import { useEffect, useState } from "react";
import { X } from "lucide-react";

/** Chrome's install event, which only fires on HTTPS or localhost. */
interface InstallEvent extends Event {
  prompt(): Promise<void>;
}

let offer: InstallEvent | null = null;
const listeners = new Set<() => void>();
// Caught here, not in a component: Chrome fires it once, maybe before React renders.
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  offer = e as InstallEvent;
  listeners.forEach((l) => l());
});

const HIDE_KEY = "thel.page.installHint";
const installed = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
const ios = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

function hidden(): boolean {
  try {
    return localStorage.getItem(HIDE_KEY) === "off";
  } catch {
    return false;
  }
}

/** A line on adding the page to the home screen or installing it as an app,
 * until it runs installed or the user closes the line. On a wide screen it
 * shows only when the browser offers to install. */
export function InstallHint({ wide = false }: { wide?: boolean }) {
  const [, redraw] = useState(0);
  const [closed, setClosed] = useState(hidden);
  useEffect(() => {
    const on = () => redraw((n) => n + 1);
    listeners.add(on);
    return () => void listeners.delete(on);
  }, []);
  if (closed || installed() || (wide && !offer)) return null;

  const close = () => {
    setClosed(true);
    try {
      localStorage.setItem(HIDE_KEY, "off");
    } catch {
      // It shows again on the next load.
    }
  };
  return (
    <div className="flex items-center gap-2 rounded border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">
        {offer ? (
          <button
            className="rounded bg-primary px-2 py-1 text-primary-foreground"
            onClick={() => void offer?.prompt().then(() => ((offer = null), redraw((n) => n + 1)))}
          >
            Install thel
          </button>
        ) : ios() ? (
          "To keep thel on your home screen, tap Share, then Add to Home Screen."
        ) : isSecureContext ? (
          "To install thel as an app, open the browser menu and pick Install app or Add to Home screen."
        ) : (
          "To keep thel on your home screen, open the browser menu and pick Add to Home screen."
        )}
      </span>
      <button aria-label="Hide this tip" className="shrink-0 rounded p-1 active:bg-background" onClick={close}>
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
