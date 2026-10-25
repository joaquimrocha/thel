import { test } from "vitest";
import {
  hasVisibleOutput,
  oscNotifications,
  oscProgress,
  scanClipboardWrites,
  terminalTitleFromOutput,
} from "@/lib/ansi";

// Every output chunk of every terminal goes through these scans. 64 KB is the
// largest chunk the daemon sends.
const fill = (s: string) => s.repeat(Math.ceil(65536 / s.length)).slice(0, 65536);
const inputs = {
  "colored build log": fill(
    "\x1b[32m   Compiling\x1b[0m serde v1.0.200 (/home/u/.cargo/registry/src/serde)\r\n",
  ),
  "agent spinner": fill(
    "\x1b[2K\x1b[1G\x1b[?25l\x1b[38;5;174m✻\x1b[39m Thinking… \x1b[2m(3s)\x1b[22m",
  ),
};

for (const [name, data] of Object.entries(inputs)) {
  test(`64 KB of ${name}`, async ({ bench }) => {
    await bench.compare(
      bench("terminalTitleFromOutput", () => void terminalTitleFromOutput(data)),
      bench("oscNotifications", () => void oscNotifications(data)),
      bench("oscProgress", () => void oscProgress(data)),
      bench("scanClipboardWrites", () => void scanClipboardWrites("", data)),
      bench("hasVisibleOutput", () => void hasVisibleOutput(data)),
    );
  });
}
