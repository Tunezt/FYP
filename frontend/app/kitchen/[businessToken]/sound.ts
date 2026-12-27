/** Lightweight Web Audio cues for incoming orders and cancellations.
 * Zero external audio assets; fails silently in restricted or headless browsers. */

let audioCtx: AudioContext | null = null;

function getContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  try {
    if (!audioCtx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume();
    }
    return audioCtx;
  } catch {
    return null;
  }
}

export function unlockAudio() {
  void getContext();
}

/** The browser holds sound back until the screen is touched once: after a
 *  reload, or when a tablet has put a long quiet page to rest. */
export function soundBlocked(): boolean {
  const ctx = getContext();
  return ctx !== null && ctx.state !== "running";
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  type: OscillatorType,
  peak: number
) {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peak, now + 0.014);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

/** Bright rising two-note bell for a newly arrived order. */
export function playNewOrderChime() {
  const ctx = getContext();
  if (!ctx) return;
  try {
    playTone(ctx, 880, 0, 0.22, "sine", 0.16);
    playTone(ctx, 1318.5, 0.11, 0.28, "sine", 0.14);
  } catch {
    /* ignore blocked playback */
  }
}

/** Distinct descending three-note tone for a voided/refunded stop-making alert. */
export function playCancelChime() {
  const ctx = getContext();
  if (!ctx) return;
  try {
    playTone(ctx, 587.3, 0, 0.16, "triangle", 0.18);
    playTone(ctx, 440, 0.14, 0.16, "triangle", 0.18);
    playTone(ctx, 349.2, 0.28, 0.26, "triangle", 0.18);
  } catch {
    /* ignore blocked playback */
  }
}
