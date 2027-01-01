// e2e: start (part of tests/e2e.mjs; run the whole with npm run test:e2e).
import { page, step, shot } from './harness.mjs';

await step('app starts and logs in with token', async () => {
  await page.waitForSelector('[data-testid="nav-home"]', { timeout: 30000 });
  await page.waitForSelector('.wave-hero');
  await page.waitForTimeout(2500); // let shelves & covers load
  await shot('01-home');
});

await step("the data lives in IndexedDB; what an older Oni left in localStorage moves there, and localStorage gets its room back", async () => {
  // The iPhone's localStorage (about 5 MB) was full: a night of plays was never kept, and "Made for you"
  // was made anew on every opening (the user, 25.10.2026).
  if ((await page.evaluate(() => window.__wave.storage.kind)) !== 'indexeddb') throw new Error('not in IndexedDB');
  const left = await page.evaluate(() => Object.keys(localStorage).filter((k) => !k.startsWith('ui.')));
  if (left.length) throw new Error(`still in localStorage: ${left.join(', ')}`);
  await page.evaluate(() => localStorage.setItem('e2e.older', 'kept'));
  await page.reload();
  await page.waitForSelector('[data-testid="nav-home"]', { timeout: 30000 });
  const moved = await page.evaluate(() => ({ here: window.__wave.storage.getItem('e2e.older'), local: localStorage.getItem('e2e.older') }));
  await page.evaluate(() => window.__wave.storage.removeItem('e2e.older'));
  if (moved.here !== 'kept' || moved.local !== null) throw new Error(`moved: ${JSON.stringify(moved)}`);
  await page.waitForSelector('.wave-hero');
});

await step('the database connection dropped (iOS does that in the background): it opens again and the write is kept', async () => {
  const found = await page.evaluate(async () => {
    const { storage } = window.__wave;
    storage.dropConnection();
    storage.setItem('e2e.dropped', 'kept');
    await new Promise((r) => setTimeout(r, 1000));
    const read = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('oni', 1);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const get = req.result.transaction('kv').objectStore('kv').get('e2e.dropped');
          get.onsuccess = () => {
            req.result.close();
            resolve(get.result);
          };
        };
      });
    const value = await read();
    storage.removeItem('e2e.dropped');
    return value;
  });
  if (found !== 'kept') throw new Error(`in the database: ${found}`);
});

await step('the oni mask sits in the middle of the logo', async () => {
  // The mask's axis is the nose line where the white half meets the black one: per row of the
  // nose, the sharpest light-to-dark step near the middle; its median must be the image centre.
  const { seam, width } = await page.evaluate(async () => {
    const url = getComputedStyle(document.querySelector('.logo-mark')).backgroundImage.slice(5, -2);
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const c = document.createElement('canvas');
    c.width = c.height = w;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, w, w).data;
    const lum = (x, y) => { const i = (y * w + x) * 4; return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; };
    const step = Math.max(1, Math.round(w / 170));
    const seams = [];
    for (let y = Math.round(w * 0.51); y < w * 0.74; y++) {
      let best = 0, at = -1;
      for (let x = Math.round(w * 0.37); x < w * 0.63 - step; x++) {
        const g = lum(x, y) - lum(x + step, y);
        if (g > best) [best, at] = [g, x + step / 2];
      }
      if (best > 60) seams.push(at);
    }
    seams.sort((a, b) => a - b);
    return { seam: seams[seams.length >> 1], width: w };
  });
  if (!(Math.abs(seam - width / 2) <= width * 0.015)) throw new Error(`mask axis at ${seam} of ${width}`);
});

await step('button labels sit in the middle of the button', async () => {
  // Optical middle of a label: halfway between the x-height and cap-height middles above the
  // baseline. The baseline comes from an empty inline-block probe, the heights from the font itself.
  const off = await page.evaluate(() => {
    const ctx = document.createElement('canvas').getContext('2d');
    return [...document.querySelectorAll('.btn')].flatMap((btn) => {
      const text = [...btn.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
      const box = btn.getBoundingClientRect();
      if (!text || !box.height) return [];
      // The button is a flex box: the probe shares a wrapper with the text to sit on its line.
      const wrap = document.createElement('span');
      const probe = document.createElement('span');
      probe.style.display = 'inline-block';
      text.replaceWith(wrap);
      wrap.append(probe, text);
      const baseline = probe.getBoundingClientRect().bottom;
      wrap.replaceWith(text);
      ctx.font = getComputedStyle(btn).font;
      const cap = ctx.measureText('H').actualBoundingBoxAscent;
      const x = ctx.measureText('x').actualBoundingBoxAscent;
      const middle = baseline - (cap + x) / 4;
      return [{ label: text.textContent.trim(), off: +(middle - (box.top + box.height / 2)).toFixed(2) }];
    });
  });
  const bad = off.filter((b) => Math.abs(b.off) > 0.6);
  if (!off.length || bad.length) throw new Error(`${off.length} buttons, off-centre (px, + is low): ${JSON.stringify(bad)}`);
});

await step('Akane theme in Settings: persists after a reload, playlists pop out without moving the page, back to Oni', async () => {
  const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  const scene = page.locator('.wave-scene');
  const original = await scene.evaluate((el) => getComputedStyle(el).backgroundImage);
  const selected = (theme) => page.locator(`html[data-theme="${theme}"] [data-testid="theme-${theme}"][aria-pressed="true"]`).waitFor({ timeout: 5000 });
  await page.getByTestId('nav-settings').click();
  await selected('oni');
  if (await scheme() !== 'dark') throw new Error('Oni should still be dark by default');
  try {
    await page.getByTestId('theme-akane').click();
    await selected('akane');
    if (await scheme() !== 'light') throw new Error('Akane did not turn light immediately');
    await page.reload();
    await page.waitForSelector('.wave-hero');
    if (await page.locator('html').getAttribute('data-theme') !== 'akane' || await scheme() !== 'light') throw new Error('Akane not restored');
    await scene.evaluate(async (el, original) => {
      const background = getComputedStyle(el).backgroundImage;
      if (background === original) throw new Error('Akane still shows the original artwork');
      const image = new Image();
      image.src = background.slice(5, -2);
      await image.decode();
    }, original);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(document.querySelector('.view-enter').getAnimations().map((a) => a.finished));
    });
    await shot('01-akane-home');
    const main = page.locator('main');
    const before = await main.boundingBox();
    const shortcut = page.getByTestId('nav-playlists');
    await shortcut.click();
    await page.locator('.playlist-popup').waitFor({ timeout: 5000 });
    const after = await main.boundingBox();
    if (before.x !== after.x || before.width !== after.width) throw new Error('opening playlists moved the page');
    await page.keyboard.press('Escape');
    await page.locator('.nav-playlists').waitFor({ state: 'hidden', timeout: 5000 });
    if (await shortcut.getAttribute('aria-expanded') !== 'false') throw new Error('playlists still open');
    await page.getByTestId('nav-settings').click();
    await selected('akane');
  } finally {
    if (!await page.getByTestId('theme-oni').isVisible()) await page.getByTestId('nav-settings').click();
    await page.getByTestId('theme-oni').click();
    await selected('oni');
    await page.getByTestId('nav-home').click();
  }
  if (await scheme() !== 'dark' || await page.getByTestId('nav-playlists').isVisible()) throw new Error('Oni not restored');
});

await step('Akane theme: the enlarged play circle and track descenders fit on Home', async () => {
  const saved = await page.evaluate(() => {
    const { queue, index, source } = window.__wave.usePlayer.getState();
    return { queue, index, source };
  });
  await page.getByTestId('nav-settings').click();
  try {
    await page.getByTestId('theme-akane').click();
    await page.getByTestId('nav-home').click();
    await page.evaluate(() => {
      const track = { id: 'test-title', title: 'Signs', artists: [{ id: 1, name: 'ronnie!' }], albums: [] };
      window.__wave.usePlayer.setState({ queue: [track], index: 0, source: { kind: 'wave' } });
    });
    const title = page.getByTestId('wave-track');
    await title.waitFor();
    const play = page.getByTestId('wave-play');
    await play.hover();
    const circle = await play.evaluate(async (button) => {
      await document.fonts.ready;
      const disc = button.querySelector('svg');
      await Promise.all(disc.getAnimations().map((a) => a.finished));
      const { x, y, height } = disc.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + 0.5, y + height / 2));
    });
    // Include the area below the line and compare with the same text allowed to paint freely.
    const { x, y, width, height } = await title.boundingBox();
    const clip = { x: x - 10, y: y - 10, width: width + 20, height: height + 20 };
    const actual = await page.screenshot({ clip });
    const full = await page.screenshot({ clip, style: '.wave-track { overflow: visible !important }' });
    if (!circle || !actual.equals(full)) throw new Error(`Fully visible on Home: circle=${circle}, title=${actual.equals(full)}`);
  } finally {
    await page.evaluate((state) => window.__wave.usePlayer.setState(state), saved);
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('theme-oni').click();
    await page.getByTestId('nav-home').click();
  }
});

await step('Akane theme and Oni: Liked songs stays on one line as the sidebar opens', async () => {
  const toggle = page.getByTestId('sidebar-toggle');
  const language = (name) => page.locator('.segmented button', { hasText: name }).click();
  await page.getByTestId('nav-settings').click();
  const wraps = [];
  try {
    for (const lang of ['English', 'Русский']) {
      await language(lang);
      for (const theme of ['oni', 'akane']) {
        await page.getByTestId(`theme-${theme}`).click();
        await page.evaluate(() => document.fonts.ready);
        const lines = await toggle.evaluate(async (button) => {
          // A screenshot of the fully open sidebar misses the first few frames.
          const label = document.querySelector('[data-testid="nav-liked"] .nav-label');
          const range = document.createRange();
          range.selectNodeContents(label);
          button.click();
          let max = 0;
          const start = performance.now();
          do {
            await new Promise(requestAnimationFrame);
            max = Math.max(max, new Set([...range.getClientRects()].map((rect) => rect.top)).size);
          } while (performance.now() - start < 320);
          return max;
        });
        if (lines !== 1) wraps.push(`${theme}/${lang}: ${lines} lines`);
        await toggle.click();
        await page.waitForTimeout(300);
      }
    }
    if (wraps.length) throw new Error(wraps.join(', '));
  } finally {
    if (await page.locator('.sidebar:not(.collapsed)').count()) await toggle.click();
    await language('Русский');
    await page.getByTestId('theme-oni').click();
    await page.getByTestId('nav-home').click();
  }
});

await step('Akane theme: window transparency is independent and survives a reload', async () => {
  const slider = page.getByTestId('see-through');
  const open = () => page.getByTestId('nav-settings').click();
  const checkPaper = async (alpha) => {
    const observed = await page.evaluate(() => {
      const ctx = document.createElement('canvas').getContext('2d');
      const layers = ['html', '.app-root', 'footer.playerbar'];
      if (document.querySelector('.nowplaying')) layers.push('.nowplaying', '.np-side');
      return layers.map((selector) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = getComputedStyle(document.querySelector(selector)).backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        return ctx.getImageData(0, 0, 1, 1).data[3];
      });
    });
    if (observed[0] || Math.abs(observed[1] - alpha) > 1 || observed.slice(2).some(Boolean)) throw new Error(`window alpha: ${observed}`);
  };
  await open();
  const original = await slider.inputValue();
  try {
    await page.getByTestId('theme-akane').click();
    if (await slider.inputValue() !== '0') throw new Error('Akane should start opaque');
    await checkPaper(255);
    await slider.press('End');
    if (await slider.inputValue() !== '80') throw new Error('missing Akane slider range');
    await checkPaper(51);
    // The full player shares the window background. Settings must not show through it.
    const visible = () => slider.evaluate((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    await page.locator('.pb-right button:has(.lucide-maximize-2)').click();
    try {
      await page.locator('.nowplaying').waitFor();
      await checkPaper(51);
      if (await visible()) throw new Error('Settings visible behind Now Playing');
    } finally {
      await page.locator('.np-close').click();
    }
    if (!await visible()) throw new Error('Settings not restored after closing Now Playing');
    await page.getByTestId('theme-oni').click();
    if (await slider.inputValue() !== original) throw new Error('Oni transparency changed');
    await page.reload();
    await open();
    await page.getByTestId('theme-akane').click();
    if (await slider.inputValue() !== '80') throw new Error('Akane transparency lost');
    await checkPaper(51);
  } finally {
    await page.getByTestId('theme-akane').click();
    await slider.press('Home');
    await page.getByTestId('theme-oni').click();
    await page.getByTestId('nav-home').click();
  }
});
