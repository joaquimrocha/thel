import { useEffect, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { usePrefs } from "@/store/prefs";
import { copyTextOrFail } from "@/lib/clipboard";
import { openUrl } from "@/lib/pty";
import { getPhoneCert, NO_PHONE, phoneStatus, startPhone, stopPhone, type PhoneStatus } from "@/lib/phone";

const STATUS_POLL_MS = 2000;

/** The Remote settings tab: turns browser access on and shows where to
 * open it. */
export function PhoneSettings() {
  const on = usePrefs((s) => s.phoneAccess);
  const setOn = usePrefs((s) => s.setPhoneAccess);
  const [status, setStatus] = useState<PhoneStatus>(NO_PHONE);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let live = true;
    const load = () => void phoneStatus().then((s) => live && setStatus(s), () => {});
    load();
    const timer = setInterval(load, STATUS_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const toggle = async (next: boolean) => {
    setOn(next);
    if (!next) {
      await stopPhone().catch(() => {});
    } else {
      setStarting(true);
      await startPhone().catch(() => {});
      setStarting(false);
    }
    setStatus(await phoneStatus().catch(() => NO_PHONE));
  };

  return (
    <div className="space-y-3 text-sm">
      <label className="flex items-center gap-2">
        <Switch checked={on} onCheckedChange={(v) => void toggle(v)} />
        Open thel in a web browser
      </label>
      <p className="pl-9 text-xs text-muted-foreground">
        Serves a page with your sessions, their tabs and splits, while thel
        runs: to your phone and other devices on your Tailscale network, and to
        a browser on this computer with the secret below. Only your Tailscale
        user can open it from another device.{" "}
        <button
          className="underline underline-offset-2 hover:text-foreground"
          onClick={() => void openUrl("https://github.com/joaquimrocha/thel/blob/main/docs/phone.md")}
        >
          Learn more
        </button>
      </p>
      {on && starting && <p className="pl-9 text-xs text-muted-foreground">Starting…</p>}
      {on && status.url && (
        <div className="space-y-2 pl-9">
          <p className="font-medium">On your phone or another device</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded bg-muted px-1 font-mono">{status.url}</code>
            <Button variant="outline" size="sm" onClick={() => void copyTextOrFail(status.url ?? "")}>
              <Copy className="size-4" /> Copy
            </Button>
          </div>
          <QrCode text={status.url} />
          <Https status={status} onStatus={setStatus} />
        </div>
      )}
      {on && status.local_url && status.secret && (
        <div className="space-y-2 pl-9">
          <p className="font-medium">On this computer</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded bg-muted px-1 font-mono">{status.local_url}</code>
            <Button variant="outline" size="sm" onClick={() => void openUrl(status.local_url ?? "")}>
              <ExternalLink className="size-4" /> Open
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span>Secret</span>
            <code className="rounded bg-muted px-1 font-mono" aria-label="Secret">
              {status.secret}
            </code>
            <Button variant="outline" size="sm" onClick={() => void copyTextOrFail(status.secret ?? "")}>
              <Copy className="size-4" /> Copy
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Any program on this computer can reach the page, so the page asks
            for this secret. thel makes a new one each time it starts.
          </p>
        </div>
      )}
      {status.error && <p className="pl-9 text-xs text-destructive">{status.error}</p>}
    </div>
  );
}

// A certificate this close to expiring gets a warning.
const RENEW_WITHIN_S = 14 * 24 * 3600;

/** Whether other devices get HTTPS, and the button that gets or renews its
 * certificate. */
function Https({ status, onStatus }: { status: PhoneStatus; onStatus: (s: PhoneStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const until = status.https_until;
  const soon = until !== null && until - Date.now() / 1000 < RENEW_WITHIN_S;
  const get = async () => {
    setBusy(true);
    setError(null);
    try {
      onStatus(await getPhoneCert());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {until !== null ? (
          <span className={soon ? "text-destructive" : ""}>
            HTTPS until {new Date(until * 1000).toLocaleDateString()}
          </span>
        ) : (
          <span>Plain HTTP: phones can add the page to the home screen, but not install it.</span>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void get()}>
          {busy ? "Waiting for your password…" : until !== null ? "Renew" : "Use HTTPS…"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Gets a certificate with <code>tailscale cert</code>, which asks for your password. It needs
        HTTPS Certificates on in your Tailscale admin console, which publishes this machine's name
        in public certificate logs. It lasts 90 days.
      </p>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** A QR code for `text`, dark on light in either theme so phones can scan it. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  return (
    <svg
      role="img"
      aria-label={`QR code for ${text}`}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-40 rounded bg-white"
    >
      <path d={path} fill="black" />
    </svg>
  );
}
