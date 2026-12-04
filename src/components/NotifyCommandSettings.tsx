import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  usePrefs,
  AWAY_MINUTES_MAX,
  AWAY_MINUTES_MIN,
  type NotifyCommandWhen,
} from "@/store/prefs";
import { MIN_INTERVAL_MS, testNotifyCommand } from "@/lib/notifyCommand";
import { cn } from "@/lib/utils";

const WHEN: { value: NotifyCommandWhen; label: string }[] = [
  { value: "away", label: "When I'm away" },
  { value: "always", label: "Always" },
];

type TestState =
  | { state: "idle" }
  | { state: "running" }
  | { state: "ok" }
  | { state: "failed"; error: string };

/** Settings > Notifications: the command thel runs for each notification, when
 * it runs, and a button that tries it. */
export function NotifyCommandSettings() {
  const command = usePrefs((s) => s.notifyCommand);
  const setCommand = usePrefs((s) => s.setNotifyCommand);
  const when = usePrefs((s) => s.notifyCommandWhen);
  const setWhen = usePrefs((s) => s.setNotifyCommandWhen);
  const minutes = usePrefs((s) => s.notifyAwayMinutes);
  const setMinutes = usePrefs((s) => s.setNotifyAwayMinutes);
  // Typed text, committed on blur or Enter, so the field can be emptied
  // while typing a new number.
  const [minutesText, setMinutesText] = useState(String(minutes));
  const commitMinutes = () => {
    if (minutesText.trim() !== "") setMinutes(Number(minutesText));
    setMinutesText(String(usePrefs.getState().notifyAwayMinutes));
  };
  const [test, setTest] = useState<TestState>({ state: "idle" });
  // Bumped by every edit and run, so a result shows only for the command
  // that produced it.
  const testRun = useRef(0);

  const runTest = () => {
    const run = ++testRun.current;
    const settle = (t: TestState) => {
      if (run === testRun.current) setTest(t);
    };
    setTest({ state: "running" });
    testNotifyCommand(command.trim()).then(
      () => settle({ state: "ok" }),
      (e) => settle({ state: "failed", error: String(e) }),
    );
  };

  return (
    <div className="space-y-2">
      <label className="block space-y-1.5">
        <span className="text-sm">Run a command on each notification</span>
        <input
          value={command}
          onChange={(e) => {
            setCommand(e.target.value);
            testRun.current++;
            setTest({ state: "idle" });
          }}
          spellCheck={false}
          placeholder='curl -d "$THEL_BODY" ntfy.sh/your-topic'
          className="w-full rounded-md border border-border bg-background px-3 py-1.5 font-mono text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Runs with <code className="font-mono">/bin/sh</code>, with the
        notification in <code className="font-mono">$THEL_TITLE</code>,{" "}
        <code className="font-mono">$THEL_BODY</code>,{" "}
        <code className="font-mono">$THEL_KIND</code> and{" "}
        <code className="font-mono">$THEL_COUNT</code>. Their text comes from
        what runs in the terminal and can hold agent output and paths, so quote
        them, and mind where you send them. At most once every{" "}
        {MIN_INTERVAL_MS / 1000} seconds.
      </p>
      {command.trim() !== "" && (
        <>
          <div
            role="radiogroup"
            aria-label="When to run the command"
            className="flex items-center gap-1.5"
          >
            {WHEN.map((o) => (
              <button
                key={o.value}
                role="radio"
                aria-checked={when === o.value}
                onClick={() => setWhen(o.value)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs transition-colors",
                  when === o.value
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {o.label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            {when === "away"
              ? "Away when no thel window is focused, or after"
              : "Terminals on screen notify too after"}
            <input
              type="number"
              min={AWAY_MINUTES_MIN}
              max={AWAY_MINUTES_MAX}
              value={minutesText}
              onChange={(e) => setMinutesText(e.target.value)}
              onBlur={commitMinutes}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitMinutes();
              }}
              aria-label="Minutes without input"
              className="w-14 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            minutes without input
          </label>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={test.state === "running"}
              onClick={runTest}
            >
              {test.state === "running" ? "Testing…" : "Test"}
            </Button>
            <p
              role="status"
              className={cn(
                "whitespace-pre-wrap break-all text-xs",
                test.state === "failed"
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {test.state === "ok" && "Ran fine (exit status 0)."}
              {test.state === "failed" && `It ${test.error}`}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
