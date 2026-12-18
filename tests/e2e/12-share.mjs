// e2e: shared uploads (part of tests/e2e.mjs; run the whole with npm run test:e2e).
import { app, page, shot, step, waitPlaying } from './harness.mjs';

await step("shared uploads: a playlist's own uploads go to a folder on Disk opened by a link; read by its link, a track plays from it (a folder of its own, removed again; no marks)", async () => {
  // The user, 26.10.2026: a friend sees one's own uploads. Needs the Disk (YANDEX_DISK_TOKEN) and an uploaded track.
  if (!(await page.evaluate(() => window.__wave.sync.useSync.getState().connected))) return { skip: 'no YANDEX_DISK_TOKEN' };
  const kind = await page.evaluate(async () => {
    const { api } = window.__wave;
    for (const p of await api.playlists()) {
      if (p.visibility !== 'public') continue;
      const full = await api.playlist(p.uid, p.kind);
      if (full.visibility === 'public' && (full.tracks ?? []).filter((i) => i.track?.trackSource === 'UGC').length >= 2) return p.kind;
    }
    return null;
  });
  if (kind === null) return { skip: 'no public playlist with two uploads' };
  const folder = `shared-e2e-${Date.now()}`;
  try {
    // the round, and its folder looked at meanwhile: its index is there before all the files are
    // (a friend sees them come), with how many are on their way
    const [link, early] = await page.evaluate(async ([f, k]) => {
      const { share, sync } = window.__wave;
      let over = false;
      const going = share.round({ folder: f, only: [k], maxTracks: 4, mark: false }).finally(() => (over = true));
      let seen = null;
      while (!over && !seen) {
        const index = await sync.disk.read(`${f}/index.json`).then((t) => JSON.parse(t), () => null);
        if (index?.pending) seen = index;
      }
      return [await going, seen];
    }, [folder, kind]);
    if (!early) throw new Error('no index while the files went up');
    if (!link) throw new Error(`the round failed: ${await page.evaluate(() => window.__wave.share.useShare?.getState().error)}`);
    const index = await page.evaluate((l) => window.__wave.share.read(l), link);
    const pl = index.playlists[0];
    // at the end every track is listed and none is on its way (the index went up first, then grew)
    if (index.playlists.length !== 1 || pl.tracks.length < 2 || !index.owner.name || index.pending) throw new Error(`index ${JSON.stringify(index).slice(0, 300)}`);
    await page.evaluate(([l, list]) => window.__wave.playTracks(list.map((x) => window.__wave.share.asTrack(x, l, 'e2e')), 0, 'e2e shared'), [link, pl.tracks]);
    await waitPlaying(1, 60000);
    const playing = await page.evaluate(() => window.__wave.usePlayer.getState().queue[window.__wave.usePlayer.getState().index]?.share?.file);
    if (playing !== pl.tracks[0].file) throw new Error(`playing ${playing}`);
    // a friend downloads one: kept on the device, its file from the owner's Disk (removed again)
    const one = await page.evaluate(([l, x]) => window.__wave.share.asTrack(x, l, 'e2e'), [link, pl.tracks[1]]);
    try {
      await page.evaluate((t) => window.__wave.share.downloadShared(t), one);
      const kept = await page.evaluate((id) => window.__wave.offline.entry(id)?.size ?? 0, one.id);
      if (kept < 50000) throw new Error(`downloaded ${kept} bytes`);
      // kept as a friend's upload (the user's picture, 27.10.2026: one kept without it got Yandex's
      // "Add to playlist", which said "Parameters requirements are not met")
      const keptShare = await page.evaluate((id) => window.__wave.offline.entry(id)?.track.share?.file, one.id);
      if (keptShare !== one.share.file) throw new Error(`kept without its share: ${keptShare}`);
      // its menu: removed from the device as any download is; no like (Yandex refuses it — the
      // user's pictures, 27.10.2026)
      const items = await page.evaluate((id) => window.__wave.trackMenu(window.__wave.offline.entry(id).track).map((i) => i.label), one.id);
      if (!items.includes('Удалить с устройства') || items.includes('Скачать')) throw new Error(`a downloaded one's menu: ${items.join(', ')}`);
      await page.evaluate((t) => window.__wave.toggleLike(t), one);
      await page.waitForTimeout(500);
      const toast = await page.locator('[data-testid="toast"]').innerText().catch(() => '');
      if (await page.evaluate((id) => window.__wave.useApp.getState().liked.has(id), one.id) || /Parameters|не удалось|failed/i.test(toast)) throw new Error(`liked: ${toast}`);
    } finally {
      await page.evaluate((id) => window.__wave.offline.remove(id), one.id);
    }
    // "+ Mine": the file up as one's own upload, named as the owner named it — not "Artist - Title.mp3"
    // (the user's picture, 27.10.2026); into a playlist of its own, removed again
    const mine = await page.evaluate(async ([l, x]) => {
      const { api, share } = window.__wave;
      const t = share.asTrack(x, l, 'e2e');
      const made = await api.createPlaylist('oni-e2e-mine');
      try {
        await share.addToMine(t, made);
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          const got = (await api.playlist(made.uid, made.kind)).tracks?.[0]?.track;
          if (got) return { want: [t.title, t.artists.map((a) => a.name).join(', ')], got: [got.title, (got.artists ?? []).map((a) => a.name).join(', ')] };
        }
        return { want: [t.title], got: null };
      } finally {
        await api.deletePlaylist(made.kind);
      }
    }, [link, pl.tracks[2] ?? pl.tracks[1]]);
    if (!mine.got || mine.got[0] !== mine.want[0] || mine.got[1] !== mine.want[1]) throw new Error(`"+ Mine" made ${JSON.stringify(mine)}`);
    console.log(`       "${pl.title}": the index there with ${early.pending} on their way; ${pl.tracks.map((t) => t.title).join(', ')} — played from the Disk, one downloaded, one added to mine as "${mine.got.join(' — ')}"`);
    // a friend's playlist itself: as Yandex gives it to them (no uploads), with the mark — the page shows
    // the uploads in their places, counts them, plays one, and "Download" keeps one from the Disk
    // (the user, 2.11.2026: "the same order, with the uploaded tracks")
    const friendList = await page.evaluate(async ([l, k]) => {
      const { api, share } = window.__wave;
      const chart = (await api.chart()).filter((t) => t.available !== false).slice(0, 3);
      const fake = { uid: 999000999, kind: k, title: 'oni-e2e-friend', trackCount: chart.length, owner: { uid: 999000999, login: 'friend', name: 'Друг' }, description: share.withMark('', l), tracks: chart.map((track) => ({ id: track.id, track })) };
      api.playlist = async (uid, kind, rich) => (String(uid) === '999000999' ? fake : Object.getPrototypeOf(api).playlist.call(api, uid, kind, rich));
      window.__wave.navigate({ name: 'playlist', uid: 999000999, kind: k });
      return chart.map((t) => String(t.id));
    }, [link, kind]);
    try {
      const want = [...pl.tracks.map((x) => `share-${x.id}`), ...friendList];
      // the test's uploads lie first in their playlist, or at least above what the test put there
      await page.waitForFunction((n) => document.querySelectorAll('.track-row').length === n, want.length, { timeout: 30000 });
      const rows = await page.evaluate(() => [...document.querySelectorAll('.track-row')].map((r) => r.dataset.trackId));
      const sameSet = rows.length === want.length && want.every((id) => rows.includes(id));
      const uploadsInOrder = rows.filter((id) => id.startsWith('share-')).join() === pl.tracks.map((x) => `share-${x.id}`).join();
      const catalogInOrder = rows.filter((id) => !id.startsWith('share-')).join() === friendList.join();
      if (!sameSet || !uploadsInOrder || !catalogInOrder) throw new Error(`rows ${rows.join()} want ${want.join()}`);
      const meta = await page.locator('.page-meta').first().innerText();
      if (!meta.includes(String(want.length))) throw new Error(`the count says "${meta}", ${want.length} tracks`);
      if ((await page.locator('.track-row [data-testid="upload-badge"]').count()) !== pl.tracks.length) throw new Error('the uploads are not marked');
      // with their covers, as the owner has them
      const covered = pl.tracks.filter((x) => x.cover).length;
      const shown = await page.evaluate(() => [...document.querySelectorAll('.track-row')].filter((r) => r.dataset.trackId.startsWith('share-') && r.querySelector('.cover img')).length);
      if (shown !== covered) throw new Error(`${covered} uploads have a cover, ${shown} show one`);
      await shot('12-friend-playlist');
      await page.locator(`.track-row[data-track-id="${pl.tracks[1] ? `share-${pl.tracks[1].id}` : ''}"]`).dblclick();
      await page.waitForFunction((f) => window.__wave.usePlayer.getState().queue[window.__wave.usePlayer.getState().index]?.share?.file === f, pl.tracks[1].file, { timeout: 10000 });
      await waitPlaying(0.5, 60000);
      await page.evaluate(() => window.__wave.audio.pause());
      // through the list's way of downloading, which knows Yandex's streams and now the Disk's
      const kept = await page.evaluate(async (id) => {
        const { offline, usePlayer } = window.__wave;
        const t = usePlayer.getState().queue.find((x) => x.id === id);
        await offline.download(t);
        return { size: offline.entry(id)?.size ?? 0, share: offline.entry(id)?.track.share?.file };
      }, `share-${pl.tracks[1].id}`);
      await page.evaluate((id) => window.__wave.offline.remove(id), `share-${pl.tracks[1].id}`);
      if (kept.size < 50000 || !kept.share) throw new Error(`downloaded ${JSON.stringify(kept)}`);
      console.log(`       a friend's playlist: ${rows.length} rows, ${pl.tracks.length} uploads in their places, one played and downloaded from the Disk`);
    } finally {
      await page.evaluate(() => delete window.__wave.api.playlist);
    }
    // the friend's page: his uploaded playlists by the link, a row per track, Play plays them
    await page.evaluate(() => window.__wave.audio.pause());
    await page.evaluate((l) => window.__wave.navigate({ name: 'shared', link: l, owner: 'e2e' }), link);
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="shared-row"]').length === n, pl.tracks.length, { timeout: 20000 });
    // each row on one line: "+ Mine" beside the track, not under it (the user's picture, 27.10.2026)
    const off = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="shared-row"]')].flatMap((r) => {
        const row = r.getBoundingClientRect();
        return [...r.children].map((c) => c.getBoundingClientRect()).filter((b) => b.top < row.top - 1 || b.bottom > row.bottom + 1 || row.height > 70).map(() => Math.round(row.height));
      }),
    );
    if (off.length) throw new Error(`a row's buttons not on its line (row heights ${off.join(', ')})`);
    await page.click('[data-testid="shared-play"]');
    await waitPlaying(1, 60000);
    await shot('12-shared');
    // while it plays: Play is Pause and the row shows it playing, as a playlist's page does; pressed
    // again it pauses and goes on — not the first track over (the user, 27.10.2026)
    await page.waitForSelector('[data-testid="shared-play"][data-playing]', { timeout: 5000 });
    if (!(await page.locator('[data-testid="shared-row"]').first().locator('.eq').count())) throw new Error('no playing bars on the row');
    await page.click('[data-testid="shared-play"]');
    await page.waitForFunction(() => window.__wave.audio.paused, null, { timeout: 5000 });
    const at = await page.evaluate(() => window.__wave.audio.currentTime);
    await page.click('[data-testid="shared-play"]');
    await waitPlaying(at + 0.3, 20000);
    if ((await page.evaluate(() => window.__wave.usePlayer.getState().index)) !== 0) throw new Error('Play started another track');
    // a track plays from its row itself, as in any list: a double click here, a tap on the iPhone (a
    // row that took no tap brought iOS's loupe up on a double tap — the user, 28.10.2026)
    await page.locator('[data-testid="shared-row"]').nth(1).locator('.import-title').dblclick();
    await page.waitForFunction(() => window.__wave.usePlayer.getState().index === 1, null, { timeout: 10000 });
    await page.evaluate(() => window.__wave.audio.pause());
    // "Download" stopped by a press while it runs: what came is kept, the rest is not fetched (removed again)
    const ids = pl.tracks.map((x) => `share-${x.id}`);
    try {
      await page.click('[data-testid="shared-download-all"]');
      await page.waitForSelector('[data-testid="shared-download-all"][data-busy]', { timeout: 5000 });
      await page.click('[data-testid="shared-download-all"]');
      await page.waitForSelector('[data-testid="shared-download-all"]:not([data-busy])', { timeout: 60000 });
      const kept = await page.evaluate((list) => list.filter((id) => window.__wave.offline.has(id)).length, ids);
      if (kept >= ids.length) throw new Error(`all ${kept} downloaded after Cancel`);
    } finally {
      await page.evaluate((list) => Promise.all(list.map((id) => window.__wave.offline.remove(id))), ids);
    }
    // "Add all to mine" stopped the same way, into a playlist of its own (removed again)
    const target = await page.evaluate(async () => {
      const { api, useApp } = window.__wave;
      const p = await api.createPlaylist('oni-e2e-mine-all');
      useApp.setState({ playlists: [...useApp.getState().playlists, p] });
      return p;
    });
    try {
      await page.click('[data-testid="shared-add-all"]');
      await page.locator('.menu-item', { hasText: 'oni-e2e-mine-all' }).click();
      await page.waitForSelector('[data-testid="shared-add-all"][data-busy]', { timeout: 5000 });
      await page.click('[data-testid="shared-add-all"]');
      await page.waitForSelector('[data-testid="shared-add-all"]:not([data-busy])', { timeout: 120000 });
      const added = await page.locator('[data-testid="shared-row"] .import-taken').count();
      if (added >= pl.tracks.length) throw new Error(`all ${added} added after Stop`);
    } finally {
      await page.evaluate(async (k) => {
        const { api, useApp } = window.__wave;
        await api.deletePlaylist(k);
        useApp.setState({ playlists: useApp.getState().playlists.filter((p) => String(p.kind) !== String(k)) });
      }, target.kind);
    }
  } finally {
    await page.evaluate(() => window.__wave.audio.pause());
    await page.evaluate(() => window.__wave.navigate({ name: 'home' }));
    await page.evaluate((f) => window.__wave.sync.disk.remove(f), folder);
  }
});

await step("shared uploads: Liked goes too, each upload with the place it has in Liked (a folder of its own, removed again; no marks)", async () => {
  // The user, 2.11.2026: a friend's main playlist is one's Liked.
  if (!(await page.evaluate(() => window.__wave.sync.useSync.getState().connected))) return { skip: 'no YANDEX_DISK_TOKEN' };
  const folder = `shared-e2e-liked-${Date.now()}`;
  try {
    const seen = await page.evaluate(async (f) => {
      const { api, share } = window.__wave;
      // one of them taken for private: it stays out, its uploads too
      const real = await api.playlists();
      const hidden = String(real[0]?.kind);
      const closed = new Set();
      const open = new Set();
      for (const pl of real) {
        const full = await api.playlist(pl.uid, pl.kind, false);
        const permitted = String(pl.kind) !== hidden && pl.visibility === 'public' && (!full.visibility || full.visibility === 'public');
        for (const row of full.tracks ?? []) (permitted ? open : closed).add(String(row.track?.id ?? row.id));
      }
      const blocked = (id) => closed.has(id) && !open.has(id);
      api.playlists = async () => real.map((p) => (String(p.kind) === hidden ? { ...p, visibility: 'private' } : p));
      const link = await share.round({ folder: f, maxTracks: 2, mark: false }).finally(() => delete api.playlists);
      if (!link) return { error: share.useShare.getState().error };
      const index = await share.read(link);
      const liked = index.playlists.find((p) => String(p.kind) === '3');
      const files = await window.__wave.sync.disk.folder(f);
      if (files.some((x) => blocked(x.name.replace(/\.mp3$/, '')))) throw new Error('private audio was published');
      const ids = (await api.likedTrackKeys()).map((k) => k.split(':')[0]).filter((id) => !blocked(id));
      return { liked, hidden: index.playlists.some((p) => String(p.kind) === hidden), ids };
    }, folder);
    if (seen.error) throw new Error(`the round failed: ${seen.error}`);
    if (seen.hidden) throw new Error('a private playlist is in the index');
    if (!seen.ids.some((id) => !/^\d+$/.test(id))) {
      if (seen.liked) throw new Error('private uploads appeared in Liked');
      return { skip: 'no shareable uploads in Liked' };
    }
    if (!seen.liked?.tracks.length) throw new Error('Liked is not in the index');
    for (const x of seen.liked.tracks) {
      const above = seen.ids.slice(0, seen.ids.indexOf(x.id)).filter((id) => /^\d+$/.test(id)).pop() ?? null;
      if (x.after !== above) throw new Error(`"${x.title}" placed after ${x.after}, in Liked after ${above}`);
    }
    console.log(`       ${seen.liked.title}: ${seen.liked.tracks.length} uploads, each with its place`);
  } finally {
    await page.evaluate((f) => window.__wave.sync.disk.remove(f), folder);
  }
});

await step("a link to one's own upload: made from the track's menu, it opens in Oni and plays, a friend's track with \"+ Mine\"; a dead link says so (a folder of its own, removed again)", async () => {
  // The user, 2.11.2026: "send him a link to the song, and it opens in Oni".
  if (!(await page.evaluate(() => window.__wave.sync.useSync.getState().connected))) return { skip: 'no YANDEX_DISK_TOKEN' };
  const t = await page.evaluate(async () => {
    const { api } = window.__wave;
    for (const p of await api.playlists()) {
      if (p.visibility !== 'public') continue;
      const full = await api.playlist(p.uid, p.kind);
      if (full.visibility !== 'public') continue;
      const got = (full.tracks ?? []).map((i) => i.track).find((x) => x?.trackSource === 'UGC');
      if (got) return got;
    }
    return null;
  });
  if (!t) return { skip: 'no public uploads' };
  const root = `links-e2e-${Date.now()}`;
  const clip = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    const labels = await page.evaluate((x) => window.__wave.trackMenu(x).map((i) => i.label), t);
    if (!labels.includes('Поделиться')) throw new Error(`an upload's menu: ${labels.join(', ')}`);
    await app.evaluate(({ clipboard }) => clipboard.writeText(''));
    await page.evaluate(async ([x, r]) => {
      const before = window.__wave.share.useShare.getState().on;
      window.__wave.share.useShare.setState({ on: true });
      await window.__wave.share.shareUpload(x, r).finally(() => window.__wave.share.useShare.setState({ on: before }));
    }, [t, root]);
    const url = await app.evaluate(({ clipboard }) => clipboard.readText());
    const key = /^https:\/\/oni-music\.github\.io\/#upload\/([\w-]+)$/.exec(url)?.[1];
    if (!key) throw new Error(`copied "${url}"; ${await page.locator('[data-testid="toast"]').innerText().catch(() => '')}`);
    // the folder holds this one track, and nothing else is open by it
    const files = await page.evaluate(async ([r, id]) => (await window.__wave.sync.disk.folder(`${r}/${id}`)).map((f) => f.name).sort(), [root, t.id]);
    if (files.join() !== 'info.json,track.mp3') throw new Error(`the folder has ${files.join()}`);
    // as a friend's Oni takes it: from the browser (a second start), a slash at the end, as Windows does
    await page.evaluate(() => window.__wave.audio.pause());
    await app.evaluate(({ app }, link) => app.emit('second-instance', {}, ['Oni.exe', link], ''), `oni://upload/${key}/`);
    await page.waitForFunction((id) => {
      const s = window.__wave.usePlayer.getState();
      return s.queue[s.index]?.id === id && s.queue[s.index].share?.file === 'track.mp3';
    }, `share-${t.id}`, { timeout: 30000 });
    await waitPlaying(0.5, 60000);
    const playing = await page.evaluate(() => {
      const s = window.__wave.usePlayer.getState();
      const x = s.queue[s.index];
      return { title: x.title, cover: x.coverUri, menu: window.__wave.trackMenu(x).map((i) => i.label) };
    });
    if (playing.title !== t.title || (t.coverUri && playing.cover !== t.coverUri)) throw new Error(`plays ${JSON.stringify(playing)}`);
    if (!playing.menu.includes('Добавить себе')) throw new Error(`its menu: ${playing.menu.join(', ')}`);
    await page.evaluate(() => window.__wave.audio.pause());
    // asked again: the same link, nothing sent anew
    const firstUntil = await page.evaluate(([r, id]) => JSON.parse(window.__wave.storage.getItem('share.trackLinks') || '{}')[`${r}/${id}`]?.until, [root, t.id]);
    await app.evaluate(({ clipboard }) => clipboard.writeText(''));
    await page.evaluate(async ([x, r]) => {
      const before = window.__wave.share.useShare.getState().on;
      window.__wave.share.useShare.setState({ on: true });
      await window.__wave.share.shareUpload(x, r).finally(() => window.__wave.share.useShare.setState({ on: before }));
    }, [t, root]);
    if ((await app.evaluate(({ clipboard }) => clipboard.readText())) !== url) throw new Error('another link the second time');
    // sent again, it lasts from now, written while the link is already on its way: over before going on
    await page.waitForFunction(([r, id, before]) => JSON.parse(window.__wave.storage.getItem('share.trackLinks') || '{}')[`${r}/${id}`]?.until > before, [root, t.id, firstUntil], { timeout: 30000 });
    // past its time: refused at once, whatever the Disk still holds; the owner's next look removes its
    // copy, and only its; a link still in its time stays
    const expired = await page.evaluate(async ([r, id, k]) => {
      const { sync, share } = window.__wave;
      const at = `${r}/${id}/info.json`;
      const info = JSON.parse(await sync.disk.read(at));
      if (!(info.until > Date.now() + 6 * 24 * 3600 * 1000)) return { error: `until ${info.until}` };
      await sync.disk.mkdir(`${r}/fresh`);
      await sync.disk.write(`${r}/fresh/info.json`, JSON.stringify(info));
      await sync.disk.write(at, JSON.stringify({ ...info, until: Date.now() - 1000 }));
      const refused = await share.byLink(k).then(() => false, () => true);
      await share.sweepLinks(r);
      // the Disk removes a folder in its own time: a look for a while, and what the folder's info says if it stays
      let left = await sync.disk.folders(r);
      for (let i = 0; i < 20 && left.length > 1; i++) {
        await new Promise((ok) => setTimeout(ok, 1000));
        left = await sync.disk.folders(r);
      }
      const stayed = left.includes(id) ? await sync.disk.read(at).catch((e) => String(e)) : null;
      return { refused, left, stayed };
    }, [root, t.id, key]);
    if (expired.error || !expired.refused) throw new Error(`past its time: ${JSON.stringify(expired)}`);
    if (expired.left.join() !== 'fresh') throw new Error(`left after the sweep: ${expired.left.join()}; its info: ${String(expired.stayed).slice(0, 120)}`);
    // a link that leads nowhere
    await app.evaluate(({ app }) => app.emit('second-instance', {}, ['Oni.exe', 'oni://upload/no-such-link-at-all'], ''));
    await page.waitForFunction(() => /Срок этой ссылки/.test(document.querySelector('[data-testid="toast"]')?.textContent ?? ''), null, { timeout: 15000 });
    console.log(`       "${t.title}": ${url}`);
  } finally {
    await page.evaluate(() => window.__wave.audio.pause());
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), clip);
    await page.evaluate((r) => window.__wave.sync.disk.remove(r), root);
  }
});

await step("a playlist's access: the switch on its page opens and closes it, as Yandex sees it (a playlist of its own, removed again)", async () => {
  // The user, 2.11.2026: as in Yandex's own app.
  const pl = await page.evaluate(() => window.__wave.api.createPlaylist('oni-e2e-access'));
  const seen = () => page.evaluate((k) => window.__wave.api.playlist(window.__wave.useApp.getState().account.uid, k, false).then((p) => p.visibility), pl.kind);
  try {
    if ((await seen()) !== 'private') throw new Error(`a new one is ${await seen()}`);
    await page.evaluate(([u, k]) => window.__wave.navigate({ name: 'playlist', uid: u, kind: k }), [pl.uid, pl.kind]);
    await page.waitForSelector('[data-testid="playlist-private"][data-closed]', { timeout: 15000 });
    await page.click('[data-testid="playlist-private"]');
    await page.waitForSelector('[data-testid="playlist-private"]:not([data-closed])', { timeout: 15000 });
    if ((await seen()) !== 'public') throw new Error(`opened: ${await seen()}`);
    await page.click('[data-testid="playlist-private"]');
    await page.waitForSelector('[data-testid="playlist-private"][data-closed]', { timeout: 15000 });
    if ((await seen()) !== 'private') throw new Error(`closed: ${await seen()}`);
  } finally {
    await page.evaluate(() => window.__wave.navigate({ name: 'home' }));
    await page.evaluate((k) => window.__wave.api.deletePlaylist(k), pl.kind);
  }
});

await step('backup: a snapshot holds the playlists in order and Liked; a playlist comes back from it as a new one, a like that left comes back (all removed again)', async () => {
  // The user, 26.10.2026. The test run makes no daily backup of its own: the parts are tried.
  const made = [];
  let liked = null;
  try {
    const chart = await page.evaluate(() => window.__wave.api.chart().then((l) => l.filter((t) => t.available !== false).slice(10, 14)));
    const pl = await page.evaluate(async (tracks) => {
      const { api } = window.__wave;
      const p = await api.createPlaylist('oni-e2e-backup');
      return api.addToPlaylist(p, tracks.slice(0, 3), 0);
    }, chart);
    made.push(pl.kind);
    const copy = await page.evaluate(() => window.__wave.backup.snapshot());
    const kept = copy.playlists.find((p) => String(p.kind) === String(pl.kind));
    const want = chart.slice(0, 3).map((t) => String(t.id));
    if (!kept || kept.tracks.map((x) => x.id).join() !== want.join()) throw new Error(`the copy has ${JSON.stringify(kept)}`);
    if (!copy.likes.length) throw new Error('no likes in the copy');
    const back = await page.evaluate(([c, k]) => window.__wave.backup.restorePlaylist(c, k, 'oni-e2e-backup restored'), [copy, pl.kind]);
    made.push(back.kind);
    const again = await page.evaluate((k) => window.__wave.api.playlist(window.__wave.useApp.getState().account.uid, k, false), back.kind);
    if ((again.tracks ?? []).map((i) => String(i.id)).join() !== want.join()) throw new Error(`restored ${JSON.stringify((again.tracks ?? []).map((i) => i.id))}`);
    // a like that is not there now comes back from a copy that had it
    const free = await page.evaluate(async (list) => {
      const current = new Set((await window.__wave.api.likedTrackKeys()).map((k) => k.split(':')[0]));
      return list.find((t) => !current.has(String(t.id))) ?? null;
    }, chart);
    if (free) {
      const key = free.albums?.[0]?.id ? `${free.id}:${free.albums[0].id}` : String(free.id);
      const n = await page.evaluate((k) => window.__wave.backup.restoreLikes({ v: 1, at: 0, likes: [k], playlists: [] }), key);
      if (n !== 1) throw new Error(`likes restored: ${n}`);
      // A like already present at restore time belongs to the user. Only undo our own write.
      liked = key;
    }
    console.log(`       ${copy.playlists.length} playlists, ${copy.likes.length} likes in the copy; a playlist and ${free ? 'a like' : 'no like'} brought back`);
  } finally {
    const cleanup = made.map((k) => page.evaluate((kind) => window.__wave.api.deletePlaylist(kind), k));
    if (liked) cleanup.push(page.evaluate((k) => window.__wave.api.setLiked([k], false), liked));
    await Promise.all(cleanup);
  }
});

await step("backup: each device's downloads are listed; own uploads kept as files, each track once in a private folder (met again: nothing sent; an old copy's file kept by Disk); a playlist with an upload comes back (a folder of its own, removed again)", async () => {
  // The user, 26.10.2026: "keep the likes, add the downloaded list, and the uploads by playlist as the songs themselves".
  const copy = await page.evaluate(() => window.__wave.backup.snapshot());
  const mine = Object.values(copy.downloads ?? {});
  const have = await page.evaluate(() => window.__wave.offline?.entries().length ?? 0);
  if (mine.length !== 1 || mine[0].tracks.length !== have) throw new Error(`downloads in the copy: ${JSON.stringify(copy.downloads).slice(0, 200)}, ${have} here`);
  if (!(await page.evaluate(() => window.__wave.sync.useSync.getState().connected))) return { partial: 'no YANDEX_DISK_TOKEN' };
  const met = await page.evaluate(async () => {
    const { api } = window.__wave;
    for (const p of await api.playlists()) {
      const full = await api.playlist(p.uid, p.kind);
      const ugc = (full.tracks ?? []).filter((i) => i.track?.trackSource === 'UGC' && i.track.available !== false).slice(0, 2);
      if (ugc.length) return { kind: p.kind, title: p.title, tracks: ugc.map((i) => i.track) };
    }
    return null;
  });
  if (!met) return { partial: 'no uploads in the account' };
  const root = `backup-e2e-${Date.now()}`;
  let made = null;
  try {
    const first = await page.evaluate(([m, r]) => window.__wave.backup.keepUploads(m.tracks, {}, r), [met, root]);
    const files = Object.values(first).flatMap((u) => u.files);
    if (files.length !== met.tracks.length || !files.every((f, i) => f === `${root}/${met.tracks[i].id}.mp3`)) throw new Error(`kept ${JSON.stringify(first)}`);
    const sizes = await page.evaluate((fs) => Promise.all(fs.map((f) => window.__wave.sync.disk.readBytes(f).then((b) => b.byteLength))), files);
    if (sizes.some((n) => n < 50000)) throw new Error(`file sizes ${sizes}`);
    // the same tracks again (another playlist, the next day): the same files, nothing new
    const again = await page.evaluate(([m, r, before]) => window.__wave.backup.keepUploads(m.tracks, before, r), [met, root, first]);
    if (JSON.stringify(again) !== JSON.stringify(first)) throw new Error(`again ${JSON.stringify(again)}`);
    // a copy made before 27.10.2026 kept its file in a folder of its own: Disk copies it, the old path still works
    const t = met.tracks[0];
    const old = `${root}/old/${t.id}.mp3`;
    const copied = await page.evaluate(async ([tr, r, f, o]) => {
      const { disk } = window.__wave.sync;
      await disk.mkdir(`${r}/old`);
      await disk.copy(f, o);
      const out = await window.__wave.backup.keepUploads([tr], { [tr.id]: { title: tr.title, artists: [], files: [o] } }, `${r}/pool`);
      return { old: (await disk.readBytes(o)).byteLength, current: (await disk.readBytes(out[tr.id].files[0])).byteLength };
    }, [t, root, files[0], old]);
    if (copied.old !== sizes[0] || copied.current !== sizes[0]) throw new Error(`copied ${JSON.stringify(copied)}`);
    // a playlist of a copy, its uploads still Yandex's: they come back by their ids, none sent again
    const backup = { v: 1, at: 0, likes: [], playlists: [{ kind: met.kind, title: met.title, tracks: met.tracks.map((t) => ({ id: String(t.id) })) }], uploads: first };
    made = await page.evaluate((b) => window.__wave.backup.restorePlaylist(b, b.playlists[0].kind, 'oni-e2e-backup uploads'), backup);
    const ids = await page.evaluate((k) => window.__wave.api.playlist(window.__wave.useApp.getState().account.uid, k, false).then((p) => (p.tracks ?? []).map((i) => String(i.id))), made.kind);
    if (made.lost || ids.join() !== met.tracks.map((t) => String(t.id)).join()) throw new Error(`restored ${ids}, lost ${made.lost}`);
    console.log(`       ${have} downloads listed; "${met.title}": ${files.length} own mp3s kept (${sizes.map((n) => Math.round(n / 1024)).join(', ')} KB), once; an old file copied; brought back`);
  } finally {
    if (made) await page.evaluate((k) => window.__wave.api.deletePlaylist(k), made.kind);
    await page.evaluate((r) => window.__wave.sync.disk.remove(r), root);
  }
});

await step("backup: a device's downloads with a friend's upload in them download here (Yandex is not asked about it; the track kept in the copy comes back as is)", async () => {
  // The user, 28.10.2026: "Downloaded — this device", 1 track (a friend's), gave "Parameters requirements are not met".
  const track = await page.evaluate(() => window.__wave.api.chart().then((l) => l.find((t) => t.available !== false && !window.__wave.offline.has(t.id))));
  const friend = await page.evaluate(() => window.__wave.share.asTrack({ id: '00000000-e2e0-4000-8000-000000000000', file: 'x.mp3', title: 'e2e', artists: ['e2e'] }, 'https://disk.yandex.ru/d/e2e', 'e2e'));
  const got = await page.evaluate(([y, f]) => window.__wave.backup.toDownload([{ id: f.id }, { id: String(y.id) }, { id: f.id + '0', track: f }]), [track, friend]);
  const ids = got.map((t) => String(t.id)).join();
  if (ids !== `${track.id},${friend.id}` || !got[1].share) throw new Error(`to download: ${ids}`);
  const none = await page.evaluate((f) => window.__wave.backup.toDownload([{ id: f.id }]), friend);
  if (none.length) throw new Error("an old copy's friend track without the track came back");
  console.log(`       "${track.title}" from Yandex, the friend's upload as kept`);
});

await step('downloads: one Yandex took away is marked to keep, one it still gives is not (a download of its own, removed again)', async () => {
  // The user, 26.10.2026: "Pink Blush" gone from Yandex (and from Liked) the day after the like.
  const track = await page.evaluate(() => window.__wave.api.chart().then((l) => l.find((t) => t.available !== false && !window.__wave.offline.has(t.id))));
  try {
    await page.evaluate((t) => window.__wave.offline.download(t), track);
    await page.evaluate(() => window.__wave.backup.keepGoneDownloads());
    if (await page.evaluate((id) => window.__wave.offline.entry(id).gone, track.id)) throw new Error('an available download marked gone');
    // a list showing it unavailable marks it; a copy of a gone one plays (player.ts, playable)
    await page.evaluate((t) => window.__wave.offline.keepGone([{ ...t, available: false }]), track);
    if (!(await page.evaluate((id) => window.__wave.offline.entry(id).gone, track.id))) throw new Error('not marked');
    await page.evaluate((t) => window.__wave.playTracks([{ ...t, available: false }], 0, 'e2e gone'), track);
    await waitPlaying(1, 30000);
    console.log(`       "${track.title}": kept, and plays from its copy as gone`);
  } finally {
    await page.evaluate(() => window.__wave.audio.pause());
    await page.evaluate((id) => window.__wave.offline.remove(id), track.id);
  }
});
