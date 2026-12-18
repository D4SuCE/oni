// No gh, filesystem writes, or network: use the same release coordinator as both CLI entry points.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as release from '../scripts/release-status.mjs';

const tag = 'v3.8.2';
const repo = 'D4SuCE/oni-releases';
const ipa = 'Oni-3.8.2.ipa';
const asset = (name) => ({ name, size: 96, state: 'uploaded', label: name === ipa ? 'build-336' : '' });
const windows = ['Oni-Setup-3.8.2.exe', 'Oni-Setup-3.8.2.exe.blockmap', 'Oni-3.8.2-portable.exe', 'latest.yml'];
const url = (name) => `https://github.com/${repo}/releases/download/${tag}/${name}`;
const entry = { version: '3.8.2', buildVersion: '336', size: 96, downloadURL: url(ipa) };
const source = (head = entry) => ({ apps: [{ bundleIdentifier: 'local.wave.player', versions: [head] }] });

function setup() {
  const events = [];
  const files = windows.map(asset);
  const state = { isDraft: true, isPrerelease: false, tagName: tag, assets: files };
  const ops = {
    attach: async () => { events.push('attach'); files.push(asset(ipa)); },
    current: async () => { events.push('current'); return { tagName: 'v3.8.1', isDraft: false, isPrerelease: false }; },
    publish: async () => { events.push('publish'); state.isDraft = false; },
    latest: async () => { events.push('latest'); return state; },
    verify: async (file) => { events.push('check ' + file.name); },
    update: async (expected) => { events.push('update'); assert.deepEqual(expected, entry); },
    readPublicSource: async () => { events.push('source'); return source(); },
  };
  const run = (windowsOnly = false) => release.finalizeRelease(tag, state, ops, windowsOnly);
  return { events, files, state, ops, run };
}

test('Windows, IPA and SideStore ready only after publication and public checks', async () => {
  const { events, run } = setup();
  const status = await run();
  assert.equal(status.complete, true);
  assert.deepEqual(events, ['attach', 'current', 'publish', 'latest', ...windows.map((name) => 'check ' + name), 'check ' + ipa, 'update', 'source']);
});

test('a late draft never replaces a newer public release, even if it appeared during the iOS build', async () => {
  const { ops, events, state, run } = setup();
  let current = 'v3.8.1';
  const attach = ops.attach;
  ops.attach = async () => {
    await attach();
    current = 'v3.8.10';
  };
  ops.current = async () => ({ tagName: current, isDraft: false, isPrerelease: false });
  const result = await run();
  assert.match(result.error, /v3\.8\.10/);
  assert(state.isDraft && !result.windows && !result.complete);
  assert.deepEqual(events, ['attach']);
});

test('Windows-only publishing rejects an unknown, newer or already public version before editing the draft', async () => {
  for (const current of [tag, 'v3.10.0', 'stats', null]) {
    const { ops, events, state, run } = setup();
    ops.current = async () => {
      if (!current) throw new Error('latest release unavailable');
      return { tagName: current, isDraft: false, isPrerelease: false };
    };
    const result = await run(true);
    assert(result.error && state.isDraft && !result.windows);
    assert.deepEqual(events, []);
  }
});

test('missing or empty Windows assets prevent publication', async () => {
  for (const name of windows) {
    const { files, events, run } = setup();
    files.find((x) => x.name === name).size = 0;
    assert.equal((await run()).complete, false);
    assert.deepEqual(events, []);
  }
});

test('failure to publish a draft or a public download never advances SideStore', async () => {
  for (const failure of ['publish', 'latest', 'check']) {
    const { ops, events, run } = setup();
    if (failure === 'publish') ops.publish = async () => { throw new Error('not released'); };
    if (failure === 'latest') ops.latest = async () => ({ tagName: 'v3.8.1' });
    if (failure === 'check') ops.verify = async (file) => { if (file.name === ipa) throw new Error('404'); };
    assert.equal((await run()).complete, false);
    assert(!events.includes('update'));
  }
});

test('partial completion and an intentional Windows-only release have different outcomes', async () => {
  const first = setup();
  first.ops.attach = async () => { throw new Error('iOS failed'); };
  const partial = await first.run();
  assert(partial.windows && !partial.ipa && !partial.sideStore && !partial.complete && partial.error);
  const other = setup();
  const single = await other.run(true);
  assert(single.windows && !single.complete && !single.error);
  assert(!other.events.includes('attach') && !other.events.includes('update'));
});

test('retry a SideStore failure without uploading or publishing again', async () => {
  const { ops, events, run } = setup();
  const update = ops.update;
  ops.update = async () => { throw new Error('conflict'); };
  const partial = await run();
  assert(partial.windows && partial.ipa && !partial.sideStore);
  events.length = 0;
  ops.update = update;
  assert((await run()).complete);
  assert(!events.includes('attach') && !events.includes('publish'));
});

test('an incorrect first SideStore entry is never accepted', async () => {
  for (const change of [{ size: 0 }, { downloadURL: url('wrong') }, { version: '3.8.1' }, { buildVersion: '335' }]) {
    const { ops, run } = setup();
    ops.readPublicSource = async () => source({ ...entry, ...change });
    const status = await run();
    assert(status.windows && status.ipa && !status.sideStore && !status.complete);
  }
});

test('an inaccessible file, wrong size or wrong update feed fails the download check', async () => {
  const response = (status, size, data = '') => async () => new Response(data, { status, headers: { 'content-length': String(size) } });
  await assert.rejects(release.verifyAsset(tag, asset(ipa), response(404, 96)));
  await assert.rejects(release.verifyAsset(tag, asset(ipa), response(200, 8)));
  await assert.rejects(release.verifyAsset(tag, asset('latest.yml'), response(200, 96, 'version: 3.8.1')));
  await release.verifyAsset(tag, asset('latest.yml'), response(200, 96, 'version: 3.8.2\npath: Oni-Setup-3.8.2.exe\n'));
  await release.verifyAsset(tag, asset(ipa), async () => new Response('P', { status: 206, headers: { 'content-range': 'bytes 0-0/96' } }));
});
