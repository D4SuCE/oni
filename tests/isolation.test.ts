import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileFiles, namespace } from '../src/api/profile.ts';
import { YandexMusic } from '../src/api/yandex.ts';
import { testDiskScope } from '../src/sync/testDisk.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the real Electron handlers with a fake filesystem. No window, token or device data.
function desktopFiles(preview = false) {
  const handlers = new Map();
  const paths = new Map();
  const app = {
    isPackaged: true, setPath: (key, value) => paths.set(key, value), getPath: () => 'test', requestSingleInstanceLock: () => false, quit() {},
    commandLine: { appendSwitch() {} },
  };
  const promises = {
    readdir: async () => ['_library.oni', '1.oni'],
    stat: async (name: string) => {
      if (name.endsWith('_library.oni')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return { size: 33 };
    },
  };
  const modules = {
    '../package.json': { oniPreview: preview },
    electron: { app, ipcMain: { handle: (name: string, handler: unknown) => handlers.set(name, handler), on() {} } },
    'node:fs': { promises }, 'node:path': { join: (...parts: string[]) => parts.join('/') },
    './desktop.cjs': { setLogger() {} }, './lan.cjs': { setupLan() {} }, './together.cjs': { setupTogether() {} },
  };
  runInNewContext(readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8'), {
    require: (id: string) => modules[id] ?? {}, process: { env: {}, on() {}, argv: [] },
  });
  return { handlers, paths };
}

test('only the packaged preview uses a separate Windows profile', () => {
  assert.equal(desktopFiles().paths.get('userData'), 'test/Wave');
  assert.equal(desktopFiles(true).paths.get('userData'), 'test/Oni Preview');
});

test('disconnecting while waiting for a Music upload URL stops the file transfer', async () => {
  let stopped = false;
  let sent = false;
  const music = new YandexMusic({
    request: async ({ url }) => {
      if (url.endsWith('/account/status')) return { ok: true, data: { account: { uid: 7 } } };
      if (url.endsWith('/loader/upload-url')) {
        stopped = true;
        return { ok: true, data: { 'post-target': 'https://upload.invalid/' } };
      }
      sent = true;
      return { ok: true };
    },
  });
  const check = () => { if (stopped) throw new Error('Stopped'); };
  await assert.rejects(music.upload({ name: 'song.mp3', data: new ArrayBuffer(8) }, { uid: 7, kind: 8 }, undefined, check), /Stopped/);
  assert.equal(sent, false);
});

test('Windows cannot report a partial listing when the backup file is busy', async () => {
  await assert.rejects(desktopFiles().handlers.get('wave:files:list')(), /busy/);
});

test('same id, two offline libraries: the previous files and index survive', async () => {
  const names = new Set(['1.oni', '_library.oni']);
  const files = {
    list: async () => [...names].map(name => ({ name, size: 12 })),
    remove: async (name: string) => { names.delete(name); },
    write: async (name: string) => { names.add(name); },
    read: async () => new ArrayBuffer(0),
  };
  const a = profileFiles(files, namespace('1', '1'));
  const b = profileFiles(files, namespace('1', '2'));
  assert.equal((await b.list()).length, 0);
  await b.write('1.oni', new ArrayBuffer(0));
  assert.deepEqual((await a.list()).map(f => f.name), ['1.oni','_library.oni']);
  await a.remove('1.oni');
  assert.equal((await b.list())[0].name, '1.oni');
  assert.ok(names.has('_library.oni'));
});

test('a concurrent real room is outside the test folder, even when created at the exact same moment', async () => {
  const calls = [];
  const scope = testDiskScope({
    testMode: true,
    request: async (req) => {
      calls.push(req);
      return { status: req.method === 'DELETE' ? 204 : 201 };
    },
  });
  await scope.transport.request({
    url: 'https://cloud-api.yandex.net/v1/disk/resources/copy',
    query: { path: 'app:/together/test.mp3', from: 'app:/shared/a.mp3' },
  });
  await scope.cleanup();
  const root = calls[0].query.path;
  assert.match(root, /^app:\/oni-e2e-/);
  assert.equal(calls[1].query.path, root + '/together/test.mp3');
  assert.equal(calls[1].query.from, root + '/shared/a.mp3');
  assert.deepEqual(calls.filter((req) => req.method === 'DELETE').map((req) => req.query.path), [root]);
});

test('a folder which already existed is never removed', async () => {
  const methods = [];
  const scope = testDiskScope({
    testMode: true,
    request: async (req) => {
      methods.push(req.method);
      return { status: 409 };
    },
  });
  await assert.rejects(scope.transport.request({ url: 'https://cloud-api.yandex.net/v1/disk/resources', query: { path: 'app:/a' } }));
  await scope.cleanup();
  assert.deepEqual(methods, ['PUT']);
});

test('cleanup waits for Disk to confirm an asynchronous deletion and reports a failed operation', async () => {
  const operation = 'https://cloud-api.yandex.net/v1/disk/operations/test';
  let removed = false;
  const scope = testDiskScope({
    testMode: true,
    request: async (req) => {
      if (req.method === 'DELETE') {
        removed = true;
        return { status: 202, data: { href: operation } };
      }
      if (removed) {
        assert.equal(req.url, operation);
        return { status: 200, data: { status: 'failed' } };
      }
      return { status: 201 };
    },
  });
  await scope.transport.request({ url: 'https://cloud-api.yandex.net/v1/disk/resources', query: { path: 'app:/one' } });
  await assert.rejects(scope.cleanup(), /remove: failed/);
  await assert.rejects(scope.transport.request({ url: operation }), /closed/);
});

test('only a conditional likes query can accept no-updates, never as an empty library', async () => {
  let answer: unknown = { library: { tracks: [{ id: 8, albumId: 6 }, { id: 7 }], revision: 25 } };
  const client = new YandexMusic({
    request: async ({ url, query }) => {
      if (url.endsWith('/account/status')) return { ok: true, data: { account: { uid: 3 } } };
      assert.equal(url, 'https://api.music.yandex.net/users/3/likes/tracks');
      if (query) assert.equal(query['if-modified-since-revision'], 25);
      return { ok: true, data: { result: answer } };
    },
  });
  assert.deepEqual(await client.likedTrackSnapshot(), { keys: ['8:6', '7'], revision: 25 });
  answer = 'no-updates';
  assert.equal(await client.likedTrackSnapshot(25), null);
  await assert.rejects(client.likedTrackKeys());
  answer = { library: { revision: 26 } };
  await assert.rejects(client.likedTrackSnapshot(25));
});

test('unrecognised network responses cannot be used to replace a library or publish files', async () => {
  let answer: unknown;
  const client = new YandexMusic({
    request: async ({ url }) => ({
      status: 200, ok: true, data: { result: url.endsWith('/account/status') ? { account: { uid: 3 } } : answer },
    }),
  });
  answer = { library: { tracks: [{}] } };
  await assert.rejects(client.likedTrackKeys());
  await assert.rejects(client.dislikedTrackIds());
  answer = [{ uid: 3, title: 'Private' }];
  await assert.rejects(client.playlists());
  answer = { uid: 4, kind: 2, trackCount: 0 };
  await assert.rejects(client.playlist(3, 2));
  answer = { uid: 3, kind: 2, trackCount: 2, tracks: [{}] };
  await assert.rejects(client.playlist(3, 2));
  answer = { uid: 3, kind: 2, trackCount: 0 };
  assert.deepEqual(await client.playlist(3, 2), answer);
});

test('unidentified legacy data stays separate after signing into a new account', async () => {
  const values = new Map<string, string>();
  Object.assign(globalThis, { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  const first = await import('../src/api/profile.ts?first');
  assert.equal(first.selectProfile(22, undefined, true), false);
  const second = await import('../src/api/profile.ts?second');
  assert.equal(second.filePrefix, '__oni_22__');
  assert.equal(second.selectProfile(22, 22), true);
  assert.equal(second.selectProfile(11), false);
  const third = await import('../src/api/profile.ts?third');
  assert.equal(third.filePrefix, '__oni_11__');
  assert.equal(third.selectProfile(22), false);
  const fourth = await import('../src/api/profile.ts?fourth');
  assert.equal(fourth.filePrefix, second.filePrefix);
});

test('only data present before boot can identify a legacy installation', async () => {
  for (const existing of [false, true]) {
    const data = new Map<string, string>();
    if (existing) data.set('player.playlog.v1', '{"plays":[{"id":"7"}]}');
    Object.assign(globalThis, { localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    } });
    const { loadStorage, storage } = await import('../src/api/storage.ts?installed=' + existing);
    await loadStorage();
    if (!existing) storage.setItem('player.playlog.v1', '{"plays":[],"tracks":{},"seeded":true}');
    assert.equal(storage.hadPersonalData, existing);
  }
});
