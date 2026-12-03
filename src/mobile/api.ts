import { useEffect, useState } from "react";
import { buildProfiles, sessionTabs, type Overview, type PageProfile } from "./sessions";

// localStorage, not a cookie: a cookie for 127.0.0.1 goes to every port on
// it, including a server another program on this computer runs. It outlives
// the tab so an installed page doesn't ask at each launch; thel makes a new
// secret at each start anyway.
const SECRET_KEY = "thel.secret";

/** The secret this browser tab entered, for a page opened on thel's own
 * computer (web.rs needs_secret). */
export function secret(): string | null {
  try {
    return localStorage.getItem(SECRET_KEY);
  } catch {
    return null;
  }
}

export function setSecret(value: string | null) {
  try {
    if (value) localStorage.setItem(SECRET_KEY, value);
    else localStorage.removeItem(SECRET_KEY);
  } catch {
    // Without storage the page asks again on the next load.
  }
}

/** The server wants the secret: the page runs on thel's own computer. */
export class NeedSecret extends Error {}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const s = secret();
  const headers = new Headers(init.headers);
  if (s) headers.set("Authorization", `Bearer ${s}`);
  const r = await fetch(path, { ...init, headers });
  if (r.status === 401) throw new NeedSecret(await r.text());
  if (!r.ok) throw new Error(await r.text());
  return r;
}

export async function fetchProfiles(): Promise<PageProfile[]> {
  return buildProfiles((await (await api("/api/overview")).json()) as Overview);
}

/** The WebSocket address of terminal `id`, at the given size. */
export function attachUrl(id: string, cols: number, rows: number): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const s = secret();
  return `${proto}//${location.host}/api/attach/${encodeURIComponent(id)}?cols=${cols}&rows=${rows}${s ? `&secret=${encodeURIComponent(s)}` : ""}`;
}

// How long a started terminal gets to show up as running before the page
// gives up on it.
const START_WAIT_MS = 10000;

const isRunning = (list: PageProfile[], id: string) =>
  list.some((p) => p.sessions.some((s) => sessionTabs(s).some((t) => t.id === id && t.running)));

const post = (path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Polls until `done` holds for the profiles, or rejects with `failure`. */
async function until(done: (l: PageProfile[]) => boolean, failure: string, onList?: (l: PageProfile[]) => void) {
  const end = Date.now() + START_WAIT_MS;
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

/** A change for the window that has the session to make (PageAction in
 * src/lib/phone.ts). */
export type PageAction =
  | { action: "new-tab"; session: string; group: string }
  | { action: "split"; session: string; group: string; dir: "row" | "col" }
  | { action: "close-tab"; session: string; terminal: string }
  | { action: "rename-tab"; session: string; terminal: string; name: string }
  | { action: "rename-session"; session: string; name: string };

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

/** The profiles and their sessions, polled. `needSecret` is set when the
 * server asks for it. */
export function usePageSessions() {
  const [profiles, setProfiles] = useState<PageProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needSecret, setNeedSecret] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const list = await fetchProfiles();
        if (!live) return;
        setProfiles(list);
        setError(null);
        setNeedSecret(false);
      } catch (e) {
        if (!live) return;
        if (e instanceof NeedSecret) setNeedSecret(true);
        else setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const timer = setInterval(() => void load(), LIST_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [attempt]);
  return { profiles, setProfiles, error, needSecret, retry: () => setAttempt((a) => a + 1) };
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
