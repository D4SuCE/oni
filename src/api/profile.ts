// The original account keeps its existing keys and files. Extra accounts get their own
// namespace. The active prefix is immutable for a page's lifetime: async work from the
// previous login cannot start writing to the next user's storage while the page reloads.
import type { Transport } from './transport.ts';

const OWNER = 'ui.profile.original';
const ACTIVE = 'ui.profile.active';
const UID = /^\d+$/;
const SCOPE = /^__oni_\d+__/;
function read(key: string) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

export function namespace(owner: string, active: string) {
  return UID.test(active) && active !== owner ? `__oni_${active}__` : '';
}
export const filePrefix = namespace(read(OWNER), read(ACTIVE));
export const belongsToProfile = (name: string, prefix = filePrefix) =>
  prefix ? name.startsWith(prefix) : !SCOPE.test(name);

// No rewriting or moving existing files. The cache from before the update is evidence
// of the original account even if the currently presented token belongs to another one.
export function selectProfile(uid: number | string, cachedUid?: number | string, protectLegacy = false) {
  const next = String(uid);
  if (!UID.test(next)) throw new Error('Invalid account id');
  let original = read(OWNER);
  if (original !== 'unclaimed' && !UID.test(original)) {
    // Older versions removed the account id on logout while retaining audio and history.
    // No new sign-in can establish who owned those files. Keep them intact, out of view.
    original = UID.test(String(cachedUid)) ? String(cachedUid) : protectLegacy ? 'unclaimed' : next;
    localStorage.setItem(OWNER, original);
  }
  if (read(ACTIVE) !== next) localStorage.setItem(ACTIVE, next);
  return filePrefix === namespace(original, next);
}

type Files = NonNullable<Transport['files']>;
export function profileFiles(files: Files, prefix = filePrefix): Files {
  function scoped(name: string) {
    if (!prefix && SCOPE.test(name)) throw new Error('Invalid offline file name');
    return prefix + name;
  }
  return {
    write: (name, data) => files.write(scoped(name), data),
    read: (name) => files.read(scoped(name)),
    remove: (name) => files.remove(scoped(name)),
    async list() {
      return (await files.list()).filter((f) => belongsToProfile(f.name, prefix))
        .map((f) => ({ ...f, name: f.name.slice(prefix.length) }));
    },
  };
}
