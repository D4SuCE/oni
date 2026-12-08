import { Heart } from 'lucide-react';
import { api } from '../api/client.ts';
import type { CatalogLikeKind } from '../api/yandex.ts';
import { useT } from '../i18n.ts';
import { errorText, toast, useApp } from '../store.ts';
import { saveCatalogLike, useCatalogLikePending, useCatalogLikeVersion } from '../ui/catalogLikes.ts';
import { cx, useAsync } from '../ui/util.ts';

export function CatalogLikeButton({ kind, id }: { kind: CatalogLikeKind; id: number | string }) {
  const t = useT();
  const offline = useApp((s) => s.offline);
  const pending = useCatalogLikePending(kind, id);
  const version = useCatalogLikeVersion(kind);
  const { data, loading, error, reload } = useAsync(
    async () => offline ? undefined : { liked: await api.catalogLiked(kind, id), version },
    [kind, id, offline, version],
  );
  const liked = data?.version === version ? data.liked : undefined;
  const save = kind === 'album' ? t.library.saveAlbum : t.library.saveArtist;
  const remove = kind === 'album' ? t.library.removeAlbum : t.library.removeArtist;
  const retry = !offline && !pending && !loading && Boolean(error);
  const title = offline ? t.downloads.offlineBanner : retry ? t.common.failed(errorText(error)) : liked ? remove : save;

  return (
    <button
      type="button"
      className={cx('icon-btn like', liked && 'on')}
      aria-pressed={retry ? undefined : liked}
      aria-label={retry ? t.common.retry : save}
      title={title}
      disabled={offline || pending || (!retry && (loading || liked === undefined))}
      data-testid={`${kind}-like`}
      onClick={async () => {
        if (retry) {
          reload();
          return;
        }
        if (liked === undefined) return;
        try {
          await saveCatalogLike(kind, id, !liked);
        } catch (e) {
          toast(t.common.failed(errorText(e)));
        }
      }}
    >
      <Heart size={19} fill={liked ? 'currentColor' : 'none'} />
    </button>
  );
}
