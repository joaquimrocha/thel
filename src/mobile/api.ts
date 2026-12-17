import { useEffect, useState } from "react";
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

/** The one-time code of a link QR in the address (`#link=<code>`), taken
 * off it so it isn't kept in history. */
export function takeLinkCode(): string | null {
  const m = location.hash.match(/^#link=(\d+)$/);
  if (!m) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return m[1];
}

// Taken before the page's first render reads the hash as a route.
const firstLinkCode = takeLinkCode();

/** The link code the page was opened with, if any. */
export const initialLinkCode = () => firstLinkCode;

/** How this browser links first: on thel's own computer it just asks
 * ("here"), on another device with a code from thel's Settings ("link"). */
export type Need = "here" | "link";

export class NeedCredential extends Error {
  constructor(readonly need: Need) {
    super(need);
  }
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const key = deviceKey();
  const headers = new Headers(init.headers);
  if (key) headers.set("Authorization", `Bearer ${key}`);
  const r = await fetch(path, { ...init, headers });
  if (r.status === 401) throw new NeedCredential((await r.text()) === "link" ? "link" : "here");
  if (!r.ok) throw new Error(await r.text());
  return r;
}

export async function fetchProfiles(): Promise<PageProfile[]> {
  return buildProfiles((await (await api("/api/overview")).json()) as Overview);
}

/** The WebSocket address of terminal `id`, at the given size. */
export function attachUrl(id: string, cols: number, rows: number): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const key = deviceKey();
  return `${proto}//${location.host}/api/attach/${encodeURIComponent(id)}?cols=${cols}&rows=${rows}${key ? `&key=${encodeURIComponent(key)}` : ""}`;
}

// How long a started terminal gets to show up as running before the page
// gives up on it.
const START_WAIT_MS = 10000;

const isRunning = (list: PageProfile[], id: string) =>
  list.some((p) => p.sessions.some((s) => sessionTabs(s).some((t) => t.id === id && t.running)));

const post = (path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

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
  const added = (l: PageProfile[]) => {
    const fresh = l.flatMap((p) => p.sessions).find((s) => !before.includes(s.id));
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

/** Linking with one code: the match code to compare with thel's window,
 * then the end, once the user confirmed there and the key is kept. Either
 * rejects with thel's reason: the code is used or expired, or the user
 * refused. */
export interface Linking {
  match: Promise<string>;
  done: Promise<void>;
}

// One attempt per code, which works once: React's StrictMode runs a
// component's effect twice in development.
const linkings = new Map<string, Linking>();

/** Links this device with the code from thel's QR, or a browser on thel's
 * computer with none (""). */
export function linkDevice(code: string): Linking {
  let l = linkings.get(code);
  if (l) return l;
  const match = (async () => {
    const r = await fetch("/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    if (r.status === 403) throw new Error("Link this device from the device itself, not from thel's computer.");
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as { id: string; code: string };
  })();
  const done = (async () => {
    const { id } = await match;
    for (;;) {
      await new Promise((wait) => setTimeout(wait, LINK_POLL_MS));
      const res = await fetch(`/link/${encodeURIComponent(id)}`);
      if (res.status === 202) continue;
      if (!res.ok) throw new Error(await res.text());
      setDeviceKey(((await res.json()) as { key: string }).key);
      return;
    }
  })();
  l = { match: match.then((m) => m.code), done };
  linkings.set(code, l);
  return l;
}

/** The profiles and their sessions, polled. `need` says what the server
 * asks for before it answers. */
export function usePageSessions() {
  const [profiles, setProfiles] = useState<PageProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [need, setNeed] = useState<Need | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const list = await fetchProfiles();
        if (!live) return;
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
  return { profiles, setProfiles, error, need, retry: () => setAttempt((a) => a + 1) };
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
