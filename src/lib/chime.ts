import attentionUrl from "@/assets/chime-attention.mp3";
import chimeUrl from "@/assets/chime.mp3";

/** The chimes: "attention" for a terminal that needs the user, "done" for the
 * rest. */
export type Chime = "done" | "attention";

const URLS: Record<Chime, string> = { done: chimeUrl, attention: attentionUrl };

// A burst of notifications, as when many terminals finish at once, chimes
// once. Counted per chime, so one that needs the user is heard among them.
const GAP_MS = 2000;
const last: Partial<Record<Chime, number>> = {};

let ctx: AudioContext | undefined;
const sounds: Partial<Record<Chime, Promise<AudioBuffer>>> = {};
// Chimes still sounding; the context is suspended when none is, so it holds
// no audio output between them.
let playing = 0;

/** Plays `chime` at `volume` percent, unless the same one started in the last
 * two seconds. A `preview`, which the user asked for, always plays.
 *
 * It goes through Web Audio: WebKitGTK's media elements can't load from the
 * tauri:// scheme thel's window is served from. */
export async function playChime(chime: Chime, volume: number, preview = false) {
  const now = Date.now();
  if (typeof AudioContext === "undefined") return;
  if (!preview && now - (last[chime] ?? 0) < GAP_MS) return;
  last[chime] = now;
  const c = (ctx ??= new AudioContext());
  try {
    const sound = (sounds[chime] ??= fetch(URLS[chime])
      .then((r) => r.arrayBuffer())
      .then((b) => c.decodeAudioData(b)));
    const buffer = await sound;
    await c.resume();
    const gain = c.createGain();
    gain.gain.value = volume / 100;
    gain.connect(c.destination);
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.connect(gain);
    playing++;
    src.onended = () => {
      if (--playing === 0) void c.suspend();
    };
    src.start();
  } catch (e) {
    // No audio output or a file it can't decode: the notification still
    // shows. The next chime tries the file again.
    console.warn("chime:", e);
    delete sounds[chime];
  }
}
