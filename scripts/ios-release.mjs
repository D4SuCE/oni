// The iPhone side of a release: waits for the cloud build of the version tag
// (.github/workflows/ios.yml), attaches its unsigned Oni-<version>.ipa to the release in
// D4SuCE/oni-releases and adds the version to sidestore.json there, the source SideStore
// polls: it signs the IPA on the phone and keeps it up to date (docs/ios-signing.md, path A).
// Called by scripts/release.mjs. Retry a partial, already public release with:
//   node scripts/ios-release.mjs v1.4.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RELEASES, finalizeRelease, matchesSource, oniApp, verifyAsset } from './release-status.mjs';

const CODE = 'D4SuCE/oni';
const SOURCE = 'sidestore.json';
const RAW = `https://raw.githubusercontent.com/${RELEASES}/main`;
const WAIT = 40 * 60 * 1000;

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The ios workflow run for the tag, once it has finished. */
async function finishedRun(tag) {
  const end = Date.now() + WAIT;
  while (Date.now() < end) {
    const [run] = JSON.parse(gh('run', 'list', '-R', CODE, '--workflow', 'ios', '--branch', tag, '--limit', '1', '--json', 'databaseId,number,status,conclusion'));
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`the iOS build for ${tag} ended with "${run.conclusion}"`);
      return run;
    }
    console.log(run ? `iOS build for ${tag}: ${run.status}…` : `waiting for the iOS build of ${tag} to start…`);
    await sleep(30000);
  }
  throw new Error(`the iOS build for ${tag} did not finish in ${WAIT / 60000} min`);
}

/** A missing, unreadable or incompatible existing source is not an empty one. */
function readSource() {
  const file = JSON.parse(gh('api', `repos/${RELEASES}/contents/${SOURCE}`));
  if (!file.sha || !file.content) throw new Error('SideStore source could not be read');
  return { source: JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')), sha: file.sha };
}

async function attach(tag) {
  const run = await finishedRun(tag);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-ipa-'));
  try {
    gh('run', 'download', String(run.databaseId), '-R', CODE, '-n', 'ios', '-D', dir);
    const ipa = path.join(dir, `Oni-${tag.slice(1)}.ipa`);
    if (!fs.statSync(ipa).size || !Number.isInteger(run.number)) throw new Error(`invalid IPA for ${tag}`);
    gh('release', 'upload', tag, `${ipa}#build-${run.number}`, '-R', RELEASES);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function updateSource(expected, notes) {
  const { source, sha } = readSource();
  const app = oniApp(source);
  if (matchesSource(source, expected)) return;
  const { version } = expected;
  const current = app.versions[0];
  if (current && !/^\d+\.\d+\.\d+$/.test(current.version)) throw new Error('unexpected SideStore version');
  if (current && current.version.localeCompare(version, 'en', { numeric: true }) > 0) throw new Error('refusing to roll back SideStore');
  app.versions = [
    {
      ...expected,
      date: new Date().toISOString(),
      localizedDescription: notes.replace(/^#+\s*/gm, '') || `Oni ${version}`,
      minOSVersion: '15.0',
    },
    ...app.versions.filter((v) => v.version !== version),
  ];
  const body = { message: `SideStore: Oni ${version}`, content: Buffer.from(JSON.stringify(source, null, 2) + '\n').toString('base64'), sha };
  execFileSync('gh', ['api', '-X', 'PUT', `repos/${RELEASES}/contents/${SOURCE}`, '--input', '-'], { input: JSON.stringify(body), stdio: ['pipe', 'ignore', 'pipe'] });
}

/** GitHub's download URLs and the raw source can take a moment to become available. */
async function retry(check) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await check();
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(3000 * attempt);
    }
  }
}

export function viewRelease(tag) {
  return JSON.parse(gh('release', 'view', ...(tag ? [tag] : []), '-R', RELEASES, '--json', 'tagName,isDraft,isPrerelease,assets'));
}

export async function releaseIos(tag, notes = '', { windowsOnly = false, publishDraft = false } = {}) {
  const initial = viewRelease(tag);
  if (initial.isDraft && !publishDraft) throw new Error('finish publishing the draft with npm run release first');
  const status = await finalizeRelease(tag, initial, {
    attach: () => attach(tag),
    current: () => retry(() => viewRelease()),
    publish: () => gh('release', 'edit', tag, '-R', RELEASES, '--draft=false', '--latest'),
    latest: () => retry(() => {
      const latest = viewRelease();
      if (latest.tagName !== tag) throw new Error(`${tag} is not the latest public release`);
      return latest;
    }),
    verify: (file) => retry(() => verifyAsset(tag, file)),
    update: (entry) => updateSource(entry, notes),
    readPublicSource: (expected) => retry(async () => {
      const response = await fetch(`${RAW}/${SOURCE}?verify=${Date.now()}`, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`public SideStore source: HTTP ${response.status}`);
      const result = await response.json();
      if (!matchesSource(result, expected)) throw new Error('SideStore source is stale');
      return result;
    }),
  }, windowsOnly);
  const ready = (ok) => ok ? 'verified' : windowsOnly ? 'skipped' : 'unverified';
  const summary = [
    `Oni ${tag} — ${status.complete ? 'complete' : status.windows ? 'Windows only' : 'incomplete'}`,
    `- Windows — ${status.windows ? 'verified' : 'unverified'}`,
    `- IPA — ${ready(status.ipa)}`,
    `- SideStore — ${ready(status.sideStore)}`,
  ].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  if (status.error) {
    console.error(`release: ${status.error}`);
    console.error(status.windows ? `retry: node scripts/ios-release.mjs ${tag}` : 'retry: npm run release');
    process.exitCode = 1;
  }
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const tag = process.argv[2];
  if (!/^v\d+\.\d+\.\d+$/.test(tag || '')) {
    console.error('usage: node scripts/ios-release.mjs v1.2.3');
    process.exit(1);
  }
  const notesFile = path.join(import.meta.dirname, '..', 'release', tag, 'notes.md');
  const notes = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : '';
  releaseIos(tag, notes).catch((e) => {
    console.error(`ios-release: ${e.message}`);
    process.exit(1);
  });
}
