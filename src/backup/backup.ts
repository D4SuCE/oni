// A backup of the library on Yandex Disk (the user, 26.10.2026: "now it looks reasonable"): once a
// day the playlists — their names, descriptions and tracks in order — and Liked go to Oni's folder
// on the user's Disk, as backup/<date>.<device>.json; the last fortnight is kept. From Settings a playlist
// of one comes back (as a new playlist "… (copy of <date>)") or Liked gets back what left it.
// Then (the user: "keep the likes, add the downloaded list, and the uploads by playlist as the
// songs themselves"): each device's downloaded tracks, as a list to download again, and the user's
// own uploaded mp3s as files, so a playlist whose uploads are gone from Yandex comes back with them.
// Only private files go into the archive. Public copies have a separate lifetime (share/owner.ts).
// Devices write separate day files, merged on read, so simultaneous backups can never replace
// each other's downloads. Old YYYY-MM-DD.json files and their audio are still readable.

import { api, storage, transport } from '../api/client.ts';
import type { Playlist, Track } from '../api/types.ts';
import { offline } from '../player/player.ts';
import { trimTrack } from '../player/recent.ts';
import { withTitle } from '../share/id3.ts';
import { visible } from '../share/mark.ts';
import { fileOf, isUpload, sendUpload, tracksOf } from '../share/owner.ts';
import { fileName, LEGACY_SHARED } from '../share/shared.ts';
import { disk, thisDevice } from '../sync/index.ts';
import { audioId, sweepUploads } from './sweep.ts';

export const FOLDER = 'backup';
const AUDIO = `${FOLDER}/audio`;
const KEEP = 14;
const DONE = 'backup.day';

export interface BackupItem {
  id: string;
  albumId?: number;
  /** A friend's upload downloaded here (src/share): Yandex does not know it, so the track itself is
   * kept, to download it from the friend's Disk again (not in the copies before 28.10.2026). */
  track?: Track;
}

/** An uploaded mp3 kept as a file: where (the first file is the one restored from; the copies made
 * before 27.10.2026 had one in each of its playlists' folders). */
export interface BackupUpload {
  title: string;
  artists: string[];
  files: string[];
  /** Metadata of the first file. Older archives have only paths. */
  size?: number;
  md5?: string;
}

export interface Backup {
  v: 1;
  at: number;
  likes: string[];
  playlists: { kind: number | string; title: string; description?: string; tracks: BackupItem[] }[];
  /** Downloaded tracks, by device id: each device writes its own list (not in the first copies). */
  downloads?: Record<string, { platform: string; tracks: BackupItem[] }>;
  /** Own uploads kept as files, by track id (not in the first copies). */
  uploads?: Record<string, BackupUpload>;
}

/** "2026-10-26": a file a day. */
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const itemOf = (key: string): BackupItem => {
  const [id, album] = key.split(':');
  return album ? { id, albumId: Number(album) } : { id };
};

const itemOfTrack = (t: Track): BackupItem => {
  if (t.share) return { id: String(t.id), track: trimTrack(t) };
  const album = t.albums?.[0]?.id;
  return album ? { id: String(t.id), albumId: Number(album) } : { id: String(t.id) };
};

/** A Track enough to add to a playlist or ask Yandex about. */
const asTrack = (x: BackupItem) => ({ id: x.id, albums: x.albumId ? [{ id: x.albumId }] : [] }) as unknown as Track;

/** A friend's upload's id (share/shared.ts, asTrack). */
const isFriends = (id: string) => id.startsWith('share-');

const keyOf = (x: BackupItem) => (x.albumId ? `${x.id}:${x.albumId}` : x.id);

/** Uploading to Yandex again (a playlist's uploads gone from it) takes the file's bytes. */
const canUploadAgain = () => Boolean(transport.canUpload && transport.fetchBytes);

/** The library as it is now; with the own uploads met in the playlists. */
async function take(now: number, check = () => {}) {
  const likes = await api.likedTrackKeys();
  check();
  const playlists: Backup['playlists'] = [];
  const uploads: Track[] = [];
  for (const pl of await api.playlists()) {
    check();
    const tracks = await tracksOf(pl, check);
    playlists.push({ kind: pl.kind, title: pl.title, description: visible(pl.description) || undefined, tracks: tracks.map(itemOfTrack) });
    uploads.push(...tracks.filter(isUpload));
  }
  const downloads = offline ? { [thisDevice.id]: { platform: thisDevice.platform, tracks: offline.entries().map((e) => itemOfTrack(e.track)) } } : {};
  const backup: Backup = { v: 1, at: now, likes, playlists, downloads };
  return { backup, uploads };
}

/** The library as it is now (the files of the uploads not sent). */
export async function snapshot(now = Date.now()): Promise<Backup> {
  return (await take(now, sessionCheck())).backup;
}

type AudioInfo = { size: number; md5?: string };

function usable(file?: AudioInfo): file is AudioInfo {
  return Boolean(file && Number.isSafeInteger(file.size) && file.size > 0);
}

function verifyAudio(file: AudioInfo | undefined, expected?: Partial<AudioInfo>): asserts file is AudioInfo {
  if (!usable(file) || (expected?.size !== undefined && file.size !== expected.size) || (expected?.md5 && file.md5 !== expected.md5)) {
    throw new Error('Backup audio verification failed');
  }
}

async function audioFiles(folder: string) {
  return new Map((await disk.folder(folder)).map((file) => [file.name, file]));
}

/** Both devices can race for the same name. An ambiguous result is useful only
 * if the permanent file already has the source's exact size and Disk hash. */
async function copyAudio(from: string, path: string, file: AudioInfo, check: () => void) {
  try {
    await disk.copy(from, path, false);
  } catch (e) {
    check();
    if (!file.md5) throw e;
    const slash = path.lastIndexOf('/');
    const found = (await audioFiles(path.slice(0, slash))).get(path.slice(slash + 1));
    check();
    if (!found) throw e;
    verifyAudio(found, file);
  }
}

/** A Music transfer may leave partial bytes. Never let a retry or the other device
 * see those bytes under the permanent name. Only our own temporary file can go. */
async function stageUpload(pool: string, id: string, path: string, exists: boolean, check: () => void): Promise<AudioInfo> {
  const temp = `${pool}/staging`;
  const name = `${crypto.randomUUID()}.mp3`;
  const from = `${temp}/${name}`;
  try {
    await sendUpload(from, id);
    check();
    const file = (await audioFiles(temp)).get(name);
    check();
    verifyAudio(file);
    if (!exists) await copyAudio(from, path, file, check);
    return file;
  } finally {
    check();
    await disk.remove(from);
  }
}

/** Before consolidation, each playlist had its own directory of uploaded songs. */
const oldAudio = (path: string) => path.startsWith('backup/uploads/') &&
  path.split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes('\\')) && /\.mp3$/i.test(path);

const privateAudio = (path: string, id: string) => path.startsWith(AUDIO + '/') && audioId(path.slice(AUDIO.length + 1)) === id;

// Metadata belongs to the first path. A later 3.8.2 file can contribute its old fallback
// without superseding a private copy whose size and checksum we already know.
function confidence(id: string, entry: BackupUpload) {
  return entry.files[0] && privateAudio(entry.files[0], id) ? (entry.md5 ? 3 : entry.size ? 2 : 1) : 0;
}

/** Keep the old source intact, even if a copy is interrupted. Old archives still refer to it. */
export async function keepUploads(met: Track[], before: Backup['uploads'] = {}, pool = AUDIO, check = sessionCheck(), retiring = new Set<string>()): Promise<Record<string, BackupUpload>> {
  const out: Record<string, BackupUpload> = {};
  if (!met.length) return out;
  check();
  await disk.mkdir(pool);
  check();
  const there = await audioFiles(pool);
  const old = new Map<string, Awaited<ReturnType<typeof audioFiles>>>();
  let staged = false;
  for (const t of met) {
    check();
    const id = String(t.id);
    if (!/^[\w-]+$/.test(id) || id === '__proto__') throw new Error('Invalid upload id');
    if (Object.hasOwn(out, id)) continue;
    const name = fileOf(t);
    const previous = before[id];
    const prior = previous?.files[0];
    const preferred = pool === AUDIO && prior && privateAudio(prior, id) ? prior : `${pool}/${name}`;
    // A cleaner may already have passed its last check, or may have crashed with
    // a delete still in flight. Never reuse that path, even if the file is there.
    const path = retiring.has(preferred) ? `${pool}/${id}.${crypto.randomUUID()}.mp3` : preferred;
    let expected: AudioInfo | undefined;
    const existing = there.get(path.slice(pool.length + 1));
    if (existing) verifyAudio(existing);
    if (existing && previous?.files[0] === path) {
      verifyAudio(existing, previous);
      expected = existing;
    } else {
      // A file without a confirmed day may be the result of an interrupted copy.
      // Compare it to the old audio or a fresh transfer before adopting it.
      const sources = new Set(previous?.files);
      if (pool === AUDIO && previous) sources.add(`${LEGACY_SHARED}/${name}`);
      for (const from of sources) {
        if (from === path || (pool === AUDIO && from !== `${LEGACY_SHARED}/${name}` && !oldAudio(from) && !privateAudio(from, id))) continue;
        const dir = from.slice(0, from.lastIndexOf('/'));
        check();
        if (!old.has(dir)) old.set(dir, await audioFiles(dir));
        check();
        const file = old.get(dir)!.get(from.slice(dir.length + 1));
        if (!usable(file)) continue;
        if (previous?.md5 || previous?.size) verifyAudio(file, previous);
        // A conflict or timeout cannot authorize a second write over someone else's file.
        if (!existing) await copyAudio(from, path, file, check);
        expected = file;
        break;
      }
      if (!expected) {
        check();
        if (!staged) await disk.mkdir(`${pool}/staging`);
        staged = true;
        check();
        expected = await stageUpload(pool, id, path, Boolean(existing), check);
      }
    }
    out[id] = { title: t.title, artists: (t.artists ?? []).map((a) => a.name), files: [path], size: expected.size, md5: expected.md5 };
  }
  check();
  // One listing verifies the whole set, including files copied from older archives.
  const final = await audioFiles(pool);
  check();
  for (const info of Object.values(out)) verifyAudio(final.get(info.files[0].slice(pool.length + 1)), info);
  return out;
}

let generation = 0;
let working: Promise<boolean> | null = null;

/** Invalidate pending work immediately. Requests already sent are not repeated on another Disk. */
export function stopBackup() {
  generation++;
  working = null;
}

function sessionCheck(token = generation) {
  return () => {
    if (generation !== token) throw new Error('Backup stopped');
  };
}

export function backUp(now = Date.now()) {
  if (transport.testMode) return Promise.resolve(false);
  const token = generation;
  working ??= writeDay(now, sessionCheck(token)).finally(() => {
    if (generation === token) working = null;
  });
  return working;
}

const dayFile = /^(\d{4}-\d{2}-\d{2})(?:\.[\w-]+)?\.json$/;
async function catalog() {
  const dates = new Map<string, string[]>();
  for (const { name } of await disk.folder(FOLDER)) {
    const day = dayFile.exec(name)?.[1];
    if (!day) continue;
    if (!dates.has(day)) dates.set(day, []);
    dates.get(day)!.push(name);
  }
  return dates;
}

// Disk has no transaction combining the JSON snapshot and the audio it references.
// Announce a write before selecting MP3s, a cleanup before its final catalog read.
// Whichever arrives second sees the other: either skip deletion or use a fresh path.
// Markers are unique per operation. Never expire a different device's marker on a
// timer: it can still have an outstanding request, even after a long interruption.
async function announce(kind: 'writing' | 'removing', items: Set<string>, check: () => void) {
  const name = `${kind}-${crypto.randomUUID()}.pending`;
  const path = `${FOLDER}/${name}`;
  const body = JSON.stringify([...items]);
  check();
  await disk.write(path, body, false);
  check();
  const files = await disk.folder(FOLDER);
  check();
  if (!files.some((f) => f.name === name) || await disk.read(path) !== body) throw new Error('Backup marker not confirmed');
  const opposite = kind === 'writing' ? 'removing-' : 'writing-';
  const other = new Set<string>();
  for (const f of files) {
    if (!f.name.startsWith(opposite) || !/^[\w-]+\.pending$/.test(f.name)) continue;
    check();
    const raw = await disk.readOptional(`${FOLDER}/${f.name}`);
    if (raw === null) continue; // already finished, before we read the catalog or select audio
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.every((item) => typeof item === 'string')) throw new Error('Invalid backup marker');
    for (const item of entries) other.add(item);
  }
  check();
  return { other, finish: async () => { check(); await disk.remove(path); } };
}

async function writeDay(now: number, check: () => void) {
  const day = dayOf(now);
  // 3.8.2 stored only the date. Its success cannot stand in for today's private archive.
  const name = `${day}.${thisDevice.id}.json`;
  if (storage.getItem(DONE) === name) return false;
  await disk.mkdir(FOLDER);
  check();
  const dates = await catalog();
  const days = [...dates.keys()].sort().reverse();
  // A read error (including invalid JSON or a newer format) must never be treated as absence.
  check();
  const last = days.length ? await readFiles(dates.get(days[0])!) : null;
  check();
  if (dates.get(day)?.includes(name)) return false;
  const { backup, uploads } = await take(now, check);
  check();
  const writing = uploads.length ? await announce('writing', new Set(uploads.map((t) => String(t.id))), check) : null;
  let committing = false;
  try {
    backup.uploads = await keepUploads(uploads, last?.uploads, AUDIO, check, writing?.other);
    check();
    committing = true;
    await disk.write(`${FOLDER}/${name}`, JSON.stringify(backup), false);
    check();
    // Do not prune anything unless this device can read back what it just wrote.
    const verified = await readFiles([name]);
    check();
    if (JSON.stringify(verified) !== JSON.stringify(backup)) throw new Error('Backup verification failed');
    committing = false;
  } finally {
    // An ambiguous write could still complete on the server. Keep its references pinned.
    if (!committing) await writing?.finish();
  }
  check();
  const old = days.filter((d) => d !== day).slice(KEEP - 1).filter((d) => d < day);
  // Read every affected archive before pruning anything. A corrupt older file may
  // be the only reference to an upload; preserve it and do not claim success.
  const kept = [backup];
  const expired = new Set<string>();
  const prune: string[] = [];
  if (old.length) {
    for (const d of days) {
      for (const file of dates.get(d)!) {
        check();
        const raw = await disk.readOptional(`${FOLDER}/${file}`);
        check();
        if (raw === null) {
          // The other device can finish pruning while this one commits its snapshot.
          // Only a second listing can confirm that an expired file is already gone.
          if (old.includes(d) && !(await catalog()).get(d)?.includes(file)) continue;
          throw new Error('Missing backup');
        }
        const copy = parseBackup(raw);
        if (old.includes(d)) {
          prune.push(file);
          for (const [id, info] of Object.entries(copy.uploads ?? {})) {
            for (const path of info.files) if (privateAudio(path, id)) expired.add(path.slice(AUDIO.length + 1));
          }
        } else kept.push(copy);
      }
    }
  }
  for (const file of prune) {
    check();
    await disk.remove(`${FOLDER}/${file}`);
  }
  if (expired.size) {
    const targets = new Set<string>();
    check();
    await sweepUploads({
      folder: async (path) => (await disk.folder(path)).filter((f) => expired.has(f.name)),
      folders: async () => [],
      remove: async (path) => { targets.add(path); },
    }, kept, new Set(uploads.map((t) => String(t.id))), { pool: AUDIO });
    if (targets.size) {
      const removing = await announce('removing', targets, check);
      // A writer either still has a pending marker or committed its day by now.
      const known = new Set([name, ...days.filter((d) => !old.includes(d)).flatMap((d) => dates.get(d)!)]);
      const current = await catalog();
      for (const names of current.values()) {
        for (const file of names) {
          if (known.has(file)) continue;
          check();
          for (const id of Object.keys((await readFiles([file])).uploads ?? {})) removing.other.add(id);
        }
      }
      for (const path of targets) {
        const id = audioId(path.slice(AUDIO.length + 1));
        if (!id || removing.other.has(id)) continue;
        check();
        await disk.remove(path);
      }
      // A delayed DELETE must never affect a writer that started after a timeout.
      await removing.finish();
    }
  }
  check();
  storage.setItem(DONE, name);
  return true;
}

/** One row per day, including the single-file backups from earlier versions. */
export async function list(): Promise<string[]> {
  const check = sessionCheck();
  const dates = await catalog();
  check();
  return [...dates.keys()].sort().reverse();
}

function parseBackup(text: string): Backup {
  const b = JSON.parse(text) as Backup;
  if (b?.v !== 1 || !Number.isFinite(b.at) || !Array.isArray(b.likes) || !Array.isArray(b.playlists) ||
      !b.playlists.every((p) => Array.isArray(p?.tracks)) ||
      (b.downloads !== undefined && (!b.downloads || typeof b.downloads !== 'object' || Array.isArray(b.downloads) ||
        !Object.values(b.downloads).every((d) => Array.isArray(d?.tracks)))) ||
      (b.uploads !== undefined && (!b.uploads || typeof b.uploads !== 'object' || Array.isArray(b.uploads) ||
        !Object.values(b.uploads).every((u) => Array.isArray(u?.files) && u.files.every((path) => typeof path === 'string') &&
          (u.size === undefined || (Number.isSafeInteger(u.size) && u.size > 0)) && (u.md5 === undefined || typeof u.md5 === 'string'))))) {
    throw new Error('Not a backup of Oni');
  }
  return b;
}

async function readFiles(files: string[]) {
  if (!files.length) throw new Error('No backup for that day');
  const copies = await Promise.all(files.map(async (name) => parseBackup(await disk.read(`${FOLDER}/${name}`))));
  if (copies.length === 1) return copies[0];
  copies.sort((a, b) => a.at - b.at);
  const merged: Backup = { ...copies[copies.length - 1], downloads: {}, uploads: {} };
  for (const copy of copies) {
    Object.assign(merged.downloads!, copy.downloads);
    // A same-day private copy and its 3.8.2 source can both be needed for recovery.
    for (const [id, upload] of Object.entries(copy.uploads ?? {})) {
      const prior = merged.uploads![id];
      const best = prior && confidence(id, prior) > confidence(id, upload) ? prior : upload;
      const paths = new Set([...best.files, ...upload.files, ...(prior?.files ?? [])]);
      merged.uploads![id] = { ...best, title: upload.title, artists: upload.artists, files: [...paths] };
    }
  }
  return merged;
}

export async function read(day: string): Promise<Backup> {
  const check = sessionCheck();
  const dates = await catalog();
  check();
  const copy = await readFiles(dates.get(day) ?? []);
  check();
  return copy;
}

/** A playlist of a copy, as a new playlist (the one there now is left as it is). Own uploads Yandex
 * no longer has are uploaded again from their files (they join at the end, as Yandex takes them
 * in); `lost`: the uploads that could not come back. */
export async function restorePlaylist(b: Backup, kind: number | string, title: string): Promise<Playlist & { lost?: number }> {
  const check = sessionCheck();
  const pl = b.playlists.find((p) => String(p.kind) === String(kind));
  if (!pl) throw new Error('no such playlist in the copy');
  const own = pl.tracks.filter((x) => b.uploads?.[x.id]);
  const alive = new Set(own.length ? (await api.tracks(own.map((x) => x.id))).filter((t) => t.available !== false).map((t) => String(t.id)) : []);
  check();
  const gone = own.filter((x) => !alive.has(x.id));
  let made = await api.createPlaylist(title);
  check();
  if (pl.description) {
    made = await api.setPlaylistDescription(made.kind, pl.description);
    check();
  }
  const tracks = pl.tracks.filter((x) => !gone.includes(x)).map(asTrack);
  for (let i = 0; i < tracks.length; i += 100) {
    made = await api.addToPlaylist(made, tracks.slice(i, i + 100), made.trackCount ?? i);
    check();
  }
  let lost = 0;
  const archiveFiles = new Map<string, Awaited<ReturnType<typeof audioFiles>>>();
  for (const x of gone) {
    const u = b.uploads![x.id];
    try {
      if (!canUploadAgain()) throw new Error('no uploads here');
      // Older versions consolidated uploads, so the archived path can predate the current file.
      let data: ArrayBuffer | null = null;
      if (!/^[\w-]+$/.test(x.id)) throw new Error('Invalid upload id');
      const current = `${AUDIO}/${x.id}.mp3`;
      const legacy = `${LEGACY_SHARED}/${x.id}.mp3`;
      for (const f of new Set([...u.files, current, legacy])) {
        const archived = privateAudio(f, x.id);
        if (!archived && f !== legacy && !oldAudio(f)) continue;
        // A missing private MP3 does not make an unchecked fallback trustworthy.
        if (u.md5) {
          const dir = f.slice(0, f.lastIndexOf('/'));
          if (!archiveFiles.has(dir)) archiveFiles.set(dir, await audioFiles(dir).catch(() => new Map()));
          check();
          if (archiveFiles.get(dir)!.get(f.slice(dir.length + 1))?.md5 !== u.md5) continue;
        }
        const bytes = await disk.readBytes(f).catch(() => null);
        check();
        if (!bytes?.byteLength || (u.size !== undefined && bytes.byteLength !== u.size)) continue;
        data = bytes;
        break;
      }
      if (!data) throw new Error('the file is not on the Disk');
      // named inside the file too (share/id3.ts): Yandex would take the file's name for the title
      await api.upload({ name: fileName({ title: u.title, artists: u.artists.map((name) => ({ name })) } as Track), data: withTitle(data, u.title, u.artists.join(', ')) }, made, undefined, check);
      check();
    } catch (e) {
      check();
      console.warn('backup: an upload not brought back', x.id, e);
      lost++;
    }
  }
  return lost ? { ...made, lost } : made;
}

/** What a copy's Liked had and Liked has not now: liked again. How many. */
export async function restoreLikes(b: Backup): Promise<number> {
  const check = sessionCheck();
  const now = new Set((await api.likedTrackKeys()).map((k) => k.split(':')[0]));
  check();
  const back = b.likes.filter((k) => !now.has(itemOf(k).id));
  for (let i = 0; i < back.length; i += 100) {
    await api.setLiked(back.slice(i, i + 100), true);
    check();
  }
  return back.length;
}

/** A device's downloads of a copy that are not downloaded here, as tracks Yandex still gives, and
 * friends' uploads as kept (one of those in the ids, Yandex turns down the whole ask: "Parameters
 * requirements are not met", the user, 28.10.2026; an older copy's, without the track, is left out). */
export async function toDownload(items: BackupItem[]): Promise<Track[]> {
  const check = sessionCheck();
  const missing = items.filter((x) => !offline?.has(x.id));
  const shared = missing.filter((x) => x.track?.share).map((x) => x.track!);
  const theirs = missing.filter((x) => !isFriends(x.id));
  const tracks = theirs.length ? await api.tracks(theirs.map(keyOf)) : [];
  check();
  return [...tracks.filter((t) => t.available !== false), ...shared];
}
