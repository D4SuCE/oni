// Downloaded tracks ("Download" in the track menu), as in the official app: the audio is kept in
// the app's own folder, encrypted (AES-GCM, with a key made once and kept in the app's storage),
// so it plays in Oni without a network but is not a music file anyone can take elsewhere.
// File storage and fetching are the shell's (Transport.files / fetchBytes); this module keeps
// the index of what is downloaded and does the crypto.

import { fromBase64, toBase64 } from '../api/bytes.ts';
import type { Track } from '../api/types.ts';
import type { KeyValueStore } from '../wave/history.ts';
import { trimTrack } from './recent.ts';
import { OfflineCovers } from './offlineCovers.ts';

export interface OfflineFiles {
  write(name: string, data: ArrayBuffer): Promise<void>;
  read(name: string): Promise<ArrayBuffer>;
  remove(name: string): Promise<void>;
  list(): Promise<{ name: string; size: number }[]>;
}

export interface OfflineDeps {
  files: OfflineFiles;
  /** The bytes behind a URL, fetched by the shell (the audio CDN sends no CORS headers). */
  fetchBytes(url: string): Promise<ArrayBuffer>;
  /** Where the track's audio is right now. */
  stream(trackId: string, track: Track): Promise<{ url: string; codec: string; bitrate: number }>;
  store: KeyValueStore;
  crypto: Crypto;
  /** The track's cover (one size, ~30 KB), kept beside it so it shows with no network too. */
  fetchCover?(track: Track): Promise<ArrayBuffer | null>;
  /** The track's lyrics, kept with it so they show with no network too (player/lyrics.ts). */
  fetchLyrics?(track: Track): Promise<unknown>;
  /** The clock (tests run their own). */
  now?(): number;
  /** The store holds what it should: false when the app's database did not open and it started from
   * nothing. Then no file is taken for a leftover and the copy beside the tracks stays as it is. */
  trusted?(): boolean;
}

/**
 * Room for downloads (Settings → Downloads): at most `limit` bytes (0: no limit), and what has
 * not played for `forgetDays` days goes (0: never). Making room, the tracks played longest ago
 * (or downloaded, if never played) go first; the one playing and this session's downloads stay.
 */
export interface SpaceRules {
  limit: number;
  forgetDays: number;
}

export interface OfflineEntry {
  track: Track;
  /** Bytes on disk. */
  size: number;
  /** ms epoch when it was downloaded. */
  at: number;
  codec: string;
  bitrate: number;
  /** Its cover is kept too (`<id>.jpg`). */
  cover?: boolean;
  /** ms epoch when it last played (room is made from those played longest ago). */
  played?: number;
  /** Yandex has taken the track away: this copy is the only one, and making room never takes it. */
  gone?: boolean;
}

const INDEX = 'offline.index.v1';
const KEY = 'offline.key.v1';
const CLEARED = 'offline.cleared.v1';
const SPACE = 'offline.space.v1';
const DAY = 24 * 60 * 60 * 1000;
/** Downloads closer together than this are one session: making room never takes from it (a list
 * bigger than the limit stops instead of eating its own start). */
const SESSION_GAP = 10 * 60 * 1000;
const IV = 12;
const TAG = 16; // AES-GCM authentication tag, bytes
/** A copy of the list and the key beside the tracks: the database going never loses the music. */
const BACKUP = '_library.oni';
/** A clear while IndexedDB was down, and the downloads made afterwards. */
const PENDING_CLEAR = '_pending_clear.oni';
const BACKUP_DELAY = 15_000;

function decodeBackup(raw: ArrayBuffer) {
  const copy: { v?: number; key: string; index: Record<string, OfflineEntry> } = JSON.parse(new TextDecoder().decode(raw));
  // Original backups have no version field.
  if (!copy || (copy.v != null && copy.v !== 1) || typeof copy.key !== 'string' || fromBase64(copy.key).length !== 32 ||
      !copy.index || typeof copy.index !== 'object' || Array.isArray(copy.index) ||
      Object.entries(copy.index).some(([id, entry]) => entry?.track?.id == null || String(entry.track.id) !== id)) {
    throw new Error('Invalid offline library backup');
  }
  return copy;
}

const fileName = (id: string | number) => `${id}.oni`;
const coverName = (id: string | number) => `${id}.jpg`;

/** The type the <audio> element gets for a codec Yandex names. */
export function audioType(codec: string) {
  if (/mp4/.test(codec)) return 'audio/mp4';
  if (/flac/.test(codec)) return 'audio/flac';
  if (/aac/.test(codec)) return 'audio/aac';
  return 'audio/mpeg';
}

export class OfflineLibrary {
  private index: Record<string, OfflineEntry>;
  private key: Promise<CryptoKey> | null = null;
  private busy = new Map<string, Promise<void>>();
  private listeners = new Set<() => void>();
  private deps: OfflineDeps;
  private covers = new OfflineCovers();
  /** Tracks someone else is putting in place (the iPhone's background downloads): their files are
   * not leftovers, even before they are in the index. */
  protect: (id: string) => boolean = () => false;
  /** Tracks to keep whatever the rules say (the one playing). */
  pin: (id: string) => boolean = () => false;
  /** The last download found no room within the limit (a list stops there). */
  full = false;
  private sessionStart = 0;
  private lastAdd = 0;
  private recovered: Promise<void> | null = null;
  private backupTimer: ReturnType<typeof setTimeout> | null = null;
  private backedUp = '';
  private writing = Promise.resolve();
  private cleared: boolean;
  private pendingClear = false;

  constructor(deps: OfflineDeps) {
    this.deps = deps;
    this.cleared = deps.store.getItem(CLEARED) === '1';
    try {
      this.index = JSON.parse(deps.store.getItem(INDEX) || '{}');
    } catch {
      this.index = {};
    }
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private changed() {
    if (this.cleared && Object.keys(this.index).length) {
      this.cleared = false;
      this.deps.store.setItem(CLEARED, '0');
    }
    this.deps.store.setItem(INDEX, JSON.stringify(this.index));
    for (const fn of this.listeners) fn();
    this.backupSoon();
  }

  private trusted() {
    return this.deps.trusted?.() ?? true;
  }

  private backupSoon() {
    if (this.backupTimer) return;
    this.backupTimer = setTimeout(() => {
      this.backupTimer = null;
      void this.saveBackup().catch(() => {});
    }, BACKUP_DELAY);
    (this.backupTimer as { unref?: () => void }).unref?.();
  }

  /** The delayed save and an explicit clear may overlap. Serialize them, reading the live
   * index when each write reaches the front so an older write never wins. */
  saveBackup() {
    const job = this.writing.then(async () => {
      if (!this.trusted() && !this.pendingClear) return;
      if (this.cleared && !this.pendingClear) {
        this.backedUp = '';
        await this.deps.files.remove(BACKUP);
        return;
      }
      const key = this.deps.store.getItem(KEY);
      // A store that opened empty is not proof of an intentional clear.
      if (!key || (!this.pendingClear && !Object.keys(this.index).length)) return;
      const text = JSON.stringify({ v: 1, key, index: this.index });
      if (text === this.backedUp) return;
      await this.deps.files.write(this.pendingClear ? PENDING_CLEAR : BACKUP, new TextEncoder().encode(text).buffer as ArrayBuffer);
      this.backedUp = text;
    });
    this.writing = job.catch(() => {});
    return job;
  }

  /** Mark intentional emptiness immediately, even if the backup file is temporarily busy.
   * Keep the key in the database: a background transfer may still be using it. */
  private markEmpty() {
    if (!this.trusted()) return;
    this.cleared = true;
    this.deps.store.setItem(CLEARED, '1');
  }

  /** Before anything else: a list or a key gone from the store comes back from the copy. */
  private recover() {
    return (this.recovered ??= this.readBackup().catch((e) => {
      this.recovered = null;
      throw e;
    }));
  }

  private async readBackup() {
    const empty = !Object.keys(this.index).length;
    const key = this.deps.store.getItem(KEY);
    if (this.cleared || (!empty && key)) return;
    let raw: ArrayBuffer;
    try {
      raw = await this.deps.files.read(BACKUP);
    } catch (e) {
      // Only a successful listing can distinguish a new installation from a busy file.
      // Generating a fresh key now could overwrite the only copy of the previous one.
      const files = await this.deps.files.list();
      if (files.some((f) => f.name === BACKUP)) throw e;
      if (!files.some((f) => f.name === PENDING_CLEAR)) return;
      raw = await this.deps.files.read(PENDING_CLEAR);
    }
    const copy = decodeBackup(raw);
    const back = empty && Object.keys(copy.index).length > 0;
    // The list's files are sealed with its key: a key made since sealed nothing of them.
    if (back || !key) {
      this.deps.store.setItem(KEY, copy.key);
      if (this.deps.store.getItem(KEY) !== copy.key) throw new Error('Could not restore the offline key');
    }
    if (back) {
      this.index = copy.index;
      this.changed();
    }
  }

  /** Called after every change (a download starts or ends, a track is removed). */
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private cryptoKey() {
    this.key ??= (async () => {
      await this.recover();
      let raw = this.deps.store.getItem(KEY);
      if (!raw) {
        raw = toBase64(this.deps.crypto.getRandomValues(new Uint8Array(32)));
        this.deps.store.setItem(KEY, raw);
      }
      return this.deps.crypto.subtle.importKey('raw', fromBase64(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
    })().catch((e) => {
      // A locked file can become readable in this session.
      this.key = null;
      throw e;
    });
    return this.key;
  }

  has(id: string | number) {
    return Boolean(this.index[String(id)]);
  }

  entry(id: string | number): OfflineEntry | undefined {
    return this.index[String(id)];
  }

  /** The key, base64, for the iPhone's native side: it seals background downloads and opens
   * downloaded tracks itself (AES-GCM, the same file: nonce, then ciphertext and tag), so the
   * audio never crosses the bridge as text. */
  async rawKey() {
    await this.cryptoKey();
    return this.deps.store.getItem(KEY)!;
  }

  /** A file already sealed with this key and put in place by someone else (the iPhone's native
   * side): only its index entry is new. */
  adopt(track: Track, size: number, codec: string, bitrate: number) {
    this.index[String(track.id)] = { track: trimTrack(track), size, at: this.now(), codec, bitrate };
    this.changed();
    void this.finishDownload(track).catch(() => this.backupSoon());
    void this.added();
  }

  isDownloading(id: string | number) {
    return this.busy.has(String(id));
  }

  /** Newest first. */
  entries(): OfflineEntry[] {
    return Object.values(this.index).sort((a, b) => b.at - a.at);
  }

  totalSize() {
    return Object.values(this.index).reduce((n, e) => n + e.size, 0);
  }

  /** Downloads one track; a second call while it runs waits for the same download. */
  download(track: Track): Promise<void> {
    const id = String(track.id);
    if (this.index[id]) return Promise.resolve();
    const running = this.busy.get(id);
    if (running) return running;
    const job = (async () => {
      const { url, codec, bitrate } = await this.deps.stream(id, track);
      await this.seal(track, await this.deps.fetchBytes(url), codec, bitrate);
      await this.finishDownload(track);
      this.deps.fetchLyrics?.(track).catch(() => {}); // none, or no network: the track is kept all the same
    })().finally(() => {
      this.busy.delete(id);
      this.changed();
    });
    this.busy.set(id, job);
    this.changed();
    return job;
  }

  /**
   * Keeps audio fetched elsewhere (the iPhone's background downloads): encrypted on disk and in
   * the index, as `download` keeps what it fetches.
   */
  async keep(track: Track, audio: ArrayBuffer, codec: string, bitrate: number) {
    await this.seal(track, audio, codec, bitrate);
    this.changed();
    await this.finishDownload(track);
    this.deps.fetchLyrics?.(track).catch(() => {});
  }

  private async finishDownload(track: Track) {
    try {
      await this.saveCover(track);
    } finally {
      // When the old DB comes back, the fallback store cannot replace its index.
      if (this.pendingClear) await this.saveBackup();
    }
  }

  /** Keeps the track's cover beside it; without one (or with no network) it simply has none. */
  private async saveCover(track: Track) {
    const id = String(track.id);
    if (!this.deps.fetchCover || !this.index[id] || this.index[id].cover) return;
    const data = await this.deps.fetchCover(track).catch(() => null);
    const entry = this.index[id];
    if (!data || !entry) return;
    await this.deps.files.write(coverName(id), data);
    if (this.index[id] !== entry) return;
    entry.cover = true;
    this.changed();
  }

  /** Covers for tracks downloaded before covers were kept, a few at a time (with a network). */
  async fillCovers(parallel = 3) {
    const todo = Object.values(this.index).filter((e) => !e.cover).map((e) => e.track);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) await this.saveCover(todo[next++]).catch(() => {});
    };
    await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, worker));
  }

  /** The kept cover, for an <img>; null where there is none. */
  coverUrl(id: string | number, signal?: AbortSignal): Promise<string | null> {
    const key = String(id);
    if (!this.index[key]?.cover) return Promise.resolve(null);
    return this.covers.get(key, () => this.deps.files.read(coverName(key)), signal);
  }

  private async seal(track: Track, audio: ArrayBuffer, codec: string, bitrate: number) {
    const id = String(track.id);
    const iv = this.deps.crypto.getRandomValues(new Uint8Array(IV));
    const sealed = new Uint8Array(await this.deps.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.cryptoKey(), audio));
    const file = new Uint8Array(IV + sealed.length);
    file.set(iv);
    file.set(sealed, IV);
    await this.deps.files.write(fileName(id), file.buffer);
    this.index[id] = { track: trimTrack(track), size: file.length, at: this.now(), codec, bitrate };
    await this.added();
  }

  // ------------------------------------------------------------------ room

  space(): SpaceRules {
    try {
      return { limit: 0, forgetDays: 0, ...JSON.parse(this.deps.store.getItem(SPACE) || '{}') };
    } catch {
      return { limit: 0, forgetDays: 0 };
    }
  }

  /** It played now: the last to go when room is made. */
  touch(id: string | number) {
    const e = this.index[String(id)];
    if (!e) return;
    e.played = this.now();
    this.deps.store.setItem(INDEX, JSON.stringify(this.index));
  }

  private kept(e: OfflineEntry) {
    const id = String(e.track.id);
    return Boolean(e.gone) || this.pin(id) || this.protect(id) || this.busy.has(id) || (this.sessionStart > 0 && e.at >= this.sessionStart);
  }

  /** A list seen online says Yandex has taken these away: their copies stay whatever the rules. */
  keepGone(tracks: Track[]) {
    let changed = false;
    for (const t of tracks) {
      const e = t.available === false ? this.index[String(t.id)] : undefined;
      if (e && !e.gone) changed = e.gone = true;
    }
    if (changed) this.changed();
  }

  /** What `rules` would remove now: the long unplayed, then the longest unplayed down to the limit. */
  plan(rules: SpaceRules): OfflineEntry[] {
    const lastUse = (e: OfflineEntry) => e.played ?? e.at;
    const free = Object.values(this.index)
      .filter((e) => !this.kept(e))
      .sort((a, b) => lastUse(a) - lastUse(b));
    const cutoff = this.now() - rules.forgetDays * DAY;
    const out = rules.forgetDays ? free.filter((e) => lastUse(e) < cutoff) : [];
    if (rules.limit) {
      let total = this.totalSize() - out.reduce((n, e) => n + e.size, 0);
      for (const e of free) {
        if (total <= rules.limit) break;
        if (out.includes(e)) continue;
        out.push(e);
        total -= e.size;
      }
    }
    return out;
  }

  /** New rules, applied at once; resolves how many tracks went. */
  async setSpace(rules: SpaceRules) {
    this.deps.store.setItem(SPACE, JSON.stringify(rules));
    return this.sweep();
  }

  /** The rules applied (on start, and after each download); resolves how many tracks went. */
  async sweep() {
    // The fallback list can be missing recently downloaded or protected tracks.
    if (!this.trusted()) return 0;
    const rules = this.space();
    const out = this.plan(rules);
    for (const e of out) await this.remove(e.track.id);
    const was = this.full;
    this.full = Boolean(rules.limit) && this.totalSize() > rules.limit;
    // Told when it comes to the limit (the iPhone's background lists stop then).
    if (this.full !== was) this.changed();
    return out.length;
  }

  /** A track came in: it belongs to the session, and room is made for it. */
  private async added() {
    const now = this.now();
    if (!this.sessionStart || now - this.lastAdd > SESSION_GAP) this.sessionStart = now;
    this.lastAdd = now;
    await this.sweep();
  }

  /**
   * Downloads in the order given what is not there yet. Progress counts the whole list, the part
   * already downloaded included, so a resumed download shows where it is. `stop` ends it after
   * the tracks under way.
   */
  async downloadAll(tracks: Track[], progress?: (done: number, total: number) => void, parallel = 2, stop?: () => boolean): Promise<number> {
    const playable = tracks.filter((t) => t.available !== false);
    const todo = playable.filter((t) => !this.has(t.id));
    this.full = false;
    let done = playable.length - todo.length;
    let failed = 0;
    let next = 0;
    const worker = async () => {
      // At the limit with nothing left to make room from: the list stops there.
      while (next < todo.length && !stop?.() && !this.full) {
        const t = todo[next++];
        try {
          await this.download(t);
        } catch {
          failed++;
        }
        progress?.(++done, playable.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, worker));
    return failed;
  }

  /** The decrypted audio, ready for an <audio> element. */
  async open(id: string | number): Promise<{ blob: Blob; entry: OfflineEntry }> {
    const entry = this.index[String(id)];
    if (!entry) throw new Error('not downloaded');
    const file = new Uint8Array(await this.deps.files.read(fileName(id)));
    const audio = await this.deps.crypto.subtle.decrypt({ name: 'AES-GCM', iv: file.subarray(0, IV) }, await this.cryptoKey(), file.subarray(IV));
    return { blob: new Blob([audio], { type: audioType(entry.codec) }), entry };
  }

  /** Before deleting the last audio file in a fallback session, leave proof in its folder.
   * Without it a restored IndexedDB cannot tell a genuine clear from a temporarily empty list.
   * A failed marker write leaves the audio and its index intact. */
  private async prepareClear() {
    if (this.pendingClear) return;
    const key = this.deps.store.getItem(KEY);
    if (!key) throw new Error('No offline key');
    const text = JSON.stringify({ v: 1, key, index: {} });
    await this.deps.files.write(PENDING_CLEAR, new TextEncoder().encode(text).buffer as ArrayBuffer);
    this.pendingClear = true;
    this.backedUp = text;
  }

  async remove(id: string | number) {
    if (!this.index[String(id)]) return;
    const cover = this.index[String(id)].cover;
    if (!this.trusted() && Object.keys(this.index).length === 1) await this.prepareClear();
    delete this.index[String(id)];
    this.covers.remove(String(id));
    const empty = !Object.keys(this.index).length;
    if (empty) this.markEmpty();
    this.changed();
    if (empty) await this.saveBackup().catch(() => this.backupSoon());
    await this.deps.files.remove(fileName(id)).catch(() => {});
    if (cover) await this.deps.files.remove(coverName(id)).catch(() => {});
  }

  async removeAll() {
    const ids = Object.keys(this.index);
    const covers = ids.filter((id) => this.index[id].cover);
    if (ids.length && !this.trusted()) await this.prepareClear();
    this.index = {};
    this.covers.clear();
    this.markEmpty();
    this.changed();
    await this.saveBackup().catch(() => this.backupSoon());
    await Promise.all(ids.map((id) => this.deps.files.remove(fileName(id)).catch(() => {})));
    await Promise.all(covers.map((id) => this.deps.files.remove(coverName(id)).catch(() => {})));
  }

  /** Drops index entries whose file is gone, and files nothing points to (an interrupted download). */
  async reconcile() {
    await this.recover();
    const listed = await this.deps.files.list().catch(() => null);
    if (!listed) return;
    const pending = listed.some((f) => f.name === PENDING_CLEAR);
    const files = listed.filter((f) => f.name !== BACKUP && f.name !== PENDING_CLEAR);
    // A folder that reads empty under a list of tracks says nothing (it could not be read, say):
    // believed, the list went, and the files with it at the next start.
    if (!files.length && !pending) return this.backupSoon();
    const onDisk = new Set(files.map((f) => f.name));
    let changed = false;
    if (pending) {
      const copy = decodeBackup(await this.deps.files.read(PENDING_CLEAR));
      if (copy.key !== this.deps.store.getItem(KEY)) throw new Error('Offline library keys differ');
      this.pendingClear = !this.trusted();
      for (const [id, entry] of Object.entries(copy.index)) {
        if (onDisk.has(fileName(id)) && (!this.index[id] || entry.at > this.index[id].at)) {
          this.index[id] = entry;
          changed = true;
        }
      }
    }
    for (const id of Object.keys(this.index)) {
      if (!onDisk.has(fileName(id))) {
        delete this.index[id];
        this.covers.remove(id);
        changed = true;
      } else if (this.index[id].cover && !onDisk.has(coverName(id))) {
        this.index[id].cover = false;
        this.covers.remove(id);
        changed = true;
      }
    }
    // A copy may be a few seconds behind the actual downloads. An unlisted sealed file
    // and its cover can be the only copies. Only a file too short even for the IV and
    // authentication tag is certainly incomplete, including on subsequent restarts.
    if (this.trusted() && Object.keys(this.index).length) {
      for (const f of files) {
        if (!f.name.endsWith('.oni') || !(f.size < IV + TAG)) continue;
        const id = f.name.slice(0, -4);
        if (!this.index[id] && !this.busy.has(id) && !this.protect(id)) await this.deps.files.remove(f.name).catch(() => {});
      }
    }
    // Use the actual files, not a blanket clear: the old DB may know more than the
    // fallback list did. Keep the marker until both the DB and its copy are updated.
    if (pending && !Object.keys(this.index).length) this.markEmpty();
    if (changed) this.changed();
    if (pending && this.trusted()) {
      await this.saveBackup();
      await this.deps.files.remove(PENDING_CLEAR);
    }
    this.backupSoon();
  }
}
