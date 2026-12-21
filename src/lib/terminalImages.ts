import type { Terminal } from "@xterm/xterm";
import { ImageAddon } from "@xterm/addon-image";

// Megabytes of decoded images one terminal keeps, oldest dropped first. Every
// pane on screen holds its own, so this is well under the addon's 128.
const IMAGE_STORAGE_MB = 32;

/** Shows sixel and iTerm2 inline images in `term`, which must be open. Leaves
 * it without images where WebAssembly, which decodes them, is not available. */
export function showImages(term: Terminal): void {
  try {
    term.loadAddon(new ImageAddon({ storageLimit: IMAGE_STORAGE_MB }));
  } catch (e) {
    console.warn("terminal images are off", e);
  }
}
