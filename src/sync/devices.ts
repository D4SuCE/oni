// The shared history (the user: "one history of Oni for the account, PC and phone"): every device
// keeps its own file in Oni's folder on Yandex Disk, `device-<id>.json`, with only what it heard
// itself, and reads the others'. Nothing is overwritten by another device, so there is nothing to
// resolve; another device's plays are a layer read beside this one's (wave/history.ts, playLog.ts,
// recent.ts), never saved here nor sent back.

import type { HistoryEntry } from '../wave/history.ts';
import type { DeviceLog } from '../player/playLog.ts';
import type { RecentPlay } from '../player/recent.ts';
import type { SharedFeedback } from '../recs/feedback.ts';
import type { DownloadLogEntry } from '../player/downloadLog.ts';
import type { SoundLogEntry } from '../player/soundLog.ts';
import type { DiskLike } from './disk.ts';

export interface Device {
  id: string;
  /** 'electron' (Windows) or 'ios', named in the interface language when shown. */
  platform: string;
}

export interface DeviceFile {
  v: 1;
  device: Device;
  /** When it was written, ms epoch. */
  at: number;
  history: Record<string, HistoryEntry>;
  log: DeviceLog;
  recent: RecentPlay[];
  /** "Skipped", hidden from the mixes, demoted artists, brought back (recs/feedback.ts); not in older files. */
  feedback?: SharedFeedback;
  /** What this device downloaded, asked by what (player/downloadLog.ts): read by the developer, not by Oni. */
  downloads?: DownloadLogEntry[];
  /** The iPhone's plays, pauses and what iOS said of other apps' sound (player/soundLog.ts): read by the developer, not by Oni. */
  sounds?: SoundLogEntry[];
}

/** The parts of this device's memory that are shared. */
export interface Shared {
  history: { own(): Record<string, HistoryEntry>; setRemote(devices: Record<string, HistoryEntry>[]): void; restore(entries: Record<string, HistoryEntry>): void };
  playLog: { own(): DeviceLog; setRemote(devices: DeviceLog[]): void; restore(log: DeviceLog): void };
  recent: { own(): RecentPlay[]; setRemote(plays: RecentPlay[]): void; restore(plays: RecentPlay[]): void };
  /** Decisions, the latest winning: the other devices' and this one's own file are read alike. */
  feedback?: { own(): SharedFeedback; setRemote(devices: SharedFeedback[]): void };
  downloads?: { own(): DownloadLogEntry[] };
  sounds?: { own(): SoundLogEntry[] };
}

const PREFIX = 'device-';
const fileOf = (id: string) => `${PREFIX}${id}.json`;

export class DeviceSync {
  /** The other devices' files as last read, by file name. */
  private theirs = new Map<string, { modified: string; md5?: string; file: DeviceFile }>();
  /** What this device last sent (without its time): unchanged, it is not sent again. */
  private sent = '';
  /** This device's own file on Disk has been read (and what this one lost taken back from it). Until
   * then nothing is sent: what is here may be less than the file there (the user, 25.10.2026: the
   * phone's storage lost a night of plays, Oni started anew and sent the rest over the file). */
  private restored = false;
  private exists = false;
  private writing: Promise<void> = Promise.resolve();
  private generation = 0;

  private disk: DiskLike;
  private shared: Shared;
  readonly device: Device;
  private now: () => number;

  constructor(disk: DiskLike, shared: Shared, device: Device, now = () => Date.now()) {
    this.disk = disk;
    this.shared = shared;
    this.device = device;
    this.now = now;
  }

  get fileName() {
    return fileOf(this.device.id);
  }

  /** The other devices, as last read. */
  devices(): { device: Device; at: number }[] {
    return [...this.theirs.values()].map(({ file }) => ({ device: file.device, at: file.at }));
  }

  /** Sends this device's file if anything changed since the last time; true when sent. */
  push(): Promise<boolean> {
    if (!this.restored) return Promise.resolve(false);
    // A visibility event can race a scheduled sync. Take the next snapshot only
    // when the previous write has settled, and never write across a disconnect.
    const generation = this.generation;
    const job = this.writing.then(() => this.send(generation));
    this.writing = job.then(() => {}, () => {});
    return job;
  }

  private async send(generation: number) {
    if (!this.restored || generation !== this.generation) return false;
    const body = { history: this.shared.history.own(), log: this.shared.playLog.own(), recent: this.shared.recent.own(), feedback: this.shared.feedback?.own(), downloads: this.shared.downloads?.own(), sounds: this.shared.sounds?.own() };
    const key = JSON.stringify(body);
    if (key === this.sent) return false;
    const file: DeviceFile = { v: 1, device: this.device, at: this.now(), ...body };
    try {
      // A stale listing or a file created since pull() is not permission to overwrite it.
      await this.disk.write(this.fileName, JSON.stringify(file), this.exists);
    } catch (e) {
      if (!this.exists && generation === this.generation) this.restored = false;
      throw e;
    }
    if (generation !== this.generation) return false;
    this.exists = true;
    this.sent = key;
    return true;
  }

  /** Reads the files changed since the last time, and lays the other devices beside this one. */
  async pull(): Promise<void> {
    const generation = this.generation;
    const all = await this.disk.list();
    if (generation !== this.generation) return;
    if (!this.restored) await this.restore(all.some((f) => f.name === this.fileName), generation);
    if (generation !== this.generation) return;
    const listed = all.filter((f) => f.name.startsWith(PREFIX) && f.name.endsWith('.json') && f.name !== this.fileName);
    const names = new Set(listed.map((f) => f.name));
    for (const name of this.theirs.keys()) if (!names.has(name)) this.theirs.delete(name);
    for (const f of listed) {
      const cached = this.theirs.get(f.name);
      if (cached && cached.modified === f.modified && cached.md5 === f.md5) continue;
      try {
        const file = JSON.parse(await this.disk.read(f.name)) as DeviceFile;
        if (generation !== this.generation) return;
        // A file of a later Oni (another format) or a broken one is left alone.
        if (file?.v !== 1 || !file.device || file.device.id === this.device.id) continue;
        this.theirs.set(f.name, { modified: f.modified, md5: f.md5, file });
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        console.warn(`[sync] ${f.name} is not readable, left alone`, e); // in the log, not silently
      }
    }
    this.apply();
  }

  /** This device's own file, once: what it keeps and this one lost comes back here. */
  private async restore(exists: boolean, generation: number) {
    if (exists) {
      // Only a known, readable copy grants permission to replace it. A later round retries.
      const file = JSON.parse(await this.disk.read(this.fileName)) as DeviceFile;
      if (generation !== this.generation) return;
      if (file?.v !== 1 || file.device?.id !== this.device.id ||
          !file.history || typeof file.history !== 'object' || Array.isArray(file.history) ||
          !Array.isArray(file.log?.plays) || !file.log.tracks || !Array.isArray(file.recent)) {
        throw new Error('Unrecognized device history. Leaving the original on Disk.');
      }
      this.shared.history.restore(file.history);
      this.shared.playLog.restore(file.log);
      this.shared.recent.restore(file.recent);
      if (file.feedback) this.shared.feedback?.setRemote([file.feedback]);
    }
    this.exists = exists;
    this.restored = true;
  }

  /** Forgets the other devices (Disk disconnected). */
  clear() {
    this.generation++;
    this.theirs.clear();
    this.sent = '';
    this.restored = false;
    this.exists = false;
    this.writing = Promise.resolve();
    this.apply();
  }

  private apply() {
    const files = [...this.theirs.values()].map((x) => x.file);
    this.shared.history.setRemote(files.map((f) => f.history ?? {}));
    this.shared.playLog.setRemote(files.map((f) => f.log ?? { plays: [], tracks: {} }));
    this.shared.recent.setRemote(files.flatMap((f) => (f.recent ?? []).map((p) => ({ ...p, device: f.device.platform }))));
    this.shared.feedback?.setRemote(files.flatMap((f) => (f.feedback ? [f.feedback] : [])));
  }
}
