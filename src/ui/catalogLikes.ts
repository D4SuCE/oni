import { create } from 'zustand';
import { api } from '../api/client.ts';
import type { CatalogLikeKind } from '../api/yandex.ts';

const useChanges = create<{ pending: ReadonlySet<string>; versions: Record<CatalogLikeKind, number> }>(() => ({
  pending: new Set(),
  versions: { album: 0, artist: 0 },
}));

export function useCatalogLikeVersion(kind: CatalogLikeKind) {
  return useChanges((s) => s.versions[kind]);
}

export function useCatalogLikePending(kind: CatalogLikeKind, id: number | string) {
  return useChanges((s) => s.pending.has(`${kind}:${id}`));
}

export async function saveCatalogLike(kind: CatalogLikeKind, id: number | string, liked: boolean) {
  const key = `${kind}:${id}`;
  const { pending } = useChanges.getState();
  if (pending.has(key)) return;
  useChanges.setState({ pending: new Set([...pending, key]) });
  try {
    await api.setCatalogLiked(kind, id, liked);
  } finally {
    useChanges.setState((s) => {
      const pending = new Set(s.pending);
      pending.delete(key);
      // A route may have changed during the write. Reload its list even after a timeout.
      return { pending, versions: { ...s.versions, [kind]: s.versions[kind] + 1 } };
    });
  }
}
