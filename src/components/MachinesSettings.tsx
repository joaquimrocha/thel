import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePrefs } from "@/store/prefs";
import { testMachine } from "@/lib/pty";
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
        without a prompt (in the agent, or with no passphrase). The other
        computer needs the same version of thel.
      </p>
      <ul className="space-y-2">
        {machines.map((m) => (
          <li key={m} data-testid="machine-row" className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{m}</span>
              <Button variant="outline" size="sm" onClick={() => test(m)}>
                Test connection
              </Button>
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
          className={cn(inputClass, "flex-1 font-mono")}
        />
        <Button variant="outline" size="sm" onClick={add} disabled={!typed || !!problem}>
          Add machine
        </Button>
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}
