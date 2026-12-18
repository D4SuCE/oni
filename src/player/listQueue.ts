// The last source page and the user-editable queue are different things. Replacing
// the queue whenever a new page arrives loses inserts, moves and manual removals.
import type { Track } from '../api/types.ts';

export class ListQueue {
  private loaded: Track[];

  constructor(tracks: Track[]) {
    this.loaded = tracks;
  }

  extend(queue: Track[], index: number, tracks: Track[]) {
    const playing = queue[index];
    if (!playing || tracks.length <= this.loaded.length) return;
    const previous = this.loaded;
    if (queue === previous) {
      // No edits. Use the source order, including uploads inserted at the beginning
      // or in the middle. Preserve the playing occurrence even for a repeated id.
      let occurrence = 0;
      for (let i = 0; i < index; i++) if (String(queue[i].id) === String(playing.id)) occurrence++;
      const at = tracks.findIndex((t) => String(t.id) === String(playing.id) && occurrence-- === 0);
      if (at < 0) return;
      this.loaded = tracks;
      return { queue: tracks, index: at };
    }

    // Count occurrences in the old source, including rows the listener removed.
    // The remaining rows are truly new. An addition by hand is independent of
    // an occurrence of that same song on a later page.
    const known = new Map<string, number>();
    for (const t of previous) {
      const id = String(t.id);
      known.set(id, (known.get(id) ?? 0) + 1);
    }
    const extra = tracks.filter((t) => {
      const id = String(t.id);
      const n = known.get(id) ?? 0;
      if (!n) return true;
      known.set(id, n - 1);
      return false;
    });
    this.loaded = tracks;
    return { queue: [...queue, ...extra], index };
  }
}
