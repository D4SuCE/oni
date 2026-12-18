// The release is complete only after the actual public downloads and the SideStore source agree.
// Kept separate from gh and the build commands so the failure paths can run offline in tests.
export const RELEASES = 'D4SuCE/oni-releases';
const download = (tag, name) => `https://github.com/${RELEASES}/releases/download/${tag}/${name}`;
const ipaName = (tag) => `Oni-${tag.slice(1)}.ipa`;

const uploaded = (release, name) => release.assets.find((f) => f.name === name && f.state.toLowerCase() === 'uploaded' && f.size > 0);

export function windowsAssets(release, tag) {
  const version = tag.slice(1);
  const installer = `Oni-Setup-${version}.exe`;
  return [installer, installer + '.blockmap', `Oni-${version}-portable.exe`, 'latest.yml'].map((name) => {
    const file = uploaded(release, name);
    if (!file) throw new Error(`missing or incomplete Windows asset: ${name}`);
    return file;
  });
}

/** Anonymous downloads follow the same redirects as users. A one-byte range checks availability
 * and total size without downloading hundreds of MB on every retry. Read the update feed in full. */
export async function verifyAsset(tag, file, request = fetch) {
  const feed = file.name === 'latest.yml';
  const r = await request(download(tag, file.name), {
    signal: AbortSignal.timeout(30_000),
    headers: feed ? {} : { Range: 'bytes=0-0' },
  });
  const size = r.status === 206 ? /^bytes 0-0\/(\d+)$/.exec(r.headers.get('content-range'))?.[1] : r.headers.get('content-length');
  if ((!feed && r.status !== 206 && r.status !== 200) || (feed && r.status !== 200) || Number(size) !== file.size) {
    await r.body?.cancel();
    throw new Error(`${file.name} is unavailable or has the wrong size (HTTP ${r.status})`);
  }
  if (!feed) {
    await r.body?.cancel();
    return;
  }
  const text = await r.text();
  const version = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text)?.[1];
  const installer = /^path:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text)?.[1];
  if (version !== tag.slice(1) || installer !== `Oni-Setup-${version}.exe`) throw new Error('latest.yml points to another installer');
}

export function oniApp(source) {
  const app = source?.apps?.find((a) => a.bundleIdentifier === 'local.wave.player');
  if (!Array.isArray(app?.versions)) throw new Error('invalid SideStore source');
  return app;
}

export function matchesSource(source, expected) {
  const current = oniApp(source).versions[0];
  return Object.entries(expected).every(([k, v]) => current?.[k] === v);
}

/** Retry already published versions without clobbering good assets. Only a deliberate
 * Windows-only run can succeed without an IPA. Partial success is always explicit. */
export async function finalizeRelease(tag, initial, ops, windowsOnly = false) {
  const status = { windows: false, ipa: false, sideStore: false, complete: false, error: '' };
  try {
    if (initial.tagName !== tag || initial.isPrerelease) throw new Error('not the expected release');
    windowsAssets(initial, tag);
    let iosError;
    if (!windowsOnly && !uploaded(initial, ipaName(tag))) {
      try {
        await ops.attach();
      } catch (e) {
        iosError = e;
      }
    }
    if (initial.isDraft) {
      // The IPA can take minutes. Another version could have gone public meanwhile,
      // and --latest would replace it before the post-publication check could notice.
      const current = await ops.current();
      const versionTag = /^v\d+\.\d+\.\d+$/;
      if (!versionTag.test(tag) || !versionTag.test(current?.tagName) || current.isDraft || current.isPrerelease) {
        throw new Error('unable to compare public release versions');
      }
      if (current.tagName.localeCompare(tag, 'en', { numeric: true }) >= 0) {
        throw new Error('refusing to replace ' + current.tagName + ' with ' + tag);
      }
      await ops.publish();
    }
    const latest = await ops.latest();
    if (latest.tagName !== tag || latest.isDraft || latest.isPrerelease) throw new Error(`${tag} is not the latest public release`);
    for (const file of windowsAssets(latest, tag)) await ops.verify(file);
    status.windows = true;
    if (windowsOnly) return status;
    const ipa = uploaded(latest, ipaName(tag));
    if (!ipa) throw iosError ?? new Error('missing IPA');
    await ops.verify(ipa);
    status.ipa = true;
    // The label ties a retry to the exact uploaded IPA even after the underlying run expires.
    const buildVersion = /^build-(\d+)$/.exec(ipa.label ?? '')?.[1];
    if (!buildVersion) throw new Error('missing IPA build number');
    const expected = { version: tag.slice(1), buildVersion, size: ipa.size, downloadURL: download(tag, ipa.name) };
    await ops.update(expected);
    if (!matchesSource(await ops.readPublicSource(expected), expected)) throw new Error('public SideStore source does not match the IPA');
    status.sideStore = true;
    status.complete = true;
  } catch (e) {
    status.error = e.message || String(e);
  }
  return status;
}
