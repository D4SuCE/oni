// The iPhone's audio element: the OniPlayer plugin (ios/App/App/PlayerPlugin.swift) behind the part
// of HTMLAudioElement the player uses (src, play, pause, currentTime, duration, paused, ended and
// its events), so the queue, the wave and history work as on the desktop. WebKit's own element
// took the lock screen with -10 s / +10 s, and its Web Audio equalizer lagged behind seeks and
// went silent with the screen locked (checked by the user on 1.5.4).

import { registerPlugin } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { toBase64 } from '../api/bytes.ts';
import { filePrefix } from '../api/profile.ts';
import { nativeId } from './nativeId.ts';
import type { SoundLogEntry } from './soundLog.ts';

/** How the system equalizer's bands are set up (the defaults are how Oni plays). */
export interface EqShape {
  /** One width (octaves) for every peaking band, instead of each its own. */
  bandwidth?: number;
  /** The PC rate the bands' own widths are worked out for (48000). */
  widthRate?: number;
  /** The rate the tones are rendered at (48000). */
  rate?: number;
}

interface PlayerPlugin {
  /** `sealed`: a downloaded track, opened from the library with this key (base64). `fade` (ms): with
   * music playing, it starts at once and the playing track fades out into it (a crossfade). */
  /** `fade`, `hold`, `fadeIn`: ms (a crossing: the old one at its level for `hold`, the new one in over
   * `fadeIn`); `from`: s, where the new one starts (to the words; else past its silence at the start). */
  open(options: { id: string; url?: string; file?: string; sealed?: string; ext: string; keep: string[]; fade?: number; duration?: number; from?: number; hold?: number; fadeIn?: number }): Promise<{ duration: number }>;
  fetch(options: { id: string; url: string; ext: string }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  reset(options: { prefix: string }): Promise<void>;
  seek(options: { time: number }): Promise<void>;
  setEq(options: { enabled: boolean; preamp: number; gains: number[] }): Promise<void>;
  setGain(options: { value: number }): Promise<void>;
  /** Playback speed; `keepPitch`: the voice stays as recorded (otherwise it goes up with the speed). */
  setRate(options: { rate: number; keepPitch: boolean }): Promise<void>;
  state(): Promise<{ time: number; duration: number; playing: boolean; eq: boolean; engine?: boolean; crossing?: boolean; lift?: number; streaming?: boolean; waiting?: boolean; received?: number; expected?: number }>;
  latency(): Promise<{ seconds: number }>;
  /** For the simulator run: downloads held to a slow network's pace (0: off). */
  testThrottle(options: { bytesPerSecond: number }): Promise<void>;
  /** For the simulator run: what iOS would say of other apps' sound (nothing given: iOS is asked); `interrupt`: a call takes the sound (`reason`: iOS's reason, 4 — the headphones gone); `interruptionEnded`: it is over, `mayResume`: iOS allows playing on; `headphonesOut`: the headphones are taken off. */
  testOthers(options: { playing?: boolean; taking?: boolean; interrupt?: boolean; reason?: number; interruptionEnded?: boolean; mayResume?: boolean; headphonesOut?: boolean }): Promise<void>;
  /** For the simulator run: what the system equalizer set up as Oni's does at each frequency (dB). */
  eqResponse(options: { gains: number[]; preamp: number; frequencies: number[] } & EqShape): Promise<{ db: number[] }>;
  /** The simulator run: a picture of Oni's window, kept as Documents/shot-<name>.png (ios.yml copies them). */
  snapshot(options: { name: string }): Promise<void>;
  /** After a pause the engine runs on silent this long, keeping Oni awake for a remote (0: it stops at once). */
  setAwake(options: { seconds: number }): Promise<void>;
  /** Listen to the bass for the beat pulse (src/player/pulse.ts), or stop. */
  pulse(options: { on: boolean }): Promise<void>;
  /** The bass's rise, ~60 a second, sent a few at a time: when each is heard (wall clock, ms). */
  /** The levels (dB) of the four lowest analyser bins, four per moment in `at` (pulse.ts). */
  addListener(event: 'beat', cb: (e: { at: number[]; db: number[] }) => void): Promise<unknown>;
  /** `waiting`: playing, but the track (still arriving) ran short: it goes on when more comes. */
  addListener(event: 'time', cb: (e: { time: number; duration: number; playing: boolean; waiting?: boolean; musicEnd?: number }) => void): Promise<unknown>;
  addListener(event: 'ended', cb: () => void): Promise<unknown>;
  /** What happened to the sound and what iOS said then (soundLog.ts). */
  addListener(event: 'sound', cb: (e: SoundLogEntry) => void): Promise<unknown>;
  /** A track playing while it arrived could not be fetched to its end. */
  addListener(event: 'error', cb: (e: { message: string }) => void): Promise<unknown>;
}

export const OniPlayer = registerPlugin<PlayerPlugin>('OniPlayer');

/** The file name ending AVAudioFile reads a codec by. */
export function audioExt(codec: string, upload = false) {
  // An upload's "aac" is MP4 inside (M4A): opened as bare AAC, it did not start (the user, 25.10.2026).
  if (/mp4/.test(codec) || (upload && codec === 'aac')) return 'm4a';
  if (/flac/.test(codec)) return 'flac';
  if (/aac/.test(codec)) return 'aac';
  return 'mp3';
}

/** After a play or pause from here, the plugin's clock may still report the old state a moment. */
const SETTLE_MS = 600;

export class NativeAudio extends EventTarget {
  preload = 'auto';
  crossOrigin: string | null = null;
  /** iOS's volume is the phone's (volume.ts); levelling goes through OniPlayer.setGain. */
  volume = 1;
  error: { message: string } | null = null;
  defaultPlaybackRate = 1;
  /** What the next `src` is: the track's id, its file ending, the ids whose files to keep, and
   * for a downloaded track (src `oni-sealed:<id>`) the key its file opens with. */
  next: { id: string; ext: string; keep: string[]; key?: string; duration?: number } = { id: '', ext: 'mp3', keep: [] };

  private source = '';
  private time = 0;
  private at = 0;
  private length = NaN;
  private stopped = true;
  private over = false;
  private opening: Promise<void> = Promise.resolve();
  private seq = 0;
  /** A play waiting for open(). A pause or a newer play cancels it, even when
   * the new file is not yet ready and stopped is still true. */
  private playRequest = 0;
  private waitingToPlay = false;
  /** The crossing asked for by `crossfade`, taken by its `open`. */
  private cross = { from: 0, hold: 0, fadeIn: 0 };
  private commandAt = 0;
  /** A crossfade's next track is being opened: the clock and the end the player reports meanwhile
   * are the old track's, not this one's (a slow track would let the old one end, and its end
   * would skip this one). */
  private crossing = false;
  /** Where the track's music ends, the silence after it left out (the native player finds it; NaN: not yet). */
  musicEnd = NaN;
  /** The player waits for more of a track still arriving (fast start): its clock stands. */
  private short = false;

  constructor() {
    super();
    OniPlayer.addListener('time', (e) => {
      if (this.crossing) return;
      this.time = e.time;
      this.at = performance.now();
      if (Boolean(e.waiting) !== this.short) {
        this.short = Boolean(e.waiting);
        this.emit(this.short ? 'waiting' : 'playing');
      }
      this.musicEnd = e.musicEnd ?? NaN;
      if (e.duration && e.duration !== this.length) {
        this.length = e.duration;
        this.emit('durationchange');
      }
      // A call or unplugged headphones paused it natively: the page shows it.
      if (performance.now() - this.commandAt > SETTLE_MS && e.playing === this.stopped) {
        this.stopped = !e.playing;
        this.emit(e.playing ? 'playing' : 'pause');
      }
      this.emit('timeupdate');
    });
    OniPlayer.addListener('error', ({ message }) => {
      this.short = false;
      this.error = { message };
      this.emit('error');
    });
    OniPlayer.addListener('ended', () => {
      if (this.crossing) return;
      this.stopped = true;
      this.over = true;
      this.time = this.length;
      this.emit('pause');
      this.emit('ended');
    });
  }

  get src() {
    return this.source;
  }

  // Speed, on the player itself (it keeps it from track to track); the clock runs as fast.
  private rate = 1;
  private keepPitch = true;
  get playbackRate() {
    return this.rate;
  }
  set playbackRate(value: number) {
    this.time = this.currentTime;
    this.at = performance.now();
    this.rate = value;
    OniPlayer.setRate({ rate: value, keepPitch: this.keepPitch }).catch(() => {});
  }
  get preservesPitch() {
    return this.keepPitch;
  }
  set preservesPitch(value: boolean) {
    this.keepPitch = value;
    OniPlayer.setRate({ rate: this.rate, keepPitch: value }).catch(() => {});
  }

  set src(value: string) {
    this.musicEnd = NaN;
    this.crossing = false;
    this.short = false;
    this.source = value;
    this.waitingToPlay = false;
    this.stopped = true;
    this.over = false;
    this.time = 0;
    this.length = NaN;
    this.error = null;
    const seq = ++this.seq;
    this.emit('emptied');
    this.emit('waiting');
    this.opening = this.open(value, seq);
    this.opening.catch(() => {});
  }

  /**
   * The crossfade (see dualAudio.ts on the desktop): `url` starts while the track playing fades
   * out into it over `ms`. Resolves when it plays; `ended` is called once the old one is silent.
   */
  async crossfade(url: string, ms: number, ended: () => void = () => {}, startAt = 0, how: { inMs?: number; outDelay?: number } = {}) {
    this.musicEnd = NaN;
    this.source = url;
    this.over = false;
    this.time = startAt;
    this.cross = { from: startAt, hold: how.outDelay ?? 0, fadeIn: how.inMs ?? ms };
    this.at = performance.now();
    this.length = NaN;
    this.error = null;
    const seq = ++this.seq;
    this.crossing = true;
    this.emit('emptied');
    this.opening = this.open(url, seq, ms);
    try {
      await this.opening;
    } finally {
      if (seq === this.seq) this.crossing = false;
    }
    if (seq !== this.seq) return;
    setTimeout(ended, ms);
    // Already playing when it crossed; if the old track ended meanwhile, this starts it. A pause
    // meanwhile is kept.
    if (!this.stopped) await this.play();
  }

  private async open(value: string, seq: number, fade = 0) {
    const { ext, key, duration } = this.next;
    const id = nativeId(this.next.id);
    const keep = this.next.keep.map(nativeId);
    // A crossing's own shape (to the words); a plain open has none.
    const shape = fade > 0 ? this.cross : { from: 0, hold: 0, fadeIn: fade };
    this.cross = { from: 0, hold: 0, fadeIn: 0 };
    const crossing = fade > 0 ? { ...(shape.from > 0 && { from: shape.from }), hold: shape.hold, fadeIn: shape.fadeIn } : {};
    try {
      let opened: { duration: number };
      if (value.startsWith('oni-sealed:') && key) opened = await OniPlayer.open({ id, sealed: key, ext, keep, fade, ...crossing });
      else if (value.startsWith('blob:')) {
        // A downloaded track, decrypted by the page: written where the player reads it.
        const bytes = new Uint8Array(await (await fetch(value)).arrayBuffer());
        const file = `${id}.${ext}`;
        await Filesystem.writeFile({ path: `oni-play/${file}`, directory: Directory.Cache, data: toBase64(bytes), recursive: true });
        if (seq !== this.seq) return;
        opened = await OniPlayer.open({ id, file, ext, keep, fade, ...crossing });
      } else opened = await OniPlayer.open({ id, url: value, ext, keep, fade, duration, ...crossing });
      if (seq !== this.seq) return;
      this.length = opened.duration;
      for (const e of ['durationchange', 'loadedmetadata', 'loadeddata', 'canplay']) this.emit(e);
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = { message: String(e) };
      this.emit('error');
      throw e;
    }
  }

  get currentTime() {
    if (this.stopped || this.short) return this.time;
    return Math.min(this.time + ((performance.now() - this.at) / 1000) * this.rate, Number.isFinite(this.length) ? this.length : Infinity);
  }

  set currentTime(value: number) {
    this.time = value;
    this.at = performance.now();
    this.over = false;
    this.emit('seeking');
    const seq = this.seq;
    this.opening
      .then(() => seq === this.seq ? OniPlayer.seek({ time: value }) : undefined)
      .then(() => { if (seq === this.seq) this.emit('seeked'); })
      .catch(() => {});
  }

  get duration() {
    return this.length;
  }

  get paused() {
    return this.stopped;
  }

  get ended() {
    return this.over;
  }

  async play() {
    const seq = this.seq;
    const request = ++this.playRequest;
    this.waitingToPlay = true;
    try {
      await this.opening;
    } finally {
      if (request === this.playRequest) this.waitingToPlay = false;
    }
    if (seq !== this.seq || request !== this.playRequest) return;
    this.commandAt = performance.now();
    this.stopped = false;
    this.over = false;
    this.at = performance.now();
    this.emit('play');
    await OniPlayer.play();
    if (seq === this.seq && request === this.playRequest) this.emit('playing');
  }

  pause() {
    if (this.stopped && !this.waitingToPlay) return;
    // The old file may still be audible in Swift until open() hands over.
    this.playRequest++;
    this.waitingToPlay = false;
    this.commandAt = performance.now();
    this.time = this.currentTime;
    this.stopped = true;
    this.emit('pause');
    OniPlayer.pause().catch(() => {});
  }

  /** Signing out: even a pending open or a lock-screen resume must leave the
   * previous user's track behind. */
  reset() {
    this.seq++;
    this.playRequest++;
    this.waitingToPlay = false;
    this.stopped = true;
    this.crossing = false;
    this.short = false;
    this.source = '';
    this.time = 0;
    this.length = NaN;
    this.next = { id: '', ext: 'mp3', keep: [] };
    return OniPlayer.reset({ prefix: filePrefix });
  }

  private emit(type: string) {
    this.dispatchEvent(new Event(type));
  }
}
