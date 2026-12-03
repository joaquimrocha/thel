/** What Ctrl plus `key` sends, or `key` itself when Ctrl does nothing to it. */
export function withCtrl(key: string): string {
  if (key.length !== 1) return key;
  const code = key.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  if (key === " ") return "\x00";
  if (key === "?") return "\x7f";
  return key;
}

/** What an arrow key sends, in the mode the program asked for. */
export function arrow(dir: "up" | "down" | "right" | "left", appCursor: boolean): string {
  const c = { up: "A", down: "B", right: "C", left: "D" }[dir];
  return (appCursor ? "\x1bO" : "\x1b[") + c;
}

/**
 * Allows `max` reconnects in any `windowMs`, as `thel attach` does, so a
 * terminal that prints faster than the phone reads ends with a message
 * instead of a reconnect loop.
 */
export function reconnectBudget(max = 3, windowMs = 60_000) {
  const times: number[] = [];
  return (now = Date.now()): boolean => {
    while (times.length && now - times[0] > windowMs) times.shift();
    if (times.length >= max) return false;
    times.push(now);
    return true;
  };
}
