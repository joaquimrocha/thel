import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis, KeyRound, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { ActionTooltip } from "./ActionTooltip";
import { usePrefs } from "@/store/prefs";
import { machineKeySetup, tailnetMachines, testMachine, type TailnetMachine } from "@/lib/pty";
import { runLocally } from "@/lib/launch";
import { useUI } from "@/store/ui";
import { sshHint } from "@/lib/sshHints";
import { cn, inputClass } from "@/lib/utils";

// What ssh takes as a destination; a leading "-" would read as an option.
const TARGET = /^[^\s-]\S*$/;

/** Settings > Machines: the other computers whose sessions open here, by SSH
 * target, each with a button that tries to reach thel there. */
export function MachinesSettings() {
  const machines = usePrefs((s) => s.machines);
  const setMachines = usePrefs((s) => s.setMachines);
  const [target, setTarget] = useState("");
  // The last test's outcome per machine; ok is undefined while it runs.
  const [tests, setTests] = useState<Record<string, { ok?: boolean; text: string }>>({});
  const [tailnet, setTailnet] = useState<{ list?: TailnetMachine[]; error?: string }>({});
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    tailnetMachines().then(
      (list) => setTailnet({ list: list.filter((m) => TARGET.test(m.host)) }),
      (e) => setTailnet({ error: String(e) }),
    );
  }, []);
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
      (version) => settle({ ok: true, text: `Connected to thel ${version}` }),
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
          const hint = tests[m]?.ok === false ? sshHint(tests[m].text) : null;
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
                    <DropdownMenuItem onSelect={() => void setUpKey(m)}>
                      <span className="flex items-center gap-2">
                        <KeyRound className="size-4" /> Set up key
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
                  {hint.includes("Set up key") && (
                    <ActionTooltip label="Make a key for thel alone, and put it on this machine from a terminal tab">
                      <Button variant="outline" size="sm" onClick={() => void setUpKey(m)}>
                        Set up key
                      </Button>
                    </ActionTooltip>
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
    </div>
  );
}
