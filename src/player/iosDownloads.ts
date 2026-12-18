// The iPhone's side of background downloads: the OniDownloads plugin, its folders of finished
// files, and when to look at them (start, return to the app, each file iOS reports done).
// The native side seals each file with the library's key as it lands (the page hands it the key),
// so no audio crosses the bridge as text; it shows the progress in the Dynamic Island and on the
// lock screen (a Live Activity), or as a quiet notification where those are off.

import { Directory, Filesystem } from '@capacitor/filesystem';
import { registerPlugin } from '@capacitor/core';
import { create } from 'zustand';
import { storage } from '../api/client.ts';
import { filePrefix as prefix } from '../api/profile.ts';
import { localId, nativeId } from './nativeId.ts';
import { tr } from '../i18n.ts';
import { fromBase64 } from '../api/bytes.ts';
import { BackgroundDownloads } from './backgroundDownloads.ts';
import { downloadLog, offline, streamOf } from './player.ts';

interface DownloadsPlugin {
  activate(options: { prefix: string }): Promise<void>;
  enqueue(options: { prefix: string; items: { id: string; url: string }[] }): Promise<void>;
  running(options: { prefix: string }): Promise<{ ids: string[] }>;
  cancel(options: { prefix: string; ids: string[] }): Promise<void>;
  /** The key files are sealed with (base64, AES-256-GCM); kept in the Keychain for launches in the background. */
  setKey(options: { prefix: string; key: string }): Promise<void>;
  notifications(options: { prefix: string; progress: string; done: string; title: string; stale: string }): Promise<{ granted: boolean }>;
  /** The lists' count, from the page; the native side moves it on by itself while the page sleeps. */
  progress(options: { prefix: string; done: number; total: number; title: string }): Promise<void>;
  /** For the smoke test: the Live Activity and the count. */
  state(): Promise<{ activity: boolean; done: number; total: number; queued: number; running: number }>;
  /** The network now: `expensive` mobile data or a hotspot, `constrained` Low Data Mode. */
  network(): Promise<{ satisfied: boolean; expensive: boolean; constrained: boolean }>;
  addListener(event: 'done' | 'failed', cb: (e: { id: string }) => void): Promise<unknown>;
  addListener(event: 'progress', cb: (e: { id: string; written: number; total: number }) => void): Promise<unknown>;
}

export const OniDownloads = registerPlugin<DownloadsPlugin>('OniDownloads');
const INCOMING = { path: 'oni-incoming', directory: Directory.Library };
const SEALED = { path: 'oni-sealed', directory: Directory.Library };
/** The library's folder (src/api/capacitor.ts, transport.files). */
const LIBRARY = 'offline';

/** How far each track iOS is fetching is, 0…1, for the ring on its row. */
export const useTrackProgress = create<Record<string, number>>(() => ({}));
const forget = (id: string) =>
  useTrackProgress.setState((s) => {
    if (!(id in s)) return s;
    const { [id]: _, ...rest } = s;
    return rest;
  }, true);

export function iosBackgroundDownloads() {
  const lib = offline!;
  let active = false;
  let online = false;
  const bg = new BackgroundDownloads({
    native: {
      enqueue: (items) => OniDownloads.enqueue({ prefix, items: items.map((item) => ({ ...item, id: nativeId(item.id) })) }),
      running: async () => (await OniDownloads.running({ prefix })).ids.map(localId).filter((id): id is string => id !== null),
      cancel: (ids) => OniDownloads.cancel({ prefix, ids: ids.map(nativeId) }),
    },
    sealed: {
      list: async () =>
        (await Filesystem.readdir(SEALED).catch(() => ({ files: [] }))).files
          .flatMap((f) => {
            const id = f.name.endsWith('.oni') ? localId(f.name.slice(0, -4)) : null;
            return id ? [{ id, size: f.size }] : [];
          }),
      take: async (id, track, size, codec, bitrate) => {
        // A move within the app's Library: the file is already what the library keeps.
        await Filesystem.rename({ from: `${SEALED.path}/${nativeId(id)}.oni`, to: `${LIBRARY}/${nativeId(id)}.oni`, directory: Directory.Library, toDirectory: Directory.Library });
        lib.adopt(track, size, codec, bitrate);
      },
      remove: (id) => Filesystem.deleteFile({ ...SEALED, path: `${SEALED.path}/${nativeId(id)}.oni` }),
    },
    incoming: {
      list: async () => (await Filesystem.readdir(INCOMING).catch(() => ({ files: [] }))).files.map((f) => localId(f.name)).filter((id): id is string => id !== null),
      read: async (id) => {
        const { data } = await Filesystem.readFile({ ...INCOMING, path: `${INCOMING.path}/${nativeId(id)}` });
        return fromBase64(data as string).buffer as ArrayBuffer;
      },
      remove: (id) => Filesystem.deleteFile({ ...INCOMING, path: `${INCOMING.path}/${nativeId(id)}` }),
    },
    stream: (_id, t) => streamOf(t),
    keep: (track, audio, codec, bitrate) => lib.keep(track, audio, codec, bitrate),
    has: (id) => lib.has(id),
    store: storage,
    log: downloadLog,
  });
  lib.protect = (id) => bg.isPending(id);
  // The library's folder must be there for the first move into it.
  Filesystem.mkdir({ path: LIBRARY, directory: Directory.Library, recursive: true }).catch(() => {});
  OniDownloads.addListener('done', (e) => {
    const id = localId(e.id);
    if (!active || !id) return;
    forget(id);
    bg.collect();
  });
  OniDownloads.addListener('failed', (e) => {
    const id = localId(e.id);
    if (!active || !id) return;
    forget(id);
    if (online) void bg.dropped(id);
  });
  OniDownloads.addListener('progress', (e) => {
    const id = localId(e.id);
    if (active && id && e.total > 0) useTrackProgress.setState({ [id]: Math.min(1, e.written / e.total) });
  });
  // The count goes to the native side whenever it changes (the Live Activity, the notification),
  // "nothing left" too: a cancelled download closes them (they kept the old numbers).
  let last = '';
  bg.subscribe(() => {
    if (!active) return;
    const p = bg.progress();
    const key = `${p.done}/${p.total}/${p.title}`;
    if (key === last || (!p.total && !last)) return;
    last = p.total ? key : '';
    OniDownloads.progress({ prefix, ...p, title: p.title || tr().downloads.shadeTitle }).catch(() => {});
  });
  // This module loads even on the sign-in screen. Do not retry pending URLs
  // with a new token until the app has confirmed this profile (or reloaded).
  const resume = () => {
    if (active) void (online ? bg.resume() : bg.collect()).catch((e) => console.warn('downloads: resume failed', e));
  };
  document.addEventListener('visibilitychange', () => !document.hidden && resume());
  void import('../store.ts').then(({ useApp }) => {
    const sync = () => {
      const { auth, offline } = useApp.getState();
      if (auth !== 'ready') {
        active = online = false;
        return;
      }
      const starting = !active;
      const reconnecting = !online && !offline;
      active = true;
      online = !offline;
      if (starting) {
        void OniDownloads.activate({ prefix }).catch((e) => console.warn('downloads: profile unavailable', e));
        lib.rawKey().then((key) => OniDownloads.setKey({ prefix, key })).catch((e) => console.warn('downloads: no key for the native side', e));
        if (bg.progress().total) showProgressInShade();
      }
      if (starting || reconnecting) resume();
    };
    useApp.subscribe(sync);
    sync();
  });
  return bg;
}

let asked = false;
/** Progress outside the app, kept by the native side (it runs with the screen locked): asked
 * for once, when the first list is downloaded (iOS's permission prompt then). */
export function showProgressInShade() {
  if (asked) return;
  asked = true;
  const d = tr().downloads;
  OniDownloads.notifications({ prefix, progress: d.shadeProgress, done: d.shadeDone, title: d.shadeTitle, stale: d.shadeStale }).catch(() => {});
}
