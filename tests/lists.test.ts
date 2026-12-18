// Pure list logic: no network or user library needed.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Playlist, Track } from '../src/api/types.ts';
import { canEditPlaylist, cachedLikes } from '../src/ui/listState.ts';

const tracks = (ids: string[]): Track[] => ids.map((id) => ({ id, title: id, albums: [], artists: [] }));
const playlist = (ids: string[], revision = 1): Playlist => ({
  uid: 12, kind: 7, title: 'test', revision, owner: { uid: 12, login: 'test', name: 'test' },
  trackCount: ids.length, tracks: ids.map((id) => ({ id })),
});

test('playlist edits check the displayed revision, identity and occurrence before using an index', () => {
  const ids = ['A', 'B', 'C', 'B'];
  const original = playlist(ids);
  assert.ok(canEditPlaylist(original, tracks(ids), playlist(ids), 1));
  assert.ok(canEditPlaylist(original, tracks(ids), playlist(ids), 3, 0));
  for (const newer of [['X', ...ids], ['B', 'C', 'B'], ['A', 'C', 'B', 'B'], ['B', 'B', 'A', 'C'], ids]) {
    assert.equal(canEditPlaylist(original, tracks(ids), playlist(newer, 2), 1), false);
  }
  assert.equal(canEditPlaylist(original, tracks(ids), playlist(['C', 'B', 'A', 'B']), 1), false);
  assert.equal(canEditPlaylist(original, tracks(['A', 'C', 'B']), original, 1), false);
  assert.equal(canEditPlaylist(original, tracks(ids), { ...original, uid: 19 }, 1), false);
  assert.equal(canEditPlaylist(original, tracks(ids), original, 0, 4), false);
});

test('liked tracks are ordered by the latest keys, offline errors do not survive a reconnect', () => {
  const keys = ['1:123', '3'];
  const saved = tracks(['3', '2', '1']);
  assert.deepEqual(cachedLikes(keys, saved, true), { tracks: saved, notSaved: false });
  assert.equal(cachedLikes(keys, undefined, true).notSaved, true);
  assert.equal(cachedLikes(keys, undefined, false).notSaved, false);
  assert.deepEqual(cachedLikes(keys, saved, false).tracks?.map((t) => t.id), ['1', '3']);
  assert.equal(cachedLikes(['4', '3'], saved, false).tracks, undefined);
});
