// Object URLs are shared by the small cover, the full player and visible rows. Each
// consumer releases its own reference when the track changes or the row leaves the screen.
interface Cover {
  users: number;
  ready: Promise<string | null>;
  url?: string;
}

const PARALLEL = 4;
const IDLE_LIMIT = 32;

export class OfflineCovers {
  private entries = new Map<string, Cover>();
  private reading = 0;
  private waiting: (() => void)[] = [];

  get(id: string, read: () => Promise<ArrayBuffer>, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return Promise.resolve(null);
    let entry = this.entries.get(id);
    if (!entry) {
      const current: Cover = { users: 0, ready: Promise.resolve(null) };
      this.entries.set(id, current);
      current.ready = this.load(id, current, read);
      entry = current;
    }
    const held = entry;
    if (signal) {
      held.users++;
      signal.addEventListener('abort', () => {
        if (--held.users === 0 && this.entries.get(id) === held) this.remove(id);
      }, { once: true });
    }
    return held.ready;
  }

  private async load(id: string, entry: Cover, read: () => Promise<ArrayBuffer>) {
    if (this.reading >= PARALLEL) await new Promise<void>((resume) => this.waiting.push(resume));
    else this.reading++;
    try {
      // Skip requests scrolled past while another file was being read.
      if (this.entries.get(id) !== entry) return null;
      const bytes = await read();
      if (this.entries.get(id) !== entry) return null;
      entry.url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      // A caller without a lifetime can keep only a bounded number of images.
      if (!entry.users && this.entries.size > IDLE_LIMIT) {
        for (const [key, other] of this.entries) {
          if (other !== entry && !other.users && other.url) {
            this.remove(key);
            break;
          }
        }
      }
      return entry.url;
    } catch {
      if (this.entries.get(id) === entry) this.remove(id);
      return null;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.reading--;
    }
  }

  remove(id: string) {
    const entry = this.entries.get(id);
    this.entries.delete(id);
    if (entry?.url) URL.revokeObjectURL(entry.url);
  }

  clear() {
    for (const id of this.entries.keys()) this.remove(id);
  }
}
