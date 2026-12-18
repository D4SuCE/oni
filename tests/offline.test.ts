// Offline unit tests for downloaded tracks (src/player/offline.ts): in-memory files, a fake
// network and the real Web Crypto.
// Run: npm run test:offline
import { openSealed } from './sealed.mjs';
import type { Track } from '../src/api/types.ts';
import { audioType, OfflineLibrary, type OfflineDeps } from '../src/player/offline.ts';
import { RemovedDownloads } from '../src/player/removedDownloads.ts';
import { newEntries } from '../src/api/storage.ts';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e: any) {
    failed++;
    console.log(`  FAIL ${name}: ${e?.stack || e}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const track = (id: string, extra: Partial<Track> = {}): Track => ({ id, title: `T${id}`, artists: [{ id: 1, name: 'A' }], albums: [], available: true, ...extra });
/** A fake mp3: an ID3 header and some bytes that depend on the id. */
const audioOf = (id: string) => new TextEncoder().encode(`ID3 fake audio of track ${id} `.repeat(200)).buffer;

function setup(opts: { failFetch?: Set<string>; covers?: boolean } = {}) {
  const disk = new Map<string, Uint8Array>();
  const kv = new Map<string, string>();
  let fetches = 0;
  const deps: OfflineDeps = {
    files: {
      write: async (name, data) => void disk.set(name, new Uint8Array(data.slice(0))),
      read: async (name) => {
        const f = disk.get(name);
        if (!f) throw new Error(`no file ${name}`);
        return f.slice().buffer;
      },
      remove: async (name) => void disk.delete(name),
      list: async () => [...disk].map(([name, d]) => ({ name, size: d.length })),
    },
    fetchBytes: async (url) => {
      fetches++;
      const id = url.split('/').pop()!;
      if (opts.failFetch?.has(id)) throw new Error('network down');
      await new Promise((r) => setTimeout(r, 5));
      return audioOf(id);
    },
    stream: async (id) => ({ url: `https://cdn.test/${id}`, codec: 'mp3', bitrate: 192 }),
    store: { getItem: (k) => kv.get(k) ?? null, setItem: (k, v) => void kv.set(k, v) },
    crypto: globalThis.crypto,
    ...(opts.covers && { fetchCover: async (t: Track) => new TextEncoder().encode(`JPEG of ${t.id}`).buffer }),
  };
  return { lib: new OfflineLibrary(deps), deps, disk, kv, fetches: () => fetches };
}

await test('download: the file on disk is encrypted, and opens back to the exact audio', async () => {
  const { lib, disk } = setup();
  await lib.download(track('1'));
  assert(lib.has('1') && lib.entries().length === 1, 'indexed');
  const file = disk.get('1.oni')!;
  assert(openSealed(file, await lib.rawKey()).equals(Buffer.from(audioOf('1'))), 'authenticated encrypted download');
  const { blob, entry } = await lib.open('1');
  assert(blob.type === 'audio/mpeg' && entry.bitrate === 192, `type ${blob.type}`);
  const back = new Uint8Array(await blob.arrayBuffer());
  const want = new Uint8Array(audioOf('1'));
  assert(back.length === want.length && back.every((b, i) => b === want[i]), 'same bytes after decryption');
  assert(lib.totalSize() === file.length, 'size counted');
});

await test('download: audio signatures in the nonce are harmless, broken tags and plaintext are refused', async () => {
  const { lib, disk, deps } = setup();
  // A fresh test library with one file. Force both signatures the old heuristics rejected.
  const key = await lib.rawKey();
  deps.crypto = {
    subtle: crypto.subtle,
    getRandomValues(bytes: Uint8Array) {
      crypto.getRandomValues(bytes);
      if (bytes.length === 12) bytes.set([0xff, 0xe0, 0x49, 0x44, 0x33]);
      return bytes;
    },
  } as Crypto;
  await lib.keep(track('1'), audioOf('1'), 'mp3', 192);
  const bytes = disk.get('1.oni')!;
  const want = Buffer.from(audioOf('1'));
  assert(bytes[0] === 255 && Buffer.from(bytes).indexOf('ID3') === 2, 'exercised both previous false positives');
  assert(openSealed(bytes, key).equals(want), 'valid despite random audio signatures');
  const bad = bytes.slice();
  bad[bad.length - 1] ^= 1;
  for (const invalid of [bad, want, Buffer.concat([bytes, want])]) {
    let rejected = false;
    try { openSealed(invalid, key); } catch { rejected = true; }
    assert(rejected, 'reject a changed tag, an unencrypted file or trailing audio');
  }
});

await test('download: asking twice while it runs fetches once', async () => {
  const { lib, fetches } = setup();
  await Promise.all([lib.download(track('2')), lib.download(track('2')), lib.download(track('2'))]);
  assert(fetches() === 1, `fetched ${fetches()} times`);
  await lib.download(track('2'));
  assert(fetches() === 1, 'already downloaded: no fetch');
});

await test('downloadAll: skips what is there and what is unavailable, counts failures, reports progress', async () => {
  const { lib } = setup({ failFetch: new Set(['5']) });
  await lib.download(track('3'));
  const seen: string[] = [];
  const failures = await lib.downloadAll([track('3'), track('4'), track('5'), track('6'), track('7', { available: false })], (d, n) => seen.push(`${d}/${n}`));
  assert(failures === 1, `failures ${failures}`);
  // Counted against the whole list, the part already there included: a resumed download
  // shows where it is, not a fresh start (the user took "1 of 495" for starting over).
  assert(seen.join() === '2/4,3/4,4/4', `progress ${seen}`);
  assert(['3', '4', '6'].every((id) => lib.has(id)) && !lib.has('5') && !lib.has('7'), 'what is downloaded');
});

await test('downloadAll: in the order given, and stops when asked', async () => {
  const { lib, deps } = setup();
  const order: string[] = [];
  const fetchBytes = deps.fetchBytes;
  deps.fetchBytes = async (url) => (order.push(url.split('/').pop()!), fetchBytes(url));
  let stop = false;
  const tracks = ['20', '21', '22', '23', '24'].map((id) => track(id));
  await lib.downloadAll(tracks, (done) => void (stop = done >= 2), 1, () => stop);
  assert(order.join() === '20,21', `fetched ${order}`);
  assert(lib.has('20') && lib.has('21') && !lib.has('22'), 'stopped after two');
});

await test('keep: audio fetched elsewhere (background downloads) is stored like a download', async () => {
  const { lib, disk, fetches } = setup();
  await lib.keep(track('30'), audioOf('30'), 'mp3', 192);
  assert(lib.has('30') && fetches() === 0, 'kept without a fetch');
  assert(openSealed(disk.get('30.oni')!, await lib.rawKey()).equals(Buffer.from(audioOf('30'))), 'authenticated encrypted download');
  const back = new Uint8Array(await (await lib.open('30')).blob.arrayBuffer());
  assert(back.length === audioOf('30').byteLength, 'opens back');
});

await test('adopt: a file sealed elsewhere with the key (nonce, ciphertext, tag, as CryptoKit writes) opens back', async () => {
  // The iPhone's native side seals background downloads with CryptoKit's AES.GCM: its "combined"
  // layout is the 12-byte nonce, then the ciphertext and the 16-byte tag, as Web Crypto here.
  const { lib, disk } = setup();
  const nodeCrypto = await import('node:crypto');
  const key = Buffer.from(await lib.rawKey(), 'base64');
  const audio = Buffer.from(audioOf('40'));
  const nonce = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, nonce);
  const file = Buffer.concat([nonce, cipher.update(audio), cipher.final(), cipher.getAuthTag()]);
  disk.set('40.oni', new Uint8Array(file));
  lib.adopt(track('40'), file.length, 'mp3', 192);
  assert(lib.has('40') && lib.entry('40')?.size === file.length, 'in the index');
  const back = Buffer.from(await (await lib.open('40')).blob.arrayBuffer());
  assert(back.equals(audio), 'opens to the same audio');
});

await test('base64 both ways, also for a few megabytes', async () => {
  const { toBase64, fromBase64 } = await import('../src/api/bytes.ts');
  const big = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => (i * 31) % 256);
  const b64 = toBase64(big);
  assert(b64 === Buffer.from(big).toString('base64'), 'encodes as node does');
  const t = performance.now();
  const back = fromBase64(b64);
  const ms = performance.now() - t;
  assert(back.length === big.length && back.every((v, i) => v === big[i]), 'decodes back');
  assert(ms < 400, `decoding 3 MB took ${ms.toFixed(0)} ms`);
});

await test('the key survives a restart: a new library opens old downloads', async () => {
  const { lib, deps } = setup();
  await lib.download(track('8'));
  const again = new OfflineLibrary(deps);
  const { blob } = await again.open('8');
  assert(blob.size === audioOf('8').byteLength, 'opened after restart');
});

await test('remove and removeAll delete the files too', async () => {
  const { lib, disk } = setup();
  await lib.downloadAll([track('9'), track('10'), track('11')]);
  await lib.remove('9');
  assert(!lib.has('9') && !disk.has('9.oni') && disk.size === 2, 'one removed');
  await lib.removeAll();
  assert(lib.entries().length === 0 && disk.size === 0, 'all removed');
});

await test('reconcile: forgets entries without a file, deletes files without an entry', async () => {
  const { lib, disk } = setup();
  await lib.downloadAll([track('12'), track('13')]);
  disk.delete('12.oni');
  disk.set('99.oni', new Uint8Array(10));
  let told = 0;
  lib.subscribe(() => told++);
  await lib.reconcile();
  assert(!lib.has('12') && lib.has('13') && !disk.has('99.oni') && told === 1, 'cleaned up');
});

// The list of downloads lives in the app's database, the tracks in a folder. A database that did not
// open (or came back empty) said "nothing is downloaded", and every file looked like a leftover.
await test('an empty list never deletes the files: they are not leftovers then', async () => {
  const { lib, disk } = setup();
  disk.set('1.oni', new Uint8Array(10));
  disk.set('2.oni', new Uint8Array(10));
  disk.set('2.jpg', new Uint8Array(10));
  await lib.reconcile();
  assert(disk.size === 3, `files left: ${disk.size}`);
});

await test('a folder that reads empty does not forget the library', async () => {
  const { lib, deps } = setup();
  await lib.downloadAll([track('1'), track('2')]);
  const blind = new OfflineLibrary({ ...deps, files: { ...deps.files, list: async () => [] } });
  await blind.reconcile();
  assert(blind.has('1') && blind.has('2'), 'still known');
});

await test('the database lost: the list and the key come back from the copy beside the tracks, and the audio opens', async () => {
  const { lib, deps, kv, disk } = setup();
  await lib.downloadAll([track('1'), track('2')]);
  await lib.saveBackup();
  kv.clear();
  const again = new OfflineLibrary(deps);
  await again.reconcile();
  assert(again.has('1') && again.has('2') && disk.has('1.oni') && disk.has('2.oni'), 'back');
  const { blob } = await again.open('1');
  assert((await blob.text()).startsWith('ID3 fake audio of track'), 'decrypted with the old key');
});

await test('a download straight after the database is lost seals with the old key, not a new one', async () => {
  const { lib, deps, kv } = setup();
  await lib.download(track('1'));
  await lib.saveBackup();
  const old = kv.get('offline.key.v1');
  kv.clear();
  const again = new OfflineLibrary(deps);
  await again.download(track('2'));
  assert(kv.get('offline.key.v1') === old, 'same key');
});

await test('recovery: a busy or unreadable backup cannot be replaced with a fresh key', async () => {
  for (const issue of ['busy', 'invalid', 'folder']) {
    const { lib, disk, deps, kv } = setup();
    await lib.download(track('1'));
    await lib.saveBackup();
    const old = kv.get('offline.key.v1');
    const copy = disk.get('_library.oni');
    kv.clear();
    const { read, list } = deps.files;
    deps.files.read = async (name) => {
      if (name !== '_library.oni') return read(name);
      if (issue === 'invalid') return new TextEncoder().encode('{"v":1}').buffer;
      throw new Error('device busy');
    };
    if (issue === 'folder') deps.files.list = async () => { throw new Error('directory inaccessible'); };
    const restarted = new OfflineLibrary(deps);
    await restarted.reconcile().catch(() => {});
    await restarted.download(track('2')).catch(() => {});
    await restarted.saveBackup().catch(() => {});
    assert(!kv.has('offline.key.v1') && !disk.has('2.oni') && disk.get('_library.oni') === copy, 'lost the last key: ' + issue);
    deps.files.read = read;
    deps.files.list = list;
    await restarted.download(track('2'));
    await restarted.saveBackup();
    assert(kv.get('offline.key.v1') === old && restarted.has('1'), 'could not retry recovery: ' + issue);
    kv.clear();
    const again = new OfflineLibrary(deps);
    await again.reconcile();
    for (const id of ['1', '2']) assert((await again.open(id)).blob.size > 0, 'not playable ' + id);
  }
});

await test('recovery: a fresh folder starts normally and an unversioned 3.8.2 copy still opens', async () => {
  const { lib, disk, deps, kv } = setup();
  await lib.reconcile();
  await lib.download(track('1'));
  const key = await lib.rawKey();
  const index = JSON.parse(kv.get('offline.index.v1')!);
  disk.set('_library.oni', new TextEncoder().encode(JSON.stringify({ key, index })));
  kv.clear();
  const restarted = new OfflineLibrary(deps);
  await restarted.reconcile();
  assert((await restarted.open('1')).blob.size > 0 && (await restarted.rawKey()) === key, 'old download failed');
});

await test('a database that did not open: nothing deleted, the copy left as it was, downloads still found', async () => {
  const { lib, deps, kv, disk } = setup();
  await lib.downloadAll([track('1')]);
  await lib.saveBackup();
  const copy = disk.get('_library.oni')!.slice();
  kv.clear();
  disk.set('99.oni', new Uint8Array(10));
  const shaky = new OfflineLibrary({ ...deps, trusted: () => false });
  await shaky.reconcile();
  assert(shaky.has('1') && disk.has('99.oni'), 'found, nothing deleted');
  await shaky.remove('1');
  await shaky.saveBackup();
  assert(disk.get('_library.oni')!.length === copy.length, 'the copy not overwritten');
});

await test('clear with IndexedDB unavailable: a returning old database cannot resurrect deleted files', async () => {
  for (const all of [true, false]) {
    const { lib, disk, deps, kv } = setup();
    await lib.download(track('1'));
    await lib.saveBackup();
    const copy = disk.get('_library.oni');
    const original = new Map(kv);
    kv.clear();
    const fallback = new OfflineLibrary({ ...deps, trusted: () => false });
    await fallback.reconcile();
    if (all) await fallback.removeAll();
    else await fallback.remove('1');
    assert(!disk.has('1.oni') && disk.get('_library.oni') === copy, 'clear only the selected audio');
    kv.clear();
    for (const [k, v] of original) kv.set(k, v);
    const resumed = new OfflineLibrary(deps);
    await resumed.reconcile();
    assert(!resumed.has('1'), 'old database still claims the file is here');
    kv.clear();
    const restarted = new OfflineLibrary(deps);
    await restarted.reconcile();
    assert(!restarted.has('1'), 'old backup still claims the file is here');
    await restarted.download(track('1'));
    assert((await restarted.open('1')).blob.size > 0, 'downloaded again');
  }
});

await test('clear with IndexedDB unavailable: keep new downloads and files absent from the old copy', async () => {
  const { lib, disk, deps, kv } = setup({ covers: true });
  await lib.download(track('1'));
  await lib.saveBackup();
  await lib.download(track('2'));
  const original = new Map(kv);
  kv.clear();
  const fallback = new OfflineLibrary({ ...deps, trusted: () => false });
  await fallback.reconcile();
  await fallback.removeAll();
  kv.clear();
  const secondFallback = new OfflineLibrary({ ...deps, trusted: () => false });
  await secondFallback.reconcile();
  assert(!secondFallback.has('1'), 'removed download resurrected on the second fallback start');
  await secondFallback.download(track('3'));
  assert(disk.has('2.oni') && disk.has('3.oni'), 'protected old and new files');
  kv.clear();
  for (const [k, v] of original) kv.set(k, v);
  const resumed = new OfflineLibrary(deps);
  await resumed.reconcile();
  assert(!resumed.has('1') && resumed.has('2') && resumed.has('3'), 'did not merge post-clear downloads');
  kv.clear();
  const again = new OfflineLibrary(deps);
  await again.reconcile();
  for (const id of ['2', '3']) assert((await again.open(id)).blob.size > 0 && again.entry(id)?.cover, 'missing audio or cover ' + id);
});

await test('clear with IndexedDB unavailable: recover the new downloads even if the old backup disappears', async () => {
  const { lib, disk, deps, kv } = setup();
  await lib.download(track('1'));
  await lib.saveBackup();
  kv.clear();
  const fallback = new OfflineLibrary({ ...deps, trusted: () => false });
  await fallback.reconcile();
  await fallback.removeAll();
  await fallback.download(track('2'));
  kv.clear();
  disk.delete('_library.oni');
  const resumed = new OfflineLibrary(deps);
  await resumed.reconcile();
  assert(!resumed.has('1') && (await resumed.open('2')).blob.size > 0, 'new download lost');
});

await test('clear with IndexedDB unavailable: a failed marker write leaves the downloads intact', async () => {
  const { lib, disk, deps, kv } = setup();
  await lib.download(track('1'));
  await lib.saveBackup();
  kv.clear();
  const fallback = new OfflineLibrary({ ...deps, trusted: () => false });
  await fallback.reconcile();
  deps.files.write = async () => { throw new Error('device busy'); };
  await fallback.removeAll().catch(() => {});
  assert(fallback.has('1') && disk.has('1.oni') && disk.has('_library.oni'), 'incomplete removal');
  assert((await fallback.open('1')).blob.size > 0, 'old download no longer opens');
});

await test('the copy is no leftover; an interrupted download still is', async () => {
  const { lib, disk } = setup();
  await lib.download(track('1'));
  await lib.saveBackup();
  disk.set('99.oni', new Uint8Array(10));
  await lib.reconcile();
  assert(disk.has('_library.oni') && !disk.has('99.oni') && lib.has('1'), 'as it should');
  assert(!lib.entries().some((e) => String(e.track.id).startsWith('_')), 'not listed');
});

await test('moving to the database: what it holds already is not overwritten (a session without it started from nothing)', () => {
  const moved = newEntries([['player.playlog.v1', '{"plays":[]}'], ['offline.key.v1', 'new'], ['e2e.older', 'kept']], ['player.playlog.v1', 'offline.key.v1']);
  assert(moved.length === 1 && moved[0][0] === 'e2e.older', JSON.stringify(moved));
});

await test('covers: kept beside a download, read back, removed with it, kept by reconcile, filled in for older ones', async () => {
  const { lib, disk, deps } = setup({ covers: true });
  await lib.download(track('50'));
  assert(disk.has('50.jpg') && lib.entry('50')?.cover, 'kept with the download');
  const url = await lib.coverUrl('50');
  assert(url?.startsWith('blob:') && (await (await fetch(url!)).text()) === 'JPEG of 50', `read back: ${url}`);
  await lib.reconcile();
  assert(disk.has('50.jpg'), 'reconcile keeps it');
  await lib.remove('50');
  assert(!disk.has('50.jpg'), 'removed with the track');
  // Downloaded before covers were kept: filled in later.
  const old = new OfflineLibrary({ ...deps, fetchCover: undefined });
  await old.download(track('51'));
  assert(!disk.has('51.jpg'), 'none at first');
  const again = new OfflineLibrary(deps);
  await again.fillCovers();
  assert(disk.has('51.jpg') && again.entry('51')?.cover, 'filled in');
});

await test('clear: restarting immediately cannot resurrect the last saved download', async () => {
  for (const all of [true, false]) {
    const { lib, deps, kv } = setup();
    await lib.download(track('1'));
    await lib.saveBackup();
    if (all) await lib.removeAll();
    else await lib.remove('1');
    // Even losing the main index after clearing cannot bring the old copy back.
    kv.clear();
    const restarted = new OfflineLibrary(deps);
    await restarted.reconcile();
    assert(!restarted.has('1'), 'removed download resurrected');
    await restarted.download(track('1'));
    assert((await restarted.open('1')).blob.size > 0, 'downloaded again');
  }
});

await test('recovery: a stale backup never turns a newer sealed file into a leftover', async () => {
  const { lib, deps, disk, kv } = setup({ covers: true });
  await lib.download(track('1'));
  await lib.saveBackup();
  await lib.download(track('2'));
  const second = disk.get('2.oni');
  kv.clear();
  for (let n = 0; n < 2; n++) {
    const restarted = new OfflineLibrary(deps);
    await restarted.reconcile();
    assert(restarted.has('1'), 'the older entry came back');
    assert(disk.get('2.oni') === second && disk.has('2.jpg'), 'newer file or cover removed');
    await restarted.saveBackup();
  }
});

await test('recovery: a failed directory read cannot remove any entry or file', async () => {
  const { lib, disk, deps } = setup();
  await lib.download(track('1'));
  deps.files.list = async () => { throw new Error('device busy'); };
  await lib.reconcile();
  assert(lib.has('1') && disk.has('1.oni'), 'listing failed');
});

await test('covers: failed reads can be tried again and every consumer has its own lifetime', async () => {
  const { lib, deps } = setup({ covers: true });
  await lib.download(track('1'));
  const { resolveObjectURL } = await import('node:buffer');
  const read = deps.files.read;
  deps.files.read = async () => { throw new Error('device busy'); };
  assert(await lib.coverUrl('1') === null, 'read should have failed');
  deps.files.read = read;
  const a = new AbortController();
  const b = new AbortController();
  const url = await lib.coverUrl('1', a.signal);
  assert(url && resolveObjectURL(url), 'failed read cached');
  assert(await lib.coverUrl('1', b.signal) === url, 'cover not shared');
  a.abort();
  assert(resolveObjectURL(url), 'second user lost cover');
  b.abort();
  assert(!resolveObjectURL(url), 'last user left, still accessible');
});

await test('covers: bounded reads and no URLs left after clearing, even mid-read', async () => {
  const { lib, deps } = setup({ covers: true });
  const { resolveObjectURL } = await import('node:buffer');
  const tracks = Array.from({ length: 20 }, (_, i) => track(String(i + 1)));
  await lib.downloadAll(tracks);
  const read = deps.files.read;
  let active = 0;
  let peak = 0;
  deps.files.read = async (name) => {
    const bytes = await read(name);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return bytes;
  };
  const urls = await Promise.all(tracks.map((t) => lib.coverUrl(t.id)));
  assert(peak > 0 && peak <= 4, 'concurrent cover reads: ' + peak);
  await lib.removeAll();
  assert(urls.every((url) => url && !resolveObjectURL(url)), 'cleared downloads still retain covers');
  await lib.download(track('1'));
  const pending = lib.coverUrl('1');
  await lib.remove('1');
  const late = await pending;
  assert(!late || !resolveObjectURL(late), 'late cover survived removal');
});

// ------------------------------------------------ room for downloads (the limit, forgetting)

/** A library on a clock of its own: `clock.now` moves on as the test says. */
function timed() {
  const clock = { now: Date.UTC(2026, 9, 1) };
  const env = setup();
  const lib = new OfflineLibrary({ ...env.deps, now: () => clock.now });
  return { ...env, lib, clock };
}
const DAY = 24 * 60 * 60 * 1000;

await test('room: over the limit, the tracks played longest ago go first; the playing one and this session stay', async () => {
  const { lib, clock } = timed();
  for (const id of ['a', 'b', 'c']) {
    await lib.download(track(id));
    clock.now += DAY;
  }
  const one = lib.entry('a')!.size;
  // "a" was played lately, "b" long ago (downloaded and never played), "c" is the one playing now.
  clock.now += 30 * DAY;
  lib.touch('a');
  lib.touch('c');
  lib.pin = (id) => id === 'c';
  await lib.setSpace({ limit: one * 3.5, forgetDays: 0 });
  // A new session: two more. Room for 3.5: "b" goes first, then nothing else may (a is older but
  // played, c is pinned, d and e are this session's) — so the second stops at the limit.
  clock.now += DAY;
  await lib.download(track('d'));
  assert(!lib.has('b') && lib.has('a') && lib.has('c') && lib.has('d') && !lib.full, `after d: ${lib.entries().map((e) => e.track.id)}`);
  await lib.download(track('e'));
  assert(lib.has('e') && !lib.has('a') && lib.has('c') && lib.has('d'), `after e, a (played longest ago) gives way: ${lib.entries().map((e) => e.track.id)}`);
  assert(!lib.full, 'room found');
  await lib.download(track('f'));
  assert(lib.full, 'only the pinned and this session left: full');
});

await test('room: a list stops at the limit instead of eating its own start', async () => {
  const { lib, clock } = timed();
  await lib.download(track('x'));
  const one = lib.entry('x')!.size;
  await lib.remove('x');
  await lib.setSpace({ limit: one * 2.5, forgetDays: 0 });
  clock.now += DAY;
  const failed = await lib.downloadAll(['1', '2', '3', '4', '5'].map((id) => track(id)), undefined, 1);
  const ids = lib.entries().map((e) => e.track.id).sort();
  assert(lib.full && ids.join() === '1,2,3' && failed === 0, `stopped at the limit with the list's start kept: ${ids}, failed ${failed}`);
  // A new download later starts afresh and makes room from what was there (the played one stays).
  clock.now += 2 * DAY;
  lib.touch('3');
  await lib.download(track('6'));
  const later = lib.entries().map((e) => e.track.id).sort().join();
  assert(later === '3,6' && !lib.full, `later: ${later}`);
});

await test('room: forgetting what has not played for a while, the playing one kept; a plan before the rules change', async () => {
  const { lib, clock } = timed();
  for (const id of ['old', 'played', 'new', 'now']) await lib.download(track(id));
  clock.now += 100 * DAY;
  lib.touch('played');
  await lib.download(track('new2'));
  lib.pin = (id) => id === 'now';
  const plan = lib.plan({ limit: 0, forgetDays: 90 });
  assert(plan.map((e) => e.track.id).sort().join() === 'new,old', `plan: ${plan.map((e) => e.track.id)}`);
  assert(lib.has('old'), 'a plan removes nothing');
  const removed = await lib.setSpace({ limit: 0, forgetDays: 90 });
  assert(removed === 2 && !lib.has('old') && !lib.has('new') && lib.has('played') && lib.has('now') && lib.has('new2'), `forgot: ${lib.entries().map((e) => e.track.id)}`);
  assert(lib.space().forgetDays === 90, 'kept');
  // Kept across a restart, and applied on the next start (sweep).
  const again = new OfflineLibrary({ ...lib['deps'], now: () => clock.now + 91 * DAY } as OfflineDeps);
  again.pin = (id) => id === 'now';
  assert(again.space().forgetDays === 90, 'rules kept');
  // 91 days on: "played" and "new2" (downloaded, never played) are past 90 days; "now" plays.
  const swept = await again.sweep();
  assert(swept === 2 && again.entries().map((e) => e.track.id).join() === 'now', `sweep ${swept}: ${again.entries().map((e) => e.track.id)}`);
});

await test('room: a downloaded track Yandex took away is never forgotten (its copy is the only one)', async () => {
  // The user, 26.10.2026: a liked song gone from Yandex the next day.
  const { lib, clock } = timed();
  for (const id of ['gone', 'here']) await lib.download(track(id));
  lib.keepGone([{ ...track('gone'), available: false }, { ...track('here'), available: true }, { ...track('never'), available: false }]);
  assert(lib.entry('gone')!.gone === true && !lib.entry('here')!.gone, 'marked');
  clock.now += 200 * DAY;
  await lib.download(track('fresh'));
  const removed = await lib.setSpace({ limit: 0, forgetDays: 90 });
  assert(removed === 1 && lib.has('gone') && !lib.has('here') && lib.has('fresh'), `left: ${lib.entries().map((e) => e.track.id)}`);
});

await test('audio type by codec', () => {
  assert(audioType('mp3') === 'audio/mpeg' && audioType('aac-mp4') === 'audio/mp4' && audioType('flac-mp4') === 'audio/mp4' && audioType('he-aac') === 'audio/aac', 'types');
});

await test('a track removed by hand stays out of Oni’s own downloads, across a restart, until downloaded by hand again', () => {
  // The user, 30.10.2026: removed tracks came back by themselves.
  const kv = new Map<string, string>();
  const store = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => void kv.set(k, v) };
  const removed = new RemovedDownloads(store);
  removed.add(214878);
  removed.add('16221980');
  const again = new RemovedDownloads(store);
  if (!again.has('214878') || !again.has(16221980) || again.has('1')) throw new Error('not kept');
  again.wantedAgain(['214878']);
  if (new RemovedDownloads(store).has('214878') || !new RemovedDownloads(store).has('16221980')) throw new Error('not taken back');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
