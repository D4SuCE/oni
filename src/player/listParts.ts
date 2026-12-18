// Lists are fetched in the playlist's original order. Leaving a screen transfers a
// partially loaded list to the player only if it is still playing this exact source.
import { api } from '../api/client.ts';
import type { Playlist, Track } from '../api/types.ts';
import { extendList, isElsewhere, listKeyOf, usePlayer } from './player.ts';

export type ListSource = Pick<Playlist, 'uid' | 'kind' | 'tracks'>;
export interface ListPage {
  tracks: Track[];
  total: number;
  complete: boolean;
  missing: boolean;
  error: unknown;
}

const FIRST = 100;
const PART = 200;
const PART_TRIES = 4;
const PART_WAIT = 5_000;

export function loadListParts(
  pl: ListSource,
  show: (page: ListPage) => void,
  request: (keys: string[]) => Promise<Track[]> = (keys) => api.tracks(keys),
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, PART_WAIT)),
) {
  const key = `playlist:${pl.uid}:${pl.kind}`;
  const items = pl.tracks ?? [];
  const total = items.length;
  let tracks: Track[] = [];
  let from = 0;
  let incomplete: number | null = null;
  let mounted = true;
  let running = false;
  let background: ((tracks: Track[]) => void) | null = null;
  let current = () => mounted;
  const report = (error: unknown) => {
    if (mounted) show({ tracks, total, complete: from === total, missing: tracks.length < from, error });
    else if (!error && current()) background?.(tracks);
  };

  async function load() {
    if (running || !current()) return;
    running = true;
    try {
      while (from < total && current()) {
        const part = items.slice(from, from + (from === 0 ? FIRST : PART));
        const keys = part.map((x) => x.albumId ? `${x.id}:${x.albumId}` : String(x.id));
        let answer: Track[] | undefined;
        for (let tries = 1; current() && !answer; tries++) {
          try {
            answer = await request(keys);
          } catch (e) {
            if (tries >= PART_TRIES) return report(e);
            if (current()) await wait();
          }
        }
        if (!answer || !current()) return;
        // An unavailable or omitted row still takes its slot in the source. Never
        // use the number of returned tracks as the offset for the next request.
        const byId = new Map(answer.map((t) => [String(t.id), t]));
        tracks = [...tracks, ...part.map((x) => byId.get(String(x.id))).filter((t): t is Track => Boolean(t))];
        if (tracks.length < from + part.length) incomplete ??= from;
        from += part.length;
        report(null);
      }
    } finally {
      running = false;
    }
  }

  return {
    done: load(),
    retry() {
      if (!mounted || running) return;
      // A successful but incomplete response can be retried too. Keep every
      // complete page that precedes the first omission.
      if (incomplete !== null) {
        from = incomplete;
        tracks = tracks.slice(0, from);
        incomplete = null;
      }
      report(null);
      return load();
    },
    detach(place?: (tracks: Track[]) => Track[]) {
      mounted = false;
      const source = usePlayer.getState().source;
      if (!source || listKeyOf(source) !== key || !tracks.length) return;
      const remote = isElsewhere();
      current = () => {
        const now = usePlayer.getState().source;
        return remote ? isElsewhere() && listKeyOf(now) === key : !isElsewhere() && now === source;
      };
      background = (rows) => extendList(key, place ? place(rows) : rows);
      // The last response may have arrived just before React removed the page.
      if (current()) background(tracks);
    },
  };
}
