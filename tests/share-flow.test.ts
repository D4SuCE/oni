// Real sharing and backup with Disk and the Music API replaced in memory. Never launch either app.
import { strict as assert } from 'node:assert';
import { registerHooks } from 'node:module';
import { test, afterEach } from 'node:test';
import { YandexDisk } from '../src/sync/disk.ts';

const files = new Map<string, string>();
const published = new Set<string>();
const kv = new Map<string, string>();
const device = { id: 'desktop', platform: 'electron' };
const folder = async (path: string) => [...files.keys()].filter((k) => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/'))
  .map((k) => ({ name: k.slice(path.length + 1), size: files.get(k)!.length }));
const disk = {
  folder,
  folders: async (path: string) => [...new Set([...files.keys()].filter((k) => k.startsWith(path + '/') && k.slice(path.length + 1).includes('/')).map((k) => k.slice(path.length + 1).split('/')[0]))],
  read: async (name: string) => {
    if (!files.has(name)) throw new Error('missing');
    return files.get(name)!;
  },
  readOptional: async (name: string) => files.get(name) ?? null,
  write: async (name: string, value: string) => { files.set(name, value); },
  mkdir: async () => {},
  uploadFresh: async (name: string, url: () => Promise<string>) => { files.set(name, await url()); },
  publish: async (path: string) => { published.add(path); return 'https://yadi.sk/d/' + path; },
  unpublish: async (path: string) => { published.delete(path); },
  remove: async (path: string) => {
    for (const k of files.keys()) if (k === path || k.startsWith(path + '/')) files.delete(k);
  },
  copy: async (from: string, to: string) => { files.set(to, await disk.read(from)); },
  move: async (from: string, to: string) => { await disk.copy(from, to); files.delete(from); },
};
const song = (id: string) => ({ id, title: id, artists: [], trackSource: 'UGC' });
const api = {
  account: async () => ({ uid: 1 }),
  playlists: async () => [{ uid: 1, kind: 4, title: 'Private', visibility: 'private' }, { uid: 1, kind: 5, title: 'Public', visibility: 'public' }],
  playlist: async (_uid: number, kind: number) => ({
    trackCount: 2, visibility: kind === 4 ? 'private' : 'public',
    tracks: [kind === 4 ? 'private' : 'public', 'both'].map((id) => ({ id, track: song(id) })),
  }),
  likedTrackKeys: async () => ['liked'],
  tracks: async (ids: string[]) => ids.map(song),
  stream: async (id: string) => ({ url: 'audio-' + id }),
  setPlaylistDescription: async () => {},
};
const storage = {
  getItem: (key: string) => kv.get(key) ?? null,
  setItem: (key: string, value: string) => { kv.set(key, value); },
  removeItem: (key: string) => { kv.delete(key); },
};
const real = { ...disk };
const realApi = { ...api };
const transport = { testMode: false };
Object.assign(globalThis, { api, disk, storage, device, transport });
const replacements = new Map(Object.entries({
  'api/client.ts': 'export const api=globalThis.api, storage=globalThis.storage, transport=globalThis.transport;',
  'player/player.ts': 'export const offline={entries:()=>[]};',
  'sync/index.ts': 'export const disk=globalThis.disk, thisDevice=globalThis.device, useSync={getState:()=>({connected:true})};',
  'i18n.ts': 'export const tr=()=>({common:{liked:"Liked"}});',
  'together/disk.ts': 'export const linkId=x=>x;',
}).map(([name, source]) => [new URL('../src/' + name, import.meta.url).href, source]));
registerHooks({
  load(url, context, next) {
    const source = replacements.get(url);
    return source ? { format: 'module', shortCircuit: true, source } : next(url, context);
  },
});
const owner = await import('../src/share/owner.ts');
const backup = await import('../src/backup/backup.ts');
const day = '2026-12-18';
const now = Date.parse(day);
const daily = 'backup/' + day + '.json';
const start = () => owner.startSharing(1);

afterEach(async () => {
  owner.stopSharing();
  transport.testMode = false;
  Object.assign(disk, real);
  Object.assign(api, realApi);
  owner.useShare.setState({ on: true });
  kv.clear();
  files.clear();
  published.clear();
});

test('the public folder only contains public and Liked audio, even after the daily backup', async () => {
  await start();
  await backup.backUp(now);
  const pool = [...published][0];
  const index = JSON.parse(await disk.read(pool + '/index.json'));
  assert.deepEqual(index.playlists.flatMap((p) => p.tracks.map((t) => t.file)).sort(), ['both.mp3', 'liked.mp3', 'public.mp3']);
  assert.deepEqual((await folder(pool)).map((f) => f.name).sort(), ['both.mp3', 'index.json', 'liked.mp3', 'public.mp3']);
  const copy = await backup.read(day);
  assert.equal(await disk.read(copy.uploads!.private.files[0]), 'audio-private');
});

test('old shared archives are closed before publication, preserving their audio and file references', async () => {
  published.add('shared');
  files.set('shared/private.mp3', 'old song');
  const pathname = 'backup/2026-12-17.json';
  const previous = JSON.stringify({ v: 1, at: now - 86400000, likes: [], playlists: [], uploads: { private: { title: 'p', artists: [], files: ['shared/private.mp3'] } } });
  files.set(pathname, previous);
  await start();
  await backup.backUp(now);
  assert(!published.has('shared'));
  assert.equal(files.get('shared/private.mp3'), 'old song');
  assert.equal(files.get(pathname), previous);
});

test('an unreadable daily copy stops the write, cleanup and completion flag', async () => {
  for (const body of ['{', '{"v":2}', '{"v":1}']) {
    files.set(daily, body);
    await backup.backUp(now).catch(() => {});
    assert.equal(files.get(daily), body);
    assert.equal(kv.has('backup.day'), false);
    assert.deepEqual([...files.keys()], [daily]);
  }
});

test('a later device backs up its own downloads without rewriting the other device file', async () => {
  const previous = JSON.stringify({ v: 1, at: now, likes: [], playlists: [], downloads: { phone: { platform: 'ios', tracks: [{ id: '11' }] } } });
  files.set(daily, previous);
  await backup.backUp(now);
  assert.equal(files.get(daily), previous);
  assert.deepEqual(Object.keys((await backup.read(day)).downloads!).sort(), ['desktop', 'phone']);
});

test('revocation closes both the folder and individual links despite Music errors, and retries when disabled', async () => {
  await start();
  files.set('links/one/info.json', '{}');
  published.add('links/one');
  api.playlists = async () => { throw new Error('Music unavailable'); };
  disk.unpublish = async () => { throw new Error('Disk unavailable'); };
  await owner.setSharing(false);
  await new Promise((ok) => setImmediate(ok));
  assert(owner.useShare.getState().error);
  disk.unpublish = real.unpublish;
  await owner.shareUploads();
  assert.equal(published.size, 0);
  assert(!files.has('links/one/info.json'));
});

test('an earlier publication cannot reopen after disabling sharing', async () => {
  const busy = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  disk.publish = async (path) => { busy.resolve(); await resume.promise; return real.publish(path); };
  const working = start();
  await busy.promise;
  const off = owner.setSharing(false);
  await new Promise((ok) => setImmediate(ok));
  resume.resolve();
  await Promise.all([working, off]);
  assert.equal(published.size, 0);
});

test('a legacy off switch beats the first device default, but not a later explicit choice', async () => {
  await start();
  owner.stopSharing();
  kv.clear();
  kv.set('share.uploads', '0');
  await start();
  assert.equal(published.size, 0);
  assert.equal(JSON.parse(files.get('sharing.json')!).on, false);
  owner.stopSharing();
  kv.clear();
  await start();
  assert.equal(published.size, 0);
  await owner.setSharing(true);
  owner.stopSharing();
  kv.set('share.uploads', '0');
  await start();
  assert.equal(owner.useShare.getState().on, true);
  assert(published.has('published'));
});

test('a truncated private playlist cannot release a liked file or produce a partial backup', async () => {
  await start();
  api.likedTrackKeys = async () => ['private'];
  api.playlist = async (uid, kind) => kind === 4
    ? { trackCount: 2, tracks: [{ id: 'both', track: song('both') }] }
    : realApi.playlist(uid, kind);
  await owner.shareUploads();
  assert(!files.has('published/private.mp3'));
  assert(!published.has('published'));
  assert(owner.useShare.getState().error);
  await assert.rejects(backup.snapshot());
});

test('an unfinished lookup must not silently drop a track from a backup', async () => {
  api.playlist = async () => ({ trackCount: 2, tracks: [{ id: 'one' }, { id: 'two' }] });
  api.tracks = async () => [song('one')];
  await assert.rejects(backup.snapshot());
});

test('an upload finishing on another device after a playlist was closed cannot leave it accessible', async () => {
  const phone = await import('../src/share/owner.ts?phone');
  const busy = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  disk.uploadFresh = async (path, url) => {
    if (path === 'published/public.mp3') {
      busy.resolve();
      await resume.promise;
    }
    return real.uploadFresh(path, url);
  };
  const working = start();
  try {
    await busy.promise;
    api.playlists = async () => (await realApi.playlists()).map((pl) => ({ ...pl, visibility: 'private' }));
    await phone.startSharing(1);
    resume.resolve();
    await working;
    assert(!published.has('published') || !files.has('published/public.mp3'));
    await phone.shareUploads();
    assert(!files.has('published/public.mp3'));
    assert(published.has('published'));
  } finally {
    resume.resolve();
    phone.stopSharing();
  }
});

test('the remaining device repairs a stale upload even when the playlists have not changed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  await start();
  files.set('published/private.mp3', 'stale');
  t.mock.timers.tick(6 * 60_000);
  await new Promise((ok) => setImmediate(ok));
  assert(!files.has('published/private.mp3'));
  assert(published.has('published'));
});

test('a zero-byte public copy is replaced before it can appear in the index', async () => {
  files.set('published/public.mp3', '');
  await start();
  assert.equal(files.get('published/public.mp3'), 'audio-public');
  assert(published.has('published'));
});

test('a success response without a directory listing must never authorize cleanup', async () => {
  const client = new YandexDisk({ request: async () => ({ ok: true, status: 200, data: {} }) } as any);
  await assert.rejects(client.folder('shared'));
  await assert.rejects(client.folders('links'));
  await assert.rejects(client.list());
});

test('a like alone never reveals a private track, a public playlist authorizes the same file', async () => {
  api.likedTrackKeys = async () => ['private', 'liked', 'both'];
  await start();
  assert.deepEqual((await folder('published')).map((f) => f.name).sort(), ['both.mp3', 'index.json', 'liked.mp3', 'public.mp3']);
  api.playlists = async () => (await realApi.playlists()).map((p) => ({ ...p, visibility: 'private' }));
  await owner.shareUploads();
  assert.deepEqual((await folder('published')).map((f) => f.name).sort(), ['index.json', 'liked.mp3']);
});

test('test mode leaves the actual folders alone, even when called manually', async () => {
  transport.testMode = true;
  files.set('links/one/info.json', '{}');
  published.add('shared');
  await start();
  await owner.shareUploads();
  await owner.setSharing(false);
  await backup.backUp(now);
  assert.deepEqual([...files.keys()], ['links/one/info.json']);
  assert.deepEqual([...published], ['shared']);
});

test('a device honors a newer off switch, and a pending revocation survives restart', async () => {
  await start();
  files.set('sharing.json', JSON.stringify({ v: 1, uid: '1', on: false, at: Date.now() - 10 }));
  await owner.shareUploads();
  assert.equal(published.size, 0);
  await owner.setSharing(true);
  assert(published.has('published'));
  disk.readOptional = async () => { throw new Error('offline'); };
  disk.unpublish = async () => { throw new Error('offline'); };
  await owner.setSharing(false);
  assert(owner.useShare.getState().error);
  owner.stopSharing();
  Object.assign(disk, real);
  await start();
  assert.equal(published.size, 0);
  assert.equal(JSON.parse(files.get('sharing.json')!).on, false);
});

test('a failed removal is visible and retried without opening an expired link again', async () => {
  files.set('links/one/info.json', JSON.stringify({ until: 1 }));
  published.add('links/one');
  disk.remove = async () => { throw new Error('busy'); };
  await start();
  assert(!published.has('links/one'));
  assert(owner.useShare.getState().error);
  disk.remove = real.remove;
  await owner.shareUploads();
  assert(!files.has('links/one/info.json'));
  assert(!owner.useShare.getState().error);
});

test('an invalidated Disk request cannot retry with the next user token', async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  const urls: string[] = [];
  const client = new YandexDisk({ request: async ({ url }) => {
    urls.push(url);
    if (url.endsWith('upload')) return { status: 200, data: { href: 'server' } };
    started.resolve();
    await response.promise;
    throw new Error('offline');
  } } as any);
  const write = client.write('day', '{}');
  await started.promise;
  client.invalidate();
  response.resolve();
  await assert.rejects(write);
  assert.equal(urls.length, 2);
});

test('a file read timeout stops backup without processing expired files', async () => {
  files.set(daily, '{}');
  disk.read = async () => { throw new Error('timeout'); };
  await assert.rejects(backup.backUp(now));
  assert.deepEqual([...files.keys()], [daily]);
  assert.equal(kv.has('backup.day'), false);
});

test('a late answer after disconnect must not resume a backup', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  disk.folder = async (path) => {
    started.resolve();
    await resume.promise;
    return real.folder(path);
  };
  const working = backup.backUp(now);
  await started.promise;
  backup.stopBackup();
  resume.resolve();
  await assert.rejects(working);
  assert(!files.size && !kv.has('backup.day'));
});

test('Disk confirming an unpublish request is not enough when the link is still public', async () => {
  let link: string | null = 'mock-link';
  const client = new YandexDisk({ request: async ({ method }) => method === 'GET'
    ? { status: 200, data: { type: 'dir', public_url: link } }
    : { status: 200, data: {} } } as any);
  await assert.rejects(client.unpublish('shared'));
  link = null;
  await client.unpublish('shared');
});

test('the owner checks links again on startup after seven days away', async () => {
  files.set('links/old/info.json', JSON.stringify({ until: Date.now() - 1 }));
  files.set('links/old/track.mp3', 'audio');
  files.set('links/live/info.json', JSON.stringify({ until: Date.now() + 86400000 }));
  published.add('links/old');
  published.add('links/live');
  await start();
  assert(!files.has('links/old/track.mp3') && !published.has('links/old'));
  assert(files.has('links/live/info.json') && published.has('links/live'));
});

test('a late answer after logging out cannot republish or overwrite the next user status', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  api.playlists = async () => {
    started.resolve();
    await resume.promise;
    return realApi.playlists();
  };
  const working = start();
  await started.promise;
  owner.stopSharing();
  Object.assign(api, realApi);
  await start();
  await owner.setSharing(false);
  resume.resolve();
  await working;
  assert.equal(published.size, 0);
  assert.equal(owner.useShare.getState().on, false);
});

test('consolidation only copies an earlier playlist archive, including in an isolated pool', async () => {
  files.set('recovery/old/one.mp3', 'kept original');
  const before = { one: { title: 'one', artists: [], files: ['recovery/old/one.mp3'] } };
  const out = await backup.keepUploads([song('one') as any], before, 'recovery/private');
  assert.equal(await disk.read(out.one.files[0]), 'kept original');
  assert.equal(files.get('recovery/old/one.mp3'), 'kept original');
});

test('periodic polling sees visibility changes made elsewhere and closes a re-opened legacy folder', async () => {
  const timeout = globalThis.setTimeout;
  let poll;
  globalThis.setTimeout = ((fn) => { poll = fn; return 42; }) as typeof setTimeout;
  const now = Date.now;
  try {
    await start();
    assert(files.has('published/public.mp3'));
    published.add('shared');
    api.playlists = async () => (await realApi.playlists()).map((pl) => ({ ...pl, visibility: 'private' }));
    Date.now = () => now() + 61 * 60_000;
    await poll();
    await new Promise((resolve) => setImmediate(resolve));
    assert(!published.has('shared'), 'legacy folder still public');
    assert(!files.has('published/public.mp3'), 'private upload still public');
  } finally {
    Date.now = now;
    globalThis.setTimeout = timeout;
  }
});

test('a delayed consent saved offline cannot cancel an unseen revocation even with a fast clock', async (t) => {
  await start();
  await owner.setSharing(false);
  t.mock.timers.enable({ apis: ['Date'], now: now + 60000 });
  disk.readOptional = async () => { throw new Error('offline'); };
  await owner.setSharing(true);
  assert(kv.has('share.pending'));
  const consent = kv.get('share.pending')!;
  owner.stopSharing();
  disk.readOptional = real.readOptional;
  kv.clear();
  t.mock.timers.setTime(now);
  await start();
  await owner.setSharing(false);
  owner.stopSharing();
  kv.clear();
  kv.set('share.pending', consent);
  await start();
  assert.equal(published.size, 0);
  assert.equal(owner.useShare.getState().on, false);
  assert(!kv.has('share.pending'));
});

test('a failed revocation write still closes links and retries with the same marker', async () => {
  await start();
  const attempted: string[] = [];
  disk.write = async (path, value) => {
    if (path.startsWith('sharing-off-')) {
      attempted.push(path);
      if (attempted.length === 1) throw new Error('offline');
    }
    await real.write(path, value);
  };
  await owner.setSharing(false);
  assert.equal(published.size, 0);
  assert(kv.has('share.pending'));
  assert.ok(owner.useShare.getState().error);
  owner.stopSharing();
  await start();
  assert.equal(attempted.length, 2);
  assert.equal(attempted[0], attempted[1]);
  assert(!kv.has('share.pending'));
  assert.equal(owner.useShare.getState().error, null);
  assert.equal(published.size, 0);
});
