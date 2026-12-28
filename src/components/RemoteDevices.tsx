import { useEffect, useState } from "react";
import { ExternalLink, MonitorSmartphone, Plus, Settings } from "lucide-react";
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
import { ActionTooltip } from "@/components/ActionTooltip";
import { usePrefs } from "@/store/prefs";
import { useBuildFeatures } from "@/store/buildFeatures";
import { useUI } from "@/store/ui";
import { toast } from "sonner";
import { openUrl } from "@/lib/pty";
import {
  cancelLink,
  confirmLink,
  linkHere,
  phoneStatus,
  startLink,
  unlinkDevice,
  usePhoneStatus,
  type PhoneStatus,
} from "@/lib/phone";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Opens thel's page in this computer's browser, with the code that lets
 * it ask to link. */
export function openHere() {
  linkHere().then(openUrl).catch((e: unknown) => toast.error(message(e)));
}

const STATUS_POLL_MS = 2000;
// Faster while a device links, so its request shows soon after the scan.
const LINKING_POLL_MS = 500;

/** Keeps usePhoneStatus current while browser access is on. Mounted once
 * per window. */
export function usePhoneStatusPoll() {
  const on = usePrefs((s) => s.phoneAccess);
  const linkOpen = useUI((s) => s.linkOpen);
  const asked = usePhoneStatus((s) => s.status.link_request !== null);
  const linking = linkOpen || asked;
  useEffect(() => {
    if (!on) return;
    let live = true;
    const load = () => void phoneStatus().then((s) => live && usePhoneStatus.getState().set(s), () => {});
    load();
    const timer = setInterval(load, linking ? LINKING_POLL_MS : STATUS_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [on, linking]);
}

/** The linked devices and browsers, with whether each uses the page now,
 * and Remove. */
export function DeviceList() {
  const devices = usePhoneStatus((s) => s.status.devices);
  const [error, setError] = useState<string | null>(null);
  const remove = (id: string) => {
    setError(null);
    unlinkDevice(id).then(
      () => phoneStatus().then(usePhoneStatus.getState().set),
      (e: unknown) => setError(message(e)),
    );
  };
  return (
    <div className="space-y-1">
      {devices.length === 0 ? (
        <p className="text-xs text-muted-foreground">No device linked yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded border border-border">
          {devices.map((d) => (
            <li key={d.id} className="flex items-center gap-2 px-3 py-1.5">
              <span
                className={d.connected ? "size-2 shrink-0 rounded-full bg-green-500" : "size-2 shrink-0 rounded-full bg-muted-foreground/40"}
                aria-label={d.connected ? "Connected" : "Not connected"}
                role="img"
              />
              <span className="flex-1 truncate">{d.name}</span>
              {d.passkey && <span className="text-xs text-muted-foreground">passkey</span>}
              <span className="text-xs text-muted-foreground">
                {d.connected ? "connected" : `linked ${new Date(d.linked * 1000).toLocaleDateString()}`}
              </span>
              <Button variant="ghost" size="sm" onClick={() => remove(d.id)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** The title bar's button for the linked devices, with how many use the
 * page now. Shown while browser access is on. */
export function DevicesButton() {
  const browserAccess = useBuildFeatures((s) => s.browserAccess);
  const on = usePrefs((s) => s.phoneAccess) && browserAccess;
  const connected = usePhoneStatus((s) => s.status.devices.filter((d) => d.connected).length);
  const open = useUI((s) => s.setDevicesOpen);
  if (!on) return null;
  return (
    <ActionTooltip label="Linked devices" side="bottom">
      <button
        aria-label={`Linked devices, ${connected} connected`}
        onClick={() => open(true)}
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-secondary"
      >
        <MonitorSmartphone className={connected > 0 ? "size-3.5 text-green-500" : "size-3.5"} />
        <span className="tabular-nums">{connected}</span>
      </button>
    </ActionTooltip>
  );
}

/** The linked devices dialog and the link dialog, mounted once per window.
 * A device that asks to link opens the link dialog in the focused window. */
export function RemoteDialogs() {
  usePhoneStatusPoll();
  const status = usePhoneStatus((s) => s.status);
  const devicesOpen = useUI((s) => s.devicesOpen);
  const setDevicesOpen = useUI((s) => s.setDevicesOpen);
  const linkOpen = useUI((s) => s.linkOpen);
  const setLinkOpen = useUI((s) => s.setLinkOpen);
  const openSettings = useUI((s) => s.openSettings);
  const focused = useFocused();
  const asking = status.link_request !== null && focused;
  return (
    <>
      <Dialog open={devicesOpen} onOpenChange={setDevicesOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Linked devices</DialogTitle>
            <DialogDescription>The devices and browsers that can open thel's page.</DialogDescription>
          </DialogHeader>
          <DeviceList />
          <DialogFooter className="sm:justify-between">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDevicesOpen(false);
                openSettings("phone");
              }}
            >
              <Settings className="size-4" /> Settings
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDevicesOpen(false);
                setLinkOpen(true);
              }}
            >
              <Plus className="size-4" /> Link a device
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <LinkDialog open={linkOpen || asking} status={status} onClose={() => setLinkOpen(false)} />
    </>
  );
}

function useFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(document.hasFocus());
    window.addEventListener("focus", on);
    window.addEventListener("blur", on);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", on);
    };
  }, []);
  return focused;
}

// How long a link code works (LINK_FOR in web.rs).
const LINK_FOR_MS = 120_000;

/** Links a device, in one of two tabs: another device with a one-time
 * code, as a QR or typed on it, or a browser on this computer, which asks
 * by itself once opened. Either way the owner confirms the match code the
 * device shows. Closing it refuses the device. */
function LinkDialog({ open, status, onClose }: { open: boolean; status: PhoneStatus; onClose: () => void }) {
  const [tab, setTab] = useState<"device" | "here">("device");
  const [code, setCode] = useState<{ code: string; passkey: boolean } | null>(null);
  // Kept between openings: the owner's last choice for this window.
  const [noPasskey, setNoPasskey] = useState(false);
  const [expired, setExpired] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = status.link_request;
  const url = status.url;
  const https = status.https_until !== null;

  const newCode = (passkey = https && !noPasskey) => {
    setError(null);
    setExpired(false);
    startLink(passkey).then((c) => setCode({ code: c, passkey }), (e: unknown) => setError(message(e)));
  };
  const setPasskey = (on: boolean) => {
    setNoPasskey(!on);
    newCode(on);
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
    if (!ask) return;
    const name = ask.name;
    setError(null);
    confirmLink(ask.code).then(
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
              <strong>{ask.name}</strong> asks to link{ask.passkey ? ", with a passkey" : ""}.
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
              ) : (
                <div className="flex flex-col gap-3">
                  {https && (
                    <div className="space-y-1">
                      <label className="flex items-center gap-2">
                        <Switch checked={!noPasskey} onCheckedChange={setPasskey} />
                        Require a passkey
                      </label>
                      <p className="pl-9 text-xs text-muted-foreground">
                        The device then opens thel with its screen lock: face, fingerprint or PIN.
                      </p>
                    </div>
                  )}
                  {expired ? (
                    <p className="text-center text-muted-foreground">The code expired.</p>
                  ) : (
                    code && (
                      <div className="flex flex-col items-center gap-2 text-center">
                        <p className="text-muted-foreground">
                          Scan the code with the device's camera, or open the address on it and type the
                          code.
                        </p>
                        <QrCode
                          text={`${url}#link=${code.code}${code.passkey ? "&passkey" : ""}`}
                          label="QR code to link a device"
                        />
                        <p className="font-mono text-2xl tracking-widest" aria-label="Link code">
                          {code.code.slice(0, 4)} {code.code.slice(4)}
                        </p>
                        <UrlLink url={url} />
                        <p className="text-xs text-muted-foreground">It works once, for two minutes.</p>
                      </div>
                    )
                  )}
                </div>
              )}
            </TabsContent>
            <TabsContent value="here" className="flex flex-col items-center gap-3 pt-3 text-center">
              <p className="text-muted-foreground">
                Open thel's page in a browser on this computer. It shows a code, and thel asks you
                here to confirm it.
              </p>
              <Button variant="outline" size="sm" onClick={openHere}>
                <ExternalLink className="size-4" /> Open in browser
              </Button>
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
                <Button variant="outline" size="sm" onClick={() => newCode()}>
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
