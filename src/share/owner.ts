// A public view of the user's uploads. Only tracks in an open playlist or Liked belong in
// "published". Backups and the older mixed folder have no role in this list.
import { create } from 'zustand';
import { api, storage, transport } from '../api/client.ts';
import type { Playlist, Track } from '../api/types.ts';
import { disk, useSync } from '../sync/index.ts';
import { readMark, withMark } from './mark.ts';
import { tr } from '../i18n.ts';
import { linkId } from '../together/disk.ts';
import { fileOf, INDEX, LEGACY_SHARED, LINK_FILE, LINK_INFO, LINK_LIFE, LINKS, SHARED, sharedTracks, sweepLinks, type SharedIndex, type SharedPlaylist } from './shared.ts';

export { fileOf };

const ON = 'share.uploads';
const LINK = 'share.link';
/** The links made to single tracks (ui/share.ts). */
export const MADE_LINKS = 'share.trackLinks';
/** Liked's kind, as a playlist. */
const LIKED = 3;

export interface ShareState {
  on: boolean;
  busy: boolean;
  /** Files sent this round, of how many. */
  done: number;
  total: number;
  /** The last round: when it ended, and how many tracks of how many playlists are shared. */
  at: number | null;
  tracks: number;
  playlists: number;
  error: string | null;
}

// On unless switched off: a friend opening one's playlist finds the uploads with nothing to set up
// first (the user, 26.10.2026: "the main new thing"; switched off by hand, it stays off).
export const useShare = create<ShareState>(() => ({ on: storage.getItem(ON) !== '0', busy: false, done: 0, total: 0, at: null, tracks: 0, playlists: 0, error: null }));

/** A playlist's tracks, whole (a big one comes as ids: the rest asked for). */
export async function tracksOf(pl: Playlist, check = () => {}): Promise<Track[]> {
  return resolveTracks(await api.playlist(pl.uid, pl.kind), check);
}

// A partial list can omit the only evidence that a liked upload is private.
function completeRows(full: Playlist) {
  const rows = full.tracks ?? [];
  if (!Array.isArray(rows) || rows.length !== full.trackCount) throw new Error('Incomplete playlist');
  return rows;
}

async function resolveTracks(full: Playlist, check: () => void) {
  check();
  const items = completeRows(full);
  const missing = items.filter((i) => !i.track).map((i) => String(i.id));
  const fetched = missing.length ? await api.tracks(missing) : [];
  check();
  const byId = new Map(fetched.map((t) => [String(t.id), t]));
  return items.map((i) => {
    const track = i.track ?? byId.get(String(i.id));
    if (!track || String(track.id) !== String(i.id)) throw new Error('Incomplete track information');
    return track;
  });
}

export const isUpload = (t: Track) => t.trackSource === 'UGC';

/** Liked in its order: the uploads whole (they are few), the rest only as ids, which is all a place
 * needs. Liked is no playlist of `api.playlists`, and its description holds no mark. */
const likedIds = async () => (await api.likedTrackKeys()).map((k) => k.split(':')[0]);
const uploadsOnly = (ids: string[]) => ids.filter((id) => !/^\d+$/.test(id));

async function likedList(ids: string[], check: () => void): Promise<Track[]> {
  check();
  const named = uploadsOnly(ids);
  const uploads = named.length ? await api.tracks(named) : [];
  const byId = new Map(uploads.map((t) => [String(t.id), t]));
  return ids.map((id) => byId.get(id) ?? ({ id } as Track));
}

/** An upload put on the Disk as `path`, the Disk fetching it from Yandex itself. */
export const sendUpload = (path: string, id: string) => disk.uploadFresh(path, async () => (await api.stream(id)).url);

/** Every connected device observes the same decision. A command awaiting delivery survives a
 * restart. The version invalidates already-started local uploads before the next request. */
const POLICY = 'sharing.json';
const PENDING = 'share.pending';
const RETRY = 30_000;
const POLL = 60_000;
const SWEEP = 60 * 60_000;
const RECHECK = 5 * 60_000;
let checkAtTime = 0;
let publishedLists = '';
let publishedFiles = new Set<string>();
const signature = (lists: Playlist[], likes: string[]) =>
  JSON.stringify([lists.map((p) => [p.kind, p.visibility, p.revision, p.trackCount]), uploadsOnly(likes)]);

async function currentSignature(check: () => void) {
  const [lists, likes] = await Promise.all([api.playlists(), likedIds()]);
  check();
  return signature(lists, likes);
}

// An upload on a second device can complete after our last cleanup, even if that device
// has since quit. Account metadata alone does not tell us what is reachable by the link.
async function needsRefresh(check: () => void) {
  if (await currentSignature(check) !== publishedLists) return true;
  const files = await disk.folder(SHARED);
  check();
  if (files.length !== publishedFiles.size || files.some((f) => !publishedFiles.has(f.name) || !f.size)) return true;
  return (await disk.folders(SHARED)).length > 0;
}
// A delayed upload can overwrite sharing.json after a different device has turned sharing off.
// Each opt-out therefore has its own permanent marker. Consent applies only to the exact set
// seen when the user turned sharing on, independent of delivery order and device clocks.
type Decision = { v: 1; uid: string; on: boolean; at: number; seen?: string; revoke?: string };
let seen = '';
const revocations = () => 'sharing-off-' + account;
const revision = (names: string[]) => names.sort().join('/');
let account = '';
let version = 0;
let session = 0;
let running: Promise<void> | null = null;
let again = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let soon: ReturnType<typeof setTimeout> | null = null;
let sweepAt = 0;
const linking = new Map<string, Promise<{ key: string; until: number }>>();

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function checkAt(current: number) {
  return () => {
    if (version !== current) throw new Error('Sharing stopped');
  };
}

class WrongAccount extends Error {}

function decision(raw: string | null): Decision | null {
  if (raw === null) return null;
  const item = JSON.parse(raw);
  if (item?.uid && item.uid !== account) throw new WrongAccount('Sharing account changed');
  if (item?.v !== 1 || !item.uid || !Number.isFinite(item.at) || typeof item.on !== 'boolean') {
    throw new Error('Invalid sharing settings on Disk');
  }
  return item;
}

function schedule(delay = POLL) {
  if (timer) clearTimeout(timer);
  if (!account) return;
  timer = setTimeout(() => { void refresh(false); }, delay);
}

export function startSharing(uid: string | number) {
  stopSharing();
  if (transport.testMode) return Promise.resolve();
  account = String(uid);
  useShare.setState({ on: storage.getItem(ON) !== '0', error: null });
  return shareUploads();
}

export function stopSharing() {
  version++;
  session++;
  if (timer) clearTimeout(timer);
  if (soon) clearTimeout(soon);
  timer = soon = null;
  account = '';
  seen = '';
  running = null;
  linking.clear();
  again = false;
  sweepAt = checkAtTime = 0;
  publishedLists = '';
  publishedFiles.clear();
  useShare.setState({ busy: false, error: null, at: null, done: 0, total: 0, tracks: 0, playlists: 0 });
}

export function setSharing(on: boolean) {
  if (!account) return Promise.resolve();
  const pending: Decision = { v: 1, uid: account, on, at: Date.now(), ...(on ? { seen } : { revoke: crypto.randomUUID() }) };
  storage.setItem(PENDING, JSON.stringify(pending));
  storage.setItem(ON, on ? '1' : '0');
  if (!on) storage.removeItem(MADE_LINKS);
  useShare.setState({ on, busy: true, error: null });
  version++;
  return shareUploads();
}

async function remoteDecision(check: () => void) {
  const policy = decision(await disk.readOptional(POLICY));
  check();
  const markers = await disk.folder(revocations());
  check();
  seen = revision(markers.map((file) => file.name));
  if (policy?.on && (policy.seen ?? '') !== seen) return { ...policy, on: false };
  return policy;
}

async function recordRevocation(desired: Decision, check: () => void) {
  const name = (desired.revoke ?? 'legacy') + '.json';
  if (!/^[a-z0-9-]+\.json$/.test(name)) throw new Error('Invalid sharing decision');
  const folder = revocations();
  await disk.mkdir(folder);
  check();
  // Retrying a pending command after a disconnect reuses its own marker.
  await disk.write(folder + '/' + name, JSON.stringify(desired));
  check();
  const names = (await disk.folder(folder)).map((file) => file.name);
  check();
  if (!names.includes(name)) throw new Error('Sharing decision not confirmed');
  seen = revision(names);
}

async function checkPublishing(check: () => void) {
  check();
  if (!account || !useShare.getState().on || !(await remoteDecision(check))?.on) throw new Error('Sharing disabled');
}

/** A local toggle cancels the old round. The closing round runs after the old Disk request settles,
 * so even a delayed publish cannot reopen the folder. */
export function shareUploads() {
  return refresh(true);
}

function refresh(full: boolean): Promise<void> {
  if (!account || !useSync.getState().connected) return Promise.resolve();
  if (running) {
    again ||= full;
    return running;
  }
  const id = session;
  const job = (async () => {
    do {
      again = false;
      const current = version;
      const check = checkAt(current);
      try {
        await update(full, check);
        check();
        schedule(Math.min(POLL, Math.max(1000, sweepAt - Date.now())));
      } catch (e) {
        if (current === version) {
          useShare.setState({ busy: false, error: message(e) });
          schedule(RETRY);
        }
      }
      full = true;
    } while (again && id === session);
  })().finally(() => {
    if (id === session) running = null;
  });
  running = job;
  return job;
}

async function update(full: boolean, check: () => void) {
  const was = useShare.getState();
  let pending: Decision | null;
  let remote: Decision | null;
  try {
    pending = decision(storage.getItem(PENDING));
    remote = await remoteDecision(check);
  } catch (e) {
    check();
    if (e instanceof WrongAccount) throw e;
    // A settings read failure must never block a requested revocation.
    if (!was.on) await unshare(check);
    else await disk.unpublish(LEGACY_SHARED);
    throw e;
  }
  // 3.8.2 stored each device's switch locally. A first connection (at=0) is a default,
  // never consent to override another installation's existing opt-out.
  const legacyOff: Decision | null = !was.on && remote?.on && remote.at === 0 ? { ...remote, on: false } : null;
  const newerOff = !seen && remote && !remote.on && pending && pending.at <= remote.at;
  const stale = pending?.on && ((pending.seen ?? '') !== seen || newerOff);
  const local = (!stale && pending) || legacyOff;
  const desired: Decision = local ?? remote ?? { v: 1, uid: account, on: was.on && !seen, at: 0 };
  const changed = desired.on !== was.on;
  if (changed) {
    storage.setItem(ON, desired.on ? '1' : '0');
    useShare.setState({ on: desired.on });
  }
  if (local || !remote) {
    try {
      if (!desired.on) await recordRevocation(desired, check);
      await disk.write(POLICY, JSON.stringify(desired), Boolean(remote));
    } catch (e) {
      check();
      if (!desired.on) await unshare(check);
      else await disk.unpublish(LEGACY_SHARED);
      throw e;
    }
  }
  check();
  if (pending) storage.removeItem(PENDING);
  // A second device could revoke access while our upload was in flight. Reconcile
  // immediately, before indexing playlists, showing success or opening any link.
  if (local?.on && (await remoteDecision(check))?.on === false) {
    again = true;
    return;
  }
  const recheck = Date.now() >= checkAtTime;
  const sync = full || changed || Boolean(was.error);
  if (!desired.on) {
    if (sync || recheck || Date.now() >= sweepAt) {
      useShare.setState({ busy: true });
      // Link creation is independent of playlist publication. Close after its last request.
      await Promise.allSettled(linking.values());
      check();
      await unshare(check);
      check();
      useShare.setState({ busy: false, at: null, tracks: 0, playlists: 0, error: null });
      sweepAt = Date.now() + SWEEP;
      checkAtTime = Date.now() + RECHECK;
    }
    return;
  }
  // Old installations stored private audio in a published folder. Never move or delete it.
  if (sync || recheck) await disk.unpublish(LEGACY_SHARED);
  check();
  // Other clients can close a playlist while this window is open. Compare only the
  // summary on each periodic check, without re-downloading every track in every list.
  const outdated = !sync && recheck && await needsRefresh(check);
  check();
  if (sync || recheck) checkAtTime = Date.now() + RECHECK;
  let cleanupError: unknown;
  if (Date.now() >= sweepAt || sync) {
    try {
      const result = await sweepLinks(disk, LINKS, Date.now(), check);
      check();
      cleanupError = result.failures[0];
      sweepAt = Math.min(result.next, Date.now() + SWEEP);
    } catch (e) {
      cleanupError = e;
    }
  }
  check();
  if (sync || outdated) {
    const link = await round({}, check);
    check();
    if (!link) {
      // A failed refresh could leave a formerly public track accessible. Fail closed.
      await disk.unpublish(SHARED);
      throw new Error(useShare.getState().error ?? 'Sharing failed');
    }
  }
  if (cleanupError) throw cleanupError;
}

export function uploadLink(t: Track, root = LINKS, now = Date.now()) {
  if (transport.testMode && !root.startsWith('links-e2e-')) return Promise.reject(new Error('A test needs its own links folder'));
  const key = `${root}/${t.id}`;
  const previous = linking.get(key);
  if (previous) return previous;
  const job = makeLink(t, root, now, checkAt(version)).finally(() => {
    if (linking.get(key) === job) linking.delete(key);
  });
  linking.set(key, job);
  return job;
}

async function makeLink(t: Track, root: string, now: number, check: () => void) {
  if (root === LINKS) await checkPublishing(check);
  const folder = `${root}/${t.id}`;
  await disk.mkdir(root);
  check();
  await disk.mkdir(folder);
  check();
  const account = await api.account();
  check();
  const { after: _, file: __, ...track } = sharedTracks([t])[0];
  const until = now + LINK_LIFE;
  // the info first: a folder with it is one being made or made, not a leftover (sweepLinks)
  await disk.write(`${folder}/${LINK_INFO}`, JSON.stringify({ v: 1, owner: account.displayName || account.login || '', until, track }));
  check();
  if (!(await disk.folder(folder)).some((f) => f.name === LINK_FILE)) {
    check();
    await sendUpload(`${folder}/${LINK_FILE}`, String(t.id));
  }
  check();
  if (root === LINKS) await checkPublishing(check);
  const key = linkId(await disk.publish(folder));
  check();
  if (root === LINKS) {
    try {
      await checkPublishing(check);
    } catch (e) {
      check();
      await disk.unpublish(folder);
      throw e;
    }
  }
  if (!key) throw new Error('the Disk gave no link');
  return { key, until };
}

/** Visibility changes cannot wait for the next playlist refresh. Cancel any older publication. */
export function refreshVisibility() {
  if (transport.testMode || !account || !useShare.getState().on) return;
  if (soon) clearTimeout(soon);
  version++;
  void shareUploads();
}

/** A playlist changed by hand: a friend sees it so a little later, not at the next start. Once for a
 * few changes in a row (not from a test run: it would mark the account's playlists). */
export function shareSoon() {
  if (transport.testMode) return;
  if (soon) clearTimeout(soon);
  soon = setTimeout(() => void shareUploads(), 15_000);
}

/** A round's reach (the e2e run: a folder of its own, one playlist, a few tracks, no marks — the
 * account and its real shared folder are left as they are). */
export interface RoundOptions {
  folder?: string;
  only?: (number | string)[];
  maxTracks?: number;
  mark?: boolean;
}

/** One round; the link of the folder (null when it failed: `useShare` says why). */
export async function round(opts: RoundOptions = {}, check = checkAt(version)): Promise<string | null> {
  const folder = opts.folder ?? SHARED;
  if (transport.testMode && (!opts.folder?.startsWith('shared-e2e-') || opts.mark !== false)) throw new Error('A test needs its own shared folder');
  useShare.setState({ busy: true, done: 0, total: 0, error: null });
  try {
    const ownerAccount = await api.account();
    check();
    if (!opts.folder && String(ownerAccount.uid) !== account) throw new Error('Sharing account changed');
    const mine = (await api.playlists()).filter((p) => !opts.only || opts.only.map(String).includes(String(p.kind)));
    const shared: SharedPlaylist[] = [];
    const wanted = new Map<string, Track>();
    const add = (kind: number | string, title: string, all: Track[]) => {
      const uploads = all.filter(isUpload).slice(0, opts.maxTracks ?? Infinity);
      if (!uploads.length) return;
      shared.push({ kind, title, tracks: sharedTracks(all).slice(0, uploads.length) });
      for (const t of uploads) wanted.set(fileOf(t), t);
    };
    // A heart alone must not undo the lock on a private upload. For a song in two playlists
    // an explicitly public one is a separate reason to share it. Unknown visibility stays shut.
    const closedIds = new Set<string>();
    const openIds = new Set<string>();
    for (const pl of mine) {
      check();
      const open = pl.visibility === 'public';
      const full = await api.playlist(pl.uid, pl.kind, open);
      check();
      if (!open || full.visibility !== 'public') {
        for (const row of completeRows(full)) closedIds.add(String(row.id));
      } else {
        const all = await resolveTracks(full, check);
        for (const t of all.filter(isUpload)) openIds.add(String(t.id));
        add(pl.kind, pl.title, all);
      }
    }
    check();
    const likes = opts.only ? [] : await likedIds();
    if (!opts.only) {
      const liked = await likedList(likes, check);
      add(LIKED, tr().common.liked, liked.filter((t) => !closedIds.has(String(t.id)) || openIds.has(String(t.id))));
    }
    check();
    await disk.mkdir(folder);
    check();
    const inventory = await disk.folder(folder);
    const there = new Set(inventory.filter((f) => f.size > 0).map((f) => f.name));
    const send = [...wanted].filter(([file]) => !there.has(file));
    // what left every playlist leaves the folder first, so a round cut short (no answer) frees the room too
    const left = inventory.filter(({ name, size }) => name !== INDEX && (!wanted.has(name) || !size)).map((f) => f.name);
    for (const name of left) {
      check();
      if (!/^[\w-]+\.mp3$/.test(name)) throw new Error('Unexpected shared file');
      await disk.remove(`${folder}/${name}`);
      there.delete(name);
    }
    check();
    if (!opts.folder && (await disk.folders(folder)).length) throw new Error('Unexpected shared folder');
    check();
    useShare.setState({ total: send.length });
    // The index lists what is in the folder already, so a friend sees the first tracks at once and
    // the rest as they come (the user, 27.10.2026: "why not as soon as the first track is there?");
    // `pending`: how many are still on their way (the friend's page looks again while there are).
    const owner = { uid: ownerAccount.uid, name: ownerAccount.displayName || ownerAccount.login || '' };
    const present = new Set([...there].filter((name) => wanted.has(name)));
    const writeIndex = (pending: number) => {
      check();
      const playlists = shared.map((p) => ({ ...p, tracks: p.tracks.filter((x) => present.has(x.file)) })).filter((p) => p.tracks.length);
      const index: SharedIndex = { v: 1, owner, updated: Date.now(), playlists, ...(pending ? { pending } : {}) };
      return disk.write(`${folder}/${INDEX}`, JSON.stringify(index));
    };
    await writeIndex(send.length);
    // the folder opened and marked first: the button shows to a friend while the files go up
    check();
    const verifyLists = async () => {
      if (opts.folder) return;
      await checkPublishing(check);
      if (await currentSignature(check) !== signature(mine, likes)) throw new Error('Playlists changed during sharing');
    };
    await verifyLists();
    const link = await disk.publish(folder);
    check();
    if (!opts.folder) await checkPublishing(check);
    if (opts.mark !== false) {
      storage.setItem(LINK, link);
      // the hidden mark in each of the user's playlists (those that have it already are left alone)
      for (const pl of mine) {
        check();
        if (readMark(pl.description) === link) continue;
        const marked = await api.setPlaylistDescription(pl.kind, withMark(pl.description, link));
        // A description change can bump the revision on its own.
        if (marked?.revision != null) pl.revision = marked.revision;
      }
    }
    let written = Date.now();
    for (const [i, [file, t]] of send.entries()) {
      check();
      await sendUpload(`${folder}/${file}`, String(t.id));
      check();
      present.add(file);
      useShare.setState((s) => ({ done: s.done + 1 }));
      // the index again after the first track, then every few or every 10 s
      const left = send.length - i - 1;
      if (left && (i === 0 || (i + 1) % 5 === 0 || Date.now() - written > 10_000)) {
        await verifyLists();
        await writeIndex(left);
        written = Date.now();
      }
    }
    // The visibility may have changed on a different device while Disk was fetching audio.
    // If so, update() revokes the link and retries with a fresh playlist snapshot.
    if (send.length) await verifyLists();
    await writeIndex(0);
    check();
    if (!opts.folder) {
      publishedLists = signature(mine, likes);
      publishedFiles = new Set([INDEX, ...wanted.keys()]);
    }
    useShare.setState({ at: Date.now(), tracks: wanted.size, playlists: shared.length });
    return link;
  } catch (e) {
    check();
    useShare.setState({ error: e instanceof Error ? e.message : String(e) });
    return null;
  } finally {
    check();
    useShare.setState({ busy: false });
  }
}

/** Access is controlled by Disk. A failed playlist edit must never prevent revocation. */
async function unshare(check: () => void) {
  check();
  storage.removeItem(MADE_LINKS);
  const closing = await Promise.allSettled([
    disk.unpublish(SHARED),
    disk.unpublish(LEGACY_SHARED),
    sweepLinks(disk, LINKS, Date.now(), check, true).then(({ failures }) => {
      if (failures.length) throw failures[0];
    }),
  ]);
  check();
  const failed = closing.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  storage.removeItem(LINK);
  for (const pl of await api.playlists()) {
    check();
    if (readMark(pl.description)) await api.setPlaylistDescription(pl.kind, withMark(pl.description, null));
  }
}
