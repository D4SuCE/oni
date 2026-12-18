// A large playlist arrives as ids, the first hundred tracks, then the rest.
// The player keeps loading a list it owns when its page goes away.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Track } from '../api/types.ts';
import { loadListParts, type ListPage, type ListSource } from '../player/listParts.ts';

export interface ListTracks extends ListPage {
  retry: () => void;
}

export function useListTracks(pl: ListSource | null | undefined, place?: (tracks: Track[]) => Track[]): ListTracks {
  // A small playlist (or one kept for the offline mode) already has every row.
  const whole = useMemo(() => {
    const items = pl?.tracks ?? [];
    return items.every((x) => x.track) ? items.map((x) => x.track!) : null;
  }, [pl]);
  const [loaded, setLoaded] = useState<{ pl: ListSource; page: ListPage } | null>(null);
  const loader = useRef<ReturnType<typeof loadListParts> | null>(null);
  // A friend's shared uploads may arrive while the regular tracks are loading.
  const placement = useRef(place);
  useEffect(() => {
    placement.current = place;
  }, [place]);
  useEffect(() => {
    if (!pl || whole) return;
    const job = loadListParts(pl, (page) => setLoaded({ pl, page }));
    loader.current = job;
    return () => {
      job.detach(placement.current);
      loader.current = null;
    };
  }, [pl, whole]);

  const retry = () => void loader.current?.retry();
  if (whole) return { tracks: whole, total: whole.length, complete: Boolean(pl), missing: false, error: null, retry };
  if (loaded && loaded.pl === pl) return { ...loaded.page, retry };
  return { tracks: EMPTY, total: pl?.tracks?.length ?? 0, complete: false, missing: false, error: null, retry };
}

const EMPTY: Track[] = [];
