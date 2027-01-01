import { useState, type ReactNode } from "react";
import { ExternalLink, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { usePrefs } from "@/store/prefs";
import { useUI } from "@/store/ui";
import { openUrl } from "@/lib/pty";
import {
  getPhoneCert,
  NO_PHONE,
  phoneStatus,
  startPhone,
  stopPhone,
  usePhoneStatus,
  type PhoneStatus,
} from "@/lib/phone";
import { DeviceList, openHere } from "./RemoteDevices";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Whether browser access is on, whether it is starting, and a toggle that
 * starts or stops the server and refreshes usePhoneStatus. */
export function useRemoteAccess() {
  const on = usePrefs((s) => s.phoneAccess);
  const setOn = usePrefs((s) => s.setPhoneAccess);
  const setStatus = usePhoneStatus((s) => s.set);
  const [starting, setStarting] = useState(false);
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
  return { on, starting, toggle };
}

/** The Remote settings tab: turns browser access on, gets HTTPS for other
 * devices, and lists the linked devices and browsers. Linking happens in
 * its own dialog (RemoteDialogs). */
export function PhoneSettings() {
  const { on, starting, toggle } = useRemoteAccess();
  const status = usePhoneStatus((s) => s.status);
  const setStatus = usePhoneStatus((s) => s.set);
  const setLinkOpen = useUI((s) => s.setLinkOpen);

  return (
    <div className="space-y-5 text-sm">
      <div className="space-y-1">
        <label className="flex items-center gap-2">
          <Switch checked={on} onCheckedChange={(v) => void toggle(v)} />
          Allow remote access to this thel
        </label>
        <p className="pl-9 text-xs text-muted-foreground">
          Linked devices on your Tailscale network, and browsers on this computer, can open your sessions.{" "}
          <button
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => void openUrl("https://github.com/joaquimrocha/thel/blob/main/docs/phone.md")}
          >
            Learn more
          </button>
        </p>
        {on && starting && <p className="pl-9 text-xs text-muted-foreground">Starting…</p>}
        {status.error && <p className="pl-9 text-xs text-destructive">{status.error}</p>}
      </div>

      {on && status.url && (
        <Part title="HTTPS">
          <Https status={status} onStatus={setStatus} />
        </Part>
      )}

      {on && status.local_url && (
        <Part title="Linked devices">
          <DeviceList />
          <Row>
            <Button variant="outline" size="sm" onClick={() => setLinkOpen(true)}>
              <Plus className="size-4" /> Link a device
            </Button>
            <Button variant="outline" size="sm" onClick={openHere}>
              <ExternalLink className="size-4" /> Open in this computer's browser
            </Button>
          </Row>
        </Part>
      )}

    </div>
  );
}

/** A titled part of the tab, with a rule above. */
function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-border pt-4">
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

// A certificate this close to expiring gets a warning.
const RENEW_WITHIN_S = 14 * 24 * 3600;

/** Whether other devices get HTTPS, and the button that gets or renews its
 * certificate. */
function Https({ status, onStatus }: { status: PhoneStatus; onStatus: (s: PhoneStatus) => void }) {
  const [step, setStep] = useState<"password" | "getting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const until = status.https_until;
  const soon = until !== null && until - Date.now() / 1000 < RENEW_WITHIN_S;
  const get = async () => {
    setStep("password");
    setError(null);
    try {
      onStatus(await getPhoneCert(() => setStep("getting")));
    } catch (e) {
      setError(message(e));
    } finally {
      setStep(null);
    }
  };
  return (
    <div className="space-y-1">
      <Row>
        {until !== null ? (
          <span className={soon ? "text-destructive" : ""}>
            HTTPS until {new Date(until * 1000).toLocaleDateString()}
          </span>
        ) : (
          <span>Plain HTTP</span>
        )}
        <Button variant="outline" size="sm" disabled={step !== null} onClick={() => void get()}>
          {step === "getting" && <Loader2 className="size-4 animate-spin" />}
          {step === "password" ? "Waiting for your password…" : step === "getting" ? "Getting the certificate…" : until !== null ? "Renew" : "Use HTTPS…"}
        </Button>
      </Row>
      <p className="text-xs text-muted-foreground">
        Uses <code>tailscale cert</code>, which asks for your password, needs HTTPS Certificates on
        in the Tailscale admin console, and lists this machine's name in public certificate logs.
      </p>
      {until === null && (
        <p className="text-xs text-muted-foreground">
          With plain HTTP, while thel is not serving the page, another program on this computer can
          take its port and fake it, and a device that opens it then may give away its key. HTTPS
          prevents that.
        </p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
