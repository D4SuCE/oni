// The shared history in the app: connect Yandex Disk once (Settings), then this device's file
// goes up when something changed (every few minutes, and when Oni is hidden), and the other
// devices' files are read at start, every few minutes, and when Oni comes back. Without a network
// it all waits: what was heard here is never lost, it goes up later.

import { create } from 'zustand';
import { storage, transport } from '../api/client.ts';
import { tr, useLang } from '../i18n.ts';
import { INDEX, LEGACY_SHARED } from '../share/shared.ts';
import { downloadLog, history, playLog, recentPlays, recsFeedback, soundLog, useRecent } from '../player/player.ts';
import { DeviceSync, type Device } from './devices.ts';
import { DiskAuthError, YandexDisk } from './disk.ts';
import { testDiskScope } from './testDisk.ts';
import { startElsewhere, stopElsewhere } from './elsewhere.ts';

const EVERY = 5 * 60_000;
/** After a round that failed (no network, Disk not answering), the next one this soon, not in five minutes. */
const RETRY = 30_000;
let retry: ReturnType<typeof setTimeout> | null = null;
/** Back in view: the others are read again if it has been this long. */
const REREAD = 60_000;

interface SyncState {
  /** Disk connected (null: not known yet, or this platform has none). */
  connected: boolean | null;
  busy: boolean;
  /** The last time both ways went through. */
  at: number | null;
  devices: { device: Device; at: number }[];
  /** The token was refused: connect again. */
  expired: boolean;
}

export const useSync = create<SyncState>(() => ({ connected: null, busy: false, at: null, devices: [], expired: false }));
const set = useSync.setState;

function deviceId() {
  let id = storage.getItem('sync.device');
  if (!id) {
    id = (crypto.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/-/g, '');
    storage.setItem('sync.device', id);
  }
  return id;
}

const isolated = transport.testMode ? testDiskScope(transport) : null;
export const cleanupTestDisk = () => isolated?.cleanup();
export const disk = new YandexDisk(isolated?.transport ?? transport);
let generation = 0;
/** This device, as the other devices' files and the backup name it. */
export const thisDevice = { id: deviceId(), platform: transport.platform };
export const deviceSync = new DeviceSync(disk, { history, playLog, recent: recentPlays, feedback: recsFeedback, downloads: downloadLog, sounds: soundLog }, thisDevice);

let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;
let readAt = 0;

/** Both ways now: read the others, send this one if it changed. One at a time. */
export function syncNow(): Promise<void> {
  if (!useSync.getState().connected) return Promise.resolve();
  const session = generation;
  running ??= (async () => {
    set({ busy: true });
    try {
      await deviceSync.pull();
      if (session !== generation) return;
      readAt = Date.now();
      await deviceSync.push();
      if (session !== generation) return;
      set({ at: Date.now(), devices: deviceSync.devices(), expired: false });
      useRecent.setState((s) => ({ version: s.version + 1 }));
    } catch (e) {
      if (session !== generation) return;
      if (e instanceof DiskAuthError) {
        stop();
        set({ connected: false, expired: true });
      } else {
        console.warn('[sync]', e); // no network and the like: tried again soon
        if (!retry && !transport.testMode) retry = setTimeout(() => ((retry = null), void syncNow()), RETRY);
      }
    } finally {
      if (session === generation) {
        set({ busy: false });
        running = null;
      }
    }
  })();
  return running;
}

/** Only sends (Oni hidden: there may be no next time soon). */
function sendSoon() {
  if (useSync.getState().connected) deviceSync.push().catch((e) => console.warn('[sync]', e));
}

function onVisibility() {
  if (document.visibilityState === 'hidden') sendSoon();
  else if (Date.now() - readAt > REREAD) syncNow();
}

/** The remote and Disk token belong to a specific Music account. */
const BINDING = 'ui.sync.owner';
let uid = '';
let notify: (message: string) => void = () => {};
let stopJobs: (() => void) | null = null;

function begin() {
  set({ connected: true, expired: false });
  startElsewhere(disk, deviceSync.device, notify);
  if (transport.testMode) return;
  const session = generation;
  void Promise.all([import('../share/owner.ts'), import('../backup/backup.ts')]).then(([share, backup]) => {
    if (session !== generation) return;
    stopJobs = () => { share.stopSharing(); backup.stopBackup(); };
    void share.startSharing(uid);
  });
  timer ??= setInterval(syncNow, EVERY);
  document.addEventListener('visibilitychange', onVisibility);
  void syncNow();
}

function stop() {
  generation++;
  set({ connected: false, busy: false });
  disk.invalidate();
  stopJobs?.();
  stopJobs = null;
  stopElsewhere();
  if (timer) clearInterval(timer);
  timer = null;
  if (retry) clearTimeout(retry);
  retry = null;
  running = null;
  readAt = 0;
  document.removeEventListener('visibilitychange', onVisibility);
  deviceSync.clear();
}

/** The cached Music UID says nothing about a saved Disk token. Older versions could leave
 * the token behind at logout. Only an explicit authorization may establish a new binding. */
async function confirmsOwner(session: number, explicit: boolean) {
  const local = storage.getItem(BINDING);
  if (!explicit && local && local !== uid) return false;
  const policy = await disk.readOptional('sharing.json');
  if (session !== generation) return false;
  const legacy = policy === null ? await disk.readOptional(`${LEGACY_SHARED}/${INDEX}`) : null;
  try {
    if (policy !== null) return JSON.parse(policy)?.uid === uid;
    if (legacy !== null) {
      const owner = JSON.parse(legacy)?.owner?.uid;
      return owner === uid || (typeof owner === 'number' && String(owner) === uid);
    }
    return explicit || local === uid;
  } catch {
    // A broken ownership record cannot grant access, even after OAuth.
    return false;
  }
}

/** Nothing reads history or starts the remote, sharing or backups until verification succeeds.
 * Failed downloads are not evidence of an empty Disk or permission to replace its data. */
async function verify(session: number, explicit = false) {
  if (session !== generation) return null;
  if (!transport.testMode) {
    let confirmed: boolean;
    try {
      confirmed = await confirmsOwner(session, explicit);
    } catch (e) {
      if (session !== generation) return null;
      if (e instanceof DiskAuthError) {
        stop();
        set({ connected: false, expired: true });
        return false;
      }
      retry = setTimeout(() => {
        retry = null;
        void verify(session, explicit);
      }, RETRY);
      return null;
    }
    if (session !== generation) return null;
    if (!confirmed) {
      notify(tr().settings.diskMismatch);
      await disconnectDisk();
      return null;
    }
    storage.setItem(BINDING, uid);
  }
  begin();
  return true;
}

export async function startSync(account: number, message: typeof notify) {
  if (uid) stop();
  uid = String(account);
  notify = message;
  set({ connected: null });
  const session = generation;
  const hasToken = await transport.hasDiskToken?.();
  if (generation !== session) return;
  if (!hasToken) return set({ connected: false });
  await verify(session);
}

let authorizing = false;
/** "Connect Yandex Disk": Yandex's page asks to allow Oni its folder.
 * null means pending, cancelled, or an account-specific explanation was already shown. */
export async function connectDisk() {
  if (!uid || !transport.diskLogin) return false;
  if (authorizing || useSync.getState().connected !== false) return null;
  const session = generation;
  authorizing = true;
  try {
    if (!(await transport.diskLogin(useLang.getState().lang))) return false;
    if (session !== generation) {
      await transport.setDiskToken?.(null);
      return null;
    }
    storage.removeItem(BINDING);
    set({ connected: null, expired: false });
    return await verify(session, true);
  } finally {
    authorizing = false;
  }
}

/** Disconnected: the other devices' plays leave this one; the files stay on Disk. */
export async function disconnectDisk() {
  stop();
  storage.removeItem(BINDING);
  set({ connected: false, at: null, devices: [], expired: false });
  useRecent.setState((s) => ({ version: s.version + 1 }));
  await transport.setDiskToken?.(null);
}
