import { useEffect, useState, type ReactNode } from "react";
import { ExternalLink, Plus } from "lucide-react";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePrefs } from "@/store/prefs";
import { openUrl } from "@/lib/pty";
import {
  cancelLink,
  confirmLink,
  getPhoneCert,
  NO_PHONE,
  phoneStatus,
  startLink,
  startPhone,
  stopPhone,
  unlinkDevice,
  type PhoneStatus,
} from "@/lib/phone";

const STATUS_POLL_MS = 2000;
// Faster while a device links, so its request shows soon after the scan.
const LINKING_POLL_MS = 500;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The Remote settings tab: turns browser access on, gets HTTPS for other
 * devices, and lists the linked devices and browsers. Linking happens in
 * its own dialog (LinkDialog). */
export function PhoneSettings() {
  const on = usePrefs((s) => s.phoneAccess);
  const setOn = usePrefs((s) => s.setPhoneAccess);
  const [status, setStatus] = useState<PhoneStatus>(NO_PHONE);
  const [starting, setStarting] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A device that asks to link opens the dialog, e.g. after Settings reopened.
  const linking = linkOpen || status.link_request !== null;

  useEffect(() => {
    let live = true;
    const load = () => void phoneStatus().then((s) => live && setStatus(s), () => {});
    load();
    const timer = setInterval(load, linking ? LINKING_POLL_MS : STATUS_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [linking]);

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

  const remove = (id: string) => {
    setError(null);
    unlinkDevice(id).then(
      () => phoneStatus().then(setStatus),
      (e: unknown) => setError(message(e)),
    );
  };

  return (
    <div className="space-y-5 text-sm">
      <div className="space-y-1">
        <label className="flex items-center gap-2">
          <Switch checked={on} onCheckedChange={(v) => void toggle(v)} />
          Open thel in a web browser
        </label>
        <p className="pl-9 text-xs text-muted-foreground">
          Your sessions in a browser, on your devices over Tailscale and on this computer.{" "}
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
          {status.devices.length === 0 ? (
            <p className="text-xs text-muted-foreground">No device linked yet.</p>
          ) : (
            <ul className="divide-y divide-border rounded border border-border">
              {status.devices.map((d) => (
                <li key={d.id} className="flex items-center gap-2 px-3 py-1.5">
                  <span className="flex-1 truncate">{d.name}</span>
                  <span className="text-xs text-muted-foreground">
                    linked {new Date(d.linked * 1000).toLocaleDateString()}
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => remove(d.id)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Row>
            <Button variant="outline" size="sm" onClick={() => setLinkOpen(true)}>
              <Plus className="size-4" /> Link a device
            </Button>
            <Button variant="outline" size="sm" onClick={() => void openUrl(status.local_url ?? "")}>
              <ExternalLink className="size-4" /> Open in this computer's browser
            </Button>
          </Row>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <LinkDialog open={linking} status={status} onClose={() => setLinkOpen(false)} />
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

// How long a link code works (LINK_FOR in web.rs).
const LINK_FOR_MS = 120_000;

/** Links a device, in one of two tabs: another device with a one-time
 * code, as a QR or typed on it, or a browser on this computer, which asks
 * by itself once opened. Either way the owner confirms the match code the
 * device shows. Closing it refuses the device. */
function LinkDialog({ open, status, onClose }: { open: boolean; status: PhoneStatus; onClose: () => void }) {
  const [tab, setTab] = useState<"device" | "here">("device");
  const [code, setCode] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = status.link_request;
  const url = status.url;

  const newCode = () => {
    setError(null);
    setExpired(false);
    startLink().then(setCode, (e: unknown) => setError(message(e)));
  };

  // Each opening starts on the device tab when other devices can reach thel.
  useEffect(() => {
    if (!open) return;
    setLinked(null);
    setTab(url ? "device" : "here");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [open]);

  // A fresh code each time the device tab shows, unless a device already asks.
  useEffect(() => {
    if (!open || tab !== "device" || !url || ask) return;
    newCode();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per tab shown
  }, [open, tab]);

  useEffect(() => {
    if (!code || ask) return;
    const timer = setTimeout(() => setExpired(true), LINK_FOR_MS);
    return () => clearTimeout(timer);
  }, [code, ask]);

  const close = () => {
    if (!linked) void cancelLink();
    setCode(null);
    setLinked(null);
    setError(null);
    onClose();
  };
  const confirm = () => {
    const name = ask?.name ?? "";
    setError(null);
    confirmLink().then(
      () => setLinked(name),
      (e: unknown) => setError(message(e)),
    );
  };

  return (
    <Dialog open={open || linked !== null} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Link a device</DialogTitle>
          <DialogDescription>
            {linked
              ? "It can now open thel's page, until you remove it."
              : ask
                ? "Link it only if it is yours and shows this code."
                : "It can then open thel's page, until you remove it."}
          </DialogDescription>
        </DialogHeader>

        {linked ? (
          <p className="text-center">
            <strong>{linked}</strong> is linked.
          </p>
        ) : ask ? (
          <div className="space-y-1 text-center">
            <p>
              <strong>{ask.name}</strong> asks to link.
            </p>
            <p className="font-mono text-3xl tracking-widest" aria-label="Match code">
              {ask.code.slice(0, 3)} {ask.code.slice(3)}
            </p>
          </div>
        ) : (
          <Tabs value={tab} onValueChange={(v) => setTab(v as "device" | "here")} className="text-sm">
            <TabsList className="w-full">
              <TabsTrigger value="device" className="flex-1">
                Another device
              </TabsTrigger>
              <TabsTrigger value="here" className="flex-1">
                This computer
              </TabsTrigger>
            </TabsList>
            <TabsContent value="device" className="pt-3">
              {!url ? (
                <p className="text-muted-foreground">
                  Other devices reach thel over Tailscale. Connect it on this computer, then turn
                  browser access off and on.
                </p>
              ) : expired ? (
                <p className="text-center text-muted-foreground">The code expired.</p>
              ) : (
                code && (
                  <div className="flex flex-col items-center gap-2 text-center">
                    <p className="text-muted-foreground">
                      Scan the code with the device's camera, or open the address on it and type the
                      code.
                    </p>
                    <QrCode text={`${url}#link=${code}`} label="QR code to link a device" />
                    <p className="font-mono text-2xl tracking-widest" aria-label="Link code">
                      {code.slice(0, 4)} {code.slice(4)}
                    </p>
                    <UrlLink url={url} />
                    <p className="text-xs text-muted-foreground">It works once, for two minutes.</p>
                  </div>
                )
              )}
            </TabsContent>
            <TabsContent value="here" className="flex flex-col items-center gap-3 pt-3 text-center">
              <p className="text-muted-foreground">
                Open thel's page in a browser on this computer. It shows a code, and thel asks you
                here to confirm it.
              </p>
              <Button variant="outline" size="sm" onClick={() => void openUrl(status.local_url ?? "")}>
                <ExternalLink className="size-4" /> Open in browser
              </Button>
              {status.local_url && <UrlLink url={status.local_url} />}
            </TabsContent>
          </Tabs>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}

        <DialogFooter>
          {linked ? (
            <Button size="sm" onClick={close}>
              Done
            </Button>
          ) : ask ? (
            <>
              <Button variant="outline" size="sm" onClick={close}>
                Refuse
              </Button>
              <Button size="sm" onClick={confirm}>
                Link
              </Button>
            </>
          ) : (
            <>
              {expired && tab === "device" && (
                <Button variant="outline" size="sm" onClick={newCode}>
                  New code
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={close}>
                Cancel
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
      setError(message(e));
    } finally {
      setBusy(false);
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
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void get()}>
          {busy ? "Waiting for your password…" : until !== null ? "Renew" : "Use HTTPS…"}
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

/** `url` as a link that opens it in the browser. */
function UrlLink({ url }: { url: string }) {
  return (
    <button
      className="font-mono text-sm text-foreground underline underline-offset-2 hover:text-primary"
      onClick={() => void openUrl(url)}
    >
      {url}
    </button>
  );
}

/** A QR code for `text`, dark on light in either theme so phones can scan it. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { data, size } = encode(text, { border: 2 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-44 rounded bg-white"
    >
      <path d={path} fill="black" />
    </svg>
  );
}
