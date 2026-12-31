import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis, KeyRound, Plus, Trash2 } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePrefs } from "@/store/prefs";
import { useBuildFeatures } from "@/store/buildFeatures";
import {
  homeDir,
  machineKeySetup,
  machineSsh,
  setMachineSsh,
  sshKeys,
  tailnetMachines,
  testMachine,
  type KeyChoice,
  type SshKey,
  type TailnetMachine,
} from "@/lib/pty";
import { runLocally } from "@/lib/launch";
import { useUI } from "@/store/ui";
import { sshHint } from "@/lib/sshHints";
import { envToRows, rowsToEnv, type EnvRow } from "@/lib/machineEnv";
import { cn, inputClass } from "@/lib/utils";

// What ssh takes as a destination; a leading "-" would read as an option.
const TARGET = /^[^\s-]\S*$/;

/** Settings > Machines: the other computers whose sessions open here, by SSH
 * target, each with a button that tries to reach thel there. */
export function MachinesSettings() {
  const machines = usePrefs((s) => s.machines);
  const setMachines = usePrefs((s) => s.setMachines);
  const browserAccess = useBuildFeatures((s) => s.browserAccess);
  const sshKeySetup = useBuildFeatures((s) => s.sshKeySetup);
  const [target, setTarget] = useState("");
  // The last test's outcome per machine; ok is undefined while it runs.
  const [tests, setTests] = useState<Record<string, { ok?: boolean; text: string }>>({});
  const [tailnet, setTailnet] = useState<{ list?: TailnetMachine[]; error?: string }>({});
  const input = useRef<HTMLInputElement>(null);
  // The machine whose SSH setup is open.
  const [sshOf, setSshOf] = useState<string | null>(null);

  useEffect(() => {
    // Tailscale discovery lives in web.rs, omitted when browser-access is off.
    if (!browserAccess) return;
    tailnetMachines().then(
      (list) => setTailnet({ list: list.filter((m) => TARGET.test(m.host)) }),
      (e) => setTailnet({ error: String(e) }),
    );
  }, [browserAccess]);
  // A machine added as user@host is the same computer as host.
  const added = (host: string) => machines.some((m) => m === host || m.endsWith(`@${host}`));
  const offered = tailnet.list?.filter((m) => !added(m.host)) ?? [];

  const typed = target.trim();
  const problem = !typed
    ? null
    : !TARGET.test(typed)
      ? "An SSH host has no spaces and does not start with -."
      : machines.includes(typed)
        ? "This machine is already in the list."
        : null;

  const add = () => {
    if (!typed || problem) return;
    setMachines([...machines, typed]);
    setTarget("");
  };

  // The key's install needs the user's own login, a password or a security
  // key's touch, which only a terminal can ask for.
  const setUpKey = (m: string) =>
    machineKeySetup(m).then(
      (s) => {
        useUI.getState().setSettingsOpen(false);
        void runLocally(`Set up ${m}`, s.command);
      },
      (e) => setTests((t) => ({ ...t, [m]: { ok: false, text: String(e) } })),
    );

  const test = (m: string) => {
    const settle = (r: { ok?: boolean; text: string }) => setTests((t) => ({ ...t, [m]: r }));
    settle({ text: "Connecting…" });
    testMachine(m).then(
      ({ there, here }) =>
        settle({
          ok: true,
          text: `Connected to thel ${there}` + (there === here ? "" : `. This computer runs ${here}.`),
        }),
      (e) => settle({ ok: false, text: String(e) }),
    );
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Open sessions that run on another computer with the same version of
        thel. thel logs in with your own <code className="font-mono">ssh</code>,
        which must work without a prompt.
      </p>
      <ul className="space-y-2">
        {machines.map((m) => {
          const hint = tests[m]?.ok === false ? sshHint(tests[m].text, { browserAccess, sshKeySetup }) : null;
          return (
            <li key={m} data-testid="machine-row" className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-sm" title={m}>
                  {m}
                </span>
                <Button variant="outline" size="sm" onClick={() => test(m)}>
                  Test connection
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="size-8" aria-label={`More for ${m}`}>
                      <Ellipsis className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setSshOf(m)}>
                      <span className="flex items-center gap-2">
                        <KeyRound className="size-4" /> SSH setup
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setMachines(machines.filter((x) => x !== m))}>
                      <span className="flex items-center gap-2">
                        <Trash2 className="size-4" /> Remove
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {tests[m] && (
                <p
                  role="status"
                  className={cn(
                    "whitespace-pre-wrap break-words text-xs",
                    tests[m].ok === false ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {tests[m].text}
                </p>
              )}
              {hint && (
                <div className="flex items-start gap-2">
                  <p data-testid="machine-hint" className="min-w-0 flex-1 text-xs">
                    {hint}
                  </p>
                  {hint.includes("SSH setup") && (
                    <Button variant="outline" size="sm" onClick={() => setSshOf(m)}>
                      SSH setup
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex items-center gap-2">
        <input
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          spellCheck={false}
          placeholder="mac, or user@host"
          aria-label="SSH host"
          ref={input}
          className={cn(inputClass, "min-w-0 flex-1 font-mono")}
        />
        {offered.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                From tailnet <ChevronDown className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              aria-label="On your tailnet"
              className="max-w-[min(28rem,90vw)]"
              // Back to the field, so a user name can go in front.
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                input.current?.focus();
              }}
            >
              {offered.map((m) => (
                <DropdownMenuItem
                  key={m.host}
                  data-testid="tailnet-machine"
                  aria-label={`Use ${m.name}`}
                  onSelect={() => setTarget(m.host)}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn("size-2 shrink-0 rounded-full", m.online ? "bg-emerald-500" : "bg-muted-foreground/40")}
                      title={m.online ? "Online" : "Offline"}
                    />
                    <span className="truncate">{m.name}</span>
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {m.os === "macOS" ? "Mac" : "Linux"} · {m.host}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button variant="outline" size="sm" onClick={add} disabled={!typed || !!problem}>
          Add machine
        </Button>
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
      {tailnet.error && !/not installed/.test(tailnet.error) && (
        <p className="text-xs text-muted-foreground">Can't list your tailnet's computers: {tailnet.error}</p>
      )}
      {sshOf && (
        <SshDialog
          machine={sshOf}
          onClose={() => setSshOf(null)}
          onSaved={() => {
            setSshOf(null);
            test(sshOf);
          }}
          setUpKey={setUpKey}
        />
      )}
    </div>
  );
}

/** How thel logs in to `machine`: the port, and which key ssh gets. */
function SshDialog({
  machine,
  onClose,
  onSaved,
  setUpKey,
}: {
  machine: string;
  onClose: () => void;
  // Saved: the machine is tested with the new settings.
  onSaved: () => void;
  setUpKey: (m: string) => Promise<void>;
}) {
  const sshKeySetup = useBuildFeatures((s) => s.sshKeySetup);
  const [loaded, setLoaded] = useState(false);
  const [own, setOwn] = useState(false);
  const [kind, setKind] = useState<KeyChoice["kind"]>("ssh");
  const [path, setPath] = useState("");
  const [port, setPort] = useState("");
  const [useSshControlPath, setUseSshControlPath] = useState(false);
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const nextEnvId = useRef(1);
  const envNameRefs = useRef(new Map<number, HTMLInputElement>());
  const addEnvButtonRef = useRef<HTMLButtonElement>(null);
  const [focusEnvTarget, setFocusEnvTarget] = useState<number | "add" | null>(null);
  const [keys, setKeys] = useState<SshKey[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (focusEnvTarget === null) return;
    if (focusEnvTarget === "add") addEnvButtonRef.current?.focus();
    else envNameRefs.current.get(focusEnvTarget)?.focus();
    setFocusEnvTarget(null);
  }, [focusEnvTarget, envRows]);

  useEffect(() => {
    let active = true;
    machineSsh(machine).then(
      (s) => {
        if (!active) return;
        setOwn(s.own);
        setKind(s.key.kind);
        if (s.key.kind === "file") setPath(s.key.path);
        setPort(s.port ? String(s.port) : "");
        setUseSshControlPath(s.useSshControlPath);
        const rows = envToRows(s.env, nextEnvId.current);
        nextEnvId.current += rows.length;
        setEnvRows(rows);
        setLoaded(true);
      },
      (e) => {
        if (active) setError(String(e));
      },
    );
    sshKeys().then((list) => {
      if (active) setKeys(list);
    }, () => {});
    return () => {
      active = false;
    };
  }, [machine]);

  const portNumber = port.trim() ? Number(port.trim()) : null;
  const portBad = portNumber !== null && !(Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536);
  const file = path.trim();
  const { env, error: envError } = rowsToEnv(envRows);
  const settings = (k: KeyChoice["kind"]) => ({
    key: (k === "file" ? { kind: k, path: file } : { kind: k }) as KeyChoice,
    port: portNumber,
    useSshControlPath: k === "ssh" ? useSshControlPath : false,
    env,
  });
  const canSave = loaded && !portBad && !envError && (kind !== "file" || (!!file && !file.endsWith(".pub")));
  const save = () => {
    if (!canSave) return Promise.resolve();
    return setMachineSsh(machine, settings(kind)).then(onSaved, (e) => setError(String(e)));
  };
  const addEnvRow = () => {
    const id = nextEnvId.current++;
    setEnvRows((rows) => [...rows, { id, key: "", value: "" }]);
    setFocusEnvTarget(id);
  };
  const updateEnvRow = (id: number, patch: Partial<Pick<EnvRow, "key" | "value">>) =>
    setEnvRows((rows) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const removeEnvRow = (id: number) => {
    const index = envRows.findIndex((r) => r.id === id);
    const next = envRows.filter((r) => r.id !== id);
    setEnvRows(next);
    const neighbor = next[Math.min(index, next.length - 1)];
    setFocusEnvTarget(neighbor ? neighbor.id : "add");
  };
  const browse = async () => {
    const home = await homeDir();
    const picked = await open({ defaultPath: home ? `${home}/.ssh` : undefined });
    if (typeof picked !== "string") return;
    setKind("file");
    setPath(picked.replace(/\.pub$/, ""));
  };
  const option = (k: KeyChoice["kind"], label: string, about: React.ReactNode) => (
    <label className="flex items-start gap-2">
      <input type="radio" name="ssh-key" className="mt-1" checked={kind === k} onChange={() => setKind(k)} />
      <span className="min-w-0 flex-1">
        <span className="block text-sm">{label}</span>
        <span className="block text-xs text-muted-foreground">{about}</span>
      </span>
    </label>
  );

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-lg">
        <DialogHeader>
          <DialogTitle>SSH setup for {machine}</DialogTitle>
          <DialogDescription>
            thel logs in with no prompt, so a key with a passphrase works only
            from your SSH agent.
          </DialogDescription>
        </DialogHeader>
        <div className="thin-scrollbar -m-1 min-w-0 max-h-[55vh] space-y-4 overflow-y-auto p-1">
        <label className="flex items-center gap-2 text-sm">
          <span className="w-12 shrink-0">Port</span>
          <input
            value={port}
            onChange={(e) => setPort(e.target.value)}
            inputMode="numeric"
            placeholder="From your SSH config, or 22"
            aria-label="Port"
            spellCheck={false}
            className={cn(inputClass, "min-w-0 flex-1 font-mono")}
          />
        </label>
        {portBad && <p className="text-xs text-destructive">A port is a number from 1 to 65535.</p>}
        <fieldset className="min-w-0 space-y-3">
          <legend className="mb-2 text-sm font-medium">Key</legend>
          {option(
            "ssh",
            "Your SSH setup",
            <>
              As <code className="font-mono">ssh {machine}</code> logs in, from your SSH config and agent.
            </>,
          )}
          {kind === "ssh" && (
            <label className="flex items-start gap-2 pl-6">
              <Checkbox
                className="mt-0.5"
                checked={useSshControlPath}
                disabled={!loaded}
                onCheckedChange={(v) => setUseSshControlPath(v === true)}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm">Use your SSH config's shared connection</span>
                <span className="block text-xs text-muted-foreground">
                  Reuse an open <code className="font-mono">ControlMaster</code> from{" "}
                  <code className="font-mono">~/.ssh/config</code> instead of opening thel's own, for
                  hosts whose fresh logins need a security key touch or prompt.
                </span>
              </span>
            </label>
          )}
          {option("file", "A key of yours", "One ssh would not pick on its own.")}
          {kind === "file" && (
            <div className="space-y-1 pl-6">
              <div className="flex gap-2">
                <input
                  autoFocus
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && canSave && void save()}
                  placeholder="~/.ssh/id_ed25519"
                  aria-label="Key file"
                  spellCheck={false}
                  className={cn(inputClass, "min-w-0 flex-1 font-mono")}
                />
                {keys.length > 0 && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm">
                        Your keys <ChevronDown className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" aria-label="Your keys" className="max-w-[min(28rem,90vw)]">
                      {keys.map((k) => (
                        <DropdownMenuItem
                          key={k.path}
                          data-testid="ssh-key"
                          aria-label={`Use ${k.path}`}
                          onSelect={() => setPath(k.path)}
                        >
                          <span className="min-w-0">
                            <span className="block truncate font-mono text-sm">{k.path.replace(/^.*\//, "")}</span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {k.kind.replace(/@openssh\.com$/, "")}
                              {k.comment && ` · ${k.comment}`}
                              {k.touch && " · needs a touch, which thel can't ask for"}
                            </span>
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                <Button variant="outline" size="sm" onClick={() => void browse()}>
                  Browse…
                </Button>
              </div>
              {file.endsWith(".pub") && (
                <p className="text-xs text-destructive">
                  That is the public half, which goes on the other computer. Pick the
                  file without .pub.
                </p>
              )}
              {keys.find((k) => k.path === file)?.touch && (
                <p className="text-xs text-destructive">
                  A security key needs a touch on each login, which thel can't ask for.
                  {sshKeySetup && " Use thel's own key."}
                </p>
              )}
            </div>
          )}
          {sshKeySetup &&
            option(
              "own",
              "thel's own key",
              own
                ? "A key for thel alone, which can only run thel there."
                : "A key for thel alone, for when yours needs a prompt or a touch. Not set up yet.",
            )}
          {sshKeySetup && kind === "own" && (
            <div className="pl-6">
              <Button
                variant="outline"
                size="sm"
                disabled={!loaded || portBad || !!envError}
                onClick={() =>
                  void setMachineSsh(machine, settings("own")).then(() => setUpKey(machine), (e) => setError(String(e)))
                }
              >
                {own ? "Install key again" : "Set up key"}
              </Button>
              <p className="mt-1 text-xs text-muted-foreground">
                Makes the key and puts it on {machine} from a terminal tab, where ssh can ask you to log in.
              </p>
            </div>
          )}
        </fieldset>
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-medium">Environment</legend>
          <p className="text-xs text-muted-foreground">
            Extra variables for the terminals this computer opens on {machine}, taken as written: <code>$HOME</code> or <code>~</code> is not expanded.
          </p>
          {envRows.length > 0 && (
            <div className="space-y-1.5">
              {envRows.map((row) => {
                const name = row.key.trim();
                return (
                  <div key={row.id} data-testid="machine-env-row" className="flex items-center gap-2">
                    <input
                      ref={(el) => {
                        if (el) envNameRefs.current.set(row.id, el);
                        else envNameRefs.current.delete(row.id);
                      }}
                      value={row.key}
                      onChange={(e) => updateEnvRow(row.id, { key: e.target.value })}
                      placeholder="NAME"
                      aria-label="Variable name"
                      spellCheck={false}
                      className={cn(inputClass, "w-36 shrink-0 font-mono")}
                    />
                    <input
                      value={row.value}
                      onChange={(e) => updateEnvRow(row.id, { value: e.target.value })}
                      placeholder="value"
                      aria-label={name ? `Value of ${name}` : "Variable value"}
                      spellCheck={false}
                      className={cn(inputClass, "min-w-0 flex-1 font-mono")}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={name ? `Remove ${name}` : "Remove variable"}
                      onClick={() => removeEnvRow(row.id)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
          {envError && <p className="text-xs text-destructive">{envError}</p>}
          <Button ref={addEnvButtonRef} variant="outline" size="sm" disabled={!loaded} onClick={addEnvRow}>
            <Plus className="size-4" /> Add variable
          </Button>
        </fieldset>
        </div>
        {error && (
          <p role="alert" className="break-words text-xs text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={!canSave}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
