import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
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
        Open sessions that run on another computer. thel connects with your
        own <code className="font-mono">ssh</code> and{" "}
        <code className="font-mono">~/.ssh/config</code>, so the key must work
        without a prompt. If yours needs a passphrase or a touch, Set up key
        makes one for thel that can only start thel there. The other computer
        needs the same version of thel.
      </p>
      <ul className="space-y-2">
        {machines.map((m) => (
          <li key={m} data-testid="machine-row" className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{m}</span>
              <Button variant="outline" size="sm" onClick={() => test(m)}>
                Test connection
              </Button>
              <ActionTooltip label="Make a key for thel alone, and put it on this machine from a terminal tab">
                <Button variant="ghost" size="sm" onClick={() => void setUpKey(m)}>
                  Set up key
                </Button>
              </ActionTooltip>
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={`Remove ${m}`}
                onClick={() => setMachines(machines.filter((x) => x !== m))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
            {tests[m] && (
              <p
                role="status"
                className={cn(
                  "whitespace-pre-wrap text-xs",
                  tests[m].ok === false ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {tests[m].text}
              </p>
            )}
            {tests[m]?.ok === false && sshHint(tests[m].text) && (
              <p data-testid="machine-hint" className="text-xs">
                {sshHint(tests[m].text)}
              </p>
            )}
          </li>
        ))}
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
          className={cn(inputClass, "flex-1 font-mono")}
        />
        <Button variant="outline" size="sm" onClick={add} disabled={!typed || !!problem}>
          Add machine
        </Button>
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
      {offered.length > 0 && (
        <section aria-label="On your tailnet" className="space-y-1 pt-2">
          <h3 className="text-xs font-medium text-muted-foreground">On your tailnet</h3>
          {offered.map((m) => (
            <div key={m.host} data-testid="tailnet-machine" className="flex items-center gap-2 text-sm">
              <span
                className={cn("size-2 shrink-0 rounded-full", m.online ? "bg-emerald-500" : "bg-muted-foreground/40")}
                title={m.online ? "Online" : "Offline"}
              />
              <span className="min-w-0 flex-1 truncate">
                {m.name} <span className="text-xs text-muted-foreground">{m.os === "macOS" ? "Mac" : "Linux"} · {m.host}</span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Use ${m.name}`}
                onClick={() => {
                  // Into the field rather than the list, so a different user
                  // name can go in front of it first.
                  setTarget(m.host);
                  input.current?.focus();
                }}
              >
                Use
              </Button>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            ssh logs in with your user name here; put another in front, as in user@host, if it differs there.
          </p>
        </section>
      )}
      {tailnet.error && !/not installed/.test(tailnet.error) && (
        <p className="text-xs text-muted-foreground">Can't list your tailnet's computers: {tailnet.error}</p>
      )}
    </div>
  );
}
