// Upgrade two 3.8.2 installations against one Disk. Keep the actual sync, sharing,
// backup and YandexDisk code. Only the network, Music and device state live in memory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';
import type { HttpRequest } from '../src/api/transport.ts';
import { readMark, withMark } from '../src/share/mark.ts';
import { readShared, sharedFileUrl } from '../src/share/shared.ts';

const today = '2026-12-18';
const yesterday = '2026-12-17';
const oldLink = 'https://disk.yandex.ru/d/shared';
const user = { uid: 22, name: 'Owner' };
const playlists = ['private', 'public'].map((visibility, i) => ({
  uid: user.uid, kind: 4 + i, title: visibility, visibility, trackCount: 1, revision: 1, description: withMark('notes', oldLink),
}));
const song = (id: string) => ({ id, title: id, trackSource: 'UGC', artists: [] });
const legacy = {
  v: 1, at: Date.parse(yesterday), likes: ['private'],
  playlists: playlists.map(({ kind, title }) => ({ kind, title, tracks: [{ id: title }] })),
  uploads: Object.fromEntries(playlists.map(({ title }) => [title, { title, artists: [], files: ['shared/' + title + '.mp3'] }])),
};
const restored: ArrayBuffer[] = [];
const api = {
  account: async () => ({ ...user, displayName: user.name }),
  playlists: async () => structuredClone(playlists),
  playlist: async (_uid: number, kind: number) => {
    const p = playlists.find((entry) => entry.kind === kind)!;
    return { ...p, tracks: [{ id: p.title, track: song(p.title) }] };
  },
  likedTrackKeys: async () => ['private'],
  tracks: async (ids: string[]) => ids.map(song),
  stream: async (id: string) => ({ url: 'stream:' + id }),
  setPlaylistDescription: async (kind: number, description: string) => {
    const list = playlists.find((p) => p.kind === kind)!;
    list.description = description;
    list.revision++;
    return { ...list };
  },
  createPlaylist: async (title: string) => {
    const list = { uid: user.uid, kind: 4 + playlists.length, title, visibility: 'private', trackCount: 0, revision: 1, description: '' };
    playlists.push(list);
    return { ...list };
  },
  upload: async ({ data }: { data: ArrayBuffer }) => { restored.push(data); },
};

function diskService() {
  const apiRoot = 'https://cloud-api.yandex.net/v1/disk/';
  const folders = new Set(['', 'shared', 'backup']);
  const links = new Map([['shared', oldLink]]);
  const files = new Map([
    ['shared/index.json', JSON.stringify({ v: 1, owner: user, updated: legacy.at, playlists: [] })],
    ['shared/public.mp3', 'archived-public'],
    ['shared/private.mp3', 'archived-private'],
    ['backup/' + yesterday + '.json', JSON.stringify(legacy)],
  ]);
  const changes: string[] = [];
  const pathOf = (value: unknown) => {
    assert.equal(typeof value, 'string');
    assert.match(String(value), /^app:\//);
    return String(value).slice(5);
  };
  const parentOf = (path: string) => path.substring(0, path.lastIndexOf('/'));
  const reply = (status: number, data: any = {}) => ({ status, ok: status >= 200 && status < 300, data });
  const download = (path: string) => files.has(path) ? reply(200, { href: 'read:' + path }) : reply(404);
  const request = async ({ method = 'GET', url, query = {}, body }: HttpRequest) => {
    if (method === 'GET' && url.startsWith('read:')) return reply(200, files.get(url.slice(5)));
    if (method === 'PUT' && url.startsWith('write:')) {
      assert.equal(typeof body, 'string');
      files.set(url.slice(6), String(body));
      return reply(201);
    }
    if (url === 'operation:done') return reply(200, { status: 'success' });
    if (url === apiRoot + 'public/resources/download') {
      const match = [...links].find(([, link]) => link === query.public_key);
      return match ? download(match[0] + String(query.path)) : reply(404);
    }
    assert.ok(url.startsWith(apiRoot + 'resources'));
    const path = pathOf(query.path);
    const action = method + ' ' + url.slice(apiRoot.length);
    if (!folders.has(parentOf(path))) return reply(404);
    if (action === 'GET resources/download') return download(path);
    if (action === 'GET resources/upload') {
      if (files.has(path) && query.overwrite !== 'true') return reply(409);
      return reply(200, { href: 'write:' + path });
    }
    if (action === 'POST resources/upload') {
      files.set(path, String(query.url));
      return reply(202, { href: 'operation:done' });
    }
    if (action === 'POST resources/copy') {
      const from = pathOf(query.from);
      if (!files.has(from)) return reply(404);
      if (files.has(path) && query.overwrite !== 'true') return reply(409);
      files.set(path, files.get(from)!);
      return reply(201);
    }
    if (action === 'DELETE resources') return reply(files.delete(path) ? 204 : 404);
    if (action === 'PUT resources') {
      if (folders.has(path)) return reply(409);
      folders.add(path);
      return reply(201);
    }
    if (!folders.has(path)) return reply(404);
    if (action === 'PUT resources/publish' || action === 'PUT resources/unpublish') {
      if (action.endsWith('/publish')) links.set(path, 'https://disk.yandex.ru/d/' + path);
      else links.delete(path);
      changes.push(action + ' ' + path);
      return reply(200);
    }
    assert.equal(action, 'GET resources');
    const items = [...folders, ...files.keys()].filter((f) => f && parentOf(f) === path).map((f) => {
      const name = f.slice(f.lastIndexOf('/') + 1);
      const content = files.get(f);
      return content === undefined ? { name, type: 'dir' } : {
        name, type: 'file', size: Buffer.byteLength(content), modified: today, md5: createHash('md5').update(content).digest('hex'),
      };
    });
    return reply(200, { type: 'dir', public_url: links.get(path), _embedded: { total: items.length, items } });
  };
  return { request, files, links, changes };
}

// Separate module instances model the two running apps, including their retry timers,
// stored sharing preferences, pending changes, device IDs and cached Disk connection.
let service = diskService();
function client(id: string, platform: string) {
  const downloads: string[] = [];
  const values = new Map([['sync.device', id], ['share.uploads', '1'], ['share.link', oldLink]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  const transport = {
    platform, online: true, canUpload: true, hasDiskToken: async () => true,
    request: async (req: HttpRequest) => {
      if (!transport.online) throw new Error('offline');
      return service.request(req);
    },
    fetchBytes: async (url: string) => {
      downloads.push(url);
      return new TextEncoder().encode((await transport.request({ url })).data).buffer;
    },
  };
  return { storage, transport, downloads, api };
}
const clients = { pc: client('pc', 'electron'), phone: client('phone', 'ios') };
const initialPlaylists = structuredClone(playlists);
const originalApi = { ...api };
let run = 0;
beforeEach(() => {
  run++;
  service = diskService();
  playlists.splice(0, playlists.length, ...structuredClone(initialPlaylists));
  restored.length = 0;
  Object.assign(api, originalApi);
  clients.pc = client('pc', 'electron');
  clients.phone = client('phone', 'ios');
});
Object.assign(globalThis, { clients, document: { addEventListener() {}, removeEventListener() {} } });
const sources = new URL('../src/', import.meta.url).href;
const mocks = {
  'api/client.ts': 'export const {storage,transport,api} = globalThis.clients[new URL(import.meta.url).searchParams.get("id")];',
  'player/player.ts': [
    'const shared = (value) => ({own:()=>value,setRemote(){},restore(){}});',
    'export const history=shared({}), playLog=shared({plays:[],tracks:{}}), recentPlays=shared([]), recsFeedback=shared({});',
    'export const downloadLog=shared([]), soundLog=shared([]), useRecent={setState(){}}, offline={entries:()=>[]};',
  ].join('\n'),
  'sync/elsewhere.ts': 'export function startElsewhere() {} export function stopElsewhere() {}',
  'i18n.ts': 'export const tr=()=>({common:{liked:"Liked"}, settings:{diskMismatch:"wrong account"}}), useLang={};',
};
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (!result.url.startsWith(sources) || !context.parentURL?.startsWith(sources)) return result;
    return { ...result, url: result.url + new URL(context.parentURL).search };
  },
  load(url, context, next) {
    const path = url.slice(sources.length).split('?')[0];
    const source = url.startsWith(sources) && mocks[path as keyof typeof mocks];
    return source ? { format: 'module', shortCircuit: true, source } : next(url, context);
  },
});
async function device(id: keyof typeof clients) {
  const key = '?id=' + id + '&run=' + run;
  const sync = await import(sources + 'sync/index.ts' + key);
  const owner = await import(sources + 'share/owner.ts' + key);
  const backup = await import(sources + 'backup/backup.ts' + key);
  async function start() {
    // Wait for the actual first round. A second, manually triggered refresh could
    // conceal a startup failure that the user would see during the upgrade.
    const finished = Promise.withResolvers<void>();
    const unsubscribe = owner.useShare.subscribe((state, before) => {
      if (state.error || (before.busy && !state.busy)) finished.resolve();
    });
    await sync.startSync(user.uid, assert.fail);
    assert.equal(sync.useSync.getState().connected, true);
    assert.equal(clients[id].storage.getItem('ui.sync.owner'), String(user.uid));
    await finished.promise;
    unsubscribe();
    assert.equal(owner.useShare.getState().error, null);
    await sync.syncNow();
    assert.ok(sync.useSync.getState().at);
  }
  return { start, sync, owner, backup, ...clients[id] };
}

test('two 3.8.2 clients migrate the same Disk, restore both archives and honor an offline revocation', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  const { files, links, changes, request } = service;
  const now = Date.parse(today);
  const privateUrl = (link: string) => sharedFileUrl(link, 'private.mp3', request);
  assert.ok(await privateUrl(oldLink), 'the old link actually exposes the private file');
  await pc.start();
  await assert.rejects(privateUrl(oldLink), /404/);
  const link = readMark(playlists[1].description)!;
  assert.equal(link, links.get('published'));
  assert.deepEqual(changes.slice(0, 2), ['PUT resources/unpublish shared', 'PUT resources/publish published']);
  const index = await readShared(link, request);
  assert.deepEqual(index.playlists.flatMap((p) => p.tracks.map((track) => track.id)), ['public']);
  assert.ok(await sharedFileUrl(link, 'public.mp3', request));
  await assert.rejects(privateUrl(link), /404/);
  // A new private song has no old file. The backup has to fetch it through Disk.
  playlists.push({ ...playlists[0], kind: 6, title: 'new', description: '' });
  assert.equal(await pc.backup.backUp(now), true);

  // The stale phone can still reopen the old folder. Its own upgrade closes that link again.
  await phone.sync.disk.publish('shared');
  assert.ok(await privateUrl(oldLink));
  await phone.start();
  await assert.rejects(privateUrl(oldLink), /404/);
  assert.equal(await phone.backup.backUp(now + 1000), true);
  assert.deepEqual(await phone.backup.list(), [today, yesterday]);
  const old = await phone.backup.read(yesterday);
  const merged = await pc.backup.read(today);
  assert.deepEqual(old, legacy);
  assert.deepEqual(Object.keys(merged.downloads).sort(), ['pc', 'phone']);
  for (const id of ['private', 'public']) {
    assert.deepEqual(merged.uploads[id].files, ['backup/audio/' + id + '.mp3']);
    assert.equal(files.get(merged.uploads[id].files[0]), 'archived-' + id);
  }
  assert.equal(files.get(merged.uploads.new.files[0]), 'stream:new');
  assert.ok(![...files.keys()].some((path) => path.startsWith('backup/audio/staging/')));
  await assert.rejects(sharedFileUrl(link, 'new.mp3', request), /404/);
  assert.deepEqual([...links.keys()], ['published']);
  await assert.rejects(privateUrl(link), /404/);

  phone.transport.online = false;
  await phone.owner.setSharing(false);
  assert.ok(phone.owner.useShare.getState().error);
  assert.ok(phone.storage.getItem('share.pending'));
  assert.ok(await sharedFileUrl(link, 'public.mp3', request));
  phone.transport.online = true;
  await phone.start();
  assert.equal(phone.storage.getItem('share.pending'), null);
  await pc.owner.shareUploads();
  assert.equal(pc.owner.useShare.getState().on, false);
  assert.equal(pc.owner.useShare.getState().error, null);
  assert.equal(links.size, 0);
  assert.equal(readMark(playlists[1].description), null);
  await assert.rejects(readShared(link, request), /404/);
  assert.equal(files.get('backup/' + yesterday + '.json'), JSON.stringify(legacy));
  assert.equal(files.get('shared/private.mp3'), 'archived-private');

  // Yandex Music no longer has the private song. Both generations must restore its actual bytes.
  api.tracks = async () => [];
  for (const copy of [old, merged]) {
    const result = await pc.backup.restorePlaylist(copy, 4, 'restored');
    assert.ok(!result.lost);
  }
  assert.equal(restored.length, 2);
  assert.deepEqual(pc.downloads, ['read:shared/private.mp3', 'read:backup/audio/private.mp3']);
  for (const data of restored) assert.ok(new TextDecoder().decode(data).endsWith('archived-private'));
});

test('delayed enable from PC after phone opted out', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  await pc.start();
  await phone.start();
  await pc.owner.setSharing(false);
  assert.equal(service.links.size, 0);
  // Phone still shows the previous "on". Let a new PC request reach the upload server late.
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = pc.transport.request;
  pc.transport.request = async (req) => {
    if (req.url === 'write:sharing.json' && JSON.parse(String(req.body)).on) {
      started.resolve();
      await finish.promise;
    }
    return request(req);
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 100 });
  const working = pc.owner.setSharing(true);
  try {
    await Promise.race([started.promise, working.then(() => assert.fail('upload was not intercepted'))]);
    t.mock.timers.tick(100);
    await phone.owner.setSharing(false);
    assert.equal(phone.owner.useShare.getState().error, null);
    assert.equal(service.links.size, 0);
  } finally {
    finish.resolve();
    await working;
  }
  assert.equal(pc.owner.useShare.getState().on, false);
  await phone.owner.shareUploads();
  assert.equal(service.links.size, 0, 'old PC request reopened the public folder');
  assert.equal(phone.owner.useShare.getState().on, false);
  await pc.start();
  assert.equal(pc.owner.useShare.getState().on, false);
  assert.equal(service.links.size, 0);
  // Explicit consent after seeing the revocation must still work, even with clock skew.
  t.mock.timers.setTime(Date.now() - 60000);
  await pc.owner.setSharing(true);
  await phone.owner.shareUploads();
  assert.equal(phone.owner.useShare.getState().on, true);
  assert.ok(service.links.has('published'));
});

test('a later 3.8.2 archive must not displace verified audio on the same day', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  t.after(async () => pc.sync.disconnectDisk());
  const now = Date.parse(today);
  const { files } = service;
  await pc.start();
  assert.equal(await pc.backup.backUp(now), true);
  files.set('backup/' + today + '.json', JSON.stringify({ ...legacy, at: now + 1000 }));
  files.set('shared/private.mp3', 'tampered-private');
  assert.equal(files.get('backup/audio/private.mp3'), 'archived-private');
  const copy = await pc.backup.read(today);
  api.tracks = async () => [];
  const result = await pc.backup.restorePlaylist(copy, 4, 'restored');
  assert.ok(!result.lost);
  assert.equal(new TextDecoder().decode(restored[0].slice(-16)), 'archived-private');
});

test('phone finishes its backup between last catalog read and PC audio cleanup', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  const now = Date.parse(today);
  const { files } = service;
  await pc.start();
  await phone.start();
  await pc.sync.disk.mkdir('backup/audio');
  const audio = 'backup/audio/private.mp3';
  const content = 'stream:private';
  files.set(audio, content);
  for (let n = 1; n <= 14; n++) {
    const at = now - n * 86400000;
    const uploads = n === 14 ? { private: { ...legacy.uploads.private, files: [audio] } } : {};
    files.set('backup/' + pc.backup.dayOf(at) + '.json', JSON.stringify({
      v: 1, at, likes: [], uploads, playlists: n === 14 ? [legacy.playlists[0]] : [],
    }));
  }
  files.delete('shared/private.mp3');
  api.playlists = async () => [];
  const folder = pc.sync.disk.folder.bind(pc.sync.disk);
  let arrived = false;
  pc.sync.disk.folder = async (path) => {
    if (path === 'backup/audio' && !arrived && files.has('backup/' + today + '.pc.json')) {
      // The song was added back on the phone after the PC took its snapshot.
      arrived = true;
      api.playlists = async () => [playlists[0]];
      assert.equal(await phone.backup.backUp(now + 1), true);
    }
    return folder(path);
  };
  assert.equal(await pc.backup.backUp(now), true);
  assert.ok(arrived, 'did not interleave the two devices');
  assert.ok(files.has('backup/' + today + '.phone.json'));
  const saved = await phone.backup.read(today);
  assert.equal(files.get(saved.uploads.private.files[0]), content, 'the phone archive lost its only audio file');
  api.tracks = async () => [];
  const result = await phone.backup.restorePlaylist(saved, 4, 'restored');
  assert.ok(!result.lost);
  assert.equal(new TextDecoder().decode(restored[0].slice(-content.length)), content);
});

test('revocation survives disconnect and retries without restarting either device', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  await pc.start();
  await phone.start();
  const link = service.links.get('published')!;
  assert.ok(await sharedFileUrl(link, 'public.mp3', service.request));
  phone.owner.stopSharing();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  await phone.owner.startSharing(user.uid);
  await pc.sync.disk.publish('shared');
  phone.transport.online = false;
  await phone.owner.setSharing(false);
  assert.ok(phone.storage.getItem('share.pending'));
  assert.ok(phone.owner.useShare.getState().error);
  phone.transport.online = true;
  t.mock.timers.tick(31000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phone.storage.getItem('share.pending'), null);
  assert.equal(service.links.size, 0);
  await assert.rejects(sharedFileUrl(link, 'public.mp3', service.request), /404/);
  await assert.rejects(sharedFileUrl(oldLink, 'private.mp3', service.request), /404/);
  assert.equal(service.files.get('shared/private.mp3'), 'archived-private');
  phone.owner.stopSharing();
  t.mock.timers.reset();
});

test('a different Music user gets no previous history, remote, files or backup', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  await pc.start();
  await phone.start();
  assert.ok(await pc.backup.backUp(Date.parse(today)));
  const before = structuredClone(service.files);
  const old = phone.transport.request;
  const requests = [];
  phone.transport.request = async req => { requests.push(req.url); return old(req); };
  const notices = [];
  await phone.sync.startSync(23, message => notices.push(message));
  await phone.sync.syncNow();
  assert.equal(phone.sync.useSync.getState().connected, false);
  assert.equal(phone.sync.useSync.getState().devices.length, 0);
  assert.deepEqual(notices, ['wrong account']);
  assert.deepEqual(requests, []);
  assert.deepEqual(service.files, before);
  await phone.start();
  assert.equal(phone.sync.useSync.getState().connected, true);
  assert.equal((await phone.backup.read(today)).uploads.private.files[0], 'backup/audio/private.mp3');
});

test('a late phone backup can finish when the PC already removed its expired day', { timeout: 10000 }, async (t) => {
  const pc = await device('pc');
  const phone = await device('phone');
  t.after(async () => { await Promise.all([pc.sync.disconnectDisk(), phone.sync.disconnectDisk()]); });
  const now = Date.parse(today);
  const { files } = service;
  await pc.start();
  await phone.start();
  for (let n = 1; n <= 14; n++) {
    const at = now - n * 86400000;
    files.set('backup/' + pc.backup.dayOf(at) + '.json', JSON.stringify({ ...legacy, at }));
  }
  const write = phone.sync.disk.write.bind(phone.sync.disk);
  let interrupted = false;
  phone.sync.disk.write = async (path, data, overwrite) => {
    if (path === 'backup/' + today + '.phone.json') {
      interrupted = true;
      assert.equal(await pc.backup.backUp(now), true);
      assert.equal(files.has('backup/2026-12-04.json'), false);
    }
    await write(path, data, overwrite);
  };
  assert.equal(await phone.backup.backUp(now + 1), true);
  assert.ok(interrupted);
  assert.equal((await phone.backup.list()).length, 14);
  const merged = await phone.backup.read(today);
  assert.deepEqual(Object.keys(merged.downloads).sort(), ['pc', 'phone']);
  assert.equal(files.get(merged.uploads.private.files[0]), 'archived-private');
});
