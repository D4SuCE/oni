// Command ordering with the real player and NativeAudio. The network, native bridge and
// persistent storage are private to this process. No account, media files or wall-clock sleeps.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { Track, WaveBatch } from '../src/api/types.ts';

const memory = new Map<string, string>();
const calls: string[] = [];
const events = new Map<string, (e: unknown) => void>();
let holdOpen: (() => Promise<void>) | undefined;
const methods = ['addListener', 'play', 'pause', 'reset', 'open', 'fetch', 'seek', 'setNowPlaying', 'setGain', 'setRate', 'setEq', 'get'];
const tick = globalThis.setInterval;
// The iPhone's volume poller must not keep this process alive.
Object.assign(globalThis, {
  setInterval: (...args: Parameters<typeof tick>) => tick(...args).unref(),
  window: Object.assign(new EventTarget(), { wave: { testMode: true, request: async () => ({ ok: false }) } }),
  document: Object.assign(new EventTarget(), { documentElement: {}, querySelector: () => null }),
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  },
  CapacitorCustomPlatform: { name: 'ios' },
  Capacitor: {
    PluginHeaders: ['OniPlayer', 'OniVolume', 'OniRemote'].map((name) => ({
      name, methods: methods.map((name) => ({ name, rtype: name === 'addListener' ? 'callback' : 'promise' })),
    })),
    nativeCallback: (_: string, _method: string, options: { eventName: string }, callback: (e: unknown) => void) => {
      events.set(options.eventName, callback);
      return 1;
    },
    nativePromise: async (_: string, method: string, args: { id: string; time: number }) => {
      if (method === 'open') {
        calls.push('open ' + args.id);
        await holdOpen?.();
        return { duration: 180 };
      }
      if (method === 'seek') calls.push('seek ' + args.time);
      if (method === 'play' || method === 'pause' || method === 'reset') calls.push(method);
      if (method === 'get') return { value: 0.7 };
    },
  },
});

const p = await import('../src/player/player.ts');
const { api } = await import('../src/api/client.ts');
const track = (id: string): Track => ({ id, title: id, artists: [], albums: [], durationMs: 180000 });
const stream = (id: string) => ({ url: 'local:' + id, codec: 'mp3', bitrate: 320 });
const state = p.usePlayer.getState;
const ids = () => state().queue.map((t) => t.id);
const list = { playlist: '1:3' };
api.stream = async (id) => stream(id);
api.musicHistoryPlays = async () => [];

for (const mode of ['wave', 'autoplay', 'failed autoplay']) {
  await test(mode + ': a late radio cannot replace the album chosen meanwhile', async () => {
    await p.playTracks([track('old')], 0, 'old');
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<WaveBatch>();
    api.waveStart = () => {
      started.resolve();
      return gate.promise;
    };
    const pending = mode === 'wave' ? p.playWave() : p.next(false);
    await started.promise;
    await p.playTracks([track('A'), track('B')], 0, 'new');
    if (mode === 'failed autoplay') gate.reject(new Error('radio unavailable'));
    else gate.resolve({ sessionId: 's', batchId: 'b', items: Array.from({ length: 10 }, (_, i) => ({ track: track('R' + i), liked: false })) });
    await pending;
    assert.deepEqual(ids(), ['A', 'B']);
    assert.equal(p.current()?.id, 'A');
    assert.equal(state().source?.title, 'new');
    assert.equal(state().playing, true);
    assert.equal(state().waveBusy, false);
  });
}

for (const mode of ['quality', 'retry']) {
  await test(mode + ': reloading at 100 seconds must not seek another track', async () => {
    const id = 'reload-' + mode;
    await p.playTracks([track(id)]);
    p.seek(100);
    await turn();
    const gate = Promise.withResolvers<void>();
    const normal = api.stream;
    api.stream = async (key) => {
      if (key === id) await gate.promise;
      return stream(key);
    };
    try {
      if (mode === 'quality') p.setQuality('high');
      else events.get('error')!({ message: 'lost stream' });
      await p.playTracks([track('different-' + mode)]);
      calls.length = 0;
      gate.resolve();
      await turn();
      assert.equal(calls.some((c) => c.startsWith('seek ')), false);
      assert.ok(p.audio.currentTime < 1);
    } finally {
      api.stream = normal;
      gate.resolve();
    }
  });
}

await test('changing quality alone keeps the position', async () => {
  await p.playTracks([track('same')]);
  p.seek(75);
  await turn();
  p.setQuality('lossless');
  await turn();
  assert.ok(Math.abs(p.audio.currentTime - 75) < 1);
});

await test("iPhone: the previous file's error cannot skip a track still waiting for its URL", async () => {
  await p.playTracks([track('previous')]);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const normal = api.stream;
  api.stream = async (id) => {
    if (id === 'waiting') {
      started.resolve();
      await gate.promise;
    }
    return stream(id);
  };
  const pending = p.playTracks([track('waiting'), track('later')]);
  try {
    await started.promise;
    assert.equal(p.audio.src, 'local:previous');
    assert.equal(p.current()?.id, 'waiting');
    events.get('error')!({ message: 'previous stream broke off' });
    assert.equal(state().error, null);
    assert.equal(state().loading, true);
  } finally {
    api.stream = normal;
    gate.resolve();
    await pending;
  }
  assert.equal(p.audio.src, 'local:waiting');
  assert.equal(state().playing, true);
});

await test('iPhone: an error opening the new file still retries with a fresh URL', async () => {
  calls.length = 0;
  holdOpen = async () => {
    holdOpen = undefined;
    throw new Error('expired URL');
  };
  try {
    await p.playTracks([track('expired')]);
    await turn();
    assert.deepEqual(calls.filter((c) => c.startsWith('open ')), ['open expired', 'open expired']);
    assert.equal(state().error, null);
    assert.equal(state().playing, true);
  } finally {
    holdOpen = undefined;
  }
});

for (const resume of [false, true]) {
  await test('iPhone: pause during open' + (resume ? ', then play again' : ''), async () => {
    await p.playTracks([track('first')]);
    calls.length = 0;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    holdOpen = () => {
      started.resolve();
      return gate.promise;
    };
    const pending = p.playTracks([track('second')]);
    await started.promise;
    p.toggle();
    if (resume) p.toggle();
    gate.resolve();
    holdOpen = undefined;
    await pending;
    await turn();
    assert.equal(state().playing, resume);
    assert.deepEqual(calls, ['open second', 'pause', ...(resume ? ['play'] : [])]);
    if (!resume) {
      p.toggle();
      await turn();
      assert.equal(state().playing, true);
    }
  });
}

await test('loading more songs preserves inserts, deletions, the current duplicate and manual order', async () => {
  const page = ['A', 'A', 'B', 'C', 'D'].map(track);
  await p.playTracks(page, 1, 'long', list);
  p.playNext(track('X'));
  p.removeAt(3);
  assert.deepEqual(ids(), ['A', 'A', 'X', 'C', 'D']);
  p.moveInQueue(4, 3);
  const full = [...page, track('E'), track('F')];
  p.extendList('playlist:1:3', full);
  p.extendList('playlist:1:3', full);
  assert.deepEqual(ids(), ['A', 'A', 'X', 'D', 'C', 'E', 'F']);
  assert.equal(state().index, 1);
});

await test('a playlist continues after leaving its page and stops when the source changes', async () => {
  const { loadListParts } = await import('../src/player/listParts.ts');
  const keys = Array.from({ length: 350 }, (_, i) => ({ id: String(i) }));
  const gate = Promise.withResolvers<void>();
  const first = Promise.withResolvers<Track[]>();
  const loading = loadListParts({ uid: 1, kind: 3, tracks: keys }, (s) => first.resolve(s.tracks), async (keys) => {
    if (keys[0] === '100') await gate.promise;
    return keys.map(track).reverse();
  });
  const page = await first.promise;
  await p.playTracks(page, 0, 'liked', list);
  p.playNext(track('extra'));
  loading.detach();
  gate.resolve();
  await loading.done;
  assert.deepEqual(ids(), ['0', 'extra', ...keys.slice(1).map((t) => t.id)]);
  const behind = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const stale = loadListParts({ uid: 1, kind: 3, tracks: keys }, () => started.resolve(), async (keys) => {
    if (keys[0] === '100') await behind.promise;
    return keys.map(track);
  });
  await started.promise;
  stale.detach();
  await p.playTracks([track('new')], 0, 'new', list);
  behind.resolve();
  await stale.done;
  assert.deepEqual(ids(), ['new']);
});

await test('a failed chunk exposes the error and retries from the failed offset', async () => {
  const { loadListParts } = await import('../src/player/listParts.ts');
  let failed = 0;
  let loaded;
  const asks: string[] = [];
  const keys = Array.from({ length: 105 }, (_, i) => ({ id: String(i) }));
  const loading = loadListParts({ uid: 5, kind: 7, tracks: keys }, (s) => { loaded = s; }, async (keys) => {
    asks.push(keys[0]);
    if (keys[0] === '100' && failed++ < 4) throw new Error('test outage');
    return keys.map(track);
  }, async () => {});
  await loading.done;
  assert.equal(loaded.error.message, 'test outage');
  assert.equal(loaded.tracks.length, 100);
  await loading.retry();
  assert.equal(loaded.error, null);
  assert.equal(loaded.complete, true);
  assert.equal(loaded.tracks.length, 105);
  assert.deepEqual(asks, ['0', '100', '100', '100', '100', '100']);
});

await test('an omitted row can be fetched again without losing the complete prefix', async () => {
  const { loadListParts } = await import('../src/player/listParts.ts');
  let loaded;
  const asks: string[] = [];
  const keys = Array.from({ length: 305 }, (_, i) => ({ id: String(i) }));
  const loading = loadListParts({ uid: 5, kind: 7, tracks: keys }, (s) => { loaded = s; }, async (keys) => {
    asks.push(keys[0]);
    return keys.filter((id) => id !== '123' || asks.length > 3).map(track);
  });
  await loading.done;
  assert.equal(loaded.missing, true);
  assert.equal(loaded.tracks.length, 304);
  await loading.retry();
  assert.equal(loaded.missing, false);
  assert.deepEqual(loaded.tracks.map((t: Track) => t.id), keys.map((t) => t.id));
  assert.deepEqual(asks, ['0', '100', '300', '100', '300']);
});

await test('a second occurrence sharing the same object stays selected across a new page', async () => {
  const a = track('a');
  const page = [a, track('b'), a, track('c')];
  await p.playTracks(page, 2, 'duplicates', list);
  assert.equal(state().index, 2);
  p.extendList('playlist:1:3', [...page, track('d')]);
  assert.equal(state().index, 2);
});

await test('shuffle alone keeps the source order when a missing upload arrives before a duplicate', async () => {
  const a = track('a');
  const page = [a, track('b'), a, track('c')];
  await p.playTracks(page, 2, 'duplicates', list);
  p.toggleShuffle();
  p.toggleShuffle();
  p.extendList('playlist:1:3', [track('upload'), ...page]);
  assert.deepEqual(ids(), ['upload', 'a', 'b', 'a', 'c']);
  assert.equal(state().index, 3);
});

await test('play next follows the selected occurrence when shuffle is switched off', async () => {
  const a = track('a');
  await p.playTracks([a, track('b'), a, track('c')], 2, 'duplicates', list);
  p.toggleShuffle();
  p.playNext(track('x'));
  p.toggleShuffle();
  assert.deepEqual(ids(), ['a', 'b', 'a', 'x', 'c']);
  assert.equal(state().index, 2);
});

for (const source of ['playlist', 'next page', 'enqueue']) {
  await test('removing a duplicate added via ' + source + ' keeps the playing occurrence after shuffle', async () => {
    const a = track('a');
    const page = [a, track('b')];
    await p.playTracks(source === 'playlist' ? [...page, a] : page, 0, 'duplicates', list);
    p.toggleShuffle();
    if (source === 'next page') p.extendList('playlist:1:3', [...page, a]);
    if (source === 'enqueue') p.enqueue(a);
    const duplicate = ids().indexOf('a', 1);
    assert.ok(duplicate > 0);
    p.removeAt(duplicate);
    p.toggleShuffle();
    assert.deepEqual(ids(), ['a', 'b']);
    assert.equal(state().index, 0);
  });
}

await test('removing a play-next duplicate keeps the original song in place', async () => {
  const a = track('a');
  await p.playTracks([a, track('b')], 1, 'duplicates', list);
  p.toggleShuffle();
  p.playNext(a);
  p.removeAt(1);
  p.toggleShuffle();
  assert.deepEqual(ids(), ['a', 'b']);
  assert.equal(state().index, 1);
});

await test('removing a disliked song keeps the current occurrence of a repeated song', async () => {
  const a = track('a');
  await p.playTracks([a, track('b'), a, track('c')], 2, 'duplicates', list);
  p.dropFromQueue('b');
  assert.deepEqual(ids(), ['a', 'a', 'c']);
  assert.equal(state().index, 1);
});

await test('a page arriving while shuffled joins both the shuffled and original queues', async () => {
  const page = [track('A'), track('B'), track('C')];
  await p.playTracks(page, 0, 'long', list);
  p.toggleShuffle();
  p.playNext(track('X'));
  p.extendList('playlist:1:3', [...page, track('D'), track('E')]);
  assert.deepEqual(ids().slice(0, 2), ['A', 'X']);
  assert.deepEqual(ids().sort(), ['A', 'B', 'C', 'D', 'E', 'X']);
  p.toggleShuffle();
  assert.deepEqual(ids(), ['A', 'X', 'B', 'C', 'D', 'E']);
});

await test('autocontinue yields to a manually inserted next track', async () => {
  await p.playTracks([track('last')], 0, 'old');
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<WaveBatch>();
  api.waveStart = () => {
    started.resolve();
    return gate.promise;
  };
  const pending = p.next(false);
  await started.promise;
  p.playNext(track('manual'));
  gate.resolve({ sessionId: 's', batchId: 'b', items: [{ track: track('R'), liked: false }] });
  await pending;
  assert.deepEqual(ids(), ['last', 'manual']);
  assert.equal(p.current()?.id, 'manual');
});

await test('sign-out cancels a pending command and forgets the old session', async () => {
  const gate = Promise.withResolvers<void>();
  api.stream = async (id) => { await gate.promise; return stream(id); };
  const pending = p.playTracks([track('private')]);
  memory.set('player.session', 'old');
  await p.resetPlayback();
  assert.equal(calls.at(-1), 'reset');
  gate.resolve();
  await pending;
  assert.deepEqual(ids(), []);
  assert.equal(state().playing, false);
  assert.equal(memory.has('player.session'), false);
});
