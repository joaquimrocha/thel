import type { Page } from "@playwright/test";

export interface MockConfig {
  // Everything the app wrote to any terminal, in order.
  writes?: string[];
  // The same, by terminal id.
  writesTo?: Record<string, string>;
  // Terminals whose size the window took back (use_session_size).
  claims?: string[];
  // Text on the mock clipboard.
  clipboard?: string;
  // navigator.platform this page reports, e.g. "MacIntel" for the macOS UI
  // (native window + menu bar). Default: THEL_TEST_PLATFORM, else Linux.
  platform?: string;
  // Start as thel's first run, which shows the initial screen.
  firstRun?: boolean;
  // Window label this page reports (default "main" = the default profile).
  label?: string;
  // Labels of the other windows open beside this one.
  windows?: string[];
  // Whether this window was opened by the app rather than launched by the OS
  // (gotoApp puts the marker the real window carries in the URL).
  spawned?: boolean;
  // Whether dir_exists reports folders as existing (default true).
  dirExists?: boolean;
  // terminal_status responses, and the busy state each attach is sent.
  terminalBusy?: boolean;
  terminalDead?: boolean;
  // live_terminals reports none, as from a daemon that started after the
  // sessions were saved. Default: every terminal asked about is live.
  freshDaemon?: boolean;
  // Listeners pushed to every terminal when it attaches. stop_port_process
  // drops the one it stops, pushes the rest, and records it in __MOCK__.stopped.
  ports?: { port: number; pid: number; name: string }[];
  // Bytes of output each create_session emits, simulating a reattach snapshot
  // (for the startup benchmark). 0/undefined → just a prompt.
  snapshotBytes?: number;
  // How long create_session takes to resolve and send its first output, so a
  // test can see the terminal before the daemon has attached it.
  createSessionDelayMs?: number;
  // Store files whose save fails, as when the disk is full.
  failStoreSave?: string[];
  // Another machine's daemon runs none of the terminals asked about.
  machineRebooted?: boolean;
  // test_machine and opens on any other machine fail with this message
  // (default: thel there answers).
  machineError?: string;
  // The thel version Test connection finds on a machine.
  machineVersion?: string;
  // build_features' answer (default: all features enabled).
  buildFeatures?: Partial<{ browserAccess: boolean; sshKeySetup: boolean }>;
  // How long build_features takes to resolve (tests fail-closed startup).
  buildFeaturesDelayMs?: number;
  // tailnet_machines' answer (default: Tailscale is not installed).
  tailnet?: { host: string; name: string; os: string; online: boolean }[];
  // What machine_ssh answers; set_machine_ssh changes it.
  machineSsh?: {
    key?: { kind: string; path?: string };
    port?: number | null;
    useSshControlPath?: boolean;
    env?: Record<string, string>;
    own?: boolean;
  };
  // ssh_keys' answer (default: none).
  sshKeys?: { path: string; kind: string; comment: string; touch: boolean }[];
  // Folder returned by the "Browse for folder" dialog (null = cancelled).
  pickedFolder?: string;
  // Directory completions returned by complete_dir.
  completeDir?: string[];
  // check_daemon's answer (default "none": nothing running to talk to).
  daemonHealth?: { state: "ok" | "none" | "confirm" | "skew" | "newer"; exe?: string; error?: string; usable?: boolean };
  // hand_off_daemon: the error it fails with.
  handOffError?: string;
  // web_start result: the phone page's address, or the error it fails with.
  phone?: { url: string | null } | { error: string };
  // web_get_cert: the error it fails with; unset, it gets a certificate.
  certError?: string;
  // web_get_cert: how long the password, then tailscale, take.
  certDelayMs?: number;
  // worktree_info response (whether the session dir is a linked worktree).
  // Unset: derived from `git` (root = main checkout, "<root>.x" = linked).
  worktreeInfo?: { is_linked: boolean; path: string; main: string } | null;
  // A git repo to report for paths under `root`.
  git?: {
    root: string;
    branch?: string;
    dirty?: boolean;
    branches?: string[];
    remotes?: string[];
    // Remote branches that only exist upstream, so they appear once fetched.
    fetchedRemotes?: string[];
    worktrees?: {
      path: string;
      branch: string | null;
      head?: string;
      is_main?: boolean;
      detached?: boolean;
    }[];
    // branch_states, by branch; the rest come back unknown.
    states?: Record<string, { merged: boolean; ahead: number; behind: number }>;
    // github_url's answer.
    github?: string;
    // update_base's note; set, the base is the remote copy's commit.
    updateNote?: string;
  };
}

// Runs in the page before any app code. Installs a self-contained mock of the
// Tauri IPC layer so the React app runs in a plain browser: an in-memory
// (localStorage-backed) store plugin, no-op window/dialog/clipboard plugins, and
// stubbed app commands. Must not reference anything outside itself.
function install(config: MockConfig) {
  // Browser access while it is off (web::WebStatus). Here, not at the top:
  // this function runs in the page, without the module around it.
  const NO_PHONE = {
    url: null,
    local_url: null,
    error: null,
    https_until: null,
    devices: [],
    link_request: null,
  };
  const cfg = config || {};
  const w = window as unknown as Record<string, unknown>;
  w.__MOCK__ = cfg;

  let nextCbId = 1;
  const callbacks = new Map<number, (m: unknown) => void>();
  // The id of the registered tauri://close-requested handler, so a test can fire
  // the OS close flow (see __fireCloseRequested below).
  let closeReqHandlerId: number | null = null;
  // Labels of the windows the app asked to open (see __createdWindows).
  const created: string[] = [];
  // Each listened-for event's callback ids, so a test can deliver one (see
  // __emitEvent).
  const eventHandlers = new Map<string, number[]>();
  // Each started terminal's channel callback, keyed by terminal id so a remount
  // (e.g. React StrictMode) replaces the dead one. A test pushes output (e.g. a
  // bell) into a terminal by creation order (see __emitTerminal).
  const termChannels = new Map<string, (m: unknown) => void>();
  // The machine each terminal was opened on; undefined for this one.
  const termMachines = new Map<string, string | undefined>();
  // The Channel's registered callback id per terminal. Real Tauri unregisters a
  // channel's callback when the Rust side drops it (close/kill); without doing
  // the same here, every closed terminal's channel closure (which holds the
  // xterm instance) stays in `callbacks` forever and reads as an app leak.
  const termCbIds = new Map<string, number>();
  const dropTermChannel = (id: string) => {
    termChannels.delete(id);
    const cbId = termCbIds.get(id);
    if (cbId !== undefined) callbacks.delete(cbId);
    termCbIds.delete(id);
  };

  // --- store plugin (persists in localStorage so it survives reloads) ---
  const ridToPath = new Map<number, string>();
  const pathToRid = new Map<string, number>();
  let nextRid = 1;
  const skey = (p: string) => "__store__" + p;
  const read = (p: string): Record<string, unknown> => {
    try {
      return JSON.parse(localStorage.getItem(skey(p)) || "{}");
    } catch {
      return {};
    }
  };
  const write = (p: string, d: unknown) =>
    localStorage.setItem(skey(p), JSON.stringify(d));

  function storeInvoke(method: string, args: Record<string, unknown>): unknown {
    if (method === "load") {
      const path = args.path as string;
      let rid = pathToRid.get(path);
      if (!rid) {
        rid = nextRid++;
        pathToRid.set(path, rid);
        ridToPath.set(rid, path);
      }
      return rid;
    }
    if (method === "get_store") return pathToRid.get(args.path as string) ?? null;
    const path = ridToPath.get(args.rid as number) || "";
    const data = read(path);
    const key = args.key as string;
    switch (method) {
      case "get":
        return [data[key], Object.prototype.hasOwnProperty.call(data, key)];
      case "set":
        data[key] = args.value;
        write(path, data);
        return null;
      case "has":
        return Object.prototype.hasOwnProperty.call(data, key);
      case "delete": {
        const had = key in data;
        delete data[key];
        write(path, data);
        return had;
      }
      case "clear":
      case "reset":
        write(path, {});
        return null;
      case "keys":
        return Object.keys(data);
      case "values":
        return Object.values(data);
      case "entries":
        return Object.entries(data);
      case "length":
        return Object.keys(data).length;
      case "save":
        if (cfg.failStoreSave?.includes(path)) throw new Error(`cannot save ${path}`);
        return null;
      default:
        return null;
    }
  }

  // --- app commands ---
  function appInvoke(cmd: string, args: Record<string, unknown>): unknown {
    const m = (w.__MOCK__ || {}) as MockConfig;
    const machine = (args.machine ?? args.target ?? (args.opts as { machine?: string } | undefined)?.machine) as
      | string
      | undefined;
    // Each call sent to another machine's daemon: [command, machine].
    if (machine !== undefined) {
      const store = w.__MOCK__ as Record<string, unknown>;
      store.remoteCalls = [...((store.remoteCalls as unknown[]) ?? []), [cmd, machine]];
    }
    // Each call to a browser-access command (web_*, tailnet_machines, window_typed, report_window).
    if (
      cmd.startsWith("web_") ||
      cmd === "tailnet_machines" ||
      cmd === "window_typed" ||
      cmd === "report_window"
    ) {
      const store = w.__MOCK__ as Record<string, unknown>;
      store.webCalls = [...((store.webCalls as string[]) ?? []), cmd];
    }
    switch (cmd) {
      case "build_features": {
        const res = { browserAccess: true, sshKeySetup: true, ...m.buildFeatures };
        const mark = () => {
          (w.__MOCK__ as Record<string, unknown>).buildFeaturesResolved = true;
          return res;
        };
        if (m.buildFeaturesDelayMs)
          return new Promise((r) => setTimeout(() => r(mark()), m.buildFeaturesDelayMs));
        return mark();
      }
      case "connect_machine":
        if (m.machineError) throw m.machineError;
        return "0.9.0";
      case "test_machine":
        if (m.machineError) throw m.machineError;
        return { there: m.machineVersion ?? "0.9.0", here: "0.9.0" };
      case "machine_key_setup":
        return { key: `/cfg/machine-keys/${args.target}`, command: ["sh", "-c", "printf '%s' \"$1\" | ssh -- \"$2\"", "thel-key-setup", "restrict ssh-ed25519 AAA", args.target] };
      case "machine_ssh":
        return { key: { kind: "ssh" }, port: null, useSshControlPath: false, env: {}, own: false, ...m.machineSsh };
      case "set_machine_ssh": {
        const settings = args.settings as NonNullable<MockConfig["machineSsh"]>;
        if (settings.key?.kind === "file" && !settings.key.path?.startsWith("/"))
          throw `${settings.key.path}: give the key file's full path`;
        for (const k of Object.keys(settings.env ?? {})) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw `not an environment variable name: ${JSON.stringify(k)}`;
          if (k === "THEL" || k.startsWith("THEL_")) throw `${k}: THEL and THEL_* are reserved for thel`;
        }
        m.machineSsh = { ...m.machineSsh, ...settings };
        return null;
      }
      case "ssh_keys":
        return m.sshKeys ?? [];
      case "tailnet_machines":
        if (!m.tailnet) throw "Tailscale is not installed";
        return m.tailnet;
      case "clipboard_files":
        return [];
      case "use_session_size":
        (m.claims ??= []).push(args.id as string);
        return null;
      case "write_session":
        (m.writes ??= []).push(args.data as string);
        (m.writesTo ??= {})[args.id as string] =
          (m.writesTo[args.id as string] ?? "") + (args.data as string);
        return null;
      case "create_session": {
        if (machine !== undefined && m.machineError) throw m.machineError;
        // The directory each terminal was spawned in, keyed by terminal, so a
        // test can check where a new one landed. Not a single "last" value: a
        // tab going to the background re-opens by id right after, which would
        // overwrite it.
        {
          const o = args.opts as {
            id: string;
            cwd?: string;
            args?: string[];
            env?: Record<string, string>;
          };
          const store = w.__MOCK__ as Record<string, unknown>;
          const seen = (store.spawns ??= {}) as Record<string, unknown>;
          seen[o.id] = {
            cwd: o.cwd,
            args: o.args,
            ...(machine === undefined ? {} : { machine, command: o.command }),
          };
          ((store.envs ??= {}) as Record<string, unknown>)[o.id] = o.env;
        }
        const ch = args.onData as
          | { onmessage?: (msg: unknown) => void; id?: number }
          | undefined;
        if (ch && typeof ch.onmessage === "function") {
          const send = ch.onmessage;
          const termId = (args.opts as { id: string }).id;
          // A remount replaces the old channel in place (set() keeps Map order,
          // which __emitTerminal's creation-order indexing relies on); only the
          // stale callback registration is dropped.
          const oldCb = termCbIds.get(termId);
          if (oldCb !== undefined) callbacks.delete(oldCb);
          termChannels.set(termId, send);
          termMachines.set(termId, machine);
          if (typeof ch.id === "number") termCbIds.set(termId, ch.id);
          const delay = m.createSessionDelayMs ?? 0;
          const replay = (args.opts as { replay?: string }).replay;
          if (replay === "title") {
            // The daemon sends only the title; the mock tabs have none.
          } else if (m.snapshotBytes && m.snapshotBytes > 0) {
            // Simulate a reattach snapshot: a chunk xterm must parse on mount.
            const line = "restored scrollback line of terminal output\r\n";
            const data = line.repeat(Math.ceil(m.snapshotBytes / line.length));
            setTimeout(() => send({ kind: "data", data }), delay);
          } else {
            setTimeout(() => send({ kind: "data", data: "$ " }), delay);
          }
          setTimeout(() => send({ kind: "busy", busy: m.terminalBusy ?? false }), delay);
          if (m.ports?.length) setTimeout(() => send({ kind: "ports", ports: m.ports }), delay);
        }
        if (m.createSessionDelayMs)
          return new Promise((r) => setTimeout(r, m.createSessionDelayMs));
        return null;
      }
      case "close_session":
        dropTermChannel(String(args.id));
        return null;
      case "kill_terminal_window": {
        dropTermChannel(String(args.id));
        const store = w.__MOCK__ as Record<string, unknown>;
        const killed = (store.killed as string[]) || [];
        killed.push(String(args.id));
        store.killed = killed;
        return null;
      }
      case "live_terminals":
        if (args.machine !== undefined && m.machineRebooted) return [];
        return m.freshDaemon ? [] : (args.ids as string[]) || [];
      case "terminal_status":
        return {
          busy: m.terminalBusy ?? false,
          dead: m.terminalDead ?? false,
          code: m.terminalDead ? 0 : null,
        };
      case "session_usage": {
        // Climbing CPU seconds, so successive samples produce a rate the panel
        // can actually render rather than a flat zero.
        const store = w.__MOCK__ as Record<string, unknown>;
        const n = ((store.usageTick as number) ?? 0) + 1;
        store.usageTick = n;
        return Object.fromEntries(
          ((args.ids as string[]) || []).map((id) => [
            id,
            {
              cpuSeconds: n * 0.5,
              rssBytes: 64 * 1024 * 1024,
              // Like the daemon, which knows the ports of tabs no window shows.
              ports: termChannels.has(id) ? [] : (m.ports ?? []),
            },
          ]),
        );
      }
      // thel session's bridge: the last reported sessions, and how often this
      // window asked for adopted terminals.
      case "report_sessions": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.reported = args.sessions;
        return null;
      }
      case "answer_session": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.answers = [...((store.answers as unknown[]) ?? []), args];
        return null;
      }
      case "allow_session_cli": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.sessionCli = args.enabled;
        return null;
      }
      case "watch_sessions": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.watched = ((store.watched as number) ?? 0) + 1;
        return null;
      }
      case "stop_port_process": {
        const store = w.__MOCK__ as Record<string, unknown>;
        m.ports = (m.ports ?? []).filter((p) => p.pid !== args.pid);
        for (const send of termChannels.values()) send({ kind: "ports", ports: m.ports });
        store.stopped = [...((store.stopped as unknown[]) ?? []), args];
        return null;
      }
      case "scroll_terminal": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const list = (store.scrolls as unknown[]) || [];
        list.push({ id: args.id, up: args.up, lines: args.lines });
        store.scrolls = list;
        return null;
      }
      case "default_shell":
        return "/bin/bash";
      case "home_dir":
        return "/home/test";
      case "dir_exists":
        return m.dirExists !== false;
      case "complete_dir":
        return m.completeDir || [];
      case "monospace_font":
        return null;
      // Where a terminal's shell is, per terminal id, as the OS would report it.
      // A test sets these through __MOCK__.terminalCwds.
      case "terminal_cwd":
        return (
          ((w.__MOCK__ as Record<string, unknown>).terminalCwds as Record<
            string,
            string
          >)?.[String(args.id)] ?? null
        );
      // Whether agy's plugins folder links to thel's plugin.
      case "agy_plugin":
        return !!(w.__MOCK__ as Record<string, unknown>).agyPlugin;
      case "set_agy_plugin":
        (w.__MOCK__ as Record<string, unknown>).agyPlugin = args.on;
        return null;
      case "spawn_detached":
        (w.__MOCK__ as Record<string, unknown>).lastDetached = args;
        return null;
      case "read_markdown": {
        const files = (w.__MOCK__ as { markdown?: Record<string, string> }).markdown ?? {};
        const text = files[String(args.path)];
        if (text === undefined) throw `${args.path}: No such file or directory`;
        return text;
      }
      case "open_url": {
        (w.__MOCK__ as Record<string, unknown>).lastOpenedUrl = args.url;
        // The backend refuses some schemes outright; a test opts into that with
        // __MOCK__.openUrlFails, true or the error text, to exercise what the click
        // then reports.
        const fails = (w.__MOCK__ as Record<string, unknown>).openUrlFails;
        if (fails) throw typeof fails === "string" ? fails : "refusing to open non-http url";
        return null;
      }
      case "git_info": {
        const g = m.git;
        const cwd = String(args.cwd || "");
        // A linked worktree ("<root>.<branch>") is still inside the repo, same
        // as worktree_info below treats it.
        if (
          g &&
          (cwd === g.root || cwd.startsWith(g.root + "/") || cwd.startsWith(g.root + "."))
        ) {
          // The main checkout follows worktree_info below.
          const main = m.worktreeInfo !== undefined ? m.worktreeInfo?.main : g.root;
          return { repo_root: g.root, branch: g.branch || "main", dirty: !!g.dirty, main };
        }
        return null;
      }
      case "list_worktrees":
        return (m.git?.worktrees || [])
          .filter(
            (wt) =>
              !(((w.__MOCK__ as Record<string, unknown>).removed as { path: string }[]) || []).some(
                (r) => r.path === wt.path,
              ),
          )
          .map((wt) => ({
          head: "0000000",
          is_main: false,
          detached: false,
          ...wt,
        }));
      case "branches": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const pulled = store.fetched ? m.git?.fetchedRemotes || [] : [];
        const remotes = [...(m.git?.remotes || []), ...pulled];
        return {
          branches: m.git?.branches || [],
          remotes,
          default_branch: m.git?.branches?.[0] ?? null,
          has_remote: remotes.length > 0 || !!m.git?.fetchedRemotes?.length,
        };
      }
      case "branch_states": {
        const all = m.git?.states ?? {};
        const states = Object.fromEntries(
          ((args.branches as string[]) ?? []).filter((b) => b in all).map((b) => [b, all[b]]),
        );
        return { target: "origin/main", states };
      }
      case "github_url":
        return m.git?.github ?? null;
      case "update_base": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.updated = [...((store.updated as unknown[]) || []), args];
        const note = m.git?.updateNote ?? null;
        return { base: note ? "f00dfeed" : args.branch, note };
      }
      case "fetch_remote": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.fetched = ((store.fetched as number) || 0) + 1;
        return null;
      }
      case "fetch_pull": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.pulled = args;
        if (store.fetchPullFails) throw new Error(String(store.fetchPullFails));
        return "abc1234";
      }
      case "create_folder": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.folders = [...((store.folders as unknown[]) || []), args];
        return null;
      }
      case "create_worktree": {
        const created = (w.__MOCK__ as Record<string, unknown>).created as
          | unknown[]
          | undefined;
        const list = created || [];
        list.push(args);
        (w.__MOCK__ as Record<string, unknown>).created = list;
        return String(args.path);
      }
      // Session notes, in localStorage so they survive a reload like the files
      // they stand in for.
      case "read_note":
        return localStorage.getItem("__note__" + args.sessionId) ?? "";
      case "write_note":
        if (args.text)
          localStorage.setItem("__note__" + args.sessionId, String(args.text));
        else localStorage.removeItem("__note__" + args.sessionId);
        return null;
      // The profile list pushed to the native macOS menu bar, one entry per push.
      case "update_app_menu": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.appMenu = [...((store.appMenu as unknown[]) ?? []), args];
        return null;
      }
      case "check_daemon":
        return { state: "none", exe: null, error: null, usable: false, build: "1.2.3", ...m.daemonHealth };
      case "hand_off_daemon":
        if (m.handOffError) throw m.handOffError;
        (w.__MOCK__ as Record<string, unknown>).handedOffTo = args.exe;
        return null;
      case "web_start": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const until = store.certUntil as number | undefined;
        store.phoneStarts = ((store.phoneStarts as number) || 0) + 1;
        const phone = m.phone ?? { url: "http://box.tail.ts.net:7339/" };
        if ("error" in phone) {
          store.phoneStatus = { ...NO_PHONE, error: phone.error };
          throw phone.error;
        }
        store.phoneStatus = {
          ...NO_PHONE,
          devices: (store.phoneDevices as unknown[] | undefined) ?? [],
          url: phone.url && until ? phone.url.replace("http:", "https:") : phone.url,
          https_until: until ?? null,
          local_url: "http://127.0.0.1:7339/",
        };
        return store.phoneStatus;
      }
      case "web_get_cert": {
        if (m.certError) throw m.certError;
        const wait = () => new Promise((r) => setTimeout(r, m.certDelayMs ?? 0));
        return wait().then(() => {
          (args.onAuthorized as { onmessage?: (m: unknown) => void } | undefined)?.onmessage?.(null);
          return wait();
        }).then(() => {
          // 2027-03-02, as a certificate's expiry.
          (w.__MOCK__ as Record<string, unknown>).certUntil = 1803982272;
          return null;
        });
      }
      case "web_stop":
        (w.__MOCK__ as Record<string, unknown>).phoneStatus = NO_PHONE;
        return null;
      case "web_status":
        // A copy, as the real command gives: tests change the stored one in place.
        return { ...(((w.__MOCK__ as Record<string, unknown>).phoneStatus as object) ?? NO_PHONE) };
      // Linking: a test stands in for the device by setting
      // phoneStatus.link_request.
      case "web_link_here":
        return "http://127.0.0.1:7339/#link=48291736&here";
      case "web_link_start":
        (w.__MOCK__ as Record<string, unknown>).linkPasskey = args.passkey;
        return "48291736";
      case "web_link_confirm": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const st = store.phoneStatus as { link_request: { name: string; code: string } | null; devices: unknown[] };
        if (!st.link_request) throw "No device is asking to link.";
        if (args.code !== st.link_request.code) throw "Another device asked to link in the meantime. Check its code.";
        st.devices = [...st.devices, { id: `d${st.devices.length + 1}`, name: st.link_request.name, linked: 1764700000, connected: false }];
        store.phoneDevices = st.devices;
        st.link_request = null;
        return null;
      }
      case "web_link_cancel":
        (w.__MOCK__ as { phoneStatus: { link_request: unknown } }).phoneStatus.link_request = null;
        return null;
      case "web_unlink": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const st = store.phoneStatus as { devices: { id: string }[] };
        st.devices = st.devices.filter((d) => d.id !== args.id);
        store.phoneDevices = st.devices;
        return null;
      }
      case "report_window":
        (w.__MOCK__ as Record<string, unknown>).windowReport = args.report;
        return null;
      case "restart_daemon":
        (w.__MOCK__ as Record<string, unknown>).restartedDaemon = true;
        return null;
      case "worktree_info": {
        if (m.worktreeInfo !== undefined) return m.worktreeInfo;
        // Derive from the git config: the root is the main checkout, and a
        // sibling "<root>.<branch>" folder is one of its linked worktrees.
        const g = m.git;
        const cwd = String(args.cwd || "");
        if (g && (cwd === g.root || cwd.startsWith(g.root + "/") || cwd.startsWith(g.root + ".")))
          return { is_linked: cwd !== g.root, path: cwd, main: g.root };
        return null;
      }
      case "delete_merged_branch": {
        const store = w.__MOCK__ as Record<string, unknown>;
        store.deletedBranches = [...((store.deletedBranches as unknown[]) || []), args.branch];
        return null;
      }
      case "remove_worktree": {
        const store = w.__MOCK__ as Record<string, unknown>;
        const list = (store.removed as unknown[]) || [];
        list.push(args);
        store.removed = list;
        return null;
      }
      default:
        return null;
    }
  }

  function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
    const a = args || {};
    try {
      if (cmd.startsWith("plugin:store|"))
        return Promise.resolve(storeInvoke(cmd.slice(13), a));
      if (cmd.startsWith("plugin:dialog|"))
        return Promise.resolve(
          (w.__MOCK__ as MockConfig).pickedFolder ?? null,
        );
      if (cmd.startsWith("plugin:clipboard-manager|") || cmd === "copy_text") {
        if (cmd.endsWith("read_text"))
          return Promise.resolve((w.__MOCK__ as Record<string, unknown>).clipboard || "");
        // __MOCK__.clipboardFails makes every write fail, as when a Wayland
        // compositor refuses one.
        if ((w.__MOCK__ as Record<string, unknown>).clipboardFails)
          return Promise.reject("clipboard unavailable");
        (w.__MOCK__ as Record<string, unknown>).clipboard = a.text ?? "";
        return Promise.resolve(null);
      }
      // Capture the close-requested handler so a test can fire the OS close flow.
      if (cmd === "plugin:event|listen" && a.event === "tauri://close-requested")
        closeReqHandlerId = a.handler as number;
      // Real Tauri returns the listener's id; the api hands it back to
      // unregisterListener on unlisten(). Returning null here would make every
      // unlisten a no-op, leaking each handler (and whatever its closure holds,
      // e.g. an xterm) in `callbacks`.
      if (cmd === "plugin:event|listen") {
        const ids = eventHandlers.get(a.event as string) ?? [];
        eventHandlers.set(a.event as string, [...ids, a.handler as number]);
        return Promise.resolve(a.handler);
      }
      // Record events sent to a window, e.g. a session moved to a profile.
      if (cmd === "plugin:event|emit_to") {
        const store = w.__MOCK__ as Record<string, unknown>;
        const target = a.target as { label: string };
        store.emitted = [
          ...((store.emitted as unknown[]) ?? []),
          { target: target.label, event: a.event, payload: a.payload },
        ];
        return Promise.resolve(null);
      }
      // Record the window destroy the API issues after the close handler runs.
      if (cmd === "plugin:window|destroy")
        (w.__MOCK__ as Record<string, unknown>).destroyed = true;
      // Record the OS window title, which is where the profile name shows when
      // the app isn't drawing its own title bar.
      if (cmd === "plugin:window|set_title")
        (w.__MOCK__ as Record<string, unknown>).windowTitle = a.value ?? a.title;
      // Record whether the OS window decorations are on (the native window).
      if (cmd === "plugin:window|set_decorations")
        (w.__MOCK__ as Record<string, unknown>).decorations = a.value;
      // Record a programmatic window close (the skew dialog's way out).
      if (cmd === "plugin:window|close")
        (w.__MOCK__ as Record<string, unknown>).closed = true;
      // Only this page exists; a profile window the app opens is recorded by
      // label rather than actually created (see __createdWindows). Lookups still
      // report it, as real Tauri does, so opening it twice is caught here too.
      if (cmd === "plugin:window|get_all_windows")
        return Promise.resolve([cfg.label || "main", ...(cfg.windows ?? []), ...created]);
      if (cmd === "plugin:webview|create_webview_window") {
        const opts = a.options as { label: string };
        created.push(opts.label);
        return Promise.resolve(null);
      }
      // Window/webview/event/app plugin calls: harmless no-ops.
      if (cmd.startsWith("plugin:")) return Promise.resolve(null);
      return Promise.resolve(appInvoke(cmd, a));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  w.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: cfg.label || "main" },
      currentWebview: { label: cfg.label || "main" },
    },
    invoke,
    transformCallback(cb: (m: unknown) => void) {
      const id = nextCbId++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc(p: string) {
      return p;
    },
    // Whether the app has registered its close-requested handler (so a test can
    // wait for it before firing exactly once, as the X button does).
    __closeRequestedReady: () => closeReqHandlerId !== null,
    // Labels of the profile windows the app opened, in order.
    __createdWindows: () => [...created],
    // Deliver an app event to this window's listeners, as the Rust side's emit
    // or another window's emitTo does. Returns how many listeners got it.
    __emitEvent: (event: string, payload: unknown) => {
      const ids = (eventHandlers.get(event) ?? []).filter((id) => callbacks.has(id));
      for (const id of ids) callbacks.get(id)?.({ event, id, payload });
      return ids.length;
    },
    // Push output into the index-th started terminal (creation order), e.g. a
    // bell ("\x07") to exercise the attention indicator.
    __emitTerminal: (index: number, data: string) =>
      [...termChannels.values()][index]?.({ kind: "data", data }),
    __emitTerminalById: (id: string, data: string) => {
      const send = termChannels.get(id);
      send?.({ kind: "data", data });
      return !!send;
    },
    // The daemon's pushed foreground-busy state for one terminal.
    __busyTerminalById: (id: string, busy: boolean) => {
      const send = termChannels.get(id);
      send?.({ kind: "busy", busy });
      return !!send;
    },
    // A notification an agent's hook sent through the daemon, for a turn
    // event ("finished", "asking").
    __agentNotifyById: (id: string, event: string, message: string) => {
      const send = termChannels.get(id);
      send?.({ kind: "notify", message, event });
      return !!send;
    },
    // Whether a terminal has this window's size, as the daemon tells it.
    __fitTerminalById: (id: string, fits: boolean) => {
      const send = termChannels.get(id);
      send?.({ kind: "fit", fits });
      return !!send;
    },
    // The daemon's pushed idle state for one terminal.
    __idleTerminalById: (id: string, idle: boolean) => {
      const send = termChannels.get(id);
      send?.({ kind: "idle", idle });
      return !!send;
    },
    // Report the index-th terminal's process exit (the Direct path's exit
    // signal). code 0 = clean exit.
    __exitTerminal: (index: number, code: number | null) =>
      [...termChannels.values()][index]?.({ kind: "exit", code }),
    __exitTerminalById: (id: string, code: number | null) =>
      termChannels.get(id)?.({ kind: "exit", code }),
    __hasTerminalChannel: (id: string) => termChannels.has(id),
    // The link to `machine` breaks, as when its ssh dies: each of its
    // terminals hears so and loses its channel. Returns how many did.
    __loseMachine: (machine: string) => {
      const ids = [...termMachines].filter(([id, m]) => m === machine && termChannels.has(id)).map(([id]) => id);
      for (const id of ids) {
        termChannels.get(id)?.({ kind: "lost" });
        termChannels.delete(id);
      }
      return ids.length;
    },
    // Drive the OS "close window" flow: run the registered close-requested
    // handler exactly as the @tauri-apps API does. Returns false if no handler
    // is registered yet. The window is "closed" when it then invokes destroy().
    __fireCloseRequested: async () => {
      if (closeReqHandlerId === null) return false;
      const cb = callbacks.get(closeReqHandlerId);
      if (!cb) return false;
      // The handler is async at runtime (the API awaits it before destroying).
      await (cb({ event: "tauri://close-requested", id: closeReqHandlerId }) as
        | Promise<void>
        | undefined);
      return true;
    },
  };
  // Tauri's event unlisten() (e.g. App's onCloseRequested cleanup, which
  // StrictMode runs on remount) calls into this global. Without it, every test
  // throws "unregisterListener of undefined" on teardown.
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event: string, id: number) => callbacks.delete(id),
  };
  w.isTauri = true;
}

export async function installTauriMock(page: Page, config: MockConfig = {}) {
  // Pin the reported platform so the app picks its Ctrl-based (non-mac)
  // keybindings regardless of the host OS the suite runs on. Without this,
  // running on macOS flips the app to Cmd bindings (navigator.platform is
  // "MacIntel") while every spec presses Control, so shortcut-driven assertions
  // time out. Registered before the mock so it runs before any app module reads
  // navigator.platform. Set THEL_TEST_PLATFORM to exercise the mac bindings.
  const platform = config.platform || process.env.THEL_TEST_PLATFORM || "Linux x86_64";
  await page.addInitScript((p) => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      get: () => p,
    });
  }, platform);
  // The initial screen would cover every test; firstRun shows it.
  if (!config.firstRun) {
    await page.addInitScript(() => localStorage.setItem("thel.initialScreenSeen", "1"));
  }
  await page.addInitScript(install, config);
}
