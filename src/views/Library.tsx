import { shareSoon } from '../share/owner.ts';
import { ArrowUpDown, FileDown, Heart, Import, Library as LibraryIcon, MoreHorizontal, Plus, Radio, Shuffle } from 'lucide-react';
import { exportCsv } from '../ui/exportCsv.ts';
import { openMenu } from '../components/Menu.tsx';
import { isIos } from '../ui/platform.ts';
import { DownloadButton } from '../components/DownloadButton.tsx';
import { DownloadsView } from './Downloads.tsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { moved } from '../ui/dragSort.ts';
import { useCatalogLikeVersion } from '../ui/catalogLikes.ts';
import { api } from '../api/client.ts';
import type { Track } from '../api/types.ts';
import { AlbumCard, ArtistCard, ErrorBox, ListPlayButton, PlaylistCard, Section, Spinner } from '../components/Common.tsx';
import { askText } from '../components/Dialog.tsx';
import { SmartShuffleButton } from '../components/SmartShuffle.tsx';
import { TrackList } from '../components/TrackList.tsx';
import { useT } from '../i18n.ts';
import { extendList, offline, playRadio, playShuffled, playTracks } from '../player/player.ts';
import { createPlaylist, errorText, navigate, refreshLibrary, toast, type LibraryTab, useApp } from '../store.ts';
import { cx, useAsync } from '../ui/util.ts';
import { useSwipeTabs } from '../ui/swipe.ts';
import { useListSearch } from '../components/ListSearch.tsx';
import { savedList, useKeepForOffline } from '../ui/offline.ts';
import { trackKey } from '../api/yandex.ts';
import { useListTracks } from '../ui/listLoader.ts';
import { cachedLikes } from '../ui/listState.ts';

/** "tracks" (liked songs) is its own page, reached from the sidebar or the Liked Songs card. */
const TABS = ['playlists', 'albums', 'artists'] as const;

const EMPTY: Track[] = [];
/** Liked songs' title follows the interface language while it plays (player.ts, ListLabel). */
const LIKED = { label: { key: 'liked' } } as const;


/**
 * Liked in an order of one's own, kept by Yandex (the user: synced to the other devices). Yandex
 * keeps likes newest first and refuses to move one, but liking a liked track again puts it on top,
 * and one call with several puts them on top in the order given (both found by trying). So a track
 * moved to `to` is one call: the new list's first `to + 1` liked again, top first; the rest keep
 * their order below. Yandex's own app shows the same order.
 */
async function moveLiked(tracks: Track[], from: number, to: number) {
  const next = moved(tracks, from, to);
  await api.setLiked(next.slice(0, to + 1).map(trackKey), true);
  shareSoon();
  return next;
}

function LikedTracks() {
  const keys = useApp((s) => s.likedKeys);
  const t = useT();
  const uid = useApp((s) => s.account?.uid);
  const from = { playlist: `${uid}:3` };
  const key = `playlist:${from.playlist}`;
  const offlineNow = useApp((s) => s.offline);
  // Liked is playlist #3. Share the loader (including retries and background completion)
  // with regular playlists, but display the whole cached copy while refreshing it.
  const source = useMemo(() => offlineNow || !uid ? null : {
    uid, kind: 3,
    tracks: keys.map((k) => {
      const [id, album] = k.split(':');
      return { id, albumId: album ? Number(album) : undefined };
    }),
  }, [keys, uid, offlineNow]);
  const kept = useMemo(() => cachedLikes(keys, savedList('liked')?.tracks, offlineNow), [keys, offlineNow]);
  const loaded = useListTracks(source);
  const [reordered, setReordered] = useState<{ source: typeof source; tracks: Track[] } | null>(null);
  const cached = !loaded.complete || loaded.missing ? kept.tracks : undefined;
  const full = Boolean(cached) || (loaded.complete && !loaded.missing);
  const tracks = reordered && reordered.source === source ? reordered.tracks : cached ?? (offlineNow ? EMPTY : loaded.tracks);
  const problem = !offlineNow && (loaded.error || (loaded.missing && t.playlist.missing));
  useEffect(() => {
    if (!offlineNow && tracks.length) extendList(key, tracks);
  }, [key, tracks, offlineNow]);

  const search = useListSearch();
  /** The iPhone's "Move" mode (from "…"). */
  const [reordering, setReordering] = useState(false);
  // Kept whole only: the first page alone is not Liked.
  useKeepForOffline('liked', t.common.liked, full ? tracks : null);
  const radio = () => playRadio(`playlist:${from.playlist}`, t.common.liked, LIKED.label);
  if (kept.notSaved) return <ErrorBox error={t.downloads.notSaved} />;
  if (!tracks.length && problem) return <ErrorBox error={problem} onRetry={loaded.retry} />;
  if (!tracks.length && !full) return <Spinner label={t.library.loadingLikes} />;
  return (
    <>
      <div className="lib-actions">
        <ListPlayButton list={`playlist:${from.playlist}`} onPlay={() => playTracks(tracks, 0, t.common.liked, from, LIKED)} disabled={!tracks.length} />
        <button className="btn glass-btn" onClick={() => playShuffled(tracks, t.common.liked, from, LIKED)} disabled={!tracks.length || !full}>
          <Shuffle size={16} /> {t.common.shuffle}
        </button>
        <SmartShuffleButton tracks={full ? tracks : EMPTY} title={t.common.liked} from={from} />
        {/* Only the whole list: the first page alone would download the newest hundred. */}
        {full && <DownloadButton listKey="liked" tracks={tracks} title={t.common.liked} />}
        {tracks.length > 0 && search.button}
        {/* Radio by the liked tracks, as a playlist's (the user: playlists had it, Liked did not);
            on the iPhone in "…", as on a playlist's page. */}
        {tracks.length > 0 &&
          (isIos ? (
            <button
              className="btn glass-btn"
              onClick={(e) =>
                openMenu(e, [
                  { label: t.common.radio, icon: <Radio size={15} />, onClick: radio },
                  // Putting Liked in order: once it is all in, as dragging on the desktop.
                  ...(full && !offlineNow && tracks.length > 1 && !search.query ? [{ label: t.menu.reorder, icon: <ArrowUpDown size={15} />, onClick: () => setReordering(true) }] : []),
                  ...(full ? [{ label: t.menu.csv, icon: <FileDown size={15} />, onClick: () => exportCsv(tracks, t.common.liked) }] : []),
                ])
              }
              title={t.common.more}
              data-testid="liked-more"
            >
              <MoreHorizontal size={18} />
            </button>
          ) : (
            <>
              <button className="btn glass-btn" onClick={radio} data-testid="radio">
                <Radio size={16} /> {t.common.radio}
              </button>
              {/* The whole list only: the first page alone would be the newest hundred. */}
              {full && (
                <button className="icon-btn" onClick={() => exportCsv(tracks, t.common.liked)} title={t.menu.csv} data-testid="export-csv">
                  <FileDown size={18} />
                </button>
              )}
            </>
          ))}
        <span className="muted">{t.count.tracks(keys.length)}</span>
      </div>
      {search.field}
      {problem ? <ErrorBox error={problem} onRetry={loaded.retry} /> : null}
      {tracks.length ? (
        <TrackList
          tracks={tracks}
          filter={search.query}
          onPlay={(i) => playTracks(tracks, i, t.common.liked, from, LIKED)}
          onMove={
            full && !offlineNow
              ? async (a, b) => {
                  // In the new order at once, while Yandex is told; then the library from Yandex.
                  setReordered({ source, tracks: moved(tracks, a, b) });
                  try {
                    await moveLiked(tracks, a, b);
                  } catch (e) {
                    setReordered(null);
                    toast(t.playlist.moveFailed(errorText(e)));
                  }
                  refreshLibrary();
                }
              : undefined
          }
          reordering={reordering}
          onReorderDone={() => setReordering(false)}
        />
      ) : (
        <div className="empty-hint">{t.library.likedEmpty}</div>
      )}
    </>
  );
}

function NewPlaylistCard() {
  const t = useT();
  return (
    <button
      className="card new-card"
      onClick={async () => {
        const title = await askText(t.common.newPlaylist, '', t.common.create);
        if (title) {
          const pl = await createPlaylist(title);
          navigate({ name: 'playlist', uid: pl.uid, kind: pl.kind });
        }
      }}
    >
      <div className="card-cover new-cover">
        <Plus size={36} />
      </div>
      <div className="card-title">{t.common.newPlaylist}</div>
    </button>
  );
}

/** Bringing a playlist over from Spotify, Apple Music, YouTube or a list (src/views/Import.tsx). */
function ImportCard() {
  const t = useT();
  return (
    <button className="card new-card" onClick={() => navigate({ name: 'import' })} data-testid="import-card">
      <div className="card-cover new-cover">
        <Import size={34} />
      </div>
      <div className="card-title">{t.transfer.title}</div>
    </button>
  );
}

/** Liked tracks shown as a playlist, like Spotify's "Liked Songs". */
export function LikedSongsCard() {
  const count = useApp((s) => s.likedKeys.length);
  const t = useT();
  return (
    <button className="card" onClick={() => navigate({ name: 'library', tab: 'tracks' })} data-testid="liked-card">
      <div className="card-cover liked-cover">
        <Heart size={44} fill="currentColor" />
      </div>
      <div className="card-title">{t.common.liked}</div>
      <div className="card-sub">{t.count.tracksShort(count)}</div>
    </button>
  );
}

function Playlists() {
  const playlists = useApp((s) => s.playlists);
  const liked = useApp((s) => s.likedPlaylists);
  const t = useT();
  return (
    <>
      <Section title={t.library.yourPlaylists}>
        <div className="grid">
          <NewPlaylistCard />
          <ImportCard />
          <LikedSongsCard />
          {playlists.map((p) => (
            <PlaylistCard key={`${p.uid}-${p.kind}`} playlist={p} />
          ))}
        </div>
      </Section>
      <Section title={t.library.likedPlaylists}>
        {liked.length ? (
          <div className="grid" data-testid="liked-playlists">
            {liked.map((p) => (
              <PlaylistCard key={`${p.uid}-${p.kind}`} playlist={p} />
            ))}
          </div>
        ) : (
          <div className="empty-hint">{t.library.noLikedPlaylists}</div>
        )}
      </Section>
    </>
  );
}

function Albums() {
  const version = useCatalogLikeVersion('album');
  const { data, loading, error, reload } = useAsync(() => api.likedAlbums(), [version]);
  const t = useT();
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data!.length) return <div className="empty-hint">{t.library.noAlbums}</div>;
  return (
    <div className="grid">
      {data!.map((a) => (
        <AlbumCard key={a.id} album={a} />
      ))}
    </div>
  );
}

function Artists() {
  const version = useCatalogLikeVersion('artist');
  const { data, loading, error, reload } = useAsync(() => api.likedArtists(), [version]);
  const t = useT();
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data!.length) return <div className="empty-hint">{t.library.noArtists}</div>;
  return (
    <div className="grid">
      {data!.map((a) => (
        <ArtistCard key={a.id} artist={a} />
      ))}
    </div>
  );
}

export function Library({ tab = 'playlists' }: { tab?: LibraryTab }) {
  const t = useT();
  // the iPhone: a swipe sideways goes to the next or the previous tab (the one before slides in from the left)
  const page = useRef<HTMLDivElement>(null);
  const tabs = useMemo(() => (offline ? [...TABS, 'downloads' as const] : [...TABS]), []);
  const go = useCallback((to: LibraryTab, dir: 'next' | 'prev') => {
    navigate({ name: 'library', tab: to });
    if (dir === 'prev') useApp.setState({ navDir: 'back' });
  }, []);
  useSwipeTabs(page, tabs, tab as (typeof tabs)[number], go, isIos && tab !== 'tracks');
  if (tab === 'tracks') {
    return (
      <div className="page">
        <h1 className="page-title">
          <Heart size={26} /> {t.common.liked}
        </h1>
        <LikedTracks />
      </div>
    );
  }
  return (
    <div className="page" ref={page}>
      <h1 className="page-title">
        <LibraryIcon size={26} /> {t.nav.library}
      </h1>
      <div className="tabs big">
        {TABS.map((id) => (
          <button key={id} className={cx('tab', id === tab && 'active')} onClick={() => navigate({ name: 'library', tab: id })}>
            {t.common[id]}
          </button>
        ))}
        {/* Downloads is one of the Library's tabs (both platforms; the user's wish after 1.6.0). */}
        {offline && (
          <button className={cx('tab', tab === 'downloads' && 'active')} onClick={() => navigate({ name: 'library', tab: 'downloads' })} data-testid="tab-downloads">
            {t.nav.downloads}
          </button>
        )}
      </div>
      {tab === 'playlists' && <Playlists />}
      {tab === 'albums' && <Albums />}
      {tab === 'artists' && <Artists />}
      {tab === 'downloads' && <DownloadsView embedded />}
    </div>
  );
}
