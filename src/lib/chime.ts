import chimeUrl from "@/assets/chime.mp3";

// A burst of notifications, as when many terminals finish at once, chimes
// once.
const GAP_MS = 1000;
let last = 0;

let ctx: AudioContext | undefined;
let sound: Promise<AudioBuffer> | undefined;
// Chimes still sounding; the context is suspended when none is, so it holds
// no audio output between them.
let playing = 0;

/** Plays the notification chime at `volume` percent, unless one played in
 * the last second.
 *
 * It goes through Web Audio: WebKitGTK's media elements can't load from the
 * tauri:// scheme thel's window is served from. */
export async function playChime(volume: number) {
  const now = Date.now();
  if (typeof AudioContext === "undefined" || now - last < GAP_MS) return;
  last = now;
  const c = (ctx ??= new AudioContext());
  try {
    sound ??= fetch(chimeUrl)
      .then((r) => r.arrayBuffer())
      .then((b) => c.decodeAudioData(b));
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
    sound = undefined;
  }
}
