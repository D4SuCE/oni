// Oni's folder on the user's Yandex Disk ("Приложения/Oni"): the token reaches only that folder
// (cloud_api:disk.app_folder, Oni's own app at oauth.yandex.ru). The shell adds the token, as it
// does for Yandex Music; files go up and down through the links the API hands out.

import type { Transport } from '../api/transport.ts';

const API = 'https://cloud-api.yandex.net/v1/disk/resources';
/** A request that hangs (a stalled network) fails after this long; the next round tries again. */
const TIMEOUT = 20_000;
/** A file sent to an upload server that does not answer goes again through another one: through a
 * VPN some of them are not reached or hang (27.10.2026: 2 of 12 small files), the API answers. */
const SENDS = 3;

function timed<T>(what: Promise<T>, ms = TIMEOUT): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Yandex Disk: no answer')), ms)));
  return Promise.race([what, late]).finally(() => clearTimeout(timer));
}

/** The token was refused (revoked, expired): Disk has to be connected again. */
export class DiskAuthError extends Error {}

export interface DiskFile {
  name: string;
  /** ISO time of the last change: a file not changed since the last read is not read again. */
  modified: string;
  /** The content's hash: two writes within one second have the same `modified`. */
  md5?: string;
}

/** What DeviceSync needs of Disk; tests give it a fake. */
export interface DiskLike {
  list(folder?: string): Promise<DiskFile[]>;
  read(name: string): Promise<string>;
  write(name: string, text: string, overwrite?: boolean): Promise<void>;
  remove(name: string): Promise<void>;
}

export class YandexDisk implements DiskLike {
  private transport: Transport;
  private wait: number;
  private generation = 0;

  /** A request belonging to an old connection must never retry with the next account's token. */
  invalidate() {
    this.generation++;
  }

  private check(generation: number) {
    if (generation !== this.generation) throw new Error('Yandex Disk: disconnected');
  }

  /** `wait`: how long a request may hang (tests make it short). */
  constructor(transport: Transport, wait = TIMEOUT) {
    this.transport = transport;
    this.wait = wait;
  }

  private async call<T = any>(method: 'GET' | 'DELETE' | 'PUT' | 'POST', url: string, query: Record<string, string | number>): Promise<{ status: number; data: T }> {
    const generation = this.generation;
    const r = await timed(this.transport.request<T>({ method, url, query }), this.wait);
    this.check(generation);
    if (r.status === 401) throw new DiskAuthError('Yandex Disk: not authorized');
    return r;
  }

  private fail(what: string, r: { status: number; data: any }): never {
    throw new Error(`Yandex Disk ${what}: HTTP ${r.status} ${r.data?.message ?? r.data?.error ?? ''}`.trim());
  }

  /** A missing folder and a malformed or partial listing have very different meanings to cleanup. */
  private async entries(path: string) {
    type Entry = DiskFile & { type: 'dir' | 'file'; size: number };
    const entries: Entry[] = [];
    const fields = '_embedded.total,_embedded.items.name,_embedded.items.modified,_embedded.items.md5,_embedded.items.size,_embedded.items.type';
    const generation = this.generation;
    const names = new Set<string>();
    for (;;) {
      this.check(generation);
      const r = await this.call('GET', API, { path: `app:/${path}`, limit: 1000, offset: entries.length, fields });
      if (r.status === 404 && !entries.length) return [];
      if (r.status !== 200) this.fail('list', r);
      const { items, total } = r.data?._embedded ?? {};
      if (!Array.isArray(items) || (total !== undefined && (!Number.isSafeInteger(total) || total < items.length + entries.length))) {
        throw new Error('Yandex Disk: incomplete folder listing');
      }
      for (const item of items) {
        if (typeof item?.name !== 'string' || !item.name || names.has(item.name) || !['file', 'dir'].includes(item.type)) {
          throw new Error('Yandex Disk: invalid folder entry');
        }
        names.add(item.name);
        entries.push(item);
      }
      if (total === entries.length || (total === undefined && items.length < 1000)) return entries;
      if (!items.length) throw new Error('Yandex Disk: incomplete folder listing');
    }
  }

  async list(folder = ''): Promise<DiskFile[]> {
    return this.folder(folder);
  }

  async read(name: string): Promise<string> {
    const data = await this.readOptional(name);
    if (data === null) throw new Error('Yandex Disk download: HTTP 404');
    return data;
  }

  /** Only the account's own metadata endpoint can establish absence, not a failed transfer. */
  async readOptional(name: string): Promise<string | null> {
    const generation = this.generation;
    const link = await this.call('GET', `${API}/download`, { path: `app:/${name}` });
    if (link.status === 404) return null;
    if (link.status !== 200 || !link.data?.href) this.fail('download', link);
    const r = await timed(this.transport.request<string>({ url: link.data.href, responseType: 'text' }), this.wait);
    this.check(generation);
    if (!r.ok || typeof r.data !== 'string') this.fail('download', r);
    return r.data;
  }

  async write(name: string, text: string, overwrite = true): Promise<void> {
    const generation = this.generation;
    for (let i = 1; ; i++) {
      this.check(generation);
      const link = await this.call('GET', `${API}/upload`, { path: `app:/${name}`, overwrite: String(overwrite) });
      if (link.status !== 200) this.fail('upload', link);
      let r;
      try {
        r = await timed(this.transport.request({ method: 'PUT', url: (link.data as any).href, body: text, headers: { 'Content-Type': 'application/json' }, responseType: 'text' }), this.wait);
      } catch (e) {
        // silence or no connection: a new link, another server (an answer, even a refusal, is final)
        if (i < SENDS) continue;
        throw e;
      }
      this.check(generation);
      if (r.status !== 201 && r.status !== 202 && !r.ok) this.fail('upload', r);
      return;
    }
  }

  // ---------------------------------------------------------- a folder of its own (shared uploads)

  async folder(path: string): Promise<(DiskFile & { size: number })[]> {
    return (await this.entries(path)).filter((entry) => entry.type === 'file');
  }

  async folders(path: string): Promise<string[]> {
    return (await this.entries(path)).filter((entry) => entry.type === 'dir').map((entry) => entry.name);
  }

  async mkdir(path: string): Promise<void> {
    const r = await this.call('PUT', API, { path: `app:/${path}` });
    if (r.status !== 201 && r.status !== 409) this.fail('mkdir', r);
  }

  /** A file's bytes (a track), as `path` inside Oni's folder. */
  async writeBytes(path: string, data: ArrayBuffer, type = 'audio/mpeg'): Promise<void> {
    const link = await this.call('GET', `${API}/upload`, { path: `app:/${path}`, overwrite: 'true' });
    if (link.status !== 200) this.fail('upload', link);
    // a track takes longer than a small file: a minute for it
    const r = await this.transport.request({ method: 'PUT', url: (link.data as any).href, body: data, headers: { 'Content-Type': type }, responseType: 'text' });
    if (r.status !== 201 && r.status !== 202 && !r.ok) this.fail('upload', r);
  }

  /** A file the Disk fetches itself from `url` (an upload's stream: no bytes go through the device,
   * so the iPhone shares as the desktop does); done when the Disk says so, in a minute at most. */
  async uploadFrom(path: string, url: string): Promise<void> {
    const r = await this.call('POST', `${API}/upload`, { path: `app:/${path}`, url });
    if (r.status !== 202) this.fail('upload', r);
    await this.finish('upload', r.data?.href);
  }

  /** A 202 accepts work. It does not confirm that a file has been copied or a link removed. */
  private async finish(operation: string, op: string | undefined) {
    const generation = this.generation;
    for (let i = 0; op && i < 60; i++) {
      await new Promise((ok) => setTimeout(ok, i ? 1000 : 300));
      this.check(generation);
      const s = await timed(this.transport.request<any>({ url: op }), this.wait);
      this.check(generation);
      if (s.status === 401) throw new DiskAuthError('Yandex Disk: not authorized');
      if (s.data?.status === 'success') return;
      if (s.data?.status === 'failed') throw new Error(`Yandex Disk ${operation}: failed`);
    }
    throw new Error(`Yandex Disk ${operation}: no answer`);
  }

  /** `uploadFrom` a link `link` gives, a fresh one each try: the Disk fails on about every other
   * link to Yandex's streams at once ("failed" in a second, any server, 27.10.2026), and takes a
   * fresh link to the same track. Up to four tries; any other error at once. */
  async uploadFresh(path: string, link: () => Promise<string>): Promise<void> {
    const generation = this.generation;
    for (let i = 1; ; i++) {
      try {
        this.check(generation);
        const url = await link();
        this.check(generation);
        return await this.uploadFrom(path, url);
      } catch (e) {
        if (i === 4 || !/upload: failed/.test(String((e as Error)?.message))) throw e;
      }
    }
  }

  /** A file's bytes, `path` inside Oni's folder (an uploaded track kept by the backup). */
  async readBytes(path: string): Promise<ArrayBuffer> {
    const link = await this.call('GET', `${API}/download`, { path: `app:/${path}` });
    if (link.status !== 200) this.fail('download', link);
    return this.transport.fetchBytes!((link.data as any).href);
  }

  /** A file moved by Disk itself, nothing sent (a backup's old file into the shared folder). */
  async move(from: string, to: string): Promise<void> {
    const r = await this.call('POST', `${API}/move`, { from: `app:/${from}`, path: `app:/${to}`, overwrite: 'true' });
    if (r.status !== 201 && r.status !== 202) this.fail('move', r);
    if (r.status === 202) await this.finish('move', r.data?.href);
  }

  /** A copy made by Disk itself, nothing sent (one track in two playlists of the backup). */
  async copy(from: string, to: string, overwrite = true): Promise<void> {
    const r = await this.call('POST', `${API}/copy`, { from: `app:/${from}`, path: `app:/${to}`, overwrite: String(overwrite) });
    if (r.status !== 201 && r.status !== 202) this.fail('copy', r);
    if (r.status === 202) await this.finish('copy', r.data?.href);
  }

  /** Opens a folder to anyone with its link; the link (yadi.sk/d/…). */
  async publish(path: string): Promise<string> {
    const r = await this.call('PUT', `${API}/publish`, { path: `app:/${path}` });
    if (r.status !== 200) this.fail('publish', r);
    const meta = await this.call('GET', API, { path: `app:/${path}`, fields: 'public_url' });
    if (meta.status !== 200 || !(meta.data as any)?.public_url) this.fail('publish', meta);
    return (meta.data as any).public_url;
  }

  /** Closes a folder opened by `publish`: its link leads nowhere. */
  async unpublish(path: string): Promise<void> {
    const r = await this.call('PUT', `${API}/unpublish`, { path: `app:/${path}` });
    if (r.status === 404) return;
    if (![200, 400, 409].includes(r.status)) this.fail('unpublish', r);
    // Some closed folders already have no link. Only accept that result after a fresh read.
    const meta = await this.call('GET', API, { path: `app:/${path}`, fields: 'type,public_url' });
    if (meta.status === 404) return;
    if (meta.status !== 200 || meta.data?.type !== 'dir' || meta.data.public_url) {
      throw new Error('Yandex Disk: access revocation not confirmed');
    }
  }

  async remove(name: string): Promise<void> {
    const r = await this.call('DELETE', API, { path: `app:/${name}`, permanently: 'true' });
    if (r.status !== 202 && r.status !== 204 && r.status !== 404) this.fail('remove', r);
    if (r.status === 202) await this.finish('remove', r.data?.href);
  }
}
