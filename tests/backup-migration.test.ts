// Upgrade an existing 3.8.2 Disk and restore through the real backup code. Only the services are in memory.
import { strict as assert } from 'node:assert';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import type { Backup } from '../src/backup/backup.ts';

const now = Date.parse('2026-12-18');
const day = '2026-12-18';
const daily = 'backup/' + day + '.desktop.json';
const audio = 'backup/audio/song.mp3';
const legacy = 'shared/song.mp3';
const original = 'backup/uploads/Old/Artist - Song.mp3';
const files = new Map<string, string>();
const kv = new Map<string, string>();
const restored: ArrayBuffer[] = [];
const removed: string[] = [];
const writes: string[] = [];
const song = { id: 'song', title: 'Song', trackSource: 'UGC', artists: [{ name: 'Artist' }], albums: [] };
const copy = (path = legacy): Backup => ({
  v: 1, at: now - 1, likes: [], downloads: { phone: { platform: 'ios', tracks: [{ id: '22' }] } },
  playlists: [{ kind: 4, title: 'Old', tracks: [{ id: 'song' }] }],
  uploads: { song: { title: 'Song', artists: ['Artist'], files: [path] } },
});
const storage = {
  getItem: (key: string) => kv.get(key) ?? null,
  setItem: (key: string, value: string) => { kv.set(key, value); },
};
const read = async (path: string) => {
  if (!files.has(path)) throw new Error('missing');
  return files.get(path)!;
};
const disk = {
  read,
  readOptional: async (path: string) => files.get(path) ?? null,
  readBytes: async (path: string) => new TextEncoder().encode(await read(path)).buffer,
  mkdir: async () => {},
  folder: async (path: string) => [...files.entries()].flatMap(([key, data]) => {
    const name = key.slice(path.length + 1);
    return key.startsWith(path + '/') && !name.includes('/') ? [{ name, size: data.length, md5: 'hash-' + data }] : [];
  }),
  write: async (path: string, data: string, overwrite = true) => {
    writes.push(path);
    assert.equal(overwrite, false);
    if (files.has(path)) throw new Error('already exists');
    files.set(path, data);
  },
  copy: async (from: string, to: string, overwrite = true) => disk.write(to, await read(from), overwrite),
  uploadFresh: async (path: string, link: () => Promise<string>) => { files.set(path, await link()); },
  remove: async (path: string) => { removed.push(path); files.delete(path); },
};
const api = {
  likedTrackKeys: async () => [],
  playlists: async () => [{ uid: 1, kind: 4, title: 'Songs' }],
  playlist: async () => ({ uid: 1, kind: 4, trackCount: 1, tracks: [{ id: song.id, track: song }] }),
  tracks: async () => [],
  stream: async () => ({ url: 'live audio' }),
  createPlaylist: async (title: string) => { writes.push('create'); return { kind: 5, title }; },
  setLiked: async () => { writes.push('like'); },
  upload: async ({ data }: { data: ArrayBuffer }) => { restored.push(data); },
};
const realDisk = { ...disk };
const realApi = { ...api };
Object.assign(globalThis, { api, disk, storage });
const replacements = new Map(Object.entries({
  'api/client.ts': 'export const {api, storage}=globalThis, transport={canUpload:true,fetchBytes:()=>{}};',
  'player/player.ts': 'export const offline={entries:()=>[], has:()=>false};',
  'sync/index.ts': 'export const disk=globalThis.disk, thisDevice={id:"desktop",platform:"electron"}, useSync={getState:()=>({connected:true})};',
  'i18n.ts': 'export const tr=()=>({common:{liked:"Liked"}});',
  'together/disk.ts': 'export const linkId=x=>x;',
}).map(([name, source]) => [new URL('../src/' + name, import.meta.url).href, source]));
registerHooks({
  load(url, context, next) {
    const source = replacements.get(url);
    return source ? { format: 'module', shortCircuit: true, source } : next(url, context);
  },
});
const backup = await import('../src/backup/backup.ts');

afterEach(() => {
  backup.stopBackup();
  Object.assign(disk, realDisk);
  Object.assign(api, realApi);
  files.clear();
  kv.clear();
  writes.length = removed.length = restored.length = 0;
});

test('a 3.8.2 success flag does not skip the same-day private archive, or overwrite the phone', async () => {
  const prior = JSON.stringify(copy());
  files.set('backup/' + day + '.json', prior);
  files.set(legacy, 'old audio');
  kv.set('backup.day', day);
  assert.equal(await backup.backUp(now), true);
  assert.equal(await read(audio), 'old audio');
  assert.equal(await read(legacy), 'old audio');
  assert.equal(await read('backup/' + day + '.json'), prior);
  assert(files.has(daily));
  const result = await backup.read(day);
  assert.deepEqual(Object.keys(result.downloads!).sort(), ['desktop', 'phone']);
  assert.equal(result.uploads!.song.files[0], audio);
  assert.equal(await backup.backUp(now), false);
});

function fullHistory() {
  for (let n = 1; n <= 14; n++) {
    const at = now - n * 86400000;
    files.set('backup/' + backup.dayOf(at) + '.json', JSON.stringify({ ...copy(), at }));
  }
}

for (const mode of ['upload failed', 'empty upload', 'missing upload', 'empty destination', 'corrupt copy', 'incomplete copy']) {
  test(mode + ' never commits a daily file or prunes the last good backups', async () => {
    fullHistory();
    if (mode === 'empty destination') files.set(audio, '');
    if (mode === 'upload failed') disk.uploadFresh = async () => { throw new Error('offline'); };
    if (mode === 'empty upload') disk.uploadFresh = async (path) => { files.set(path, ''); };
    if (mode === 'missing upload') disk.uploadFresh = async () => {};
    if (mode.endsWith('copy')) {
      files.set(legacy, 'original');
      disk.copy = async (_from, to) => { files.set(to, mode === 'corrupt copy' ? 'modified' : 'cut'); };
    }
    await assert.rejects(backup.backUp(now));
    assert(!files.has(daily));
    assert.equal(kv.size, 0);
    assert.equal((await backup.list()).length, 14);
    assert(!removed.some((path) => path.endsWith('.json') || path === legacy || path === audio));
    if (mode === 'empty destination') assert.equal(await read(audio), '');
    if (mode.endsWith('copy')) assert.equal(await read(legacy), 'original');
  });
}

test('a transfer that left partial bytes does not become the next attempt’s archive', async () => {
  disk.uploadFresh = async (path) => { files.set(path, 'cut'); throw new Error('offline'); };
  await assert.rejects(backup.backUp(now));
  disk.uploadFresh = realDisk.uploadFresh;
  assert.equal(await backup.backUp(now), true);
  assert.equal(await read(audio), 'live audio');
  assert.deepEqual([...files.keys()].sort(), [daily, audio].sort());
});

test('a second device winning a copy race is never overwritten by a fallback upload', async () => {
  files.set('backup/2026-12-17.json', JSON.stringify(copy()));
  files.set(legacy, 'original');
  disk.copy = async (_from, to) => { files.set(to, 'other device'); throw new Error('already exists'); };
  await assert.rejects(backup.backUp(now));
  assert.equal(await read(audio), 'other device');
  assert(!files.has(daily));
});

for (const path of [original, legacy, audio]) {
  test('an unavailable upload is restored from ' + path + ' with its audio and title', async () => {
    files.set('backup/' + day + '.json', JSON.stringify(copy(original)));
    files.set(original, '');
    files.set(path, 'old audio');
    const result = await backup.restorePlaylist(await backup.read(day), 4, 'Restored');
    assert.equal(result.lost, undefined);
    assert.equal(restored.length, 1);
    const bytes = new Uint8Array(restored[0]);
    assert.equal(new TextDecoder().decode(bytes.slice(0, 3)), 'ID3');
    assert.equal(new TextDecoder().decode(bytes.slice(-9)), 'old audio');
    assert.equal(await read(path), 'old audio');
  });
}

test('a zero-length source alone never becomes an ID3-only upload', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {});
  files.set(legacy, '');
  assert.equal((await backup.restorePlaylist(copy(), 4, 'Restored')).lost, 1);
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(restored.length, 0);
});

test('disconnecting while reading old audio prevents fallback reads and upload to the next account', async () => {
  const paths: string[] = [];
  disk.readBytes = async (path) => {
    paths.push(path);
    backup.stopBackup();
    return new TextEncoder().encode('old audio').buffer;
  };
  await assert.rejects(backup.restorePlaylist(copy(), 4, 'Restored'), /stopped/i);
  assert.deepEqual(paths, [legacy]);
  assert.equal(restored.length, 0);
});

test('disconnecting during account reads cancels playlist creation, likes, and downloads', async () => {
  api.tracks = api.likedTrackKeys = async () => { backup.stopBackup(); return []; };
  await assert.rejects(backup.restorePlaylist(copy(), 4, 'Restored'), /stopped/i);
  await assert.rejects(backup.restoreLikes({ ...copy(), likes: ['1'] }), /stopped/i);
  await assert.rejects(backup.toDownload([{ id: '1' }]), /stopped/i);
  assert.deepEqual(writes, []);
});

test('disconnecting after the first batch cancels the rest of the likes', async () => {
  api.setLiked = async () => { writes.push('like'); backup.stopBackup(); };
  await assert.rejects(backup.restoreLikes({ ...copy(), likes: Array.from({ length: 101 }, (_, i) => String(i)) }), /stopped/i);
  assert.deepEqual(writes, ['like']);
});

test('a later run detects changed audio even though it has the same size', async () => {
  await backup.backUp(now);
  files.set(audio, 'bad- audio');
  await assert.rejects(backup.backUp(now + 86400000));
  assert.equal((await backup.list()).length, 1);
  assert.equal(await read(audio), 'bad- audio');
});

test('one corrupt expired day stops cleanup before the first deletion or completion flag', async () => {
  fullHistory();
  files.set('backup/2026-12-03.json', '{');
  await assert.rejects(backup.backUp(now));
  assert(!removed.some((path) => path.endsWith('.json')));
  assert.equal(kv.size, 0);
});

test('a mixed day retains the old fallback path after a later device archives the same song', async () => {
  files.set('backup/' + day + '.json', JSON.stringify(copy(original)));
  files.set(daily, JSON.stringify({ ...copy(audio), at: now }));
  files.set(original, 'from old path');
  const result = await backup.restorePlaylist(await backup.read(day), 4, 'Restored');
  assert.equal(result.lost, undefined);
  assert.equal(restored.length, 1);
});

test('a stopped restore does not continue reading alternate files after an unsuccessful download', async () => {
  const paths: string[] = [];
  disk.readBytes = async (path) => {
    paths.push(path);
    backup.stopBackup();
    throw new Error('disconnected');
  };
  await assert.rejects(backup.restorePlaylist(copy(), 4, 'Restored'), /stopped/i);
  assert.deepEqual(paths, [legacy]);
  assert.equal(restored.length, 0);
});

test('retrying a mismatched copy cannot accept the corrupted destination as an existing archive', async () => {
  files.set('backup/2026-12-17.json', JSON.stringify(copy()));
  files.set(legacy, 'original');
  disk.copy = async (_from, to) => { files.set(to, 'modified'); };
  await assert.rejects(backup.backUp(now));
  disk.copy = realDisk.copy;
  await assert.rejects(backup.backUp(now));
  assert.equal(await read(audio), 'modified');
  assert(!files.has(daily));
});

test('retrying a new upload never adopts the truncated final copy with no supporting archive', async () => {
  disk.copy = async (_from, to) => { files.set(to, 'cut'); };
  await assert.rejects(backup.backUp(now));
  disk.copy = realDisk.copy;
  await assert.rejects(backup.backUp(now));
  assert.equal(await read(audio), 'cut');
  assert(!files.has(daily));
});

test('two devices that raced to copy the very same audio can both complete without overwriting', async () => {
  files.set('backup/2026-12-17.json', JSON.stringify(copy()));
  files.set(legacy, 'original');
  disk.copy = async (from, to) => { files.set(to, await read(from)); throw new Error('conflict'); };
  assert.equal(await backup.backUp(now), true);
  assert.equal(await read(audio), 'original');
  assert(files.has(daily));
});

test('a same-sized damaged private file cannot displace the intact previous copy at restore', async () => {
  files.set(legacy, 'old audio');
  files.set(audio, 'bad audio');
  const data = copy(audio);
  data.uploads!.song.md5 = 'hash-old audio';
  data.uploads!.song.size = 9;
  await backup.restorePlaylist(data, 4, 'Restored');
  assert.equal(new TextDecoder().decode(restored[0].slice(-9)), 'old audio');
});

test('cleanup respects a newer archive written during this device’s backup', async () => {
  fullHistory();
  const file = 'backup/audio/other.mp3';
  const recent = 'backup/' + day + '.phone.json';
  const saving = JSON.stringify({ ...copy(), uploads: { other: { title: 'Other', artists: [], files: [file] } } });
  files.set('backup/2026-12-04.json', saving);
  files.set(file, 'kept on phone');
  disk.write = async (path, data, overwrite) => {
    await realDisk.write(path, data, overwrite);
    if (path === daily) files.set(recent, saving);
  };
  await backup.backUp(now);
  assert.equal(await read(file), 'kept on phone');
  assert.equal(await read(recent), saving);
});

test('a later 3.8.2 snapshot preserves the verified private MP3 and its fingerprint when merging a day', async () => {
  const saved = copy(audio);
  Object.assign(saved.uploads!.song, { size: 9, md5: 'hash-old audio' });
  files.set(daily, JSON.stringify(saved));
  files.set('backup/' + day + '.json', JSON.stringify({ ...copy(), at: now + 100 }));
  files.set(audio, 'old audio');
  files.set(legacy, 'bad audio');
  const merged = await backup.read(day);
  assert.equal(merged.at, now + 100);
  assert.deepEqual(merged.uploads!.song.files, [audio, legacy]);
  assert.equal(merged.uploads!.song.md5, 'hash-old audio');
  assert.equal(merged.uploads!.song.size, 9);
  await backup.restorePlaylist(merged, 4, 'Restored');
  assert.equal(new TextDecoder().decode(restored[0].slice(-9)), 'old audio');
  assert.equal(await backup.backUp(now + 86400000), true);
  assert.equal((await backup.read('2026-12-19')).uploads!.song.md5, 'hash-old audio');
});

test('a day committed during the scan of expired MP3s pins its files', async () => {
  fullHistory();
  const file = 'backup/audio/other.mp3';
  const recent = 'backup/' + day + '.phone.json';
  const saving = JSON.stringify({ ...copy(), uploads: { other: { title: 'Other', artists: [], files: [file] } } });
  files.set('backup/2026-12-04.json', saving);
  files.set(file, 'kept on phone');
  disk.folder = async (path) => {
    const snapshot = await realDisk.folder(path);
    if (path === 'backup/audio' && files.has(daily)) files.set(recent, saving);
    return snapshot;
  };
  await backup.backUp(now);
  assert.equal(await read(recent), saving);
  assert.equal(await read(file), 'kept on phone');
});

function expiredSongs(...ids: string[]) {
  fullHistory();
  const uploads = Object.fromEntries(ids.map((id) => {
    const path = 'backup/audio/' + id + '.mp3';
    files.set(path, 'old ' + id);
    return [id, { title: id, artists: [], files: [path] }];
  }));
  files.set('backup/2026-12-04.json', JSON.stringify({ ...copy(), uploads }));
}

test('if a delete times out after the last check, new days use a different permanent MP3', async () => {
  expiredSongs('other');
  const path = 'backup/audio/other.mp3';
  disk.remove = async (target) => {
    if (target === path) throw new Error('timeout during deletion');
    await realDisk.remove(target);
  };
  await assert.rejects(backup.backUp(now), /timeout during deletion/);
  assert(!kv.has('backup.day'));
  const delayed = [...files.keys()].find((key) => key.startsWith('backup/removing-'))!;
  assert.deepEqual(JSON.parse(await read(delayed)), [path]);
  disk.remove = realDisk.remove;
  api.playlist = async () => ({ uid: 1, kind: 4, trackCount: 1, tracks: [{ id: 'other', track: { ...song, id: 'other' } }] });
  assert.equal(await backup.backUp(now + 86400000), true);
  const saved = await backup.read('2026-12-19');
  const fresh = saved.uploads!.other.files[0];
  assert.notEqual(fresh, path);
  assert.equal(await read(fresh), 'live audio');
  await disk.remove(path); // The earlier DELETE finally completes.
  assert.equal((await backup.restorePlaylist(saved, 4, 'Restored')).lost, undefined);
  assert.equal(new TextDecoder().decode(restored[0].slice(-10)), 'live audio');
  assert.equal(await backup.backUp(now + 2 * 86400000), true);
  assert.equal((await backup.read('2026-12-20')).uploads!.other.files[0], fresh);
  assert(files.has(delayed), 'do not expire a marker owned by a different operation');
});

test('a concurrent or interrupted writer protects only its own MP3s before committing the day', async () => {
  expiredSongs('pending', 'unused');
  const marker = 'backup/writing-' + crypto.randomUUID() + '.pending';
  files.set(marker, JSON.stringify(['pending']));
  assert.equal(await backup.backUp(now), true);
  assert.equal(await read('backup/audio/pending.mp3'), 'old pending');
  assert(!files.has('backup/audio/unused.mp3'));
  assert.deepEqual([...files.keys()].filter((key) => key.endsWith('.pending')), [marker]);
});

test('an unreadable writer marker blocks deletion and the completion flag', async () => {
  expiredSongs('pending');
  files.set('backup/writing-' + crypto.randomUUID() + '.pending', '{');
  await assert.rejects(backup.backUp(now));
  assert.equal(await read('backup/audio/pending.mp3'), 'old pending');
  assert(!kv.has('backup.day'));
});

test('a missing verified file does not silently allow a same-size damaged fallback', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {});
  const saved = copy(audio);
  Object.assign(saved.uploads!.song, { size: 9, md5: 'hash-old audio' });
  files.set(daily, JSON.stringify(saved));
  files.set('backup/' + day + '.json', JSON.stringify({ ...copy(), at: now + 100 }));
  files.set(legacy, 'bad audio');
  const result = await backup.restorePlaylist(await backup.read(day), 4, 'Restored');
  assert.equal(result.lost, 1);
  assert.equal(restored.length, 0);
  assert.equal(warning.mock.callCount(), 1);
});

test('disconnecting while waiting for a Music retry never submits the upload again', async () => {
  files.set(legacy, 'old audio');
  api.upload = async ({ data }, _pl, _wait, check) => {
    backup.stopBackup();
    check();
    restored.push(data);
  };
  await assert.rejects(backup.restorePlaylist(copy(), 4, 'Restored'), /stopped/i);
  assert.equal(restored.length, 0);
});

test('a missing download link alone does not permit pruning an expired day', async () => {
  fullHistory();
  disk.readOptional = async (path) => path === 'backup/2026-12-04.json' ? null : realDisk.readOptional(path);
  await assert.rejects(backup.backUp(now), /Missing backup/);
  assert(!removed.some((path) => path.endsWith('.json')));
  assert.equal(kv.has('backup.day'), false);
});
