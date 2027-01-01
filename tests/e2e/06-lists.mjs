// e2e: lists (part of tests/e2e.mjs; run the whole with npm run test:e2e).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { app, page, SLOW, step, shot, waitPlaying } from './harness.mjs';

await step('search inside Liked: the list narrows, and a found track plays the whole list from it', async () => {
  // Its button at the right edge of the row of buttons (the user's wish, as on the iPhone).
  const edge = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.lib-actions > *')].map((b) => b.getBoundingClientRect().right);
    return document.querySelector('[data-testid="list-search"]').getBoundingClientRect().right >= Math.max(...row) - 1;
  });
  if (!edge) throw new Error('the search button is not at the right edge');
  const total = await page.locator('.track-row').count();
  // The title's own text: marks such as the explicit "E" are elements of their own, glued to it in innerText.
  const title = await page.locator('.track-row .tr-title').nth(2).evaluate((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
  const word = title.split(/\s+/).find((w) => w.length >= 3) ?? '';
  await page.click('[data-testid="list-search"]');
  await page.fill('[data-testid="list-search-input"]', word);
  await page.waitForTimeout(300);
  const rows = page.locator('.track-row');
  const shown = await rows.count();
  const texts = await rows.evaluateAll((els) => els.map((e) => e.textContent.toLowerCase()));
  if (!shown || shown >= total || !texts.every((x) => x.includes(word.toLowerCase()))) throw new Error(`"${word}": ${shown} of ${total}`);
  const id = await rows.first().getAttribute('data-track-id');
  await rows.first().dblclick();
  await page.waitForFunction((want) => String(window.__wave.usePlayer.getState().queue[window.__wave.usePlayer.getState().index]?.id) === want, id, { timeout: 15000 });
  const queue = await page.evaluate(() => window.__wave.usePlayer.getState().queue.length);
  if (queue < total) throw new Error(`queue ${queue}, list ${total}`);
  console.log(`       "${word}": ${shown} of ${total}`);
  // Escape closes the search (the user, 26.10.2026), the field no longer focused (a row played).
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="list-search-input"]', { state: 'detached', timeout: 3000 });
  if ((await rows.count()) !== total) throw new Error(`after Escape ${await rows.count()} of ${total}`);
});

await step('a playing list says so on its page: Play turns Pause, then Resume, without starting over', async () => {
  // The user: a playlist started from its page did not show there that it plays.
  const button = page.locator('[data-testid="list-play"]');
  const state = () => page.evaluate(() => {
    const s = window.__wave.usePlayer.getState();
    return { index: s.index, id: s.queue[s.index]?.id, paused: window.__wave.audio.paused };
  });
  const why = (what) => async (e) => {
    const info = await page.evaluate(() => {
      const s = window.__wave.usePlayer.getState();
      const b = document.querySelector('[data-testid="list-play"]');
      return { route: window.__wave.useApp.getState().route, source: s.source, playing: s.playing, paused: window.__wave.audio.paused, button: b ? `${b.textContent} ${b.dataset.playing ?? ''}` : 'none' };
    });
    throw new Error(`${what}: ${JSON.stringify(info)} (${e.message.split('\n')[0]})`);
  };
  // Liked plays already (the search step started it from a found track): its button is Pause.
  await page.waitForSelector('[data-testid="list-play"][data-playing]', { timeout: 10000 }).catch(why('Liked not shown playing'));
  if (!(await button.innerText()).includes('Пауза')) throw new Error(`label "${await button.innerText()}"`);
  const before = await state();
  await button.click();
  await page.waitForFunction(() => window.__wave.audio.paused, null, { timeout: 10000 }).catch(why('Pause did not pause'));
  // The label follows the player's state a moment after the audio (read at once, it failed now and then).
  await page.waitForFunction(() => document.querySelector('[data-testid="list-play"]')?.textContent.includes('Продолжить'), null, { timeout: 5000 }).catch(async () => {
    throw new Error(`paused label "${await button.innerText()}"`);
  });
  await button.click();
  await page.waitForFunction(() => !window.__wave.audio.paused, null, { timeout: 15000 }).catch(why('Resume did not play'));
  const after = await state();
  if (after.id !== before.id || after.index !== before.index) throw new Error(`started over: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  // Another list's page offers Play as ever.
  await page.evaluate(async () => {
    const pl = (await window.__wave.api.playlists())[0];
    window.__wave.navigate({ name: 'playlist', uid: pl.uid, kind: pl.kind });
  });
  await page.waitForSelector('[data-testid="list-play"]', { timeout: 15000 }).catch(why('no Play on another playlist'));
  if (await page.locator('[data-testid="list-play"][data-playing]').count()) throw new Error('another playlist shows as playing');
  await page.click('[data-testid="nav-liked"]');
  await page.waitForSelector('[data-testid="list-play"][data-playing]', { timeout: 15000 }).catch(why('Liked not shown playing on return'));
});

await step('Pause pressed while the next track still loads keeps it from starting; Play then starts it', async () => {
  // Found by the e2e run (twice): the button said Pause while a track loaded, but the press went by
  // the audio, not playing yet, and started it. A pause on the lock screen right after "next" too.
  await page.evaluate(async () => {
    const chart = await window.__wave.api.chart();
    await window.__wave.playTracks(chart.slice(3, 6), 0, 'e2e');
  });
  await waitPlaying(0.5);
  // "Next", and Pause at once, while the next one loads.
  await page.evaluate(() => {
    document.querySelector('[data-testid="next"]').click();
    document.querySelector('[data-testid="play-toggle"]').click();
  });
  await page.waitForTimeout(4000);
  const held = await page.evaluate(() => ({ paused: window.__wave.audio.paused, playing: window.__wave.usePlayer.getState().playing, index: window.__wave.usePlayer.getState().index }));
  if (!held.paused || held.playing || held.index !== 1) throw new Error(`after Pause while loading: ${JSON.stringify(held)}`);
  await page.click('[data-testid="play-toggle"]');
  await waitPlaying(0.3, 15000).catch(() => {
    throw new Error('Play after that did not start the track');
  });
  const index = await page.evaluate(() => window.__wave.usePlayer.getState().index);
  if (index !== 1) throw new Error(`Play started track ${index}, not the loaded one`);
  await page.evaluate(() => window.__wave.audio.pause());
});

await step('Liked opened again shows its Download button at once and the whole list a moment later, without the network', async () => {
  // The user: Download came up late on Liked (it waited for the rest of the list after the first
  // hundred). Seen once, the list is kept and shows right away; the fresh one replaces it quietly.
  await page.click('[data-testid="nav-home"]');
  await page.waitForSelector('.wave-hero');
  const t0 = Date.now();
  await page.click('[data-testid="nav-liked"]');
  await page.waitForSelector('[data-testid="download-all"]', { timeout: 15000 });
  const ms = Date.now() - t0;
  const keys = await page.evaluate(() => window.__wave.useApp.getState().likedKeys.length);
  // The whole list is there without the network: its rows are drawn a moment after the first 40 (the
  // tab opens with them: the user, 25.10.2026), within a second, not after the fresh list comes in.
  await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n, keys, { timeout: 1500 }).catch(() => {});
  const rows = await page.locator('.track-row').count();
  const whole = Date.now() - t0;
  console.log(`       Download after ${ms} ms, ${rows} of ${keys} rows after ${whole} ms`);
  if (ms > 500 || rows < keys) throw new Error(`Download after ${ms} ms, ${rows} of ${keys} rows after ${whole} ms`);
});

await step('Liked stays open while another device adds and removes a song', async () => {
  await page.click('[data-testid="nav-liked"]');
  await page.waitForSelector('.lib-actions');
  const key = await page.evaluate(async () => {
    const { api, useApp } = window.__wave;
    const [chart, keys, blocked] = await Promise.all([api.chart(), api.likedTrackKeys(), api.dislikedTrackIds()]);
    const skip = new Set([...keys.map((k) => k.split(':')[0]), ...blocked, ...useApp.getState().liked]);
    const t = chart.find((song) => song.available !== false && !skip.has(String(song.id)));
    if (!t) throw new Error('need an unmarked track');
    return t.albums?.[0]?.id ? `${t.id}:${t.albums[0].id}` : String(t.id);
  });
  const id = key.split(':')[0];
  // Bypass the desktop store, as a phone writing to the same account would.
  const mark = (on) => page.evaluate(([key, on]) => window.__wave.api.setLiked([key], on), [key, on]);
  try {
    await mark(true);
    await page.waitForSelector(`.track-row[data-track-id="${id}"] .tr-like.on`, { timeout: 15000 });
    assert.equal(await page.locator('.track-row').first().getAttribute('data-track-id'), id);
  } finally {
    await mark(false);
  }
  await page.waitForFunction((id) => !window.__wave.useApp.getState().liked.has(id) &&
    !document.querySelector(`.track-row[data-track-id="${id}"]`), id, { timeout: 15000 });
});

/** The big playlist's first open (a second try finds it kept, whole at once). */
let bigOpened = false;
await step('a big playlist opens at once, the rest of it comes in parts and joins a queue started early', async () => {
  // The user: a friend's 1,600-track playlist took seconds to open. That one (pavel_hope's Liked,
  // saved by the user), or the account's own Liked as a playlist if it is gone.
  const big = await page.evaluate(() => {
    const s = window.__wave.useApp.getState();
    const theirs = s.likedPlaylists.find((p) => p.owner?.login === 'pavel_hope') ?? [...s.likedPlaylists].sort((a, b) => b.trackCount - a.trackCount)[0];
    return theirs && theirs.trackCount > 1000 ? { uid: theirs.uid, kind: theirs.kind, n: theirs.trackCount } : { uid: s.account.uid, kind: 3, n: s.likedKeys.length };
  });
  const t0 = Date.now();
  await page.evaluate(({ uid, kind }) => window.__wave.navigate({ name: 'playlist', uid, kind }), big);
  await page.waitForSelector('.track-row', { timeout: 15000 });
  const first = Date.now() - t0;
  const early = await page.locator('.track-row').count();
  // Started before the rest is in: the queue grows to the whole list as it comes.
  await page.locator('.track-row').first().locator('.tr-play').click();
  await page.waitForSelector('[data-testid="list-loading"]', { state: 'detached', timeout: 60000 });
  // The rows are drawn a moment after the last part is in (1480 of 1698 counted at once on GitHub, 6.11.2026).
  await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n * 0.9, big.n, { timeout: 10000 }).catch(() => {});
  const all = Date.now() - t0;
  const rows = await page.locator('.track-row').count();
  const playable = await page.locator('.track-row:not(.unavailable)').count();
  await page.waitForFunction((n) => window.__wave.usePlayer.getState().queue.length >= n, playable, { timeout: 5000 }).catch(() => {});
  const queue = await page.evaluate(() => window.__wave.usePlayer.getState().queue.length);
  console.log(`       ${big.n} tracks: first ${early} rows after ${first} ms, all ${rows} after ${all} ms; queue ${queue} of ${playable} playable`);
  // Its search at the page's right edge, as on Liked (the user), not just after the last button.
  const gap = await page.evaluate(() => {
    const search = document.querySelector('[data-testid="list-search"]').getBoundingClientRect();
    return document.querySelector('.page-header').getBoundingClientRect().right - search.right;
  });
  if (gap > 2) throw new Error(`the search button is ${gap}px short of the right edge`);
  // The first part shows before the whole list is in (the old page waited for all of it).
  const again = bigOpened;
  bigOpened = true;
  if (first > 2000 * SLOW || (early >= rows && !again)) throw new Error(`the first rows took ${first} ms, ${early} of ${rows}`);
  if (rows < big.n * 0.9 || queue < playable) throw new Error(`${rows} rows, queue ${queue} of ${playable}`);
  await page.evaluate(() => window.__wave.audio.pause());
});

await step('Liked has a radio, as playlists do', async () => {
  await page.click('[data-testid="radio"]');
  await page.waitForFunction(() => {
    const s = window.__wave.usePlayer.getState();
    return /^playlist:\d+:3$/.test(s.source?.station?.seed ?? '') && !s.waveBusy && !window.__wave.audio.paused;
  }, null, { timeout: 30000 });
  if (await page.locator('[data-testid="list-play"][data-playing]').count()) throw new Error('Liked still shows as playing during its radio');
});

await step("Liked saved as CSV: a line per track, Excel's mark, links to Yandex Music", async () => {
  // The save dialog is not shown here: the file goes to a folder of the test's own.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-csv-'));
  await page.click('[data-testid="nav-liked"]');
  await app.evaluate(({ session }, folder) => {
    session.defaultSession.removeAllListeners('will-download');
    session.defaultSession.on('will-download', (_e, item) => item.setSavePath(folder + item.getFilename()));
  }, dir + path.sep);
  try {
    await page.waitForSelector('[data-testid="export-csv"]', { timeout: 20000 });
    await page.click('[data-testid="export-csv"]');
    const file = await (async () => {
      for (let i = 0; i < 50; i++) {
        const found = fs.readdirSync(dir).find((f) => f.endsWith('.csv'));
        if (found && fs.statSync(path.join(dir, found)).size > 0) return path.join(dir, found);
        await page.waitForTimeout(200);
      }
      throw new Error('no file saved');
    })();
    await page.waitForTimeout(300);
    const text = fs.readFileSync(file, 'utf8');
    const count = await page.evaluate(() => window.__wave.useApp.getState().likedKeys.length);
    const lines = text.trim().split('\r\n');
    if (!text.startsWith('\ufeffTrack Name,Artist Name(s),')) throw new Error(`header: ${text.slice(0, 60)}`);
    if (lines.length - 1 !== count) throw new Error(`${lines.length - 1} lines for ${count} liked`);
    if (!lines.slice(1).every((l) => l.includes('https://music.yandex.ru/'))) throw new Error(`a line with no link: ${lines.find((l) => !l.includes('https://music.yandex.ru/'))}`);
    console.log(`       ${path.basename(file)}: ${count} tracks`);
  } finally {
    await app.evaluate(({ session }) => session.defaultSession.removeAllListeners('will-download'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await step('sidebar playlists are dragged into an order of one\'s own, which stays after a reload', async () => {
  // The user's wish (Windows). The account has a few playlists in the sidebar.
  const names = () => page.locator('[data-testid="nav-playlist"]').evaluateAll((els) => els.map((e) => e.textContent.trim()));
  const before = await names();
  if (before.length < 3) throw new Error(`only ${before.length} playlists in the sidebar`);
  try {
    const items = page.locator('[data-testid="nav-playlist"]');
    const target = await items.nth(2).boundingBox();
    // Onto the lower half of the third: it lands after it.
    await items.nth(0).dragTo(items.nth(2), { targetPosition: { x: 20, y: target.height - 4 } });
    const after = await names();
    const want = [before[1], before[2], before[0], ...before.slice(3)];
    if (after.join('|') !== want.join('|')) throw new Error(`after the drag: ${after.slice(0, 4).join(', ')}; want ${want.slice(0, 4).join(', ')}`);
    await page.reload();
    await page.waitForSelector('[data-testid="nav-playlist"]', { timeout: 30000 });
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="nav-playlist"]').length >= n, before.length, { timeout: 30000 });
    const reloaded = await names();
    if (reloaded.slice(0, 3).join('|') !== want.slice(0, 3).join('|')) throw new Error(`after a reload: ${reloaded.slice(0, 3).join(', ')}`);
  } finally {
    await page.evaluate(() => localStorage.removeItem('ui.sidebar.order'));
  }
});

await step('after a restart the restored track plays on the first Play', async () => {
  // The user: after reopening Oni, Play did nothing; only next/previous got it going.
  const state = () => page.evaluate(() => {
    const s = window.__wave.usePlayer.getState();
    const a = window.__wave.audio;
    return { index: s.index, id: s.queue[s.index]?.id, paused: a.paused, src: !!a.src, time: a.currentTime };
  });
  await page.reload();
  await page.waitForSelector('[data-testid="play-toggle"]', { timeout: 30000 });
  const before = await state();
  if (!before.id) throw new Error('no track restored');
  await page.click('[data-testid="play-toggle"]');
  // Not only "not paused": with no track in place the audio is unpaused too, and silent.
  await page.waitForFunction(() => !window.__wave.audio.paused && window.__wave.audio.currentTime > 0.5, null, { timeout: 15000 }).catch(async () => {
    throw new Error(`Play did not play: ${JSON.stringify(await state())}`);
  });
  const after = await state();
  if (after.id !== before.id) throw new Error(`another track: ${before.id} -> ${after.id}`);
});

/** Drags a row by the held left mouse button onto another's lower half (it lands after it). */
async function dragRow(from, onto, selector = '.track-row') {
  const rows = page.locator(selector);
  const a = await rows.nth(from).boundingBox();
  const b = await rows.nth(onto).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + ((b.y + b.height * 0.8 - (a.y + a.height / 2)) * k) / 8);
  await page.mouse.up();
}

await step('an own playlist: a track dragged by the held mouse button moves, also at Yandex (temporary playlist)', async () => {
  // The user's wish: own playlists in an order of one's own, on both platforms.
  const pl = await page.evaluate(async () => {
    const w = window.__wave;
    const created = await w.api.createPlaylist('oni-e2e-move');
    const chart = (await w.api.chart()).filter((t) => t.available !== false).slice(0, 3);
    await w.api.addToPlaylist(created, chart, 0);
    return { uid: created.uid, kind: created.kind };
  });
  try {
    const ids = () => page.locator('.track-row').evaluateAll((els) => els.map((e) => e.dataset.trackId));
    await page.evaluate(({ uid, kind }) => window.__wave.navigate({ name: 'playlist', uid, kind }), pl);
    await page.waitForFunction(() => document.querySelectorAll('.track-row').length === 3, null, { timeout: 15000 });
    const before = await ids();
    await dragRow(0, 2);
    const want = [before[1], before[2], before[0]];
    await page.waitForFunction((w) => [...document.querySelectorAll('.track-row')].map((e) => e.dataset.trackId).join() === w.join(), want, { timeout: 5000 }).catch(async () => {
      throw new Error(`on the page: ${await ids()}; want ${want}`);
    });
    await page.waitForFunction(async ({ uid, kind, w }) => {
      const fresh = await window.__wave.api.playlist(uid, kind, false);
      return fresh.tracks.map((x) => String(x.id)).join() === w.join();
    }, { ...pl, w: want }, { timeout: 15000, polling: 1000 });
  } finally {
    await page.evaluate((kind) => window.__wave.api.deletePlaylist(kind), pl.kind);
  }
});

await step('Liked: a track dragged moves at Yandex too (one re-like call), then the order is put back', async () => {
  // The user: the order synced to the other devices. Yandex keeps likes newest first; liking
  // again puts tracks on top in the order given.
  await page.click('[data-testid="nav-liked"]');
  await page.waitForFunction(() => document.querySelectorAll('.track-row').length >= window.__wave.useApp.getState().likedKeys.length, null, { timeout: 30000 });
  const before = await page.evaluate(async () => (await window.__wave.api.likedTrackKeys()).slice(0, 3));
  const id = (k) => k.split(':')[0];
  try {
    await dragRow(2, 0);
    await page.mouse.move(0, 0);
    // Onto the first row's lower half: it lands second.
    const want = [id(before[0]), id(before[2]), id(before[1])];
    await page.waitForFunction(async (w) => (await window.__wave.api.likedTrackKeys()).slice(0, 3).map((k) => k.split(':')[0]).join() === w.join(), want, { timeout: 15000, polling: 1000 }).catch(async () => {
      throw new Error(`at Yandex: ${(await page.evaluate(async () => (await window.__wave.api.likedTrackKeys()).slice(0, 3))).map(id)}; want ${want}`);
    });
  } finally {
    // The first three as they were (liked again in their order: the first on top).
    await page.evaluate((keys) => window.__wave.api.setLiked(keys, true), before);
  }
});

await step('the queue: an up-next track dragged moves in the queue', async () => {
  await page.evaluate(async () => {
    const chart = (await window.__wave.api.chart()).filter((t) => t.available !== false).slice(0, 5);
    await window.__wave.playTracks(chart, 0, 'e2e queue');
  });
  await waitPlaying(0.5);
  await page.click('.pb-cover');
  await page.waitForSelector('.nowplaying .q-row[data-sort-index]');
  const queue = () => page.evaluate(() => window.__wave.usePlayer.getState().queue.map((t) => String(t.id)));
  const before = await queue();
  await dragRow(0, 1, '.nowplaying .q-row[data-sort-index]');
  const after = await queue();
  const want = [before[0], before[2], before[1], ...before.slice(3)];
  if (after.join() !== want.join()) throw new Error(`queue ${after.slice(0, 4)}; want ${want.slice(0, 4)}`);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.nowplaying', { state: 'detached' });
  await page.evaluate(() => window.__wave.audio.pause());
});

await step('library: own and liked playlists', async () => {
  await page.click('[data-testid="nav-library"]');
  await page.waitForSelector('[data-testid="liked-card"]');
  const expected = await page.evaluate(() => window.__wave.useApp.getState().likedPlaylists.length);
  const shown = await page.locator('[data-testid="liked-playlists"] .card').count();
  if (shown !== expected) throw new Error(`liked playlists: shown ${shown}, expected ${expected}`);
  console.log(`       liked playlists: ${shown}`);
  await page.waitForTimeout(800);
  await shot('10-playlists');
});

await step('Akane theme and Oni: playlist actions come last in the library and both still open', async () => {
  const nav = (name) => page.getByTestId(`nav-${name}`).click();
  try {
    for (const theme of ['oni', 'akane']) {
      await nav('settings');
      await page.getByTestId(`theme-${theme}`).click();
      await nav('library');
      const actions = page.locator(`html[data-theme="${theme}"] main`).getByTestId('playlist-actions');
      const last = await actions.evaluate((row) => {
        const section = row.closest('section');
        const previous = section.previousElementSibling;
        return section.matches(':last-child') && previous.matches('section') && row.getBoundingClientRect().top >= previous.getBoundingClientRect().bottom;
      });
      assert.ok(last, `${theme}: expected a separate section after the playlists`);
      await actions.getByTestId('new-playlist').click();
      await page.locator('.dialog input').press('Escape');
      await actions.getByTestId('import-card').click();
      await page.getByTestId('import-input').waitFor();
    }
  } finally {
    if (await page.locator('.dialog').isVisible()) await page.keyboard.press('Escape');
    await nav('settings');
    await page.getByTestId('theme-oni').click();
    await nav('library');
  }
});

for (const [kind, tab, tabTitle] of [['album', 'albums', 'Альбомы'], ['artist', 'artists', 'Исполнители']]) {
  await step(`collection likes: save and remove an ${kind} (reverted)`, async () => {
    const target = await page.evaluate(async (kind) => {
      const { api } = window.__wave;
      const liked = await (kind === 'album' ? api.likedAlbums() : api.likedArtists());
      const search = await api.search('Radiohead');
      const candidates = kind === 'album' ? search.albums?.results : search.artists?.results;
      const found = candidates?.find((item) => item.available !== false && !liked.some((i) => String(i.id) === String(item.id) || (i.title || i.name) === (item.title || item.name)));
      return found && { id: String(found.id), title: found.title || found.name };
    }, kind);
    if (!target) throw new Error(`no unliked ${kind} to try`);
    const open = () => page.evaluate((route) => window.__wave.navigate(route), { name: kind, id: target.id });
    const libraryTab = async () => {
      await page.click('[data-testid="nav-library"]');
      await page.locator('.tabs').getByRole('button', { name: tabTitle, exact: true }).click();
    };
    const btn = page.getByTestId(`${kind}-like`);
    const card = page.locator('.view-enter').getByText(target.title, { exact: true }).and(page.locator('.card-title')).first();
    const onServer = (liked) => page.waitForFunction(async ({ kind, id, liked }) => {
      const { api } = window.__wave;
      const items = await (kind === 'album' ? api.likedAlbums() : api.likedArtists());
      return items.some((item) => String(item.id) === id) === liked;
    }, { kind, id: target.id, liked }, { timeout: 15000, polling: 500 });

    await open();
    await page.waitForSelector(`[data-testid="${kind}-like"][aria-pressed="false"]:enabled`, { timeout: 15000 });
    let restored = false;
    try {
      await btn.click();
      await page.waitForSelector(`[data-testid="${kind}-like"][aria-pressed="true"]`);
      await onServer(true);
      await libraryTab();
      await card.waitFor();
      await card.click();
      await page.waitForFunction(({ kind, id }) => {
        const route = window.__wave.useApp.getState().route;
        return route.name === kind && String(route.id) === id;
      }, { kind, id: target.id });
      await page.waitForSelector(`[data-testid="${kind}-like"][aria-pressed="true"]:enabled`);
      await btn.click();
      await page.waitForSelector(`[data-testid="${kind}-like"][aria-pressed="false"]`);
      await onServer(false);
      restored = true;
      await libraryTab();
      await page.waitForFunction((tab) => window.__wave.useApp.getState().route.tab === tab, tab);
      await page.locator('.view-enter .grid, .view-enter .empty-hint').first().waitFor();
      if (await card.count()) throw new Error(`removed ${kind} is still in the collection`);
    } finally {
      if (!restored) {
        await page.evaluate(({ kind, id }) => window.__wave.api.setCatalogLiked(kind, id, false), { kind, id: target.id });
        await onServer(false);
      }
    }
  });
}

await step('like then unlike a playlist (reverted)', async () => {
  // Someone else's playlist from search that is not liked yet.
  const target = await page.evaluate(async () => {
    const s = window.__wave.useApp.getState();
    const r = await window.__wave.api.search('Кино');
    const mine = String(s.account.uid);
    return (r.playlists?.results || []).find((p) => String(p.uid) !== mine && !s.likedPlaylists.some((l) => String(l.uid) === String(p.uid) && String(l.kind) === String(p.kind)));
  });
  if (!target) throw new Error('no playlist to try');
  await page.evaluate((p) => window.__wave.navigate({ name: 'playlist', uid: p.uid, kind: p.kind }), target);
  const btn = page.locator('[data-testid="playlist-like"]');
  const onServer = async () => (await page.evaluate(() => window.__wave.api.likedPlaylists())).some((p) => String(p.uid) === String(target.uid) && String(p.kind) === String(target.kind));
  // Yandex's like list catches up with a write after a moment, so poll instead of reading once.
  const serverBecomes = async (liked) => {
    for (let i = 0; i < 16; i++) {
      if ((await onServer()) === liked) return true;
      await page.waitForTimeout(500);
    }
    return false;
  };
  try {
    await btn.click();
    await page.waitForSelector('[data-testid="playlist-like"].on');
    if (!(await serverBecomes(true))) throw new Error('like did not reach Yandex');
    await btn.click();
    await page.waitForSelector('[data-testid="playlist-like"]:not(.on)');
    if (!(await serverBecomes(false))) throw new Error('unlike did not reach Yandex');
  } finally {
    // Never leave the test's like on the real account, even if the like shows up late.
    if (!(await serverBecomes(false))) await page.evaluate((p) => window.__wave.api.setPlaylistLiked(p, false), target);
  }
});

const joshua = { id: 9682124, name: 'Joshua Kyan Aalampour' };
const metallica = { id: 3121, name: 'Metallica' };
const artistPlay = page.locator('.page-actions .primary');
const artistRows = page.locator('.track-row');

async function openArtist({ id, name }) {
  await page.evaluate((id) => window.__wave.navigate({ name: 'artist', id }), id);
  await page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 15000 });
}

async function waitArtistQueue({ id }) {
  await page.waitForFunction((id) => window.__wave.usePlayer.getState().source?.list === 'artist:' + id, id, { timeout: 15000 });
  await waitPlaying(0.5);
}

async function artistCatalog(id) {
  // Read Yandex's order independently, with different page boundaries than the app.
  return page.evaluate(async (id) => {
    const { api } = window.__wave;
    const tracks = [];
    for (let p = 0; ; p++) {
      const part = await api.artistTracks(id, p, 50);
      tracks.push(...part);
      if (part.length < 50) return tracks.map((t) => ({ id: String(t.id), available: t.available !== false }));
    }
  }, id);
}

const queueIds = () => page.evaluate(() => window.__wave.usePlayer.getState().queue.map((t) => String(t.id)));
const rowIds = () => artistRows.evaluateAll((rows) => rows.map((row) => row.dataset.trackId));

function sameIds(label, actual, expected) {
  const offset = expected.findIndex((id, i) => id !== actual[i]);
  if (actual.length !== expected.length || offset !== -1) {
    throw new Error([label, actual.length, expected.length, offset, actual[offset], expected[offset]].join(" / "));
  }
}

await step('artist catalog: Pause and Resume hold the second track and its position', async () => {
  await openArtist(metallica);
  await page.getByTestId('radio').click();
  await page.waitForFunction(() => window.__wave.usePlayer.getState().source?.kind === 'wave');
  await waitPlaying(0.5);
  await openArtist(joshua);
  await artistPlay.click();
  await waitArtistQueue(joshua);
  await page.click('[data-testid="next"]');
  await page.waitForFunction(() => {
    const { index, loading, position } = window.__wave.usePlayer.getState();
    return index === 1 && !loading && position > 2 && !window.__wave.audio.paused;
  }, null, { timeout: 30000 });
  const position = () => page.evaluate(() => ({
    id: String(window.__wave.current()?.id),
    time: window.__wave.audio.currentTime,
  }));
  const before = await position();
  await artistPlay.click();
  await page.getByRole('button', { name: 'Продолжить', exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__wave.audio.paused), true);
  const paused = await position();
  assert.equal(paused.id, before.id);
  assert.ok(paused.time >= before.time && paused.time - before.time < 1, `pause position: ${before.time} → ${paused.time}`);
  await artistPlay.click();
  await waitPlaying(paused.time + 0.1);
  assert.equal((await position()).id, before.id);
  await openArtist(metallica);
  assert.equal((await artistPlay.innerText()).trim(), 'Слушать');
  await openArtist(joshua);
  assert.equal((await artistPlay.innerText()).trim(), 'Пауза');
});

await step('artist catalog: the header, selected row and expanded list share the complete Yandex order', async () => {
  const [catalog, longer] = await Promise.all([artistCatalog(joshua.id), artistCatalog(metallica.id)]);
  assert.ok(catalog.length > 100, 'Joshua must span more than one 100-track page');
  const playable = catalog.filter((t) => t.available).map((t) => t.id);
  // Make the preview order differ from the catalog to catch playback that uses the row index.
  await page.evaluate(() => {
    const { api } = window.__wave;
    const artist = api.artist.bind(api);
    window.restoreArtistPreview = () => { api.artist = artist; };
    api.artist = async (...args) => {
      const info = await artist(...args);
      const [first, second, ...rest] = info.popularTracks;
      return { ...info, popularTracks: [second, first, ...rest] };
    };
  });
  try {
    await openArtist(joshua);
    await page.getByTestId('radio').click();
    await page.waitForFunction(() => window.__wave.usePlayer.getState().source?.kind === 'wave');
    await waitPlaying(0.5);
    await openArtist(metallica);
    await artistPlay.click();
    await waitArtistQueue(metallica);
    const previousQueue = await queueIds();
    assert.ok(longer.length > 200);
    sameIds('Metallica header', previousQueue, longer.filter((t) => t.available).map((t) => t.id));
    const previousTrack = await page.evaluate(() => String(window.__wave.current()?.id));

    await openArtist(joshua);
    assert.equal(await artistRows.count(), 5);
    await page.getByRole('button', { name: 'Показать все', exact: true }).click();
    await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n, catalog.length, { timeout: 10000 });
    sameIds('Joshua expanded rows', await rowIds(), catalog.map((t) => t.id));
    sameIds('queue after expansion', await queueIds(), previousQueue);
    assert.equal(await page.evaluate(() => String(window.__wave.current()?.id)), previousTrack);
    assert.equal(await page.evaluate(() => window.__wave.audio.paused), false);
    await page.getByRole('button', { name: 'Свернуть', exact: true }).click();
    assert.equal(await artistRows.count(), 5);

    await openArtist(metallica);
    await openArtist(joshua);
    const selected = (await rowIds())[0];
    assert.notEqual(selected, playable[0]);
    await artistRows.first().locator('.tr-play').click();
    await waitArtistQueue(joshua);
    assert.equal(await page.evaluate(() => String(window.__wave.current()?.id)), selected);
    sameIds('Joshua selected row queue', await queueIds(), playable);
    assert.equal((await artistPlay.innerText()).trim(), 'Пауза');

    await openArtist(metallica);
    await artistPlay.click();
    await waitArtistQueue(metallica);
    await openArtist(joshua);
    await artistPlay.click();
    await waitArtistQueue(joshua);
    assert.equal(await page.evaluate(() => String(window.__wave.current()?.id)), playable[0]);
    sameIds('Joshua header queue', await queueIds(), playable);
    await page.getByRole('button', { name: 'Вперемешку', exact: true }).click();
    await page.waitForFunction((previous) => window.__wave.usePlayer.getState().queue.map((t) => String(t.id)).join() !== previous, playable.join());
    sameIds('Joshua shuffled queue', (await queueIds()).sort(), [...playable].sort());
    assert.equal((await artistPlay.innerText()).trim(), 'Пауза');
  } finally {
    await page.evaluate(() => window.restoreArtistPreview());
  }
});

await step('a long ordinary playlist keeps every track in Yandex order even when played before loading finishes', async () => {
  const list = await page.evaluate(async () => {
    const { api } = window.__wave;
    const target = (await api.playlists()).filter((p) => p.kind !== 3).sort((a, b) => b.trackCount - a.trackCount)[0];
    const rich = await api.playlist(target.uid, target.kind);
    return {
      uid: target.uid, kind: target.kind, total: rich.trackCount,
      rows: rich.tracks.filter((x) => x.track).map((x) => String(x.id)),
      playable: rich.tracks.filter((x) => x.track && x.track.available !== false).map((x) => String(x.id)),
      secondPartId: String(rich.tracks[100]?.id),
    };
  });
  assert.equal(list.rows.length, list.total);
  assert.ok(list.total > 100, 'the ordinary playlist needs a second batch');
  // Hold its second batch until Play is pressed, regardless of the connection's speed.
  await page.evaluate(({ uid, kind, secondPartId }) => {
    const { api } = window.__wave;
    const playlist = api.playlist.bind(api);
    const tracks = api.tracks.bind(api);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    api.playlist = (owner, type, rich) => playlist(owner, type, owner === uid && type === kind ? false : rich);
    api.tracks = async (keys) => {
      if (keys[0]?.split(':')[0] === secondPartId) await held;
      return tracks(keys);
    };
    window.releasePlaylistBatch = release;
    window.restorePlaylistApi = () => {
      release();
      api.playlist = playlist;
      api.tracks = tracks;
    };
    window.__wave.navigate({ name: 'playlist', uid, kind });
  }, list);
  try {
    await page.waitForFunction(() => document.querySelectorAll('.track-row').length === 100, null, { timeout: 15000 });
    assert.equal(await page.getByTestId('list-loading').count(), 1);
    await page.getByTestId('list-play').click();
    const early = await queueIds();
    assert.ok(early.length > 0 && early.length < list.playable.length);
    assert.deepEqual(early, list.playable.slice(0, early.length));
    await page.evaluate(() => window.releasePlaylistBatch());
    await page.getByTestId('list-loading').waitFor({ state: 'detached', timeout: 30000 });
    await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n, list.total);
    assert.deepEqual(await rowIds(), list.rows);
    assert.deepEqual(await queueIds(), list.playable);
    console.log('       Ordinary playlist:', list.total, 'rows,', list.playable.length, 'playable,', early.length, 'before the rest came in');
  } finally {
    await page.evaluate(() => {
      window.restorePlaylistApi();
      window.__wave.audio.pause();
    });
  }
});
