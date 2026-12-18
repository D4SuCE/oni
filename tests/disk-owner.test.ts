// The real connection and device sync, with in-memory Disk and OAuth. No local or remote files.
import { strict as assert } from 'node:assert';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import { DiskAuthError } from '../src/sync/disk.ts';

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
};
let token = true;
const transport = {
  testMode: false,
  hasDiskToken: async () => token,
  setDiskToken: async (value: string | null) => { token = Boolean(value); },
  diskLogin: async () => { token = true; return true; },
};
const files = new Map<string, string>();
const messages: string[] = [];
const events: string[] = [];
const noop = () => {};
Object.assign(globalThis, { storage, transport, events, document: { addEventListener: noop, removeEventListener: noop } });
const replacements = new Map(Object.entries({
  'api/client.ts': 'export const {storage,transport}=globalThis;',
  'i18n.ts': 'export const tr=()=>({settings:{diskMismatch:"wrong account"}}), useLang={getState:()=>({lang:"ru"})};',
  'player/player.ts': 'export const history={own:()=>({B:true}),setRemote:()=>{}}, playLog=history, downloadLog=history, recentPlays=history, soundLog=history, recsFeedback=history, useRecent={setState:()=>{}};',
  'sync/elsewhere.ts': 'export const startElsewhere=()=>globalThis.events.push("remote"), stopElsewhere=()=>{};',
  'share/owner.ts': 'export const startSharing=()=>globalThis.events.push("share"), stopSharing=()=>{};',
  'backup/backup.ts': 'export const stopBackup=()=>{};',
}).map(([name, source]) => [new URL('../src/' + name, import.meta.url).href, source]));
registerHooks({
  load(url, context, next) {
    const source = replacements.get(url);
    return source ? { format: 'module', shortCircuit: true, source } : next(url, context);
  },
});
const { startSync, connectDisk, disconnectDisk, disk, useSync, syncNow } = await import('../src/sync/index.ts');
const read = async (name: string) => files.get(name) ?? null;
Object.assign(disk, {
  readOptional: read,
  list: async () => { events.push('pull'); return []; },
  write: async () => { events.push('push'); },
});
const start = () => startSync(22, (text) => messages.push(text));
const settle = async () => { await new Promise((ok) => setImmediate(ok)); await syncNow(); };
const policy = (uid: string) => JSON.stringify({ v: 1, uid, on: true, at: 1 });
const legacy = (uid: number) => JSON.stringify({ v: 1, owner: { uid }, playlists: [] });
const binding = 'ui.sync.owner';

afterEach(async () => {
  await disconnectDisk();
  disk.readOptional = read;
  transport.testMode = false;
  token = true;
  files.clear();
  values.clear();
  events.length = messages.length = 0;
});

test('the previous Music account never proves ownership of a legacy token', async () => {
  await start();
  await settle();
  assert.deepEqual(events, []);
  assert.equal(token, false);
  assert.deepEqual(messages, ['wrong account']);
});

test('a remote conflict blocks history, sharing and remote control even with a matching local binding', async () => {
  values.set(binding, '22');
  files.set('sharing.json', policy('11'));
  files.set('shared/index.json', legacy(22));
  await start();
  await settle();
  assert.deepEqual(events, []);
  assert.equal(useSync.getState().connected, false);
  assert.equal(values.has(binding), false);
  assert.equal(token, false);
  assert.deepEqual(messages, ['wrong account']);
});

test('a different account selected during OAuth cannot replace the binding', async () => {
  token = false;
  await start();
  files.set('shared/index.json', legacy(11));
  assert.ok(!(await connectDisk()));
  await settle();
  assert.deepEqual(events, []);
  assert.equal(token, false);
  assert.equal(values.has(binding), false);
  assert.deepEqual(messages, ['wrong account']);
});

for (const proof of ['policy', 'legacy', 'local', 'explicit']) {
  test('owner confirmed by ' + proof, async () => {
    if (proof === 'policy') files.set('sharing.json', policy('22'));
    if (proof === 'legacy') files.set('shared/index.json', legacy(22));
    if (proof === 'local') values.set(binding, '22');
    if (proof === 'explicit') token = false;
    await start();
    if (proof === 'explicit') assert.equal(await connectDisk(), true);
    await settle();
    assert.equal(useSync.getState().connected, true);
    assert.ok(events.includes('push'));
    assert.equal(values.get(binding), '22');
    assert.deepEqual(messages, []);
  });
}

test('unreadable metadata is not an empty Disk', async () => {
  token = false;
  await start();
  files.set('sharing.json', '{');
  await connectDisk();
  await settle();
  assert.deepEqual(events, []);
  assert.equal(values.has(binding), false);
  assert.deepEqual(messages, ['wrong account']);
});

test('a pending OAuth check cannot start twice while Disk is unavailable', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  token = false;
  await start();
  disk.readOptional = async () => { throw new Error('offline'); };
  await connectDisk();
  await connectDisk();
  assert.equal(token, true);
  assert.deepEqual(events, []);
  disk.readOptional = read;
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual(events.filter((e) => e === 'remote'), ['remote']);
  assert.equal(values.get(binding), '22');
});

test('disconnect revokes even an unconfirmed OAuth token and cancels its retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  token = false;
  await start();
  disk.readOptional = async () => { throw new Error('offline'); };
  await connectDisk();
  assert.equal(token, true);
  assert.equal(values.has(binding), false);
  await disconnectDisk();
  assert.equal(token, false);
  disk.readOptional = read;
  t.mock.timers.tick(30_000);
  await start();
  await settle();
  assert.equal(useSync.getState().connected, false);
  assert.deepEqual(events, []);
});

test('a network failure keeps the token but starts nothing until the retry verifies it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  disk.readOptional = async () => { throw new Error('offline'); };
  await start();
  assert.deepEqual(events, []);
  assert.equal(token, true);
  assert.equal(values.has(binding), false);
  files.set('sharing.json', policy('22'));
  disk.readOptional = read;
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(values.get(binding), '22');
  assert.ok(events.includes('push'));
});

test('disconnect cancels the retry and prevents a late read from starting another request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  disk.readOptional = async () => { calls++; throw new Error('offline'); };
  await start();
  await disconnectDisk();
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(calls, 1);
  token = true;
  const late = Promise.withResolvers<string | null>();
  disk.readOptional = () => { calls++; return late.promise; };
  const working = start();
  await new Promise((ok) => setImmediate(ok));
  await disconnectDisk();
  late.resolve(null);
  await working;
  assert.equal(calls, 2);
  assert.equal(values.has(binding), false);
  assert.deepEqual(events, []);
});

test('a revoked token is not retried as a network error', async () => {
  disk.readOptional = async () => { throw new DiskAuthError('expired'); };
  await start();
  assert.equal(useSync.getState().expired, true);
  assert.deepEqual(events, []);
});

test('isolated test mode never inspects real account metadata', async () => {
  transport.testMode = true;
  disk.readOptional = async () => { events.push('owner'); throw new Error('wrong scope'); };
  await start();
  assert.equal(useSync.getState().connected, true);
  assert.deepEqual(events, ['remote']);
});
