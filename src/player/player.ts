// Playback: one <audio> element, a queue, wave integration, listening history
// and OS media controls (Windows SMTC / iOS lock screen via Media Session).

import { create } from 'zustand';
import type { Track } from '../api/types.ts';
import { api, loadJson, storage, transport } from '../api/client.ts';
import { tr } from '../i18n.ts';
import { artistNames, heardSeconds, NetworkError, trackCover, trackKey, type StreamQuality } from '../api/yandex.ts';
import { DEFAULT_TUNING, WaveEngine, waveSeeds, type Station, type WaveStats, type WaveTuning } from '../wave/engine.ts';
import { OWN_SEED, OwnWave, type OwnMode, type OwnSources } from '../wave/own.ts';
import { HEARD_SECONDS, ListenHistory } from '../wave/history.ts';
import { PlayLog } from './playLog.ts';
import { playOutcome, RecsFeedback } from '../recs/feedback.ts';
import { RecentPlays, trimTrack } from './recent.ts';
import { albumLoudness, levellingGain, type Loudness } from './loudness.ts';
import { OfflineLibrary } from './offline.ts';
import { ListQueue } from './listQueue.ts';
import { nativeId } from './nativeId.ts';
import { DownloadLog } from './downloadLog.ts';
import { SoundLog } from './soundLog.ts';
import { PlayStats, type Origin } from './stats.ts';
import { isIos } from '../ui/platform.ts';
import { audio } from './audio.ts';
import { audioExt, OniPlayer, type NativeAudio } from './nativeAudio.ts';
import { leadingSilence, QuietTail } from './silence.ts';
import { plan as mixPlanOf, type Plan } from './automix.ts';
import { askHead, askTail, askVoice, knownOf } from './mixing.ts';
import type { BeatSync } from './dualAudio.ts';
import { setBoost } from './eq.ts';
import { isPrivate, usePrivacy } from './privacy.ts';
import { isAi, isKnownAi, lookAi, useAi } from '../recs/ai.ts';
import type { CommandName } from '../sync/playing.ts';
import { continueSeed, isMyWave, isOwnWave, listKeyOf, sourceTitle, wavePicks, type ListLabel, type PlayContext, type PlayExtra, type Repeat, type Source } from './source.ts';
import { sharedFileUrl } from '../share/shared.ts';

export * from './source.ts';

/** The label of what plays (components/SourceTitle.ts puts it in words), for History's runs too. */
export function labelOf(source: Source | null): ListLabel | undefined {
  if (source?.kind === 'list') return source.label;
  if (isOwnWave(source)) return { key: 'ownWave', mode: get().ownMode };
  if (!source?.station) return { key: 'myWave', picks: wavePicks(get().tuning) };
  return { key: 'radio', title: source.station.title, of: source.station.label };
}


interface Prefs {
  volume: number;
  repeat: Repeat;
  normalize: boolean;
  quality: StreamQuality;
  /** Seconds one track flows into the next (0: off). */
  crossfade: number;
  /** «Своя волна»: how much of it is familiar and how much new. */
  ownMode: OwnMode;
  /** Playback speed (1: as recorded); `keepPitch`: faster without the voice going higher. */
  rate: number;
  keepPitch: boolean;
  /** A list that has ended goes on with what sounds like it (a radio from it). */
  autoContinue: boolean;
  /** The seamless crossing (automix.ts, one setting since 6.11.2026): to the words (long wordless ends and
   * starts left out, not in an album in order), the voices apart, the beats on each other where they allow. */
  automix: boolean;
}

export interface PlayerState extends Prefs {
  queue: Track[];
  index: number;
  source: Source | null;
  playing: boolean;
  loading: boolean;
  position: number;
  duration: number;
  shuffle: boolean;
  tuning: WaveTuning;
  waveStats: WaveStats | null;
  waveBusy: boolean;
  error: string | null;
  /** What Yandex actually serves for the current track (it can be less than asked). */
  stream: { codec: string; bitrate: number } | null;
  /** The sleep timer: when the music stops (ms epoch), or at the end of the track playing. */
  sleep: { until: number | null; afterTrack: boolean };
}

/** A saved list repeat mode has no effect while a wave or radio plays. */
export function repeatMode({ repeat, source }: PlayerState): Repeat {
  return source?.kind === 'wave' ? 'off' : repeat;
}

const prefs = { ownMode: 'balanced' as OwnMode, ...loadJson<Partial<Prefs>>('player.prefs', {}) } as Prefs;
prefs.volume ??= 0.8;
prefs.repeat ??= 'off';
prefs.normalize ??= true;
prefs.quality ??= 'lossless';
prefs.crossfade ??= 0;
prefs.rate ??= 1;
prefs.keepPitch ??= true;
prefs.autoContinue ??= true;
prefs.automix ??= true;

export const usePlayer = create<PlayerState>(() => ({
  ...prefs,
  queue: [],
  index: -1,
  source: null,
  playing: false,
  loading: false,
  position: 0,
  duration: 0,
  shuffle: false,
  tuning: loadJson<WaveTuning>('wave.tuning', DEFAULT_TUNING),
  waveStats: null,
  waveBusy: false,
  error: null,
  stream: null,
  sleep: { until: null, afterTrack: false },
}));

const set = usePlayer.setState;
const get = usePlayer.getState;

export const history = new ListenHistory(storage);
/** Hidden tracks and demoted artists, for the mixes. */
export const recsFeedback = new RecsFeedback(storage);
/** Where a track's file is now: Yandex's, or a friend's upload on their Disk (src/share), an mp3. */
export async function streamOf(t: Pick<Track, 'id' | 'share'>) {
  if (!t.share) return api.stream(t.id, get().quality);
  return { url: await sharedFileUrl(t.share.link, t.share.file, (r) => transport.request(r)), codec: 'mp3', bitrate: 0 };
}

/** Downloaded tracks; null where the shell keeps no files. */
export const offline =
  transport.files && transport.fetchBytes
    ? new OfflineLibrary({
        files: transport.files,
        fetchBytes: (url) => transport.fetchBytes!(url),
        stream: (_id, t) => streamOf(t),
        store: storage,
        trusted: () => storage.healthy,
        crypto,
        fetchCover: async (t) => {
          const url = trackCover(t, 400);
          return url ? transport.fetchBytes!(url) : null;
        },
        fetchLyrics: (t) => import('./lyrics.ts').then((m) => m.lyricsOf(t)),
      })
    : null;
/** Every download asked for and landed, with what asked (downloadLog.ts); goes to Disk with the device's file. */
export const downloadLog = new DownloadLog(storage, typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '');
/** The iPhone's plays, pauses and what iOS said of other apps' sound (soundLog.ts); goes to Disk the same way. */
export const soundLog = new SoundLog(storage, typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '');
if (isIos) OniPlayer.addListener('sound', (e) => soundLog.add(e)).catch(() => {});
if (offline) offline.pin = (id) => String(current()?.id) === id;

/** No network (set by the app store): only downloaded tracks can play, the rest are skipped at once. */
let offlineMode = false;
export const setOfflineMode = (on: boolean) => {
  offlineMode = on;
};

/** Tells the app store the network is gone (it shows so and waits for it to come back). */
let networkLost: () => void = () => {};
export const onNetworkLost = (fn: () => void) => {
  networkLost = fn;
};
/** A request that never reached Yandex (no network, a timeout), not one Yandex answered with an error. */
/** The network is gone: a request that never reached Yandex, or the system says so. Any other
 * error (a track that would not start: a stale address, a file it could not read) is not: taking
 * it for one put the app offline, and it ran through every track not downloaded in a blink (a
 * friend of the user's saw tracks switch by themselves, fast). */
const isNetworkError = (e: unknown) => e instanceof NetworkError || (typeof navigator !== 'undefined' && navigator.onLine === false);
/** Tracks in a row that would not start: at three the downloads stand in rather than run on. */
let failedInRow = 0;
/** Where that run of failures began: the list comes back there (none of them was heard). */
let failedFrom = 0;
const MAX_FAILED_IN_ROW = 3;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 80);

/**
 * My Wave (or a station) whose network went away mid-play, as in Yandex's app: the downloaded
 * tracks play shuffled meanwhile, and the wave comes back with the network, at the end of the
 * track playing then (not cut off in the middle).
 */
let waveToResume: (Source & { kind: 'wave' }) | null = null;
/** A list whose tracks would not start (Yandex refusing), to come back to at that track. */
let listToResume: { source: Source; queue: Track[]; index: number } | null = null;
/** The tracks Yandex refused and those after them: asked for again now and then, the first that
 * comes is where the music comes back (a track broken for good is passed over, the user asked:
 * waiting for it alone, the downloads would play for ever). Until one comes, no coming back. */
let refusedTrack: Track | null = null;
let probeTracks: Track[] = [];
/** Stopped by itself to wait (nothing downloaded to stand in): the only pause that ends by itself.
 * A pause of the user's stays one (the music had started again behind it). */
let waitingForYandex = false;
let probing: ReturnType<typeof setInterval> | null = null;
const PROBE_MS = transport.testMode ? 3000 : 20_000;

function stopProbe() {
  if (probing) clearInterval(probing);
  probing = null;
}

/** The user picked something else: what stood in for is not come back to. */
function forgetResume() {
  waveToResume = null;
  listToResume = null;
  refusedTrack = null;
  probeTracks = [];
  waitingForYandex = false;
  // and the tracks of what played before are no run of failures for what comes now
  failedInRow = 0;
  stopProbe();
}

const canResume = () => Boolean(waveToResume || listToResume) && !offlineMode && !refusedTrack;

/** Back to the wave or the list the downloads stood in for (`ended`: the downloaded track ended). */
function resumeNow(ended = false) {
  if (waveToResume) {
    const wave = waveToResume;
    waveToResume = null;
    return startWave(wave);
  }
  if (listToResume) {
    const r = listToResume;
    listToResume = null;
    finishCurrent(ended);
    engine = null;
    unshuffled = null;
    listQueue = new ListQueue(r.queue);
    set({ queue: r.queue, source: r.source, shuffle: false, waveStats: null });
    return loadAt(r.index);
  }
}

/** Asks Yandex for the refused track now and then; once it answers, the music may come back. */
function probe() {
  stopProbe();
  probing = setInterval(async () => {
    if (!refusedTrack) return stopProbe();
    if (offlineMode) return;
    let found = -1;
    for (let k = 0; k < probeTracks.length && found < 0; k++) {
      const t = probeTracks[k];
      try {
        const s = await api.stream(String(t.id), get().quality);
        prefetched.set(t.id, { url: s.url, at: Date.now(), codec: s.codec, bitrate: s.bitrate });
        found = k;
      } catch {
        /* this one not yet (or never): the next */
      }
    }
    if (found < 0 || !refusedTrack) return;
    // The list comes back at the first track Yandex gives (those before it passed over).
    if (listToResume) listToResume = { ...listToResume, index: listToResume.index + found };
    refusedTrack = null;
    probeTracks = [];
    stopProbe();
    // Nothing stood in (no downloads): the music goes on by itself; else at the end of the track.
    if (waitingForYandex && audio.paused) {
      waitingForYandex = false;
      void resumeNow();
    }
  }, PROBE_MS);
}

/**
 * Tracks of the wave or the list would not start, several in a row (Yandex refusing, not the
 * network): the downloads stand in, as with no network (the user's wish), the list's own first,
 * from after the track that failed; and it comes back once Yandex gives that track again. With
 * nothing downloaded the player waits, and goes on by itself then.
 */
function standIn(t: Track, index: number, e: unknown) {
  const s = get();
  refusedTrack = t;
  // It and the four after it (the wave's too: any track it gives means Yandex gives again).
  probeTracks = [t, ...s.queue.slice(index + 1, index + 5)];
  if (s.source?.kind === 'wave') waveToResume = s.source;
  else if (s.source) listToResume = { source: s.source, queue: s.queue, index };
  probe();
  const saved = offline?.entries().map((x) => x.track) ?? [];
  const has = new Set(saved.map((x) => String(x.id)));
  const own = s.source?.kind === 'list' ? [...s.queue.slice(index + 1), ...s.queue.slice(0, index)].filter((x) => has.has(String(x.id))) : [];
  const why = errorMessage(e);
  if (!own.length && !saved.length) {
    waitingForYandex = true;
    audio.pause();
    set({ loading: false, playing: false, error: tr().player.waitingForYandex(why) });
    return;
  }
  void startList(own.length ? own : shuffleArray(saved), 0, tr().nav.downloads, undefined, { list: 'downloads' }).then(() => set({ error: tr().player.standIn(why) }));
}

function fallBackToDownloads() {
  const source = get().source;
  const saved = offline?.entries().map((e) => e.track) ?? [];
  if (source?.kind !== 'wave' || !saved.length) return false;
  waveToResume = source;
  networkLost();
  startList(shuffleArray(saved), 0, tr().nav.downloads, undefined, { list: 'downloads' });
  return true;
}

/** The object URL of the downloaded track playing now; freed when the next one loads. */
let localUrl: string | null = null;
function setLocalAudio(blob: Blob | null) {
  if (localUrl) URL.revokeObjectURL(localUrl);
  localUrl = blob ? URL.createObjectURL(blob) : null;
  return localUrl;
}
export const recentPlays = new RecentPlays(storage);
/** Every play heard, with its date and length: "Recap" (History). Filled once from the recent plays. */
export const playLog = new PlayLog(storage);
playLog.seed(recentPlays.list());
// The same song under another id counts as heard for "Only new" from the start, not only for new plays.
history.learnSongs(playLog.cards());
export const stats = new PlayStats(storage);
/** Bumped on every new entry so the History page re-reads the list. */
export const useRecent = create<{ version: number }>(() => ({ version: 0 }));
export { audio };

let engine: Station | null = null;
// Called through `api` each time (not bound once): an e2e step stands a failing Yandex in for it.
const waveApi = transport.testMode ? { waveStart: (...a: Parameters<typeof api.waveStart>) => api.waveStart(...a), waveMore: (...a: Parameters<typeof api.waveMore>) => api.waveMore(...a), waveFeedback: async () => {} } : api;
let isDisliked: (id: string) => boolean = () => false;
// One operation covers choosing a source, waiting for the radio and opening
// its file. Changing source, taking over or signing out retires all of it.
let loadSeq = 0;
let opening: { autoplay: boolean; assigned: boolean } | null = null;
let listQueue: ListQueue | null = null;

function beginCommand(wave = false) {
  const seq = ++loadSeq;
  if (isIos && opening?.assigned) audio.pause();
  opening = null;
  if (get().waveBusy !== wave) set({ waveBusy: wave });
  return seq;
}

let listened = 0;
let lastTime = 0;
let unshuffled: Track[] | null = null;
const prefetched = new Map<string, { url: string; at: number; codec: string; bitrate: number }>();
const STREAM_TTL = 90_000;
/** Seconds before a track's end that the next one is made ready (its address lives less than a track). */
const READY_LEAD = 25;

export const current = () => {
  const s = get();
  return s.queue[s.index] as Track | undefined;
};

/** "Skipped" (recs/feedback.ts) leaves the wave too, when "Hide what I skip" is on (the user's choice). */
const leftOut = (t: Track) => recsFeedback.isSkipped(t.id, Date.now());

let isLiked: (id: string) => boolean = () => false;
/** The library's likes (store.ts): a liked track's skips never leave it out ("Skipped"). */
export function setLikedCheck(fn: (id: string) => boolean) {
  isLiked = fn;
}

export function setDislikedCheck(fn: (id: string) => boolean) {
  isDisliked = fn;
}

// ------------------------------------------------------------------- loading

async function streamUrl(t: Track) {
  const cached = prefetched.get(t.id);
  if (cached && Date.now() - cached.at < STREAM_TTL) return cached;
  const s = await streamOf(t);
  const entry = { url: s.url, at: Date.now(), codec: s.codec, bitrate: s.bitrate };
  // A night of the wave: the old addresses are of no use and need not pile up.
  for (const [id, old] of prefetched) if (entry.at - old.at > STREAM_TTL) prefetched.delete(id);
  prefetched.set(t.id, entry);
  return entry;
}

/** The silence at a track's start, found ahead of the crossfade (it takes up to 1.5 s then). */
let readyLead: { url: string; lead: number } | null = null;
/** This track's next one has been made ready (once a track). */
let madeReady = false;

/**
 * The desktop, near a track's end: the next one's fresh address, and its start loaded on the other
 * element. The address asked for when a track began had expired by its end (it lives 90 s), so every
 * next track waited for Yandex and then for its first bytes, with silence meanwhile.
 */
function readyNext() {
  madeReady = true;
  const s = get();
  const repeat = repeatMode(s);
  const next = s.queue[s.index + 1] ?? (repeat === 'all' ? s.queue[0] : undefined);
  const dual = audio as unknown as { prepare?: (url: string) => void };
  if (!next || !dual.prepare || offlineMode || offline?.has(next.id) || repeat === 'one') return;
  const seq = loadSeq;
  streamUrl(next)
    .then((st) => {
      if (seq !== loadSeq) return;
      dual.prepare!(st.url);
      if (!get().crossfade) return;
      if (automixOn()) void askHead(next.id, st.url, st.codec, st.bitrate);
      void leadingSilence(st.url).then((lead) => {
        readyLead = { url: st.url, lead };
      });
    })
    .catch(() => {});
}

function prefetchNext() {
  const s = get();
  const next = s.queue[s.index + 1];
  if (!next || offlineMode || offline?.has(next.id)) return;
  // The iPhone's player fetches a track whole before it plays: the next one is fetched now.
  if (isIos) streamUrl(next).then((st) => OniPlayer.fetch({ id: nativeId(String(next.id)), url: st.url, ext: audioExt(st.codec, next.trackSource === 'UGC') })).catch(() => {});
  else if (!prefetched.has(next.id)) streamUrl(next).catch(() => {});
}

/** An album's loudness, for the queue it was worked out for (the queue changes as a whole). */
let albumLevel: { queue: Track[]; r128: Loudness | undefined } | null = null;

/** The levelling for what plays now (loudness.ts): an album played in order keeps one level. */
function levelling() {
  const s = get();
  if (!s.normalize) return 1;
  if (s.source?.kind === 'list' && s.source.from?.album !== undefined && !s.shuffle) {
    if (albumLevel?.queue !== s.queue) albumLevel = { queue: s.queue, r128: albumLoudness(s.queue) };
    if (albumLevel.r128) return levellingGain(albumLevel.r128);
  }
  return levellingGain(current()?.r128);
}

/** The volume and the levelling, `k` of it (the sleep timer's fade). Above full volume the
 * levelling is lifted by the iPhone's player or the desktop's audio graph (eq.ts). */
function applyVolume(k = 1) {
  const gain = levelling();
  // On the iPhone the volume is the phone's (volume.ts): only the levelling is ours, on its player.
  if (isIos) OniPlayer.setGain({ value: gain * k }).catch(() => {});
  else {
    audio.volume = Math.max(0, Math.min(1, get().volume * Math.min(1, gain) * k));
    setBoost(Math.max(1, gain));
  }
}

/** The audio element can cross from one track into the next (dualAudio.ts; the iPhone's native player). */
type Crossfading = { crossfade(url: string, ms: number, ended?: () => void, startAt?: number, how?: { inMs?: number; fromLevel?: number; sync?: BeatSync; outDelay?: number }): Promise<void>; musicEnd?: number };
/** The next track's fade in when the old one is fading out already (a click-free start, no more). */
const QUICK_IN_MS = 300;
const canCrossfade = () => typeof (audio as unknown as Partial<Crossfading>).crossfade === 'function';
/** This track's crossfade has begun (it is set off once, near its end). */
let crossStarted = false;

/** The desktop's ear for this track's end (silence.ts): the level after its two elements (eq.ts),
 * asked for the first time a crossfade could use it (that sets up the audio graph). */
const tail = new QuietTail();
let ear: AnalyserNode | null = null;
let earAsked = false;
function quietTail(t: number) {
  if (!ear) {
    if (!earAsked) {
      earAsked = true;
      import('./eq.ts').then((m) => void (m.canAnalyzeAudio() && (ear = m.tapAnalyser()))).catch(() => {});
    }
    return false;
  }
  const data = new Float32Array(ear.fftSize);
  ear.getFloatTimeDomainData(data);
  return tail.feed(t, Math.sqrt(data.reduce((sum, v) => sum + v * v, 0) / data.length), audio.volume);
}
/** The crossfade's next track is still loading (a slow address or file): the old track plays on
 * meanwhile, and its clock and its end are not the next one's — its end would skip the next. */
let crossLoading: Promise<void> | null = null;

function crossIntoNext(fade: number) {
  crossStarted = true;
  const load = next(false, fade);
  crossLoading = load;
  void load.finally(() => {
    if (crossLoading === load) crossLoading = null;
  });
}
/** The crossing planned like a DJ's (automix.ts) for the next track (`into`), taken up by loadAt. */
let mixNow: (Plan & { into: string }) | null = null;
/** A crossing by the beat starts on its moment, not on the next clock tick (4 a second). */
let mixTimer: ReturnType<typeof setTimeout> | null = null;
/** The last crossing planned, for the log and the tests. */
let lastMix: (Plan & { out: string; into: string; t: number }) | null = null;
/** When the crossing planned now starts (this track's time): the next one is made ready for it. */
let planAt: number | null = null;
export const automixLast = () => lastMix;

const automixOn = () => get().automix && get().crossfade > 0 && !together;
/** An album played in order is not cut (a concept album, a live one). */
const albumInOrder = () => {
  const s = get();
  return s.source?.kind === 'list' && s.source.from?.album !== undefined && !s.shuffle;
};

/** As the track plays: the singing of this one and the next (both platforms), this one's end (the desktop). */
function gatherMix(t: number) {
  const s = get();
  const cur = current();
  if (!cur) return;
  askVoice(cur);
  const next = s.queue[s.index + 1];
  if (next) askVoice(next);
  if (!isIos && t > 5 && s.stream && audio.src) askTail(cur.id, audio.src, s.stream.codec, s.stream.bitrate, audio.duration);
}

/** The crossing into the queue's next track, from what is known of both (null: none next). `t`: now;
 * a skip to the words already past (a seek, a restart) is not made at once: the plain plan instead. */
function mixPlan(end: number, t = audio.currentTime): Plan | null {
  const s = get();
  const cur = current();
  const next = s.queue[s.index + 1];
  if (!cur || !next) return null;
  const a = knownOf(cur.id);
  const b = knownOf(next.id);
  // The desktop knows where the music ends from the decoded tail.
  const tailEnd = a.tail?.end;
  const musicEnd = !isIos && tailEnd && tailEnd > audio.duration - 30 ? Math.min(end, tailEnd) : end;
  const out = { duration: audio.duration, end: musicEnd, voice: a.voice, grid: isIos ? null : a.tail?.grid, rate: s.rate };
  const inc = { lead: isIos ? 0 : (b.head?.lead ?? 0), voice: b.voice, grid: isIos ? null : b.head?.grid };
  const allow = { mix: true, jump: !albumInOrder() };
  const p = mixPlanOf(out, inc, s.crossfade * s.rate, allow);
  if (p.hold === undefined || p.at >= t - 2) return p;
  return mixPlanOf(out, inc, s.crossfade * s.rate, { ...allow, jump: false });
}

/** The crossing begins: the next track with the plan's start, length and beat. */
function startMix(p: Plan) {
  mixTimer = null;
  const into = get().queue[get().index + 1];
  if (crossStarted || audio.paused || !into || Math.abs(audio.currentTime - p.at) > 0.5) return;
  mixNow = { ...p, into: String(into.id) };
  lastMix = { ...p, out: String(current()?.id), into: String(into.id), t: Date.now() };
  console.info('automix', p.why, JSON.stringify({ at: p.at, fade: p.fade, sync: p.sync }));
  crossIntoNext(p.fade / get().rate);
}

/** A crossfade set off for the list's radio (goOn) that did not come: the last track plays out and
 * the music stops at its end (it was paused the fade's seconds early, 6.11.2026). */
let endsHere = false;

/** `fade`: seconds to cross into this track from the one playing (the crossfade setting). */
async function loadAt(index: number, autoplay = true, fade = 0, options: { operation?: number; position?: number } = {}) {
  const t = get().queue[index];
  if (!t) return;
  // AI-made tracks left out where they were offered (My Wave, a radio), if the user asked
  // (recs/ai.ts); found out only now (the wave's filter knows only those known before): dropped
  // from the queue, the next one plays in its place. The last one plays: nothing to take its place.
  if (get().source?.kind === 'wave' && useAi.getState().skip && isAi(t) && index + 1 < get().queue.length) {
    set((s) => ({ queue: s.queue.filter((_, i) => i !== index) }));
    return loadAt(index, autoplay, fade, options);
  }
  // Their marks (and the skip above) for what plays now and next.
  void lookAi(get().queue.slice(index, index + 6));
  const seq = options.operation ?? beginCommand();
  if (seq !== loadSeq) return;
  if (!fade) crossLoading = null;
  // Crossing over: what the old track sounds like now (its fade-out already under way, its level).
  const fadedOut = fade > 0 && tail.fading(audio.currentTime);
  const oldLevel = fade > 0 ? levelling() : 1;
  crossStarted = false;
  endsHere = false;
  planAt = null;
  if (mixTimer) clearTimeout(mixTimer);
  mixTimer = null;
  const mix = mixNow?.into === String(t.id) ? mixNow : null;
  mixNow = null;
  madeReady = false;
  tail.reset();
  stale = false;
  // Taken over from another device: it goes on from where it was there.
  const resume = options.position ?? (resumeAt?.id === t.id ? resumeAt.seconds : 0);
  resumeAt = null;
  set({ index, loading: true, position: 0, duration: (t.durationMs || 0) / 1000, error: null });
  shared({ playing: autoplay, position: resume }, loadHow);
  const request = { autoplay, assigned: false };
  opening = request;
  listened = 0;
  newPlay();
  lastTime = 0;
  updateMediaSession(t);
  try {
    if (offlineMode && !offline?.has(t.id)) {
      // No network: straight to the next downloaded track, not through each one that is not.
      const s = get();
      const ahead = s.queue.findIndex((x, i) => i > index && offline?.has(x.id));
      if (ahead >= 0 && s.source?.kind !== 'wave') return void loadAt(ahead, autoplay);
      throw new Error('not downloaded and no network');
    }
    // A downloaded copy plays first: it needs no network and no traffic. The iPhone's player opens
    // the sealed file itself with the key (decrypting it here and sending it over as text froze
    // the page on every downloaded track).
    const saved = offline?.entry(t.id);
    // Played now: the last to go when room is made.
    if (saved) offline!.touch(t.id);
    const sealedKey = isIos && saved ? await offline!.rawKey() : null;
    const local = saved && !sealedKey ? await offline!.open(t.id).catch(() => null) : null;
    const stream = saved && (sealedKey || local) ? { url: '', codec: saved.codec, bitrate: saved.bitrate } : await streamUrl(t);
    if (seq !== loadSeq) return;
    // Paused while it loaded: it is made ready, not started.
    autoplay = request.autoplay;
    if (isIos) {
      // The native player is told which track it opens and which files to keep (this and the next).
      const nextId = get().queue[index + 1]?.id;
      // Its length too: a track played while it still arrives (fast start) has no length of its own yet.
      (audio as unknown as NativeAudio).next = { id: String(t.id), ext: audioExt(stream.codec, t.trackSource === 'UGC'), keep: [String(t.id), ...(nextId ? [String(nextId)] : [])], key: sealedKey ?? undefined, duration: (t.durationMs || 0) / 1000 || undefined };
    }
    if (fade > 0 && autoplay && !audio.paused && canCrossfade()) {
      // The next one starts while this one fades out; this one's downloaded copy is freed once silent.
      const old = localUrl;
      localUrl = local ? URL.createObjectURL(local.blob) : null;
      set({ stream: { codec: stream.codec, bitrate: stream.bitrate } });
      const url = sealedKey ? `oni-sealed:${t.id}` : (localUrl ?? stream.url);
      // The desktop starts it past its silence at the start (the iPhone's player does that itself).
      // The iPhone's player finds the silence at the start itself; a start to the words is told to it.
      const lead = mix ? (isIos && !mix.hold && mix.from === 0 ? 0 : mix.from) : isIos ? 0 : readyLead?.url === url ? readyLead.lead : await leadingSilence(url);
      if (seq !== loadSeq) return;
      request.assigned = true;
      // The old one fades at its own level: the new one's (applyVolume below) would lift its end, and
      // the lift above full volume both share (eq.ts) is the new one's, so the old one is let down by
      // as much. Already fading out, it leaves nothing to blend with: the new one comes in at once.
      const fromLevel = Math.min(1, audio.volume * Math.max(1, oldLevel) / Math.max(1, levelling()));
      await (audio as unknown as Crossfading).crossfade(url, fade * 1000, () => {
        if (old) URL.revokeObjectURL(old);
      }, lead, { inMs: mix?.fadeIn ? mix.fadeIn * 1000 : fadedOut && !mix?.sync ? QUICK_IN_MS : fade * 1000, fromLevel, sync: mix?.sync, outDelay: (mix?.hold ?? 0) * 1000 });
      if (seq !== loadSeq) return;
      // After the crossing has begun: this track's level (normalization) leads the fade, not the old one's.
      applyVolume();
    } else {
      request.assigned = true;
      audio.src = sealedKey ? `oni-sealed:${t.id}` : local ? setLocalAudio(local.blob)! : stream.url;
      if (!local) setLocalAudio(null);
      set({ stream: { codec: stream.codec, bitrate: stream.bitrate } });
      applyVolume();
      if (resume > 1) {
        audio.currentTime = resume;
        lastTime = resume;
        set({ position: resume });
      }
      if (autoplay) await audio.play();
    }
    if (seq !== loadSeq) return;
    if (get().source?.kind === 'wave' && !isPrivate()) engine?.feedback('trackStarted', t);
    prefetchNext();
    if (get().source?.kind === 'wave') fillWave();
  } catch (e: any) {
    if (seq !== loadSeq || e?.name === 'AbortError') return;
    wouldNotPlay(t, index, seq, e);
  } finally {
    if (opening === request) opening = null;
  }
  persistSoon();
}

/** The load whose failure is dealt with: a file that will not load says so twice (the element's
 * "error" and the refused play()), and it is one failed track. */
let failedLoad = 0;
/** The track that has had its one more try with a fresh address. */
let freshTried: string | null = null;

/** A track did not start (or broke off): told, and on to the next one, not counted as heard. */
function wouldNotPlay(t: Track, index: number, seq: number, e: unknown) {
  if (seq !== loadSeq || failedLoad === seq) return;
  failedLoad = seq;
  // The wave lost the network: the downloads play instead of skipping through its queue.
  if (get().source?.kind === 'wave' && (offlineMode || isNetworkError(e)) && fallBackToDownloads()) return;
  // A list lost it: the app goes offline, so what is not downloaded is passed over at once.
  if (!offlineMode && isNetworkError(e)) networkLost();
  // Several in a row would not start (Yandex refusing, say): the downloads stand in until it
  // gives them again; the downloads themselves failing, it stops and says why.
  if (!offlineMode && failedInRow === 0) failedFrom = index;
  if (!offlineMode && ++failedInRow >= MAX_FAILED_IN_ROW) {
    failedInRow = 0;
    if (get().source?.kind === 'list' && (get().source as { list?: string }).list === 'downloads') {
      audio.pause();
      set({ loading: false, playing: false, error: tr().player.cantPlayMany(errorMessage(e)) });
      return;
    }
    const from = Math.min(failedFrom, index);
    return standIn(get().queue[from] ?? t, from, e);
  }
  set({ loading: false, error: tr().player.cantPlay(t.title) });
  setTimeout(() => seq === loadSeq && next(false, 0, true), offlineMode ? 0 : 1500);
}

/** What of the current play is written already: it is written as it plays, not only when the track
 * changes (the user: a track heard almost to its end, then Oni closed, never reached History). */
let written = { recent: false, heard: false, length: 0 };
/** Seconds between updates of a counted play's length in the log (Recap's minutes). */
const RELOG = 30;

function addRecent(t: Track) {
  const source = get().source;
  recentPlays.add({
    track: t,
    at: play.startedAt.getTime(),
    source: sourceTitle(source),
    label: labelOf(source),
    from: source?.kind === 'list' ? source.from : undefined,
  });
  useRecent.setState((s) => ({ version: s.version + 1 }));
}

/** Private listening (privacy.ts): Oni's History takes it only if asked. */
const inHistory = () => !isPrivate() || usePrivacy.getState().keepHistory;

/** In History after 5 s, counted as heard (repeat filter, Recap) after 30 s, its length kept up.
 * Private: the repeat filter still hears it (the wave is not to serve it again); Recap does not. */
function writeAsItPlays() {
  const t = current();
  if (!t) return;
  if (!written.recent && listened >= 5 && inHistory()) {
    written.recent = true;
    addRecent(t);
  }
  if (!written.heard && listened >= HEARD_SECONDS) {
    written.heard = true;
    history.record(t, listened, false);
  } else if (!written.heard || listened - written.length < RELOG) return;
  written.length = listened;
  if (!isPrivate()) playLog.record(t, play.startedAt.getTime(), listened);
}

/** A play starts: its own report to Yandex and its own entries in History and the log. */
function newPlay() {
  play = { id: crypto.randomUUID(), startedAt: new Date() };
  written = { recent: false, heard: false, length: 0 };
}

/** Called whenever we leave the current track, before switching. */
function finishCurrent(ended: boolean) {
  const t = current();
  if (!t || (listened < 1 && !ended)) return;
  if (!written.heard) history.record(t, listened, ended);
  // Private listening (privacy.ts): nothing for Recap, the stats, "Skipped", Yandex or the wave's learning.
  const counted = !isPrivate();
  if (counted && (ended || listened >= HEARD_SECONDS)) playLog.record(t, play.startedAt.getTime(), listened);
  if (counted) stats.record(originOf(t), listened, (t.durationMs || 0) / 1000, ended);
  // A skip says something against a track only where it was offered (the wave, radios, mixes):
  // not in a list of one's own choosing, nor for a liked track.
  if (counted) recsFeedback.recordPlay(t, playOutcome(listened, (t.durationMs || 0) / 1000, ended), Date.now(), originOf(t) === 'list' || isLiked(String(t.id)));
  if (counted) reportPlay(t, ended);
  if (!written.recent && (ended || listened >= 5) && inHistory()) addRecent(t);
  if (get().source?.kind === 'wave') {
    if (counted) engine?.feedback(ended ? 'trackFinished' : 'skip', t, listened);
    set({ waveStats: engine ? { ...engine.stats } : null });
  }
  listened = 0;
}

function originOf(t: Track): Origin {
  const s = get().source;
  if (s?.kind === 'wave') return isOwnWave(s) ? 'own' : s.station ? 'radio' : 'wave';
  if (s?.suggested?.includes(String(t.id))) return 'smart';
  return s?.origin ?? 'list';
}

/** Current play for the Yandex listening report. */
let play = { id: '', startedAt: new Date() };

function reportPlay(t: Track, ended: boolean) {
  const source = get().source;
  // Tests must not touch the history. The wave's plays are reported too: its session feedback
  // alone puts nothing into the account's history (the user: none for a night of My Wave).
  // a friend's upload from his Disk is not Yandex's track: nothing to report there
  if (!source || transport.testMode || listened < 1 || t.share) return;
  api
    .reportPlay({
      track: t,
      playId: play.id,
      startedAt: play.startedAt,
      playedSeconds: heardSeconds(listened, ended, (t.durationMs || 0) / 1000, audio.currentTime),
      endSeconds: ended ? (t.durationMs || 0) / 1000 : audio.currentTime,
      ...(source.kind === 'list' ? source.from : { wave: engine?.radio }),
    })
    .catch((e) => console.warn('play report failed', e));
}

// ---------------------------------------------------------------------- wave

/** The fill in progress, per engine: a new wave (re-tuned, restarted) never waits on the old
 * one's request, which could hang and leave "next" with nothing to play. */
let filling: { engine: Station; done: Promise<void>; at: number; id: number } | null = null;
let fills = 0;
/** The last fill ended without reaching Yandex. */
let fillLostNetwork = false;
/** A wave request that has not answered by then is given up (the phone in the background could
 * hold one for good, and "next" waited on it even after the screen was unlocked). */
const FILL_TIMEOUT = 15_000;
/** Tracks kept ready ahead, so a few quick skips never wait on Yandex (the user: three or four
 * and "next" did nothing); more on the iPhone, where the page may be held in the background. */
const WAVE_AHEAD = isIos ? 5 : 4;

async function withTimeout<T>(p: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('wave request timed out')), FILL_TIMEOUT);
    });
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function fillWave(min = WAVE_AHEAD): Promise<void> {
  const mine = engine;
  if (!mine) return Promise.resolve();
  if (filling?.engine === mine && Date.now() - filling.at < FILL_TIMEOUT) return filling.done;
  const id = ++fills;
  // Marked under way before it starts. A fill with nothing to do ends at once, before the line
  // below it ran: marked after that, it stayed "under way" for 15 s, and every "next" meanwhile
  // waited on it for nothing (the user: after a few quick skips "next" did nothing).
  const entry = { engine: mine, done: Promise.resolve(), at: Date.now(), id };
  filling = entry;
  entry.done = (async () => {
    fillLostNetwork = false;
    try {
      while (engine === mine && get().source?.kind === 'wave' && get().queue.length - get().index - 1 < min) {
        const t = await withTimeout(mine.next());
        // A replaced engine's track belongs to a wave that is gone.
        if (!t || engine !== mine) break;
        set((s) => ({ queue: [...s.queue, t], waveStats: { ...mine.stats } }));
        shared({}, 'queue');
      }
      if (engine === mine) prefetchNext();
    } catch (e) {
      if (engine !== mine) return;
      console.warn('wave fill failed', e);
      fillLostNetwork = isNetworkError(e);
    } finally {
      if (filling?.id === id) filling = null;
    }
  })();
  return entry.done;
}

export async function playWave(tuning?: Partial<WaveTuning>) {
  if (tuning) saveTuning(tuning);
  if (elsewhere) return elsewhere.send('playWave', [tuning]);
  forgetResume();
  await startWave({ kind: 'wave' });
}

/** Endless radio from one seed, e.g. `track:123`, `artist:45`, `album:67`, `playlist:<uid>:<kind>`. Repeat filters apply. */
export async function playRadio(seed: string, title: string, label?: ListLabel) {
  if (elsewhere) return elsewhere.send('playRadio', [seed, title, label]);
  forgetResume();
  clearWavePicks();
  await startWave({ kind: 'wave', station: { seed, title, label } });
}

/** Plays on the account's other devices, so the wave's repeat filter is the account's and not
 * this device's (what was heard on the PC is not repeated on the phone). Refreshed at most every
 * few minutes; a slow answer does not hold the wave up. */
let remoteHistoryAt = 0;
async function syncRemoteHistory() {
  if (Date.now() - remoteHistoryAt < 5 * 60_000) return;
  try {
    history.mergeRemote(await api.musicHistoryPlays());
    remoteHistoryAt = Date.now();
  } catch (e) {
    console.warn('account history unavailable', e);
  }
}

/** Where «Своя волна» takes its tracks from (recs/index.ts; imported when first asked: recs imports the player). */
const ownSources: OwnSources = {
  likes: () => import('../recs/index.ts').then((m) => m.ownWaveSources.likes()),
  heard: () => import('../recs/index.ts').then((m) => m.ownWaveSources.heard()),
  similar: (t) => import('../recs/index.ts').then((m) => m.ownWaveSources.similar(t)),
  releases: () => import('../recs/index.ts').then((m) => m.ownWaveSources.releases()),
};

/** AI-made tracks left out of the waves (the user's setting, recs/ai.ts): those known by their id. */
const leftOutAi = (id: string) => useAi.getState().skip && isKnownAi(id);

/** The wave a source plays from: «Своя волна» (Oni's), or Yandex's (My Wave, a station radio). */
function makeStation(source: Source & { kind: 'wave' }): Station {
  const station: Station = isOwnWave(source)
    ? new OwnWave(ownSources, history, get().tuning, get().ownMode, (id) => leftOutAi(id) || isDisliked(id))
    : new WaveEngine(waveApi, history, get().tuning, (id) => leftOutAi(id) || isDisliked(id), source.station ? [source.station.seed] : null);
  station.isSkipped = leftOut;
  return station;
}

/** «Своя волна» (wave/own.ts): Oni's own station from the user's music. */
export async function playOwnWave() {
  if (elsewhere) return elsewhere.send('playOwnWave', []);
  forgetResume();
  clearWavePicks();
  await startWave({ kind: 'wave', station: { seed: OWN_SEED, title: tr().own.title, label: { key: 'ownWave' } } });
}

/**
 * «Своя волна»'s share of familiar and new. A pick of it starts «Своя волна» anew with it, a new
 * track at once — as a Yandex-side setting starts My Wave. It used to pick only what was queued
 * ahead, and from My Wave it did nothing at all (the user, 26.10.2026: "it looks as if nothing
 * happened").
 */
export function setOwnMode(ownMode: OwnMode) {
  set({ ownMode });
  savePrefs();
  if (elsewhere) return elsewhere.send('setOwnMode', [ownMode]);
  void playOwnWave();
}

async function startWave(source: Source & { kind: 'wave' }) {
  elsewhere?.leave();
  const start = beginCommand(true);
  finishCurrent(false);
  // The old track plays on until the new wave's first one is ready (the user's choice).
  const mine = makeStation(source);
  engine = mine;
  listQueue = null;
  set({ source, queue: [], index: -1, shuffle: false, error: null, loading: false });
  unshuffled = null;
  try {
    await Promise.race([syncRemoteHistory(), new Promise((r) => setTimeout(r, 2500))]);
    if (start !== loadSeq) return;
    await withTimeout(mine.start());
    if (start !== loadSeq) return;
    const first = await withTimeout(mine.next());
    if (start !== loadSeq) return;
    if (!first) throw new Error(tr().player.waveEmpty);
    set({ queue: [first], waveStats: { ...mine.stats } });
    await loadAt(0, true, 0, { operation: start });
  } catch (e: any) {
    if (start !== loadSeq) return;
    // Started with no network: the downloads, until it is back.
    if ((offlineMode || isNetworkError(e)) && fallBackToDownloads()) return;
    set({ error: tr().player.waveFailed(String(e?.message || e)) });
  } finally {
    if (start === loadSeq) set({ waveBusy: false });
  }
}

/** My Wave without Yandex-side settings (activity, character, mood, language); the repeat filters are the user's own and stay. */
export const PLAIN_WAVE = { context: null, diversity: 'default', mood: 'all', language: 'any' } as const;
const YANDEX_PICKS = Object.keys(PLAIN_WAVE) as (keyof WaveTuning)[];

/** Something else than My Wave plays (a list, a station radio): its settings are let go, so
 * "Tune" does not show "sad" picked over a recap that plays (the user), and a later My Wave
 * starts plain, as the "My Wave" link has always started it. */
function clearWavePicks() {
  saveTuning(PLAIN_WAVE);
}

function saveTuning(patch: Partial<WaveTuning>) {
  const before = get().tuning;
  const tuning = { ...before, ...patch };
  set({ tuning });
  storage.setItem('wave.tuning', JSON.stringify(tuning));
  if (engine) Object.assign(engine.tuning, tuning);
  return waveSeeds(before).join() !== waveSeeds(tuning).join();
}

/** Re-tune the wave. Local filters keep the current track and drop what no longer passes; a
 * Yandex-side setting (activity, character, mood, language) starts My Wave anew with it right
 * away, as Yandex's app does, whatever was playing: a list, My Wave, or a station radio. */
export async function retuneWave(patch: Partial<WaveTuning>) {
  const seedsChanged = saveTuning(patch);
  if (elsewhere) return elsewhere.send('retuneWave', [patch]);
  const source = get().source;
  // Local filters only: the wave (My Wave or a station) keeps its seed and drops what fails them.
  if (source?.kind === 'wave' && !seedsChanged) {
    set((s) => ({ queue: s.queue.filter((t, i) => i <= s.index || !engine?.rejectReason(t)) }));
    await fillWave();
    return;
  }
  // A Yandex-side setting starts My Wave with it, also from a station radio (a track's, an
  // artist's): there the setting used to do nothing at all, and the radio's track went on.
  // From a list or a station even a pick of what is shown ("Any") does: it is a pick of My Wave.
  const pick = YANDEX_PICKS.some((k) => k in patch);
  if (seedsChanged || (pick && !isMyWave(source))) await startWave({ kind: 'wave' });
}

export function waveFeedback(type: 'like' | 'dislike', t: Track) {
  if (get().source?.kind === 'wave') engine?.feedback(type, t);
}

// ------------------------------------------------------------------ controls

/** A list for the device this one controls: a small one as its tracks, a big one as their keys (it
 * fetches them itself: a 1,600-track playlist whole would be megabytes through Disk). */
/** `shared`: a friend's uploads among the keys, whole: Yandex knows no such id, and one in an ask
 * turns the whole ask down. */
export type RemoteList = { tracks?: Track[]; keys?: string[]; shared?: Track[] };
const keysForRemote = (tracks: Track[]): RemoteList => ({ keys: tracks.map(trackKey), shared: tracks.filter((t) => t.share).map(trimTrack) });
const listForRemote = (tracks: Track[]): RemoteList => (tracks.length <= 150 ? { tracks: tracks.map(trimTrack) } : keysForRemote(tracks));

export async function playTracks(tracks: Track[], start = 0, title = tr().common.list, from?: PlayContext, extra: PlayExtra = {}) {
  // A remote: it plays on the device controlled (the user, 25.10.2026: "the remote in full").
  if (elsewhere) return elsewhere.send('playTracks', [listForRemote(tracks), start, title, from, extra]);
  // Picked by the user: the wave (or list) the downloads stood in for does not come back over it.
  forgetResume();
  clearWavePicks();
  await startList(tracks, start, title, from, extra);
}

/** Yandex gives it, or its downloaded copy is here: a track Yandex took away (its rights ended)
 * still plays from the copy (the user, 26.10.2026: a liked song gone the next day). */
export const playable = (t: Track) => t.available !== false || Boolean(offline?.has(t.id));

/** Playable now: available, and with no network downloaded. */
const canPlay = (t: Track) => playable(t) && (!offlineMode || Boolean(offline?.has(t.id)));

// Shuffle matches each row to its original position by object identity. A playlist
// can reuse one Track object for multiple rows. Separate them before ListQueue
// remembers the unedited order, so toggling shuffle alone never counts as an edit.
function playableRows(tracks: Track[]) {
  const seen = new Set<Track>();
  const rows: Track[] = [];
  for (const t of tracks) {
    if (!canPlay(t)) continue;
    rows.push(seen.has(t) ? { ...t } : t);
    seen.add(t);
  }
  return rows;
}

/** A list still coming in parts (a big playlist, ui/listLoader.ts): its later tracks join the
 * queue as they come, if it is what plays, in its order (not shuffled). */
export function extendList(list: string, tracks: Track[]) {
  if (elsewhere) return elsewhere.send('extendList', [list, keysForRemote(tracks)]);
  const s = get();
  if (listKeyOf(s.source) !== list) return;
  const extended = listQueue?.extend(s.queue, s.index, playableRows(tracks));
  if (!extended) return;
  if (s.shuffle && unshuffled) {
    // Preserve the order already chosen, including “Play next”. Only the new
    // songs are shuffled. Turning shuffle off still restores the original order.
    const extra = extended.queue.slice(s.queue.length);
    unshuffled = [...unshuffled, ...extra];
    set({ queue: [...s.queue, ...shuffleArray(extra)] });
  } else set(extended);
  persistSoon();
  shared({}, 'queue');
  prefetchNext();
}

async function startList(tracks: Track[], start: number, title: string, from?: PlayContext, extra: PlayExtra = {}) {
  elsewhere?.leave();
  // With no network only the downloaded ones, in the list's order; a pick that is not downloaded
  // starts the next one that is.
  const playable = playableRows(tracks);
  if (!playable.length) {
    set({ error: offlineMode ? tr().downloads.nothingHere : tr().player.cantPlay(title) });
    return;
  }
  finishCurrent(false);
  engine = null;
  // A playlist may contain the same Track object twice.
  const before = tracks.slice(0, start).filter(canPlay).length;
  const index = before < playable.length ? before : 0;
  unshuffled = null;
  listQueue = new ListQueue(playable);
  set({ queue: playable, source: { kind: 'list', title, from, ...extra }, shuffle: false, waveStats: null });
  await loadAt(index);
}

export async function playShuffled(tracks: Track[], title = tr().common.list, from?: PlayContext, extra: PlayExtra = {}) {
  await playTracks(shuffleArray(tracks.filter(playable)), 0, title, from, extra);
}

export function toggle() {
  if (elsewhere) return elsewhere.send('toggle', []);
  if (!current()) return;
  // The user's own play or pause: no longer a wait that ends by itself.
  waitingForYandex = false;
  const s = get();
  // Autoplay waiting for its station: a press on the last track takes priority.
  if (!opening && s.waveBusy && s.source?.kind === 'list') {
    beginCommand();
    set({ loading: false });
  }
  // A track still loading to play shows Pause: pressed then, it pauses. Going by the audio (not
  // playing yet) it started the track instead (found by the e2e run; a lock screen's pause right
  // after "next" too).
  if (opening && s.playing) {
    opening.autoplay = false;
    audio.pause();
    set({ playing: false });
    shared({ playing: false, position: 0 });
    return;
  }
  // Paused while loading and pressed again before it is ready: it plays as soon as it is.
  if (opening) {
    opening.autoplay = true;
    if (opening.assigned) audio.play().catch(() => {});
    set({ playing: true });
    shared({ playing: true, position: 0 });
    return;
  }
  if (audio.paused) {
    if (!audio.src || stale) loadAt(get().index);
    else {
      audio.play().catch(() => {});
      shared({ playing: true });
    }
  } else {
    audio.pause();
    shared({ playing: false });
  }
}

/** `fade`: the crossfade's seconds, when the track playing flows into the next. `failed`: the track
 * broke off: it did not end, and a few seconds of it are no skip of the user's either. */
export async function next(user = true, fade = 0, failed = false) {
  if (elsewhere) return void (user && elsewhere.send('next', []));
  const s = get();
  if (!s.queue.length) return;
  if (failed && listened < HEARD_SECONDS) listened = 0;
  const ended = !user && !failed;
  // The network is back (or Yandex gives the tracks again): the wave or list the downloads stood
  // in for plays again, from this track's end on.
  if (canResume()) return resumeNow(ended);
  finishCurrent(ended);
  const how = user ? 'user' : 'natural';
  if (s.index + 1 < s.queue.length) return told(how, () => loadAt(s.index + 1, true, fade));
  if (s.source?.kind === 'wave') {
    // Skipped past what was ready: the next one is on its way, and the player says so.
    set({ loading: true });
    const waiting = loadSeq;
    await fillWave(1);
    if (waiting !== loadSeq) return;
    if (get().index + 1 < get().queue.length) return told(how, () => loadAt(get().index + 1, true, fade));
    set({ loading: false });
    // Nothing more came: with no network the downloads play instead.
    if (offlineMode || fillLostNetwork) fallBackToDownloads();
    return;
  }
  if (s.repeat === 'all') return told(how, () => loadAt(0, true, fade));
  // Pressed "next" on the last track is a wish for more as much as its end is.
  if (await goOn(fade)) return;
  // A crossfade's start, not the end: what is left of the track still plays ('ended' stops there).
  if (fade > 0 && !user && !audio.paused) return void (endsHere = true);
  audio.pause();
  shared({ playing: false }, how);
}

/** There is something after the track playing: the queue's next, the wave's, or the list's beginning. */
function moreAfter() {
  const s = get();
  return s.index + 1 < s.queue.length || s.source?.kind === 'wave' || s.repeat === 'all' || canGoOn();
}

/** Not in a room (each member would start a radio of its own), not with no network. */
const canGoOn = () => {
  const s = get();
  // Nor while the downloads stand in for something that comes back by itself.
  return s.autoContinue && !together && !offlineMode && !waveToResume && !listToResume && continueSeed(s.source, s.queue) !== null;
};

/**
 * The list has ended: a radio from it goes on, its tracks after the list's in the queue, so "back"
 * still leads into the list. False when it does not (off, nothing to seed from, Yandex gave nothing):
 * the music stops, as it always did.
 */
async function goOn(fade = 0) {
  const s = get();
  const seed = continueSeed(s.source, s.queue);
  if (!canGoOn() || !seed || s.source?.kind !== 'list') return false;
  const start = beginCommand(true);
  const title = s.source.title;
  const station: Source & { kind: 'wave' } = { kind: 'wave', station: { seed, title, label: s.source.label } };
  // A manual insertion or the next playlist page can arrive while waiting.
  const queued = () => get().index + 1 < get().queue.length;
  const playQueued = () => told('natural', () => loadAt(get().index + 1, true, fade, { operation: start }));
  const mine = makeStation(station);
  try {
    set({ loading: true });
    await withTimeout(mine.start());
    if (start !== loadSeq) return true;
    if (queued()) {
      await playQueued();
      return true;
    }
    const first = await withTimeout(mine.next());
    if (start !== loadSeq) return true;
    if (queued()) {
      await playQueued();
      return true;
    }
    if (!first) throw new Error(tr().player.waveEmpty);
    engine = mine;
    unshuffled = null;
    set((now) => ({ source: station, shuffle: false, queue: [...now.queue, first], waveStats: { ...mine.stats } }));
    listQueue = null;
    await told('natural', () => loadAt(get().queue.length - 1, true, fade, { operation: start }));
    return true;
  } catch (e) {
    if (start !== loadSeq) return true;
    if (queued()) {
      await playQueued();
      return true;
    }
    console.warn('the list could not go on', e);
    set({ loading: false });
    return false;
  } finally {
    if (start === loadSeq) set({ waveBusy: false });
  }
}

export function setAutoContinue(autoContinue: boolean) {
  set({ autoContinue });
  savePrefs();
}

export function prev() {
  if (elsewhere) return elsewhere.send('prev', []);
  const s = get();
  if (stale) return seek(0);
  if (audio.currentTime > 3 || s.index <= 0) {
    audio.currentTime = 0;
    shared({ position: 0 });
    return;
  }
  finishCurrent(false);
  loadAt(s.index - 1);
}

export function playAt(index: number) {
  if (elsewhere) return elsewhere.send('playAt', [index]);
  if (index === get().index) return toggle();
  finishCurrent(false);
  loadAt(index);
}

export function seek(seconds: number) {
  if (!Number.isFinite(seconds)) return;
  if (elsewhere) return elsewhere.send('seek', [Math.max(0, seconds)]);
  // Taken over and not started yet: it starts there.
  if (stale && current()) {
    resumeAt = { id: current()!.id, seconds: Math.max(0, seconds) };
    set({ position: Math.max(0, seconds) });
    return shared({ position: Math.max(0, seconds) });
  }
  audio.currentTime = Math.max(0, seconds);
  set({ position: audio.currentTime });
  shared({ position: Math.max(0, seconds) });
}

export function setVolume(volume: number) {
  const v = Math.max(0, Math.min(1, volume));
  set({ volume: v });
  // A remote: the volume of the device controlled (this one's own stays as it is).
  if (elsewhere) return elsewhere.send('volume', [v]);
  // The iPhone: the phone's own volume (its buttons move it too); see volume.ts.
  if (isIos) import('./volume.ts').then((m) => m.OniVolume.set({ value: v }).catch(() => {}));
  else {
    applyVolume();
    savePrefs();
  }
}

export function setNormalize(normalize: boolean) {
  set({ normalize });
  applyVolume();
  savePrefs();
}

/** Switch the sound quality; the playing track reloads in it, from the same spot. */
export function setQuality(quality: StreamQuality) {
  if (get().quality === quality) return;
  set({ quality });
  savePrefs();
  prefetched.clear();
  const t = current();
  if (!t || !audio.src) return;
  const at = audio.currentTime;
  const wasPlaying = !audio.paused;
  void loadAt(get().index, wasPlaying, 0, { position: at });
}

/** The speeds offered (Sound settings). */
export const RATES = [0.75, 0.9, 1, 1.1, 1.25, 1.5];

/** The speed and pitch onto the audio (the desktop's elements; the iPhone's player, nativeAudio.ts). */
function applyRate() {
  const { rate, keepPitch } = get();
  const el = audio as unknown as { playbackRate: number; defaultPlaybackRate: number; preservesPitch: boolean };
  el.preservesPitch = keepPitch;
  el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
}
applyRate();

/** Playback speed (0.5–2) and whether the pitch stays as recorded. A device's own, like the equalizer. */
export function setRate(rate: number, keepPitch = get().keepPitch) {
  set({ rate: Math.max(0.5, Math.min(2, Math.round(rate * 100) / 100)), keepPitch });
  applyRate();
  savePrefs();
}

/** The crossfade's length in seconds (0: off). */
export function setAutomix(automix: boolean) {
  set({ automix });
  savePrefs();
}


export function setCrossfade(seconds: number) {
  set({ crossfade: Math.max(0, Math.min(12, Math.round(seconds))) });
  savePrefs();
}

export function cycleRepeat() {
  if (elsewhere) return elsewhere.send('cycleRepeat', []);
  const order: Repeat[] = ['off', 'all', 'one'];
  set((s) => ({ repeat: order[(order.indexOf(s.repeat) + 1) % order.length] }));
  savePrefs();
}

export function toggleShuffle() {
  if (elsewhere) return elsewhere.send('toggleShuffle', []);
  const s = get();
  if (s.source?.kind === 'wave' || !s.queue.length) return;
  const cur = s.queue[s.index];
  if (!s.shuffle) {
    unshuffled = s.queue;
    const rest = shuffleArray(s.queue.filter((_, i) => i !== s.index));
    set({ shuffle: true, queue: [cur, ...rest], index: 0 });
  } else {
    const original = unshuffled || s.queue;
    unshuffled = null;
    set({ shuffle: false, queue: original, index: Math.max(0, original.indexOf(cur)) });
  }
  applyVolume(); // an album in order is levelled as one, shuffled track by track
  shared({});
  prefetchNext();
}

export function playNext(t: Track) {
  if (elsewhere) return elsewhere.send('playNext', [t]);
  const entry = { ...t };
  set((s) => {
    const queue = [...s.queue];
    queue.splice(s.index + 1, 0, entry);
    return { queue };
  });
  if (unshuffled) {
    const at = unshuffled.indexOf(get().queue[get().index]);
    unshuffled = [...unshuffled.slice(0, at + 1), entry, ...unshuffled.slice(at + 1)];
  }
  if (get().index < 0) loadAt(0);
  else shared({});
  prefetchNext();
}

export function enqueue(t: Track) {
  if (elsewhere) return elsewhere.send('enqueue', [t]);
  const entry = { ...t };
  set((s) => ({ queue: [...s.queue, entry] }));
  if (unshuffled) unshuffled = [...unshuffled, entry];
  if (get().index < 0) loadAt(0);
  else shared({});
}

/** A queued track to another place (dragged in the queue); the one playing stays playing. */
export function moveInQueue(from: number, to: number) {
  if (elsewhere) return elsewhere.send('moveInQueue', [from, to]);
  const s = get();
  if (from === s.index || to <= s.index || from <= s.index || from >= s.queue.length || to >= s.queue.length) return;
  const queue = [...s.queue];
  const [t] = queue.splice(from, 1);
  queue.splice(to, 0, t);
  set({ queue });
  shared({});
  prefetchNext();
}

export function removeAt(i: number) {
  if (elsewhere) return elsewhere.send('removeAt', [i]);
  const s = get();
  if (i === s.index) return;
  // Taken out while shuffled: not back when the shuffle is off. Going by the track itself (the same
  // track twice: one of them).
  if (unshuffled) {
    const at = unshuffled.indexOf(s.queue[i]);
    if (at >= 0) unshuffled = unshuffled.filter((_, j) => j !== at);
  }
  const queue = s.queue.filter((_, j) => j !== i);
  set({ queue, index: i < s.index ? s.index - 1 : s.index });
  shared({});
}

export function dropFromQueue(trackId: string) {
  const s = get();
  const cur = s.queue[s.index];
  if (elsewhere && cur?.id !== trackId) {
    const i = s.queue.findIndex((t) => t.id === trackId);
    return void (i >= 0 && removeAt(i));
  }
  if (cur?.id === trackId) {
    next(true);
    return;
  }
  let index = s.index;
  const queue = s.queue.filter((t, i) => {
    if (t.id !== trackId) return true;
    if (i < s.index) index--;
    return false;
  });
  if (unshuffled) unshuffled = unshuffled.filter((t) => t.id !== trackId);
  set({ queue, index });
  shared({});
}

function shuffleArray<T>(arr: T[]) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------- sleep timer

let sleepTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped by every setting of the timer: a fade under way that was called off stops, the volume back. */
let sleeps = 0;

/** The sleep timer: in so many minutes, at the end of this track, or off (null). */
export function setSleep(when: number | 'track' | null) {
  sleeps++;
  if (sleepTimer) clearTimeout(sleepTimer);
  sleepTimer = null;
  if (typeof when === 'number') {
    const until = Date.now() + when * 60_000;
    sleepTimer = setTimeout(() => void fallAsleep(), until - Date.now());
    set({ sleep: { until, afterTrack: false } });
  } else set({ sleep: { until: null, afterTrack: when === 'track' } });
}

/** The music fades out over a few seconds and pauses (not cut off mid-note); the volume comes back for next time. */
async function fallAsleep() {
  sleepTimer = null;
  set({ sleep: { until: null, afterTrack: false } });
  if (audio.paused) return;
  const mine = sleeps;
  const steps = 16;
  for (let i = steps - 1; i >= 0; i--) {
    if (mine !== sleeps) return applyVolume();
    applyVolume(i / steps);
    await new Promise((r) => setTimeout(r, 250));
  }
  if (mine !== sleeps) return applyVolume();
  audio.pause();
  applyVolume();
}

// --------------------------------------------------------------- audio events

audio.addEventListener('playing', () => {
  failedInRow = 0;
  freshTried = null;
  set({ playing: true, loading: false });
});
// While this device is another's remote, its own audio's last events (the pause that stopped it)
// must not show over what plays there.
audio.addEventListener('pause', () => !elsewhere && set({ playing: false }));
audio.addEventListener('waiting', () => !elsewhere && set({ loading: true }));
audio.addEventListener('canplay', () => !elsewhere && set({ loading: false }));
audio.addEventListener('loadedmetadata', () => {
  if (elsewhere) return;
  if (Number.isFinite(audio.duration)) set({ duration: audio.duration });
});
audio.addEventListener('timeupdate', () => {
  // The iPhone's previous file can keep playing while the new track is still opening.
  if (crossLoading || elsewhere || (isIos && opening)) return;
  const t = audio.currentTime;
  const delta = t - lastTime;
  if (!audio.paused && delta > 0 && delta < 2) {
    listened += delta;
    writeAsItPlays();
  }
  lastTime = t;
  set({ position: t });
  // The next one made ready this long before it starts: before this one's end, or its crossing to the words.
  if (!isIos && !madeReady && !audio.paused && Number.isFinite(audio.duration) && (audio.duration - t <= READY_LEAD * get().rate || (planAt !== null && planAt - t <= READY_LEAD * get().rate))) readyNext();
  // Crossfade: the next track begins this many seconds before this one ends (not on repeat-one,
  // not when the sleep timer stops after this track, not for tracks too short for it).
  const fade = get().crossfade;
  const d = audio.duration;
  // Smart: where the music really ends, not the file (silence.ts): the iPhone's player finds it in the
  // file; the desktop hears it, quiet in the last stretch.
  const found = (audio as unknown as Crossfading).musicEnd;
  const end = Number.isFinite(found) && found! > fade * 2 && found! < d ? found! : d;
  // Faster or slower, the fade still takes `fade` seconds of the clock: that many more (or fewer) of the track.
  const span = fade * get().rate;
  const heard = fade > 0 && !isIos && !crossStarted && Number.isFinite(d) && d - t <= fade + 30 && quietTail(t);
  // Like a DJ (automix.ts): where the voices and the beats allow, from what is gathered as it plays.
  const mixing = fade > 0 && automixOn() && Number.isFinite(d) && !audio.paused;
  if (mixing) gatherMix(t);
  // To the words, the crossing may start a minute or more before the end.
  const mix = mixing && !crossStarted && d - t <= 150 && get().index + 1 < get().queue.length ? mixPlan(end, t) : null;
  planAt = mix?.at ?? null;
  const can = fade > 0 && !crossStarted && !audio.paused && canCrossfade() && Number.isFinite(d) && d > fade * 3 && repeatMode(get()) !== 'one' && !get().sleep.afterTrack && moreAfter();
  if (can && mix) {
    // On the beat: a timer for its moment; else the clock's tick is near enough.
    if (mix.sync && !mixTimer && t < mix.at && mix.at - t <= 1.5) mixTimer = setTimeout(() => startMix(mixPlan(end) ?? mix), ((mix.at - audio.currentTime) * 1000) / get().rate);
    else if (t >= mix.at || (heard && !mix.sync)) startMix({ ...mix, at: t });
  } else if (can && (end - t <= span || heard)) {
    crossIntoNext(fade);
  }
  if (!isIos && 'setPositionState' in navigator.mediaSession && Number.isFinite(audio.duration)) {
    try {
      navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(t, audio.duration), playbackRate: get().rate });
    } catch {
      /* ignore */
    }
  }
});
audio.addEventListener('ended', () => {
  // While the new track opens, the old track's end cannot advance the new queue.
  if (crossLoading || (isIos && opening)) return;
  // Its end was counted when the crossfade set off: only the stop is left.
  if (endsHere) {
    endsHere = false;
    audio.pause();
    return shared({ playing: false }, 'natural');
  }
  // "At the end of this track": it ends, and nothing comes after it.
  if (get().sleep.afterTrack) {
    finishCurrent(true);
    set({ sleep: { until: null, afterTrack: false } });
    return;
  }
  if (repeatMode(get()) === 'one') {
    finishCurrent(true);
    newPlay(); // the same track again is another play
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  next(false);
});
audio.addEventListener('error', () => {
  // Until the new source is assigned, an error still belongs to the previous file.
  if (!audio.src || !current() || elsewhere || opening?.assigned === false) return;
  const t = current()!;
  // Signed stream URLs expire: one more try with a fresh one. Once: the fresh one is in `prefetched`
  // too, and going by that alone a file that will not load asked for addresses for ever, the player
  // stuck on it.
  if (prefetched.has(t.id) && freshTried !== t.id) {
    freshTried = t.id;
    prefetched.delete(t.id);
    const at = audio.currentTime;
    void loadAt(get().index, true, 0, { position: at });
    return;
  }
  wouldNotPlay(t, get().index, loadSeq, new Error(audio.error?.message || tr().player.cantPlay(t.title)));
});

// --------------------------------------------------------------- media keys

// The iPhone's lock screen is the native player's (remote.ts): WebKit is told nothing, so that its
// own player never has a say there. The native one was losing its place on the lock screen.
function updateMediaSession(t: Track) {
  if (isIos || !('mediaSession' in navigator)) return;
  const art = trackCover(t, 400);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title + (t.version ? ` (${t.version})` : ''),
    artist: artistNames(t),
    album: t.albums?.[0]?.title || '',
    artwork: art ? [{ src: art, sizes: '400x400', type: 'image/jpeg' }] : [],
  });
}

if (!isIos && 'mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => toggle());
  ms.setActionHandler('pause', () => toggle());
  ms.setActionHandler('nexttrack', () => next(true));
  ms.setActionHandler('previoustrack', () => prev());
  ms.setActionHandler('seekto', (d) => d.seekTime !== undefined && seek(d.seekTime));
  // Only the track actions are offered (not every browser knows these).
  for (const action of ['seekbackward', 'seekforward'] as const) {
    try {
      ms.setActionHandler(action, null);
    } catch {
      /* unsupported action */
    }
  }
}
// Back from the background (the iPhone may have held the page): the wave tops up its queue.
document.addEventListener('visibilitychange', () => !document.hidden && get().source?.kind === 'wave' && fillWave());

// The iPhone's lock screen: a native plugin runs it (remote.ts).
if (isIos) import('./remote.ts').then((m) => m.connectRemote());
// A remote shows the other device's volume instead.
if (isIos) import('./volume.ts').then((m) => m.followSystemVolume((volume) => !elsewhere && set({ volume })));

// -------------------------------------------------------------- persistence

function savePrefs() {
  const { volume, repeat, normalize, quality, crossfade, ownMode, rate, keepPitch, autoContinue, automix } = get();
  storage.setItem('player.prefs', JSON.stringify({ volume, repeat, normalize, quality, crossfade, ownMode, rate, keepPitch, autoContinue, automix }));
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const s = get();
    if (!s.queue.length || elsewhere) return;
    const from = Math.max(0, s.index - 20);
    // The wave (My Wave or a station) is kept as such: restored as a plain list it ran dry after
    // the few tracks it had ahead (the user).
    const wave = s.source?.kind === 'wave' ? s.source : undefined;
    storage.setItem(
      'player.session',
      JSON.stringify({ queue: s.queue.slice(from, from + 200), index: s.index - from, title: sourceTitle(s.source), label: labelOf(s.source), wave }),
    );
  }, 1000);
}

/** The account is ready (the app store calls it): a wave restored from the last run tops itself
 * up now, not only once play is pressed, so the first skips find tracks waiting. */
export function warmWave() {
  if (get().source?.kind === 'wave' && engine) fillWave();
}

/** A queue put in place, paused, its track not loaded yet (Play loads it): the last run's, or
 * another device's. A wave goes on from where it was: a new session with Yandex starts with the next fill. */
function placeSession(queue: Track[], index: number, title: string, label?: ListLabel, wave?: Source) {
  listQueue = null;
  if (wave?.kind === 'wave') {
    engine = makeStation(wave);
    set({ queue, index, source: wave, duration: (queue[index].durationMs || 0) / 1000 });
  } else {
    engine = null;
    set({ queue, index, source: { kind: 'list', title, label }, duration: (queue[index].durationMs || 0) / 1000 });
  }
  updateMediaSession(queue[index]);
}

/** Stop playback and pending commands before another account can be shown. */
export async function resetPlayback() {
  beginCommand();
  engine = null;
  elsewhere = null;
  together = null;
  forgetResume();
  setSleep(null);
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  if (mixTimer) clearTimeout(mixTimer);
  mixTimer = null;
  crossLoading = null;
  listQueue = null;
  unshuffled = null;
  albumLevel = null;
  resumeAt = null;
  stale = true;
  listened = 0;
  remoteHistoryAt = 0;
  freshTried = null;
  prefetched.clear();
  audio.pause();
  setLocalAudio(null);
  storage.removeItem('player.session');
  set({ source: null, queue: [], index: -1, position: 0, duration: 0, playing: false, loading: false, shuffle: false, waveStats: null, stream: null, error: null });
  if (isIos) await (audio as unknown as NativeAudio).reset();
  else if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}

/** Restore the last queue (paused) so the app opens where you left off. */
export function restoreSession() {
  try {
    const raw = storage.getItem('player.session');
    if (!raw) return;
    const { queue, index, title, label, wave } = JSON.parse(raw);
    if (!Array.isArray(queue) || !queue[index]) return;
    placeSession(queue, index, title, label, wave);
  } catch {
    /* ignore */
  }
}

// ------------------------------------------- listening together (together/index.ts)

/** How a change came: a press (anyone's tells the room), a track ending by itself (the room's
 * leader alone tells it: every device gets there), the queue growing (a wave filling). */
export type ChangeHow = 'user' | 'natural' | 'queue';

/** In a room: told of every change of what plays here (it tells the others). */
export interface Together {
  changed(what: { playing?: boolean; position?: number }, how: ChangeHow): void;
}
let together: Together | null = null;
/** What the room plays is being put in place here: not a change of this device's to tell. */
let following = false;
/** How the load under way came (next(false): the track ended by itself). */
let loadHow: ChangeHow = 'user';

/** In a room: this device plays the room's music itself (not taken up, nor made a remote, by sync/elsewhere.ts). */
export const inRoom = () => together !== null;

export function setTogether(t: Together | null) {
  together = t;
  // The speed is the room's (1×, nudged by together/); the device's own back after.
  if (!t) applyRate();
}

function shared(what: { playing?: boolean; position?: number }, how: ChangeHow = 'user') {
  if (together && !following && !elsewhere) together.changed(what, how);
}

/** `load` run as a change that came `how` (its loadAt tells the room so, before its first wait). */
function told<T>(how: ChangeHow, load: () => T): T {
  loadHow = how;
  try {
    return load();
  } finally {
    loadHow = 'user';
  }
}

/** Where the audio is now, to the millisecond it can tell (the room's correction needs better than the state's quarter-second). */
export const exactPosition = () => audio.currentTime;

/** The track playing is opening or waiting for data: its place is not to be corrected now. */
export const isSettling = () => opening !== null || get().loading || stale;

/** The room's speed: 1 nudged a little (together/room.ts's correction), the pitch kept. */
export function nudge(rate: number) {
  const el = audio as unknown as { playbackRate: number; defaultPlaybackRate: number; preservesPitch: boolean };
  if (el.playbackRate === rate && el.preservesPitch) return;
  el.preservesPitch = true;
  el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
}

/** The room waits (a friend's own song still going up to his Disk): paused here, not told. */
export function holdForRoom() {
  if (!audio.paused) audio.pause();
}

/** The room's place in the track playing (the correction's seek: not told back). */
export function followSeek(seconds: number) {
  audio.currentTime = Math.max(0, seconds);
  set({ position: audio.currentTime });
}

/**
 * What the room plays, played here (a state come from another member): its queue, its track at
 * `seconds`, playing or paused. The same track goes on where it is (a pause, a seek); another one
 * loads. Not told back to the room. A wave started here goes on filling the queue.
 */
export function follow(s: { queue: Track[]; index: number; title: string }, seconds: number, play: boolean) {
  const t = s.queue[s.index];
  if (!t || elsewhere) return;
  following = true;
  try {
    const cur = current();
    const wave = get().source?.kind === 'wave' && engine ? get().source : null;
    const source = wave ?? { kind: 'list' as const, title: s.title };
    if (cur && String(cur.id) === String(t.id) && !stale && audio.src) {
      set({ queue: s.queue, index: s.index, source });
      if (play && audio.paused && !opening) audio.play().catch(() => {});
      if (!play && !audio.paused) audio.pause();
      if (Math.abs(audio.currentTime - seconds) > 0.4) followSeek(seconds);
      return;
    }
    finishCurrent(false);
    forgetResume();
    if (!wave) engine = null;
    listQueue = null;
    unshuffled = null;
    set({ queue: s.queue, index: s.index, source, shuffle: false, error: null });
    stale = false;
    resumeAt = { id: t.id, seconds };
    void loadAt(s.index, play);
  } finally {
    following = false;
  }
}

// ------------------------------------------- another device (sync/elsewhere.ts)

/** This device is another's remote: what plays there shows here, and the controls go there. */
export interface Elsewhere {
  send(fn: CommandName, args: unknown[]): void;
  /** Something is started here: this device plays its own again. */
  leave(): void;
}
let elsewhere: Elsewhere | null = null;
/** The queue shown is not what the audio holds (another device's, or taken over from one): Play loads its track. */
let stale = false;
/** Where the track taken over from another device starts when it is played. */
let resumeAt: { id: string; seconds: number } | null = null;

export const isElsewhere = () => elsewhere !== null;

/** Becomes (or stops being) another device's remote. This device's own track stops, counted as heard so far. */
export function controlElsewhere(e: Elsewhere | null) {
  if (e && !elsewhere) {
    finishCurrent(false);
    listened = 0;
    forgetResume();
    beginCommand();
    audio.pause();
    stale = true;
    unshuffled = null;
  }
  // The repeat and the volume shown were the other device's: this one's own again.
  if (!e && elsewhere) {
    const own = loadJson<Prefs>('player.prefs', prefs);
    set({ repeat: own.repeat ?? 'off', playing: false, ...(isIos ? {} : { volume: own.volume ?? prefs.volume }) });
    if (isIos) import('./volume.ts').then((m) => m.OniVolume.get().then(({ value }) => !elsewhere && set({ volume: value })).catch(() => {}));
  }
  elsewhere = e;
}

/** What plays on the device this one is the remote of, shown as if it played here. */
export function mirror(s: { queue: Track[]; index: number; source: Source; playing: boolean; position: number; duration: number; shuffle: boolean; repeat: Repeat; volume?: number }) {
  if (!elsewhere) return;
  const t = s.queue[s.index];
  if (t && t.id !== current()?.id) updateMediaSession(t);
  // An older Oni there says no volume: the slider stays where it is.
  const { volume, ...rest } = s;
  set({ ...rest, ...(volume === undefined ? {} : { volume }), loading: false, error: null, stream: null });
}

/**
 * Another device's track here ("continue on another device"): its queue, paused at its place,
 * or playing on from there (`play`: "Play here" while this one was its remote).
 */
export function takeOver(s: { queue: Track[]; index: number; title: string; label?: ListLabel; wave?: Source }, seconds: number, play = false) {
  const t = s.queue[s.index];
  if (!t) return;
  if (!elsewhere) {
    finishCurrent(false);
    listened = 0;
    forgetResume();
    beginCommand();
    audio.pause();
  }
  unshuffled = null;
  placeSession(s.queue, s.index, s.title, s.label, s.wave);
  stale = true;
  resumeAt = { id: t.id, seconds };
  set({ playing: false, loading: false, position: seconds, shuffle: false, error: null, stream: null });
  persistSoon();
  if (play) void loadAt(s.index);
}
