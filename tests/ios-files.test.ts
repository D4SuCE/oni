// Two accounts can download the same track while iOS finishes the older request.
// Exercise the JS adapters against an in-memory Capacitor bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as turn } from 'node:timers/promises';
import { createStore } from 'zustand/vanilla';

const useApp = createStore(() => ({ auth: 'loading', offline: false }));
const profile = '__oni_22__';
const files = ['7', '__oni_11__7', '__oni_22__7'];
const removed: string[] = [];
const moved: { from: string; to: string }[] = [];
const events = new Map<string, (e: unknown) => void>();
const calls = new Map<string, any>();
const values = new Map<string, string>([['ui.profile.original', '11'], ['ui.profile.active', '22']]);
const store = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
};
const methods = ['open', 'play', 'setKey', 'activate', 'running', 'cancel', 'enqueue', 'progress', 'addListener', 'mkdir', 'readdir', 'rename', 'deleteFile'];
let folders = true;
let failFiles = '';
Object.assign(globalThis, {
  localStorage: store,
  useApp,
  document: new EventTarget(),
  CapacitorCustomPlatform: { name: 'ios' },
  Capacitor: {
    PluginHeaders: ['OniDownloads', 'OniPlayer', 'Filesystem'].map((name) => ({
      name, methods: methods.map((name) => ({ name, rtype: name === 'addListener' ? 'callback' : 'promise' })),
    })),
    nativeCallback: (_: string, _method: string, options: { eventName: string }, callback: (e: unknown) => void) => {
      events.set(options.eventName, callback);
      return 1;
    },
    nativePromise: async (_: string, method: string, args: any) => {
      calls.set(method, args);
      if (failFiles && ['readdir', 'deleteFile'].includes(method)) throw Object.assign(new Error('filesystem'), { code: failFiles });
      if (method === 'readdir') return { files: folders ? files.map((id) => ({ name: id + (args.path === 'oni-sealed' ? '.oni' : ''), size: 33 })) : [] };
      if (method === 'deleteFile') removed.push(args.path);
      if (method === 'rename') moved.push(args);
      if (method === 'running') return { ids: ['8', profile + '9'] };
      if (method === 'open') return { duration: 123 };
    },
  },
});

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/store.ts')) return { format: 'module', shortCircuit: true, source: 'export const useApp = globalThis.useApp;' };
    if (url.endsWith('/src/api/client.ts')) return { format: 'module', shortCircuit: true, source: 'export const storage = globalThis.localStorage;' };
    if (url.endsWith('/src/player/player.ts')) return {
      format: 'module', shortCircuit: true,
      source: `export const downloadLog = undefined, offline = { rawKey: async () => 'test-key', has: () => false, adopt: () => {} };
        export const streamOf = async t => ({ url: 'local:' + t.id, codec: 'aac', bitrate: 128 });`,
    };
    return next(url, context);
  },
});
const { iosBackgroundDownloads, useTrackProgress } = await import('../src/player/iosDownloads.ts');
const { NativeAudio } = await import('../src/player/nativeAudio.ts');
const bg = iosBackgroundDownloads();
await turn();

await test('the previous account cannot resume its downloads before sign-in', async () => {
  assert.equal(calls.has('activate'), false);
  assert.equal(calls.has('running'), false);
  assert.deepEqual(removed, []);
});

useApp.setState({ auth: 'ready' });
await turn();

test('pending files and the sealing key belong to this profile only', () => {
  assert.equal(calls.get('activate').prefix, profile);
  assert.deepEqual(removed, ['oni-sealed/' + profile + '7.oni', 'oni-incoming/' + profile + '7']);
  assert.equal(calls.get('setKey').prefix, profile);
});

test('native track ids separate profiles for progress, cancellation and adoption', async () => {
  folders = false;
  await bg.add('my-list', [{ id: '7', title: 'X', artists: [], albums: [] }]);
  assert.equal(calls.get('enqueue').items[0].id, profile + '7');
  assert.equal(calls.get('progress').prefix, profile);
  const event = events.get('progress')!;
  event({ id: '7', total: 4, written: 1 });
  event({ id: '__oni_11__7', total: 4, written: 1 });
  assert.deepEqual(useTrackProgress.getState(), {});
  event({ id: profile + '7', total: 4, written: 3 });
  assert.deepEqual(useTrackProgress.getState(), { '7': 0.75 });
  folders = true;
  await bg.collect();
  assert.equal(moved.length, 1);
  assert.equal(moved[0].from, 'oni-sealed/' + profile + '7.oni');
  assert.equal(moved[0].to, 'offline/' + profile + '7.oni');
  folders = false;
  await bg.add('my-list', [{ id: '9', title: 'Y', artists: [], albums: [] }]);
  await bg.cancel('my-list');
  assert.deepEqual(calls.get('cancel').ids, [profile + '9']);
});

test('the native player opens and keeps only files of the current profile', async () => {
  const audio = new NativeAudio();
  audio.next = { id: '7', key: 'test-key', keep: ['7', '8'], ext: 'mp3' };
  audio.src = 'oni-sealed:7';
  await audio.play();
  assert.equal(calls.get('open').id, profile + '7');
  assert.deepEqual(calls.get('open').keep, [profile + '7', profile + '8']);
});

test('only a missing offline path counts as an empty folder or an already removed file', async () => {
  const { capacitorTransport } = await import('../src/api/capacitor.ts');
  Object.assign(globalThis, { window: {} });
  const library = capacitorTransport().files!;
  try {
    failFiles = 'OS-PLUG-FILE-0008';
    assert.deepEqual(await library.list(), []);
    await library.remove('_library.oni');
    failFiles = 'OS-PLUG-FILE-0013';
    await assert.rejects(library.list(), /filesystem/);
    await assert.rejects(library.remove('_library.oni'), /filesystem/);
  } finally {
    failFiles = '';
    Reflect.deleteProperty(globalThis, 'window');
  }
});
