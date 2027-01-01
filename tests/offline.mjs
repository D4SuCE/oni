// Downloads and the offline mode, in the real app: a track downloaded from the track menu is
// stored encrypted and plays from the file; the network lost during My Wave plays the downloads
// until it is back; started when the account server never answers (WAVE_E2E_OFFLINE=stall),
// the app opens on Liked, kept from the last look, where the downloaded
// tracks play in its order, and so does a playlist; when the network is back, it goes online
// again. Needs YANDEX_MUSIC_TOKEN like e2e.mjs.
// Run: npm run test:e2e (runs after login.mjs)
import { _electron as electron } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { steps } from './step.mjs';
import { openSealed } from './sealed.mjs';

const root = path.resolve(import.meta.dirname, '..');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-offline-'));
const offlineDir = path.join(userData, 'offline');
/** The tracks and covers, without the copy of the list that lies beside them (`_library.oni`). */
const trackFiles = () => fs.readdirSync(offlineDir).filter((f) => f !== '_library.oni');
const shots = path.join(root, 'tests', 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(shots, `${name}.png`) });

async function launch(offline = false) {
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, WAVE_E2E: '1', WAVE_USER_DATA: userData, ...(offline ? { WAVE_E2E_OFFLINE: 'stall' } : {}) },
  });
  const page = await app.firstWindow();
  try {
    await page.waitForSelector(offline ? '[data-testid="offline-banner"]' : '.wave-hero', { timeout: offline ? 10000 : 30000 });
  } catch (e) {
    await app.close();
    throw e;
  }
  return { app, page };
}

/** A step (tests/step.mjs: a failure gets a second try). */
const { step, summary } = steps({ suite: 'offline' });

const state = (page) => page.evaluate(() => {
  const s = window.__wave.usePlayer.getState();
  return JSON.stringify({ source: s.source, index: s.index, queue: s.queue.length, busy: s.waveBusy, paused: window.__wave.audio.paused, src: window.__wave.audio.src.slice(0, 30), offline: window.__wave.useApp.getState().offline });
});
const explain = (page, what) => async (e) => {
  throw new Error(`${what}: ${await state(page)} (${e.message.split('\n')[0]})`);
};

/** Ids of the list's rows that can play with no network (downloaded), top down. */
const downloadedRows = () => page.evaluate(() => [...document.querySelectorAll('.track-row:not(.unavailable)')].map((r) => r.dataset.trackId));

async function playingFromFile(page) {
  await page.waitForFunction(() => window.__wave.audio.src.startsWith('blob:') && !window.__wave.audio.paused && window.__wave.audio.currentTime > 1, null, { timeout: 20000 });
  // The bar moves with it.
  await page.waitForFunction(() => document.querySelector('.playerbar .time')?.textContent !== '0:00', null, { timeout: 5000 });
}

let { app, page } = await launch();
let title = '';

await step('download a track: encrypted on disk, then it plays from the file', async () => {
  // This scenario needs a catalog cover. The first track in a personal mix may be an upload without one.
  await page.click('[data-testid="nav-home"]');
  const id = await page.evaluate(async () => {
    const { api, useApp } = window.__wave;
    const liked = useApp.getState().liked;
    const chart = (await api.chart()).slice(0, 20);
    const track = chart.find((t) => t.available !== false && !liked.has(String(t.id)) && (t.coverUri || t.albums?.[0]?.coverUri || t.ogImage));
    return track?.id;
  });
  if (!id) throw new Error('need a playable track with a catalog cover in the first twenty tracks of the chart');
  const row = page.locator('.track-row[data-track-id="' + id + '"]').first();
  await row.waitFor();
  // content-visibility:auto can give an offscreen chart row a box but no rendered title.
  await row.scrollIntoViewIfNeeded();
  await page.waitForFunction((id) => document.querySelector(`.track-row[data-track-id="${id}"] .tr-title`)?.innerText.trim(), id, { timeout: 10000 });
  title = await row.locator('.tr-title').innerText();
  if (!(await row.getByTestId('saved-mark').count())) {
    await row.click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Скачать' }).click();
    await row.getByTestId('saved-mark').waitFor({ timeout: 60000 });
  }

  // The track, encrypted, and its cover beside it.
  await page.waitForFunction(() => window.__wave.offline.entries()[0]?.cover, null, { timeout: 15000 });
  const files = trackFiles().sort();
  if (files.length !== 2 || !files[0].endsWith('.jpg') || !files[1].endsWith('.oni')) throw new Error(`files: ${files}`);
  const sealed = fs.readFileSync(path.join(offlineDir, files[1]));
  const key = await page.evaluate(() => window.__wave.offline.rawKey());
  openSealed(sealed, key);

  await row.locator('.tr-play').click();
  await playingFromFile(page);
  await shot(page, '20-downloaded-mark');
});

// Downloads is a Library tab, as on the iPhone (the user's wish after 1.6.0): no item in the menu.
const openDownloads = async () => {
  await page.click('[data-testid="nav-library"]');
  await page.click('[data-testid="tab-downloads"]');
  // Rows are drawn lazily (content-visibility) as the page fades in: their text is empty until
  // then, and reading it at once failed now and then.
  await page.waitForFunction(() => document.querySelector('.track-row .tr-title')?.innerText.trim(), null, { timeout: 10000 });
};

await step('the downloads page lists it (a Library tab, not a menu item)', async () => {
  if (await page.locator('[data-testid="nav-downloads"]').count()) throw new Error('Downloads still in the menu');
  await openDownloads();
  await page.waitForSelector('.track-row');
  const titles = await page.locator('.track-row .tr-title').allInnerTexts();
  if (titles.length !== 1 || titles[0] !== title) throw new Error(`downloads: ${titles}`);
  await shot(page, '21-downloads');
});

/** Two of Liked's tracks with covers and a playlist's second track, downloaded; both pages seen online. */
let likedIds = [];
let likedTotal = 0;
let playlist = null;

await step('downloaded tracks of Liked and of a playlist: both lists are kept when seen', async () => {
  likedIds = await page.evaluate(async () => {
    const keys = window.__wave.useApp.getState().likedKeys;
    const tracks = await window.__wave.api.tracks(keys.slice(0, 30));
    // The test checks that covers work offline. Some liked tracks have no cover in Yandex's catalog.
    const withCovers = tracks.filter((t) => t.available !== false && (t.coverUri || t.albums?.[0]?.coverUri || t.ogImage));
    const picked = [withCovers[1], withCovers[3]];
    if (picked.some((t) => !t)) throw new Error('need four recent liked tracks with catalog covers');
    for (const t of picked) await window.__wave.offline.download(t);
    return picked.map((t) => String(t.id));
  });
  await page.click('[data-testid="nav-liked"]');
  await page.waitForSelector('[data-testid="saved-mark"]', { timeout: 30000 });
  likedTotal = await page.evaluate(() => window.__wave.useApp.getState().likedKeys.length);
  await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n, likedTotal, { timeout: 30000 });
  playlist = await page.evaluate(async () => {
    const own = window.__wave.useApp.getState().playlists.find((p) => p.trackCount >= 3);
    const pl = await window.__wave.api.playlist(own.uid, own.kind);
    const t = pl.tracks.map((x) => x.track).filter((x) => x && x.available !== false)[1];
    await window.__wave.offline.download(t);
    window.__wave.navigate({ name: 'playlist', uid: own.uid, kind: own.kind });
    return { uid: own.uid, kind: own.kind, id: String(t.id), title: pl.title };
  });
  // Kept once the whole list is in, and a big one comes in parts: half a second was not always enough
  // (and the mark looked for could still be the Liked page's).
  await page
    .waitForFunction((key) => JSON.parse(window.__wave.storage.getItem('offline.lists.v1') || '{}')[key]?.tracks.length > 0, `playlist:${playlist.uid}:${playlist.kind}`, { timeout: 30000 })
    .catch(() => {
      throw new Error('the playlist was not kept');
    });
});

await step('the network lost during My Wave: the downloads play, and the wave comes back with the network', async () => {
  // The user's wish, as in Yandex's app.
  await page.click('[data-testid="nav-home"]');
  // A list's track is up: the banner's "My Wave" link starts the wave (its Play would resume that).
  await page.click('[data-testid="wave-back"]');
  await page.waitForFunction(() => window.__wave.usePlayer.getState().source?.kind === 'wave' && !window.__wave.audio.paused, null, { timeout: 30000 }).catch(explain(page, 'the wave did not start'));
  await page.evaluate(() => {
    window.wave.setNetworkForTest(false);
    window.dispatchEvent(new Event('offline'));
  });
  await page.waitForSelector('[data-testid="offline-banner"]', { timeout: 5000 });
  // Nothing left in the wave's queue: the downloads take over instead of a stop.
  await page.evaluate(() => window.__wave.usePlayer.setState((s) => ({ queue: s.queue.slice(0, s.index + 1) })));
  await page.click('[data-testid="next"]');
  await page.waitForFunction(() => window.__wave.usePlayer.getState().source?.list === 'downloads', null, { timeout: 15000 }).catch(explain(page, 'no downloads'));
  await playingFromFile(page);
  const queue = await page.evaluate(() => window.__wave.usePlayer.getState().queue.length);
  if (queue !== 4) throw new Error(`the downloads queue has ${queue} tracks, 4 are downloaded`);
  await page.evaluate(() => {
    window.wave.setNetworkForTest(true);
    window.dispatchEvent(new Event('online'));
  });
  await page.waitForSelector('[data-testid="offline-banner"]', { state: 'detached', timeout: 15000 });
  // The downloaded track plays to its end; then (here: next) the wave again.
  if ((await page.evaluate(() => window.__wave.usePlayer.getState().source?.kind)) !== 'list') throw new Error('the track was cut off when the network came back');
  await page.click('[data-testid="next"]');
  await page.waitForFunction(() => {
    const s = window.__wave.usePlayer.getState();
    return s.source?.kind === 'wave' && !s.source.station && !s.waveBusy && !window.__wave.audio.paused;
  }, null, { timeout: 30000 }).catch(explain(page, 'the wave did not come back'));
  await page.evaluate(() => window.__wave.audio.pause());
});

await app.close();
({ app, page } = await launch(true));

await step('no network: the app starts on Liked, kept whole; the downloaded tracks play in its order', async () => {
  await page.waitForSelector('[data-testid="list-play"]', { timeout: 10000 });
  // A long list draws its first rows with the page and the rest a moment later (TrackList).
  await page.waitForFunction((n) => document.querySelectorAll('.track-row').length >= n, likedTotal, { timeout: 3000 }).catch(() => {});
  const rows = await page.locator('.track-row').count();
  const off = await page.locator('.track-row.unavailable').count();
  // The downloaded ones in Liked, in its order: the two picked, and any other download that is a
  // liked track too (the first step's, from a mix, may be: the account's data decides).
  const playable = await downloadedRows();
  if (rows < likedTotal || off !== rows - playable.length || !likedIds.every((id) => playable.includes(id))) throw new Error(`${rows} rows (Liked has ${likedTotal}), ${off} dimmed, playable ${playable}`);
  await page.click('[data-testid="list-play"]');
  await playingFromFile(page);
  const queue = await page.evaluate(() => window.__wave.usePlayer.getState().queue.map((t) => String(t.id)));
  if (queue.join() !== playable.join()) throw new Error(`queue ${queue}, want ${playable}`);
  // Their covers show though nothing loads from the network (the user: the picture was missing).
  await page.waitForFunction((ids) => ids.every((id) => document.querySelector(`.track-row[data-track-id="${id}"] img`)?.src.startsWith('blob:')), likedIds, { timeout: 5000 }).catch(async () => {
    throw new Error(`covers: ${await page.evaluate((ids) => ids.map((id) => document.querySelector(`.track-row[data-track-id="${id}"] img`)?.src ?? 'none').join(', '), likedIds)}`);
  });
  await shot(page, '22-offline');
});

await step('no network: a playlist with a downloaded track opens and plays it', async () => {
  await page.evaluate(({ uid, kind }) => window.__wave.navigate({ name: 'playlist', uid, kind }), playlist);
  await page.waitForSelector('[data-testid="list-play"]', { timeout: 10000 });
  if (!(await page.locator('h1', { hasText: playlist.title }).count())) throw new Error('no playlist title');
  // A long playlist is drawn in portions, and a track downloaded for Liked may be far down in it: its rows are
  // counted once all are drawn.
  const drawn = () => page.locator('.track-row').count();
  for (let last = -1; last !== (await drawn()); ) {
    last = await drawn();
    await page.locator('.track-row').last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
  }
  const playable = await downloadedRows();
  await page.click('[data-testid="list-play"]');
  await playingFromFile(page);
  const queue = await page.evaluate(() => window.__wave.usePlayer.getState().queue.map((t) => String(t.id)));
  if (!playable.includes(playlist.id) || queue.join() !== playable.join()) throw new Error(`queue ${queue}, want ${playable} (with ${playlist.id})`);
});

await step('no network: Downloads lists everything downloaded', async () => {
  await openDownloads();
  await page.waitForSelector('.track-row');
  const titles = await page.locator('.track-row .tr-title').allInnerTexts();
  if (titles.length !== 4 || !titles.includes(title)) throw new Error(`downloads offline: ${titles}`);
});

await step('the network is back: the app goes online again, and what needs the network starts (it was off until a restart)', async () => {
  if (await page.evaluate(() => window.__wave.useApp.getState().onlineStarted)) throw new Error('started with no network');
  await page.evaluate(() => {
    window.wave.setNetworkForTest(true);
    window.dispatchEvent(new Event('online'));
  });
  await page.waitForSelector('[data-testid="offline-banner"]', { state: 'detached', timeout: 15000 });
  if (!(await page.evaluate(() => window.__wave.useApp.getState().onlineStarted))) throw new Error('not started');
  await page.click('[data-testid="nav-home"]');
  await page.waitForSelector('.wave-hero', { timeout: 15000 });
});

await step('room for downloads: a limit shows how full; forgetting asks first, then removes the long unplayed', async () => {
  await page.click('[data-testid="nav-settings"]');
  const pick = (row, label) => page.locator(`[data-testid="${row}"] .segmented button`, { hasText: label }).click();
  await pick('space-limit', '2 ГБ');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 3000 });
  const used = await page.locator('[data-testid="downloads-used"]').innerText();
  if (!/из 2 ГБ/.test(used)) throw new Error(`used: ${used}`);
  await pick('space-limit', 'Нет');
  // Two of the four downloaded 40 days ago and not played since (this run's are its session, and
  // were played above: both would keep them).
  const before = await page.evaluate(() => {
    const all = window.__wave.offline.entries();
    const s = window.__wave.usePlayer.getState();
    const playing = String(s.queue[s.index]?.id);
    for (const e of all.filter((x) => String(x.track.id) !== playing).slice(0, 2)) {
      e.at = Date.now() - 40 * 24 * 3600 * 1000;
      delete e.played;
    }
    return all.length;
  });
  await pick('space-forget', '1 мес.');
  await page.waitForSelector('.dialog', { timeout: 3000 });
  const asked = await page.locator('.dialog').innerText();
  await page.locator('.dialog button:not(.danger)').first().click();
  const kept = await page.evaluate(() => ({ n: window.__wave.offline.entries().length, days: window.__wave.offline.space().forgetDays }));
  if (!/2 трека/.test(asked) || kept.n !== before || kept.days !== 0) throw new Error(`cancel: ${asked} / ${JSON.stringify(kept)}`);
  await pick('space-forget', '1 мес.');
  await page.locator('.dialog button.danger').click();
  await page.waitForFunction((n) => window.__wave.offline.entries().length === n - 2, before, { timeout: 5000 });
  const files = trackFiles().filter((f) => f.endsWith('.oni')).length;
  if (files !== before - 2) throw new Error(`files ${files}, want ${before - 2}`);
  await pick('space-forget', 'Нет');
});

await step('remove all from Settings frees the space', async () => {
  await page.click('[data-testid="downloads-remove-all"]');
  await page.locator('.dialog button.danger').click();
  await page.waitForSelector('[data-testid="downloads-remove-all"]', { state: 'detached', timeout: 5000 });
  if (trackFiles().length) throw new Error('files left');
});

await app.close().catch(() => {});
fs.rmSync(userData, { recursive: true, force: true });
if (summary()) process.exit(1);
