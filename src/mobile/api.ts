import { useCallback, useEffect, useRef, useState } from "react";
import { buildProfiles, sessionTabs, type Overview, type PageAction, type PageProfile } from "./sessions";

// localStorage, not a cookie: a cookie for 127.0.0.1 goes to every port on
// it, including a server another program on this computer runs. It outlives
// the tab so an installed page doesn't ask at each launch.
const KEY = "thel.key";

/** The key this browser got when it linked, which it sends thel (web.rs
 * needs_key). */
export function deviceKey(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function setDeviceKey(value: string) {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // Without storage the page links again on the next load.
  }
}

// A device that links with a passkey gets a session key instead, which
// lasts as long as the tab, at most 12 hours (web.rs SESSION_FOR), and
// less after a long time hidden (RELOCK_AFTER_MS).
const SESSION = "thel.session";

function sessionKey(): string | null {
  try {
    return sessionStorage.getItem(SESSION);
  } catch {
    return null;
  }
}

function setSessionKey(value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(SESSION);
    else sessionStorage.setItem(SESSION, value);
  } catch {
    // Without storage the page asks for the passkey on the next load.
  }
}

/** What the page sends thel with each call: the session key its passkey
 * got, or the key this browser got when it linked. */
const credential = () => sessionKey() ?? deviceKey();

// A tab hidden this long locks when it shows again, so someone who picks
// up the unlocked phone finds Unlock and not a shell. Kept in
// sessionStorage, as a restored tab keeps its session key there too.
const RELOCK_AFTER_MS = 15 * 60_000;
const HIDDEN_AT = "thel.hiddenAt";

/** Drops this tab's session key and tells thel to end it (web.rs lock). */
function relock() {
  const key = sessionKey();
  if (!key) return;
  setSessionKey(null);
  void fetch("/api/lock", { method: "POST", headers: { Authorization: `Bearer ${key}` }, keepalive: true }).catch(() => {});
}

function relockIfLongHidden() {
  try {
    // A tab the browser reloads while hidden keeps the time it was first hidden.
    if (document.visibilityState === "hidden") {
      if (!sessionStorage.getItem(HIDDEN_AT)) sessionStorage.setItem(HIDDEN_AT, String(Date.now()));
      return;
    }
    const at = Number(sessionStorage.getItem(HIDDEN_AT));
    sessionStorage.removeItem(HIDDEN_AT);
    if (at && Date.now() - at > RELOCK_AFTER_MS) relock();
  } catch {
    // Without storage there is no session key to lock.
  }
}

// Added on import, before usePageSessions lists again on the same event.
if (typeof document !== "undefined") {
  relockIfLongHidden();
  document.addEventListener("visibilitychange", relockIfLongHidden);
}

/** A one-time code to link with, and whether thel made it for a device
 * with a passkey only, as a link QR says. thel checks that itself: this
 * only spares the page a choice it would refuse. */
export interface LinkCode {
  code: string;
  passkey: boolean;
  /** thel opened this browser on its own computer to link it. */
  here: boolean;
}

/** The link code in the address (`#link=<code>`, then `&passkey` when it
 * takes a passkey only, or `&here` when thel opened this browser on its own
 * computer), taken off it so it isn't kept in history. */
export function takeLinkCode(): LinkCode | null {
  const m = location.hash.match(/^#link=(\d+)(&passkey|&here)?$/);
  if (!m) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return { code: m[1], passkey: m[2] === "&passkey", here: m[2] === "&here" };
}

// Taken before the page's first render reads the hash as a route.
const firstLinkCode = takeLinkCode();

/** The link code the page was opened with, if any. */
export const initialLinkCode = () => firstLinkCode;

/** How this browser links first: on thel's own computer from thel, which
 * opens it with a code ("here"), on another device with a code from
 * thel's Settings ("link").
 * A device linked with a passkey unlocks with it ("passkey"). */
export type Need = "here" | "link" | "passkey";

export class NeedCredential extends Error {
  constructor(readonly need: Need) {
    super(need);
  }
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const key = credential();
  const headers = new Headers(init.headers);
  if (key) headers.set("Authorization", `Bearer ${key}`);
  const r = await fetch(path, { ...init, headers });
  if (r.status === 401) {
    setSessionKey(null);
    const need = await r.text();
    throw new NeedCredential(need === "link" || need === "passkey" ? need : "here");
  }
  if (!r.ok) throw new Error(await r.text());
  return r;
}

export async function fetchProfiles(): Promise<PageProfile[]> {
  return buildProfiles((await (await api("/api/overview")).json()) as Overview);
}

/** The WebSocket address of terminal `id`, at the given size. */
export function attachUrl(id: string, cols: number, rows: number): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const key = credential();
  return `${proto}//${location.host}/api/attach/${encodeURIComponent(id)}?cols=${cols}&rows=${rows}${key ? `&key=${encodeURIComponent(key)}` : ""}`;
}

// How long a started terminal gets to show up as running before the page
// gives up on it.
const START_WAIT_MS = 10000;

const isRunning = (list: PageProfile[], id: string) =>
  list.some((p) => p.sessions.some((s) => sessionTabs(s).some((t) => t.id === id && t.running)));

const post = (path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Why this browser can't get thel's notifications, or null when it can. */
export function pushUnsupported(): string | null {
  if (!window.isSecureContext) return "Notifications need HTTPS: turn on Use HTTPS in thel's Settings > Remote, then open the https:// address.";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window))
    return /iPhone|iPad|iPod/.test(navigator.userAgent)
      ? "To get notifications on an iPhone, add this page to the Home Screen and open it from there."
      : "This browser can't show notifications from the page.";
  return null;
}

const hex = (b: ArrayBuffer | null) => [...new Uint8Array(b ?? new ArrayBuffer(0))].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Whether thel sends this device notifications. */
export async function pushOn(): Promise<boolean> {
  return ((await (await api("/api/push")).json()) as { on: boolean }).on;
}

/** Asks the browser for notifications and has thel send them to this
 * device. Resolves to false when the user does not allow them. */
export async function turnPushOn(): Promise<boolean> {
  // Asked first: browsers allow the prompt only right after a tap.
  if ((await Notification.requestPermission()) !== "granted") return false;
  await navigator.serviceWorker.register("/sw.js");
  const { key } = (await (await api("/api/push")).json()) as { key: string };
  const appKey = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const { pushManager } = await navigator.serviceWorker.ready;
  let sub = await pushManager.getSubscription();
  // One made with another thel's key (another build serving this address) gets no pushes.
  const sameKey = (k: ArrayBuffer | null | undefined) => !!k && hex(k) === hex(appKey.buffer);
  if (sub && !sameKey(sub.options.applicationServerKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  await post("/api/push", { endpoint: sub.endpoint, p256dh: hex(sub.getKey("p256dh")), auth: hex(sub.getKey("auth")) });
  return true;
}

/** Stops thel's notifications to this device. */
export async function turnPushOff(): Promise<void> {
  await api("/api/push", { method: "DELETE" });
  const reg = await navigator.serviceWorker?.getRegistration();
  await (await reg?.pushManager.getSubscription())?.unsubscribe();
}

/** Polls until `done` holds for the profiles, or rejects with `failure`. */
async function until(
  done: (l: PageProfile[]) => boolean,
  failure: string,
  onList?: (l: PageProfile[]) => void,
  waitMs = START_WAIT_MS,
) {
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    const list = await fetchProfiles();
    onList?.(list);
    if (done(list)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(failure);
}

/** Asks thel's window to start terminal `id`, and resolves once it runs.
 * Rejects when it doesn't start in time, as for one whose program ended. */
export async function startTerminal(id: string, onList?: (l: PageProfile[]) => void): Promise<void> {
  await post("/api/start", { terminals: [id] });
  await until((l) => isRunning(l, id), "It did not start. It may have ended: open it in thel's window.", onList);
}

/** Asks thel to open profile `id`'s window, and resolves once it shows. */
export async function openProfile(id: string, onList?: (l: PageProfile[]) => void): Promise<void> {
  await post("/api/open-profile", { profile: id });
  await until((l) => l.some((p) => p.id === id && p.open), "thel did not open that profile's window.", onList);
}


/** Session `session`'s notes as saved. */
export async function fetchNote(session: string): Promise<string> {
  return ((await (await api(`/api/notes/${encodeURIComponent(session)}`)).json()) as { text: string }).text;
}

/** Asks thel's window to save `text` as session `session`'s notes, if they
 * still read `base`. Resolves to what they read once saved, or to the newer
 * notes that kept the edit out, or rejects when neither shows in time. */
export async function saveNote(session: string, text: string, base: string): Promise<{ saved: boolean; now: string }> {
  await post("/api/action", { action: "set-note", session, text, base });
  const end = Date.now() + NOTE_SAVE_WAIT_MS;
  for (;;) {
    // The window saves notes 400 ms after their last change.
    await new Promise((r) => setTimeout(r, 600));
    const now = await fetchNote(session);
    if (now === text) return { saved: true, now };
    if (now !== base) return { saved: false, now };
    if (Date.now() > end) throw new Error("thel's window did not save the notes.");
  }
}

const NOTE_SAVE_WAIT_MS = 5000;

/** Sends an image to thel, which saves it on its computer and pastes the
 * file's path into terminal `terminal` of session `session`. */
export async function uploadImage(session: string, terminal: string, image: Blob): Promise<void> {
  await api(`/api/upload/${encodeURIComponent(session)}/${encodeURIComponent(terminal)}`, { method: "POST", body: image });
}

// The window reports a change within REPORT_DEBOUNCE_MS (src/lib/phone.ts)
// of making it; a fresh listing after this shows it.
const ACTION_SHOWS_MS = 800;

/** Asks thel's window to make a change, then lists again once it shows. */
export async function act(a: PageAction, onList?: (l: PageProfile[]) => void): Promise<void> {
  await post("/api/action", a);
  if (!onList) return;
  await new Promise((r) => setTimeout(r, ACTION_SHOWS_MS));
  onList(await fetchProfiles());
}

const LIST_POLL_MS = 3000;

// A new worktree waits on a fetch, up to 20 s (git.rs FETCH_TIMEOUT), then
// on git and the session's first terminal.
const NEW_SESSION_WAIT_MS = 40000;

/** Asks thel's window for a new session beside session `anchor` (see
 * PageAction), and resolves with its first running tab's id. `before`
 * lists every session id before. */
export async function newSession(
  anchor: string,
  branch: string | undefined,
  launcher: string | undefined,
  before: string[],
  onList?: (l: PageProfile[]) => void,
): Promise<string> {
  await post("/api/action", {
    action: "new-session",
    session: anchor,
    ...(branch ? { branch } : {}),
    ...(launcher ? { launcher } : {}),
  });
  let id: string | undefined;
  // `before` holds the anchor profile's sessions only, so look nowhere else.
  const added = (l: PageProfile[]) => {
    const profile = l.find((p) => p.sessions.some((s) => s.id === anchor));
    const fresh = profile?.sessions.find((s) => !before.includes(s.id));
    id = fresh && sessionTabs(fresh).find((t) => t.running)?.id;
    return id !== undefined;
  };
  await until(added, "thel did not make the session. Its window says why.", onList, NEW_SESSION_WAIT_MS);
  return id!;
}

/** Asks thel's window for a new tab in pane `group` of `session`, running
 * `launcher` (thel's default when undefined), and resolves with the
 * tab's id once it runs. `before` lists the pane's tabs before. */
export async function newTab(
  session: string,
  group: string,
  launcher: string | undefined,
  before: string[],
  onList?: (l: PageProfile[]) => void,
): Promise<string> {
  await post("/api/action", { action: "new-tab", session, group, ...(launcher ? { launcher } : {}) });
  let id: string | undefined;
  const added = (l: PageProfile[]) => {
    const pane = l.flatMap((p) => p.sessions).find((s) => s.id === session)?.groups.find((g) => g.id === group);
    id = pane?.tabs.find((t) => t.running && !before.includes(t.id))?.id;
    return id !== undefined;
  };
  await until(added, "The new tab did not start. Its launcher may be gone from thel: reload the page.", onList);
  return id!;
}

// How often a device that asked to link checks whether thel's user said yes.
const LINK_POLL_MS = 1000;

/** What thel answers a device that asks to link: the id it polls with,
 * the match code to compare with thel's window, and with a passkey, the
 * challenge to make it with. */
export interface Asked {
  id: string;
  code: string;
  challenge?: string;
}

/** Linking with one code: thel's answer, then the end, once the user
 * confirmed in thel and the key is kept. Either rejects with thel's
 * reason: the code is used or expired, or the user refused. */
export interface Linking {
  asked: Promise<Asked>;
  done: Promise<void>;
}

// One attempt per code, which works once: React's StrictMode runs a
// component's effect twice in development.
const linkings = new Map<string, Linking>();

/** Links this device with the code from thel's QR, or a browser on thel's
 * computer with none (""). With `passkey`, thel waits for makePasskey
 * before it shows the request. */
export function linkDevice(code: string, passkey = false, here = false): Linking {
  const once = `${code}:${passkey}`;
  let l = linkings.get(once);
  if (l) return l;
  const asked = (async () => {
    const r = await fetch("/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // A browser here that links again replaces its own entry only.
      body: JSON.stringify({ code, passkey, old: here ? (deviceKey() ?? undefined) : undefined }),
    });
    if (r.status === 403) throw new Error("Link this device from the device itself, not from thel's computer.");
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as Asked;
  })();
  const done = (async () => {
    const { id } = await asked;
    for (;;) {
      await new Promise((wait) => setTimeout(wait, LINK_POLL_MS));
      const res = await fetch(`/link/${encodeURIComponent(id)}`);
      if (res.status === 202) continue;
      if (!res.ok) throw new Error(await res.text());
      const got = (await res.json()) as { key?: string; session?: string };
      if (got.session) {
        setSessionKey(got.session);
        try {
          localStorage.removeItem(KEY);
        } catch {
          // Its old key no longer works anyway: linking replaced it.
        }
      } else if (got.key) {
        setSessionKey(null);
        setDeviceKey(got.key);
      }
      return;
    }
  })();
  // A settled link is spent: a later link, such as after an unlink, starts over.
  const forget = () => linkings.delete(once);
  done.then(forget, forget);
  l = { asked, done };
  linkings.set(once, l);
  return l;
}

const toHex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((x) => parseInt(x, 16)));

/** Whether this browser can make a passkey kept behind the device's own
 * screen lock: on HTTPS, which passkeys need, with a platform
 * authenticator. */
export async function passkeysWork(): Promise<boolean> {
  if (!window.isSecureContext || !window.PublicKeyCredential) return false;
  return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

/** Makes this device's passkey for a link thel asked for, and hands it to
 * thel. Safari may refuse it outside a tap: then call it again from one. */
export async function makePasskey(asked: Asked): Promise<void> {
  const name = `thel on ${location.hostname.split(".")[0]}`;
  const made = (await navigator.credentials.create({
    publicKey: {
      rp: { id: location.hostname, name: "thel" },
      // The same user each time, so linking again replaces the phone's old
      // passkey for this machine instead of adding one.
      user: { id: new TextEncoder().encode(location.hostname).slice(0, 64), name, displayName: name },
      challenge: fromHex(asked.challenge ?? ""),
      // ES256, the one web.rs checks, which every phone makes.
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" },
      attestation: "none",
    },
  })) as PublicKeyCredential | null;
  if (!made) throw new Error("No passkey was made.");
  const r = made.response as AuthenticatorAttestationResponse;
  const key = r.getPublicKey();
  if (!key) throw new Error("This browser made a kind of passkey thel can't check.");
  const res = await fetch(`/link/${encodeURIComponent(asked.id)}/passkey`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: toHex(made.rawId),
      client_data: toHex(r.clientDataJSON),
      auth_data: toHex(r.getAuthenticatorData()),
      public_key: toHex(key),
    }),
  });
  if (!res.ok) throw new Error(await res.text());
}

/** Posts to thel's unlock steps. Rejects with NeedCredential("link") when
 * thel no longer knows the device, and with Expired when the challenge
 * ran out. */
async function sendUnlock(path: string, body?: unknown) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) throw new NeedCredential("link");
  if (r.status === 410) throw new Expired(await r.text());
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

/** A challenge to unlock with ran out (web.rs LINK_FOR): ask for another. */
export class Expired extends Error {}

/** A challenge from thel for this device's passkey to sign, and which
 * passkey. Fetched before the tap: Safari wants the passkey asked for
 * right in the tap. */
export interface UnlockAsk {
  challenge: string;
  id: string;
}

export const askUnlock = async () => (await sendUnlock("/unlock")) as UnlockAsk;

/** Opens the page with this device's passkey: signs thel's challenge and
 * keeps the session key it gets. */
export async function unlock(asked: UnlockAsk): Promise<void> {
  const got = (await navigator.credentials.get({
    publicKey: {
      challenge: fromHex(asked.challenge),
      rpId: location.hostname,
      allowCredentials: [{ type: "public-key", id: fromHex(asked.id) }],
      userVerification: "required",
    },
  })) as PublicKeyCredential | null;
  if (!got) throw new Error("The passkey didn't answer.");
  const r = got.response as AuthenticatorAssertionResponse;
  const { session } = (await sendUnlock("/unlock/session", {
    id: toHex(got.rawId),
    client_data: toHex(r.clientDataJSON),
    auth_data: toHex(r.authenticatorData),
    signature: toHex(r.signature),
  })) as { session: string };
  setSessionKey(session);
}

/** The profiles and their sessions, polled. `need` says what the server
 * asks for before it answers. */
export function usePageSessions() {
  const [profiles, setProfiles] = useState<PageProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [need, setNeed] = useState<Need | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Lists numbered as asked for, and the newest shown: a slow answer must
  // not put back what a newer list, such as an action's, already changed.
  const seq = useRef({ asked: 0, shown: 0 });
  const show = useCallback((l: PageProfile[]) => {
    seq.current.shown = ++seq.current.asked;
    setProfiles(l);
  }, []);
  useEffect(() => {
    let live = true;
    const load = async () => {
      const n = ++seq.current.asked;
      try {
        const list = await fetchProfiles();
        if (!live || n < seq.current.shown) return;
        seq.current.shown = n;
        setProfiles(list);
        setError(null);
        setNeed(null);
      } catch (e) {
        if (!live) return;
        if (e instanceof NeedCredential) setNeed(e.need);
        else setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const tick = () => document.visibilityState === "visible" && void load();
    const timer = setInterval(tick, LIST_POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [attempt]);
  return { profiles, setProfiles: show, error, need, retry: () => setAttempt((a) => a + 1) };
}

const SHOW_INACTIVE_KEY = "thel.page.showInactive";
const PROFILE_KEY = "thel.page.profile";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Only a convenience: the choice resets on the next visit.
  }
}

/** Whether the page lists inactive sessions too: those with nothing running. */
export function useShowInactive(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => read(SHOW_INACTIVE_KEY) === "1");
  return [on, (next) => {
    save(SHOW_INACTIVE_KEY, next ? "1" : "0");
    setOn(next);
  }];
}

/** The profile the page shows: the one picked last, else the first open. */
export function useProfileChoice(profiles: PageProfile[] | null): [PageProfile | null, (id: string) => void] {
  const [picked, setPicked] = useState(() => read(PROFILE_KEY));
  const list = profiles ?? [];
  const current = list.find((p) => p.id === picked) ?? list.find((p) => p.open) ?? list[0] ?? null;
  return [current, (id) => {
    save(PROFILE_KEY, id);
    setPicked(id);
  }];
}
