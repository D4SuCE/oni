import type { Playlist, Track } from '../api/types.ts';

/** Deletes and moves address a position in a particular revision. Looking the track up by ID
 * alone can select the wrong occurrence when a song appears more than once. */
export function canEditPlaylist(shown: Playlist, rows: Track[], fresh: Playlist, ...positions: number[]) {
  if (String(shown.uid) !== String(fresh.uid) || String(shown.kind) !== String(fresh.kind)) return false;
  if (shown.revision == null || shown.revision !== fresh.revision) return false;
  const before = shown.tracks;
  const now = fresh.tracks;
  if (!before || !now || before.length !== now.length || before.length !== rows.length) return false;
  if (!positions.every((i) => Number.isInteger(i) && i >= 0 && i < rows.length)) return false;
  return before.every((item, i) => String(item.id) === String(now[i]?.id) && String(item.id) === String(rows[i]?.id));
}

/** The offline notice is a property of the current lookup. It must not outlive a reconnect. */
export function cachedLikes(keys: string[], saved: Track[] | undefined, offline: boolean) {
  if (offline) return { tracks: saved, notSaved: !saved };
  const byId = new Map((saved ?? []).map((t) => [String(t.id), t]));
  const rows = keys.map((k) => byId.get(k.split(':')[0])).filter((t): t is Track => Boolean(t));
  return { tracks: rows.length === keys.length ? rows : undefined, notSaved: false };
}
