// What the backup's files no longer need goes (backup.ts says what they are). Apart, so a test
// can run it over a Disk in memory: it removes files on the user's Disk.

import type { DiskFile } from '../sync/disk.ts';
import type { Backup } from './backup.ts';

export interface SweepDisk {
  folder(path: string): Promise<DiskFile[]>;
  folders(path: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

/** A new generation is only needed when another device may be deleting the original path. */
export const audioId = (name: string) => /^([\w-]+)(?:\.[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})?\.mp3$/.exec(name)?.[1];

/** Only clean the private pool. The legacy folders may contain the only playable copies for
 * older clients, and only the publisher knows what is needed in the public folder. */
export async function sweepUploads(disk: SweepDisk, copies: Backup[], met: Set<string>, at: { pool: string; old?: string }) {
  const named = new Map(copies.flatMap((c) => Object.entries(c.uploads ?? {}).flatMap(([id, u]) => u.files.map((f) => [f, id] as const))));
  const pool = new Set((await disk.folder(at.pool)).map((f) => f.name));
  for (const dir of at.old ? await disk.folders(at.old) : []) {
    const folder = `${at.old}/${dir}`;
    const files = await disk.folder(folder);
    const gone = files.filter((f) => {
      const id = named.get(`${folder}/${f.name}`);
      return !id || pool.has(`${id}.mp3`);
    });
    for (const f of gone) await disk.remove(`${folder}/${f.name}`);
    if (gone.length === files.length) await disk.remove(folder);
  }
  const ids = new Set(named.values());
  for (const name of pool) {
    const id = audioId(name);
    if (id && !ids.has(id) && !met.has(id)) await disk.remove(`${at.pool}/${name}`);
  }
}
