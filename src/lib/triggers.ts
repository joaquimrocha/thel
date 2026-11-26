// Output triggers: regular expressions the user sets, matched against what
// terminals print. A match raises a notification.

import { ESC_SEQ } from "@/lib/ansi";

export interface OutputTrigger {
  id: string;
  // Leads the notification. Empty means the pattern itself.
  name: string;
  // JavaScript regular expression source, matched within one line.
  pattern: string;
  ignoreCase?: boolean;
}

// A trigger stays silent in a terminal this long after firing there, so a
// program repainting a matching line raises one notification, not dozens.
export const TRIGGER_COOLDOWN_MS = 5000;
// How much of an unfinished line is kept to match across output chunks, and
// how much of the matched line the notification quotes.
const LINE_MAX = 2000;
const QUOTE_MAX = 200;

/** The triggers stored as `json`. Anything malformed is dropped. */
export function parseTriggers(json: string | null): OutputTrigger[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (t): t is OutputTrigger =>
          !!t && typeof t.id === "string" && typeof t.pattern === "string",
      )
      .map((t) => ({
        id: t.id,
        name: typeof t.name === "string" ? t.name : "",
        pattern: t.pattern,
        ignoreCase: t.ignoreCase === true,
      }));
  } catch {
    return [];
  }
}

/** The trigger's regular expression, or null when its pattern is empty or
 * not a valid one. */
export function triggerRegExp(t: OutputTrigger): RegExp | null {
  if (!t.pattern) return null;
  try {
    return new RegExp(t.pattern, t.ignoreCase ? "i" : "");
  } catch {
    return null;
  }
}

let compiledFor: OutputTrigger[] | undefined;
let compiled: { trigger: OutputTrigger; re: RegExp }[] = [];

// Compiled once per trigger list: the scanner runs on every output chunk.
function compile(triggers: OutputTrigger[]) {
  if (triggers !== compiledFor) {
    compiledFor = triggers;
    compiled = triggers.flatMap((trigger) => {
      const re = triggerRegExp(trigger);
      return re ? [{ trigger, re }] : [];
    });
  }
  return compiled;
}

/**
 * A scanner for one terminal's output. Feed it each raw chunk; it returns a
 * notification text for every trigger that matched a line in it. An
 * unfinished last line is matched too, since a prompt waiting for an answer
 * ends without a line break.
 */
export function createTriggerScanner(
  triggers: () => OutputTrigger[],
  now: () => number = Date.now,
): (data: string) => string[] {
  let partial = "";
  // Triggers that fired on the unfinished line, so they stay quiet when the
  // rest of that line arrives.
  let firedOnPartial = new Set<string>();
  const lastFired = new Map<string, number>();

  return (data) => {
    const active = compile(triggers());
    if (!active.length) {
      partial = "";
      return [];
    }
    // ponytail: an escape sequence cut in two by a chunk boundary leaves its
    // halves in the text; carry the raw tail over if that ever mismatches.
    const lines = (partial + data.replace(ESC_SEQ, "")).split(/\r\n|\n|\r/);
    const out: string[] = [];
    const last = lines.length - 1;
    // A line break in this chunk means the unfinished line is a new one.
    const firedOnLast = last > 0 ? new Set<string>() : firedOnPartial;
    lines.forEach((line, i) => {
      if (!line) return;
      for (const { trigger, re } of active) {
        if (i === 0 && firedOnPartial.has(trigger.id)) continue;
        if (now() - (lastFired.get(trigger.id) ?? -Infinity) < TRIGGER_COOLDOWN_MS) continue;
        if (!re.test(line)) continue;
        lastFired.set(trigger.id, now());
        if (i === last) firedOnLast.add(trigger.id);
        out.push(`${trigger.name || trigger.pattern}: ${line.trim().slice(0, QUOTE_MAX)}`);
      }
    });
    firedOnPartial = firedOnLast;
    partial = lines[lines.length - 1].slice(-LINE_MAX);
    return out;
  };
}
