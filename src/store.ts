// App-level state: auth, navigation, library (likes, playlists), toasts.

import { create } from 'zustand';
import type { Account, Playlist, Track } from './api/types.ts';
import { api, loadJson, storage, transport } from './api/client.ts';
import { signInRefused, trackKey } from './api/yandex.ts';
import { tr, useLang } from './i18n.ts';
import { selectProfile } from './api/profile.ts';
import { resetPlayback, dropFromQueue, offline, onNetworkLost, setDislikedCheck, setLikedCheck, setOfflineMode, usePlayer, warmWave, waveFeedback } from './player/player.ts';
import { connectDisk, disconnectDisk, startSync, useSync } from './sync/index.ts';
import { checkWaiting } from './import/run.ts';
import { openPlus, plusNotice } from './ui/plus.ts';

export type Route =
  | { name: 'home' }
  | { name: 'search' }
  | { name: 'library'; tab?: LibraryTab }
  | { name: 'album'; id: number | string }
  | { name: 'artist'; id: number | string }
  | { name: 'playlist'; uid: number | string; kind: number | string }
  | { name: 'history' }
  | { name: 'mix'; id: string }
  | { name: 'downloads' }
  | { name: 'import' }
  | { name: 'shared'; link: string; owner?: string }
  | { name: 'backup' }
  | { name: 'settings' };

/** `downloads`: the iPhone shows Downloads as a Collection tab (the desktop has its own page). */
export type LibraryTab = 'tracks' | 'playlists' | 'albums' | 'artists' | 'downloads';

interface AppState {
  auth: 'loading' | 'login' | 'ready';
  account: Account | null;
  route: Route;
  backStack: Route[];
  /** Pages left with Back, for Forward (cleared by any new navigation, as in a browser). */
  forwardStack: Route[];
  /** Which way the last move went: a page slides in from the right going forward, from the left back. */
  navDir: 'forward' | 'back';
  liked: Set<string>;
  likedKeys: string[];
  disliked: Set<string>;
  playlists: Playlist[];
  likedPlaylists: Playlist[];
  /** Likes and playlists have been loaded at least once. */
  libraryReady: boolean;
  /** No network: started from the cached account, only downloaded tracks play. */
  offline: boolean;
  /** With a button ("Undo") when `action` is there. */
  toast: { id: number; text: string; action?: { label: string; run: () => void } } | null;
  nowPlayingOpen: boolean;
  tuningOpen: boolean;
  soundOpen: boolean;
  searchQuery: string;
  /** What needs the network has been started (startOnline). */
  onlineStarted: boolean;
}

export const useApp = create<AppState>(() => ({
  auth: 'loading',
  account: null,
  route: { name: 'home' },
  backStack: [],
  forwardStack: [],
  navDir: 'forward',
  liked: new Set(),
  likedKeys: [],
  disliked: new Set(),
  playlists: [],
  likedPlaylists: [],
  libraryReady: false,
  offline: false,
  toast: null,
  nowPlayingOpen: false,
  tuningOpen: false,
  soundOpen: false,
  searchQuery: '',
  onlineStarted: false,
}));

const set = useApp.setState;
const get = useApp.getState;

setDislikedCheck((id) => get().disliked.has(id));
setLikedCheck((id) => get().liked.has(id));
// The wave's filters ran dry and a known track plays after all: said once a wave, not silently
// (the user, with "Only new" on: "tracks heard three times come again").
usePlayer.subscribe((s, prev) => {
  if (s.waveStats?.relaxed === 1 && !prev.waveStats?.relaxed) toast(tr().wave.nothingNew);
});

export function navigate(route: Route) {
  const s = get();
  if (JSON.stringify(s.route) === JSON.stringify(route)) return;
  set({ route, backStack: [...s.backStack.slice(-30), s.route], forwardStack: [], nowPlayingOpen: false, navDir: 'forward' });
}

export function back() {
  const s = get();
  const prev = s.backStack[s.backStack.length - 1];
  if (prev) set({ route: prev, backStack: s.backStack.slice(0, -1), forwardStack: [...s.forwardStack, s.route], nowPlayingOpen: false, navDir: 'back' });
}

function forward() {
  const s = get();
  const next = s.forwardStack[s.forwardStack.length - 1];
  if (next) set({ route: next, forwardStack: s.forwardStack.slice(0, -1), backStack: [...s.backStack.slice(-30), s.route], nowPlayingOpen: false, navDir: 'forward' });
}

let lastStep = 0;
/**
 * Back / forward from the keyboard, the mouse side buttons or the shell. On Windows a side
 * button can arrive both as a mouse event and as an app command; a repeat within 300 ms is
 * the same press.
 */
export function historyStep(dir: 'back' | 'forward') {
  const now = Date.now();
  if (now - lastStep < 300) return;
  lastStep = now;
  if (dir === 'back') back();
  else forward();
}

let toastSeq = 0;
export function toast(text: string, action?: { label: string; run: () => void }) {
  const id = ++toastSeq;
  set({ toast: { id, text, action } });
  // one with a button stays longer: time to press it
  setTimeout(() => get().toast?.id === id && set({ toast: null }), action ? 6000 : 3200);
}

export function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// --------------------------------------------------------------------- auth

let session = 0;
const scheduled = new Set<ReturnType<typeof setTimeout>>();

function later(ms: number, task: (current: () => boolean) => Promise<void>) {
  const started = session;
  const current = () => session === started && get().auth === 'ready';
  const timer = setTimeout(() => {
    scheduled.delete(timer);
    if (current()) void task(current).catch((e) => console.warn('[session]', e));
  }, ms);
  scheduled.add(timer);
}

export async function init(freshLogin = false) {
  const started = session;
  let cached: Account | null = null;
  try {
    const signedIn = await transport.hasToken();
    if (session !== started) return;
    if (!signedIn) return set({ auth: 'login' });
    const previous = loadJson<Account | null>(ACCOUNT_CACHE, null);
    if (previous?.uid && !selectProfile(previous.uid, previous.uid)) {
      // Remember the original owner before even an offline start can reach Settings → Log out.
      window.location.reload();
      return;
    }
    cached = freshLogin ? null : previous;
    if (cached && !navigator.onLine) return goOffline(cached);
    const account = await api.account(true, cached ? 5_000 : 20_000);
    if (session !== started) return;
    // A successful network reply supersedes the cached identity, even if persisting it fails.
    cached = null;
    const protectLegacy = freshLogin || storage.hadPersonalData;
    if (!selectProfile(account.uid, previous?.uid, protectLegacy)) {
      // The player, history, import queue and recommendation caches are page singletons.
      // Re-create them together, never partially re-use the old account's instances.
      await Promise.all([disconnectDisk(), resetPlayback()]);
      window.location.reload();
      return;
    }
    storage.setItem(ACCOUNT_CACHE, JSON.stringify(account));
    set({ account, auth: 'ready', offline: false });
    setOfflineMode(false);
    showKeptLibrary();
    void refreshLibrary();
    startOnline(account);
  } catch (e) {
    if (session !== started) return;
    if (!signInRefused(e) && cached) return goOffline(cached);
    toast(tr().toast.loginFailed(errorText(e)));
    set({ auth: 'login' });
  }
}

let startedOnline = false;
function startOnline(account: Account) {
  if (startedOnline) return;
  const started = session;
  startedOnline = true;
  set({ onlineStarted: true });
  tellPlus(account);
  warmWave();
  void startSync(account.uid, toast).then(async () => {
    if (started !== session) return;
    if (sessionStorage.getItem('oni.connectDisk')) {
      sessionStorage.removeItem('oni.connectDisk');
      if (transport.hasDiskToken && !(await transport.hasDiskToken()) && session === started) await connectDisk();
    }
    const room = await import('./together/index.ts');
    if (session === started) await room.resumeTogether();
  }).catch((e) => console.warn('[sync]', e));
  if (transport.testMode) return;
  void import('./ui/userCount.ts').then((m) => m.countMe()).catch(() => {});
  later(30_000, async (current) => {
    const m = await import('./ui/offline.ts');
    if (current()) await m.keepGoneDownloads();
  });
  later(90_000, async (current) => {
    const m = await import('./backup/backup.ts');
    if (current() && useSync.getState().connected) await m.backUp();
  });
  later(30_000, async (current) => {
    const added = await checkWaiting();
    if (!current()) return;
    for (const [title, n] of added ?? []) toast(tr().transfer.addedLater(title, n));
    if (added?.size) await refreshPlaylists();
  });
}

const ACCOUNT_CACHE = 'app.account.v1';
const PLUS_TOLD = 'app.plus.told';

/** Plus gone or about to end: told once, with Yandex's page a press away (ui/plus.ts). */
function tellPlus(account: Account) {
  if (transport.testMode) return;
  const { tell, told } = plusNotice(account, storage.getItem(PLUS_TOLD) ?? '', Date.now());
  storage.setItem(PLUS_TOLD, told);
  const s = tr().settings;
  if (tell) toast(tell === 'gone' ? s.plusGone : s.plusEnding(new Date(account.plusUntil!)), { label: s.plusRenew, run: openPlus });
}
const LIBRARY_CACHE = 'app.library.v1';
const RECONNECT = 20_000;

interface LibraryCache {
  likedKeys: string[];
  disliked: string[];
  playlists: Playlist[];
  likedPlaylists: Playlist[];
}

let reconnecting: ReturnType<typeof setInterval> | undefined;

function goOffline(account: Account) {
  const lib = loadJson<LibraryCache | null>(LIBRARY_CACHE, null);
  set({
    account,
    auth: 'ready',
    offline: true,
    libraryReady: true,
    // Liked, as in Yandex's app: its downloaded tracks play there in its order (Downloads stays a page).
    route: { name: 'library', tab: 'tracks' },
    ...(lib && {
      likedKeys: lib.likedKeys,
      liked: new Set(lib.likedKeys.map((k) => k.split(':')[0])),
      disliked: new Set(lib.disliked),
      playlists: lib.playlists,
      likedPlaylists: lib.likedPlaylists,
    }),
  });
  setOfflineMode(true);
  waitForNetwork();
}

/** Back online: the network event where there is one, and a retry every 20 s anyway. */
function waitForNetwork() {
  clearInterval(reconnecting);
  reconnecting = setInterval(reconnect, RECONNECT);
  window.addEventListener('online', reconnect);
}

/** The network went away while the app runs (a request that never reached Yandex, or the system
 * says so): offline as at a start without one, on the page the user is on. */
function lostNetwork() {
  if (get().auth !== 'ready' || get().offline) return;
  set({ offline: true });
  setOfflineMode(true);
  toast(tr().downloads.lostNetwork);
  waitForNetwork();
}
onNetworkLost(lostNetwork);
if (typeof window !== 'undefined') window.addEventListener('offline', lostNetwork);

async function reconnect() {
  if (!get().offline) return;
  const started = session;
  const previous = get().account?.uid;
  let account: Account;
  try {
    account = await api.account(true);
  } catch {
    return;
  }
  if (started !== session || !get().offline || get().account?.uid !== previous) return;
  if (String(previous) !== String(account.uid)) return logout();
  clearInterval(reconnecting);
  window.removeEventListener('online', reconnect);
  storage.setItem(ACCOUNT_CACHE, JSON.stringify(account));
  set({ offline: false, account });
  setOfflineMode(false);
  refreshLibrary();
  startOnline(account);
  toast(tr().downloads.backOnline);
}

export async function loginWithToken(token: string) {
  sessionStorage.removeItem('oni.connectDisk');
  await transport.setToken(token);
  await init(true);
}

export async function loginWithYandex() {
  if (!transport.login || !(await transport.login(useLang.getState().lang))) return;
  sessionStorage.setItem('oni.connectDisk', '1');
  await init(true);
}

export async function logout() {
  if (get().auth !== 'ready') return;
  session++;
  startedOnline = false;
  clearTimeout(libraryRetry);
  clearInterval(reconnecting);
  window.removeEventListener('online', reconnect);
  for (const timer of scheduled) clearTimeout(timer);
  scheduled.clear();
  sessionStorage.removeItem('oni.connectDisk');
  set({ auth: 'loading', account: null, offline: false, onlineStarted: false, toast: null });
  try {
    // Drop both authorizations before allowing another sign-in. A new page also
    // discards listeners, pending requests and in-memory state of this session.
    await Promise.all([
      disconnectDisk(),
      transport.setToken(null),
      resetPlayback(),
      import('./together/index.ts').then((room) => room.leaveTogether()).catch((e) => console.warn('[room]', e)),
    ]);
    storage.removeItem(LIBRARY_CACHE);
    storage.removeItem(ACCOUNT_CACHE);
    set({ ...useApp.getInitialState(), auth: 'login' });
    window.location.reload();
  } catch (e) {
    toast(tr().common.failed(errorText(e)));
    await init();
  }
}

// ------------------------------------------------------------------ library

/** The library as it was last time, at once: the sidebar and the hearts do not wait for Yandex. */
function showKeptLibrary() {
  const lib = loadJson<LibraryCache | null>(LIBRARY_CACHE, null);
  if (!lib || get().libraryReady) return;
  set({
    likedKeys: lib.likedKeys,
    liked: new Set(lib.likedKeys.map((k) => k.split(':')[0])),
    disliked: new Set(lib.disliked),
    playlists: lib.playlists,
    likedPlaylists: lib.likedPlaylists,
  });
}

let libraryRetry: ReturnType<typeof setTimeout> | undefined;
const LIBRARY_RETRY = 30_000;
let likesRevision: number | undefined;
// A full refresh (e.g. after moving a song) always supersedes a background check.
let readingLikes: symbol | undefined;

export async function refreshLibrary() {
  const owner = get().account;
  const revision = libraryChanges;
  const request = Symbol();
  readingLikes = request;
  clearTimeout(libraryRetry);
  let missing = false;
  /** A part that failed stays as it is, and it is asked for again: read once a run, a moment of bad
   * network at the start left the likes empty for the whole run, and empty in the copy for a start
   * with no network. */
  const part = <T,>(asked: Promise<T>, kept: () => T) =>
    asked.catch(() => {
      missing = true;
      return kept();
    });
  const [likes, disliked, playlists, likedPlaylists] = await Promise.all([
    part(api.likedTrackSnapshot(), () => null),
    part(api.dislikedTrackIds(), () => [...get().disliked]),
    part(api.playlists(), () => get().playlists),
    part(api.likedPlaylists(), () => get().likedPlaylists),
  ]);
  if (readingLikes !== request) return;
  readingLikes = undefined;
  // Signed out meanwhile: this was the old account's.
  if (!owner || get().account !== owner) return;
  if (revision !== libraryChanges || changes.size) {
    libraryRetry = setTimeout(refreshLibrary, 1_000);
    return;
  }
  // Covers for tracks downloaded before they were kept (in the background, once there is a network).
  offline?.fillCovers().catch(() => {});
  const likedKeys = likes?.keys ?? get().likedKeys;
  likesRevision = likes?.revision;
  set({
    libraryReady: true,
    likedPlaylists,
    ...likeState(likedKeys),
    disliked: new Set(disliked),
    playlists,
  });
  if (missing) {
    if (!get().offline) libraryRetry = setTimeout(() => void refreshLibrary(), LIBRARY_RETRY);
    return;
  }
  keepLibrary();
}

function keepLibrary() {
  const { likedKeys, disliked, playlists, likedPlaylists, libraryReady } = get();
  if (libraryReady) storage.setItem(LIBRARY_CACHE, JSON.stringify({ likedKeys, disliked: [...disliked], playlists, likedPlaylists } satisfies LibraryCache));
}

/** Pick up changes made on another device without reloading playlists or interrupting a local edit. */
export async function refreshLikes() {
  const { account, auth, offline, libraryReady, likedKeys } = get();
  if (!account || auth !== 'ready' || offline || !libraryReady || readingLikes || changes.size) return;
  const revision = libraryChanges;
  const request = Symbol();
  readingLikes = request;
  const likes = await api.likedTrackSnapshot(likesRevision).catch(() => null);
  if (readingLikes !== request) return;
  readingLikes = undefined;
  if (!likes || get().account !== account || get().offline || revision !== libraryChanges || changes.size) return;
  likesRevision = likes.revision;
  // A new array would make an open list fetch every track again, even after a local like.
  if (likes.keys.length === likedKeys.length && likes.keys.every((key, i) => key === likedKeys[i])) return;
  const next = likeState(likes.keys);
  // As with a local like, a new heart also clears "Don't recommend" for that song.
  const disliked = new Set(get().disliked);
  for (const id of disliked) if (next.liked.has(id) && !get().liked.has(id)) disliked.delete(id);
  set({ ...next, disliked });
  keepLibrary();
}

export async function refreshPlaylists() {
  const account = get().account;
  const playlists = await api.playlists();
  if (account && get().account === account) set({ playlists });
}

// One ordered list is canonical. The Set is an index for rendering hearts.
const likeState = (likedKeys: string[]) => ({ likedKeys, liked: new Set(likedKeys.map((k) => k.split(':')[0])) });
let libraryChanges = 0;
const changes = new Map<string, Promise<void>>();

function changeTrack(id: string, operation: () => Promise<void>) {
  const started = session;
  const prior = changes.get(id);
  const task = (async () => {
    if (prior) await prior;
    if (started !== session) return;
    libraryChanges++;
    try {
      await operation();
    } finally {
      libraryChanges++;
    }
  })();
  changes.set(id, task);
  return task.finally(() => { if (changes.get(id) === task) changes.delete(id); });
}

function updateMark(id: string, key: string | null, blocked: boolean, at = 0) {
  const disliked = new Set(get().disliked);
  if (blocked) disliked.add(id);
  else disliked.delete(id);
  const order = get().likedKeys.filter((k) => k.split(':')[0] !== id);
  if (key) order.splice(Math.max(0, at), 0, key);
  set({ ...likeState(order), disliked });
  keepLibrary();
}

function mark(t: Track, action: 'like' | 'dislike' | 'undo') {
  if (t.share) return Promise.resolve();
  const id = String(t.id);
  return changeTrack(id, async () => {
    const { account, likedKeys, disliked } = get();
    if (!account) return;
    const at = likedKeys.findIndex((key) => key.split(':')[0] === id);
    const old = likedKeys[at] ?? null;
    const wasBlocked = disliked.has(id);
    const key = trackKey(t);
    const next = action === 'like' ? (old ? null : key) : action === 'dislike' ? null : old;
    updateMark(id, next, action === 'dislike', action === 'undo' ? at : 0);
    try {
      if (action === 'like') await api.setLiked([key], !old);
      else await api.setDisliked([key], action === 'dislike');
    } catch (e) {
      if (get().account !== account) return;
      updateMark(id, old, wasBlocked, at);
      toast(tr().common.failed(errorText(e)));
      return;
    }
    if (get().account !== account) return;
    if (t.trackSource === 'UGC') void import('./share/owner.ts').then((m) => m.shareSoon());
    if (action === 'dislike') {
      dropFromQueue(id);
      waveFeedback('dislike', t);
      toast(tr().toast.disliked, { label: tr().toast.undo, run: () => void undislike(t) });
    } else if (action === 'undo') toast(tr().toast.recommendedAgain);
    else if (!old) waveFeedback('like', t);
  });
}
export const toggleLike = (t: Track) => mark(t, 'like');
export const dislike = (t: Track) => mark(t, 'dislike');
export const undislike = (t: Track) => mark(t, 'undo');

export async function addToPlaylist(pl: Playlist, t: Track) {
  try {
    // Revision must be fresh, otherwise Yandex rejects the diff.
    const fresh = await api.playlist(pl.uid, pl.kind);
    await api.addToPlaylist(fresh, [t], fresh.trackCount);
    toast(tr().toast.added(pl.title));
    refreshPlaylists();
    if (t.trackSource === 'UGC') void import('./share/owner.ts').then((m) => m.shareSoon());
  } catch (e) {
    toast(tr().toast.addFailed(errorText(e)));
  }
}

export async function createPlaylist(title: string) {
  const pl = await api.createPlaylist(title);
  await refreshPlaylists();
  return pl;
}

export function isOwn(pl: { uid: number | string }) {
  return String(pl.uid) === String(get().account?.uid);
}

/** Playlists are identified by owner + kind: kinds of different owners overlap. */
export const samePlaylist = (a: { uid: number | string; kind: number | string }, b: { uid: number | string; kind: number | string }) =>
  String(a.uid) === String(b.uid) && String(a.kind) === String(b.kind);

export async function togglePlaylistLike(pl: Playlist) {
  const before = get().likedPlaylists;
  const wasLiked = before.some((p) => samePlaylist(p, pl));
  set({ likedPlaylists: wasLiked ? before.filter((p) => !samePlaylist(p, pl)) : [pl, ...before] });
  try {
    await api.setPlaylistLiked(pl, !wasLiked);
    toast(wasLiked ? tr().toast.playlistRemoved : tr().toast.playlistSaved);
  } catch (e) {
    set({ likedPlaylists: before });
    toast(tr().common.failed(errorText(e)));
  }
}
