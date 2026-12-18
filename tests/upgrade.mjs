// A 3.8.2-style profile, no account and no network. Run after npm run build:e2e.
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { steps } from './step.mjs';

const root = path.resolve(import.meta.dirname, '..');
const { step, summary } = steps({ suite: 'upgrade' });

await step('offline upgrade: a legacy key opens the file and a fast scroll keeps the last row usable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-upgrade-'));
  const env = { ...process.env, WAVE_E2E: '1', WAVE_E2E_OFFLINE: '1', WAVE_USER_DATA: dir };
  for (const name of ['YANDEX_MUSIC_TOKEN', 'YANDEX_DISK_TOKEN', 'ONI_TEST_DISK_TOKEN']) delete env[name];
  const app = await electron.launch({ args: [root], cwd: root, env });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.login-card');
    assert.equal(await page.evaluate(() => window.wave.hasDiskToken()), false);
    // Older versions stored the raw key and index in an unversioned file, with
    // the nonce, ciphertext and tag in a separate file for each song.
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const audio = Buffer.from('synthetic audio in a 3.8.2 library');
    const file = Buffer.concat([iv, cipher.update(audio), cipher.final(), cipher.getAuthTag()]);
    const track = { id: '1', title: 'Track 1', artists: [], albums: [], durationMs: 2000 };
    const index = { 1: { track, size: file.length, at: Date.now(), codec: 'mp3', bitrate: 128 } };
    const folder = path.join(dir, 'offline');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, '1.oni'), file);
    fs.writeFileSync(path.join(folder, '_library.oni'), JSON.stringify({ key: key.toString('base64'), index }));
    await page.evaluate(async (first) => {
      const { storage } = window.__wave;
      const tracks = Array.from({ length: 5000 }, (_, i) => ({ ...first, title: 'Track ' + (i + 1), id: String(i + 1) }));
      storage.setItem('app.account.v1', JSON.stringify({ uid: 111111, login: 'synthetic' }));
      storage.setItem('app.library.v1', JSON.stringify({ likedKeys: tracks.map((t) => t.id), disliked: [], playlists: [], likedPlaylists: [] }));
      storage.setItem('offline.lists.v1', JSON.stringify({ liked: { tracks, title: 'Liked', at: Date.now() } }));
      storage.setItem('share.uploads', '0');
      await window.wave.setToken('fictional-offline');
    }, track);
    // A scroll can cross two thresholds before the browser delivers one batch of events.
    // Replay the exact order seen on Windows, even on a faster machine.
    await page.addInitScript(() => {
      const Observer = window.IntersectionObserver;
      window.IntersectionObserver = class extends Observer {
        constructor(callback, options) {
          super((entries, observer) => {
            const last = entries.at(-1);
            if (last.isIntersecting && last.target.lastElementChild?.dataset.trackId === '5000') {
              window.batched = true;
              callback([{ isIntersecting: false, target: last.target, time: last.time - 1 }, last], observer);
            } else callback(entries, observer);
          }, options);
        }
      };
    });
    await page.reload();
    await page.waitForSelector('[data-testid="offline-banner"]');
    await page.waitForFunction(() => window.__wave.offline.has('1'));
    assert.equal(await page.evaluate(() => window.__wave.storage.getItem('share.uploads')), '0');
    assert.equal(await page.evaluate(async () => (await window.__wave.offline.open('1')).blob.text()), audio.toString());
    await page.waitForFunction(() => document.querySelectorAll('.track-row').length === 5000);
    await page.evaluate(() => document.querySelector('.track-row[data-track-id="5000"]').scrollIntoView());
    await page.waitForFunction(() => window.batched, null, { timeout: 5000 });
    await page.waitForSelector('.track-row[data-track-id="5000"] .tr-more', { state: 'attached', timeout: 5000 });
    assert.deepEqual(fs.readFileSync(path.join(folder, '1.oni')), file);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (summary()) process.exit(1);
