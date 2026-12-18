import { ArrowUpDown, FileDown, Heart, Lock, LockOpen, MoreHorizontal, Pencil, Radio, Share, Shuffle, Trash2, Upload } from 'lucide-react';
import { DownloadButton } from '../components/DownloadButton.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, transport } from '../api/client.ts';
import type { Playlist, Track } from '../api/types.ts';
import { playlistCover } from '../api/yandex.ts';
import { ErrorBox, ListPlayButton, PageHeader, Spinner } from '../components/Common.tsx';
import { deletePlaylist, renamePlaylist, setPlaylistPrivate } from '../components/PlaylistMenu.tsx';
import { openMenu, type MenuItem } from '../components/Menu.tsx';
import { useTrackEdits } from '../components/TrackSheet.tsx';
import { SmartShuffleButton } from '../components/SmartShuffle.tsx';
import { TrackList } from '../components/TrackList.tsx';
import { useT } from '../i18n.ts';
import { extendList, playRadio, playShuffled, playTracks } from '../player/player.ts';
import { errorText, isOwn, navigate, refreshPlaylists, samePlaylist, toast, togglePlaylistLike, useApp } from '../store.ts';
import { visible } from '../share/mark.ts';
import { shareLinkOf } from '../share/shared.ts';
import { useFriendUploads } from '../share/friend.ts';
import { shareSoon, shareUploads } from '../share/owner.ts';
import { isIos } from '../ui/platform.ts';
import { share } from '../ui/share.ts';
import { exportCsv } from '../ui/exportCsv.ts';
import { cx, fmtTotal, useAsync } from '../ui/util.ts';
import { useListSearch } from '../components/ListSearch.tsx';
import { savedPlaylist } from '../player/offlineLists.ts';
import { loadOrKept, useKeepForOffline } from '../ui/offline.ts';
import { useListTracks } from '../ui/listLoader.ts';
import { canEditPlaylist } from '../ui/listState.ts';
import { moved } from '../ui/dragSort.ts';
import { Loader2 } from 'lucide-react';

/** Up to this many tracks a playlist comes whole in one request; a bigger one in parts. */
const WHOLE = 300;

export function PlaylistView({ uid, kind }: { uid: number | string; kind: number | string }) {
  // An upload renamed from the track menu: show the new name.
  const edits = useTrackEdits((s) => s.version);
  // With no network: the playlist as kept when last seen (its downloaded tracks play).
  const offlineNow = useApp((s) => s.offline);
  const key = `playlist:${uid}:${kind}`;
  // A small playlist (by its count in the library) comes whole; a big or unknown one as ids, its
  // tracks in parts (the user: a friend's 1,600 tracks took seconds to open).
  const known = () => [...useApp.getState().playlists, ...useApp.getState().likedPlaylists].find((p) => samePlaylist(p, { uid, kind }))?.trackCount;
  const { data: pl, loading, error, reload, setData } = useAsync(
    () => loadOrKept(() => api.playlist(uid, kind, (known() ?? Infinity) <= WHOLE), () => savedPlaylist(key)),
    [uid, kind, edits, offlineNow],
  );
  const [uploading, setUploading] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const t = useT();
  const likedPlaylists = useApp((s) => s.likedPlaylists);
  const search = useListSearch();
  /** The iPhone's "Move" mode (from "…"). */
  const [reordering, setReordering] = useState(false);
  const editing = useRef(false);
  // A friend's playlist: Yandex gives it without their uploads, these come from their Disk (src/share).
  const { place: withFriendUploads, waiting: friendWaiting } = useFriendUploads(pl, Boolean(pl && isOwn(pl)) || offlineNow);
  const { tracks: yandexTracks, total: listTotal, complete: listComplete, error: loadError, retry, missing } = useListTracks(pl, withFriendUploads);
  const loadedTracks = useMemo(() => withFriendUploads(yandexTracks), [withFriendUploads, yandexTracks]);
  const complete = listComplete && !friendWaiting && !missing;
  // Tracks moved by the user show in their new order at once, while Yandex is told (reset with
  // every load of the playlist, which then has that order itself).
  const [movedTracks, setMovedTracks] = useState<{ pl: typeof pl; tracks: Track[] } | null>(null);
  const listTracks = movedTracks && movedTracks.pl === pl ? movedTracks.tracks : loadedTracks;
  // Switched here: shows at once, without a new load of the list (a big one would come again in parts).
  const [access, setAccess] = useState<{ pl: typeof pl; visibility: string } | null>(null);
  useKeepForOffline(key, pl?.title ?? '', pl && complete ? listTracks : null, pl);
  // Playing while the rest comes: it joins the queue.
  useEffect(() => {
    if (listTracks.length) extendList(key, listTracks);
  }, [listTracks, key]);

  if (loading && !pl) return <Spinner />;
  if (error || !pl) return <ErrorBox error={error} onRetry={reload} />;
  const tracks = listTracks;
  const own = isOwn(pl);
  const editable = own && complete && !offlineNow && !loading;
  const from = { playlist: `${pl.uid}:${pl.kind}` };
  const saved = likedPlaylists.some((p) => samePlaylist(p, pl));
  const total = tracks.reduce((s, t) => s + (t.durationMs || 0), 0);
  const closed = (access?.pl === pl ? access.visibility : pl.visibility) === 'private';
  // One's Liked has its own page, and Yandex keeps it open.
  const canClose = own && Number(pl.kind) !== 3;
  const togglePrivate = async () => {
    const visibility = await setPlaylistPrivate(pl, !closed);
    if (visibility) setAccess({ pl, visibility });
  };

  // Never send a position from the displayed revision against another revision. Yandex
  // checks that same revision once more when it applies the change.
  const edit = async (index: number, to?: number) => {
    if (editing.current) return;
    editing.current = true;
    if (to !== undefined) setMovedTracks({ pl, tracks: moved(tracks, index, to) });
    try {
      const fresh = await api.playlist(pl.uid, pl.kind, false);
      if (!canEditPlaylist(pl, tracks, fresh, index, to ?? index)) {
        toast(t.playlist.changed);
        setMovedTracks(null);
        reload();
        return;
      }
      if (to === undefined) {
        await api.removeFromPlaylist(fresh, index);
        reload();
      } else {
        const updated = await api.moveInPlaylist(fresh, index, to);
        // Keep the new order and revision together for the next drag.
        if (updated?.revision != null) {
          const order = moved(tracks, index, to);
          setData({ ...pl, revision: updated.revision, visibility: closed ? 'private' : 'public',
            tracks: moved(fresh.tracks!, index, to).map((item, i) => ({ ...item, track: order[i] })) });
        } else reload();
      }
      refreshPlaylists();
      shareSoon();
    } catch (e) {
      toast(to === undefined ? t.playlist.removeFailed(errorText(e)) : t.playlist.moveFailed(errorText(e)));
      setMovedTracks(null);
      reload();
    } finally {
      editing.current = false;
    }
  };

  const rename = async () => {
    const title = await renamePlaylist(pl);
    if (title) setData({ ...pl, title });
  };
  const destroy = () => deletePlaylist(pl);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const before = pl.trackCount;
    let ok = 0;
    for (const f of Array.from(files)) {
      setUploading(t.playlist.uploading(f.name));
      try {
        await api.upload({ name: f.name, data: await f.arrayBuffer() }, pl as Playlist);
        ok++;
      } catch (e) {
        toast(`${f.name}: ${errorText(e)}`);
      }
    }
    if (fileInput.current) fileInput.current.value = '';
    if (!ok) return setUploading(null);
    setUploading(t.playlist.processing(t.count.files(ok)));
    // Processing is asynchronous on Yandex's side; poll for up to ~3 minutes.
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 10_000));
      const fresh = await api.playlist(pl.uid, pl.kind).catch(() => null);
      if (fresh && fresh.trackCount >= before + ok) {
        setData(fresh);
        refreshPlaylists();
        toast(t.playlist.uploadDone);
        void shareUploads();
        return setUploading(null);
      }
    }
    setUploading(null);
    toast(t.playlist.uploadPending);
  };

  // "…" on the iPhone: what does not fit its one row of buttons. "Move" puts the list in order
  // (handles on its rows), once it is all in and not narrowed by a search.
  // Shared by the owner's login: Yandex's own web link has it (the page falls back to it, site/).
  const sharePlaylist = () => share({ kind: 'playlist', owner: pl.owner?.login || String(pl.uid), id: String(pl.kind) }, pl.title);
  const more: MenuItem[] = [
    { label: t.common.radio, icon: <Radio size={15} />, onClick: () => playRadio(`playlist:${pl.uid}:${pl.kind}`, pl.title) },
    { label: t.menu.share, icon: <Share size={15} />, onClick: sharePlaylist },
    ...(complete && tracks.length ? [{ label: t.menu.csv, icon: <FileDown size={15} />, onClick: () => exportCsv(tracks, pl.title) }] : []),
    ...(own
      ? [
          ...(canClose ? [{ label: t.playlist.private, icon: <Lock size={15} />, on: closed, onClick: togglePrivate }] : []),
          ...(editable && tracks.length > 1 && !search.query ? [{ label: t.menu.reorder, icon: <ArrowUpDown size={15} />, onClick: () => setReordering(true) }] : []),
          ...(transport.canUpload ? [{ label: t.playlist.upload, icon: <Upload size={15} />, onClick: () => fileInput.current?.click() }] : []),
          { label: t.playlist.rename, icon: <Pencil size={15} />, onClick: rename },
          { label: t.playlist.delete, icon: <Trash2 size={15} />, danger: true, onClick: destroy },
        ]
      : [{ label: saved ? t.playlist.unsave : t.playlist.save, icon: <Heart size={15} />, onClick: () => togglePlaylistLike(pl) }]),
  ];
  return (
    <div className="page">
      <PageHeader
        cover={playlistCover(pl, 600)}
        kicker={own ? (closed ? t.playlist.yoursPrivate : t.playlist.yours) : t.playlist.byOwner(pl.owner?.name || pl.owner?.login || '')}
        title={pl.title}
        meta={
          <>
            {/* Yandex counts a friend's playlist without their uploads */}
            {t.count.tracks(!own && complete ? tracks.length : pl.trackCount)}
            {complete && total > 0 && `, ${fmtTotal(total)}`}
            {visible(pl.description) && <div className="muted desc">{visible(pl.description)}</div>}
          </>
        }
        actions={
          <>
            <ListPlayButton list={`playlist:${from.playlist}`} onPlay={() => playTracks(tracks, 0, pl.title, from)} disabled={!tracks.length} />
            {/* These take the whole list: once it is all in. */}
            <button className="btn glass-btn" onClick={() => playShuffled(tracks, pl.title, from)} disabled={!tracks.length || !complete}>
              <Shuffle size={16} /> {t.common.shuffle}
            </button>
            <SmartShuffleButton tracks={complete ? tracks : []} title={pl.title} from={from} />
            {complete && <DownloadButton listKey={`playlist:${pl.uid}:${pl.kind}`} tracks={tracks} title={pl.title} />}
            {tracks.length > 0 && search.button}
            {/* On the iPhone the rest lives in "…": one row of buttons fits its screen. */}
            {isIos ? (
              <button className="btn glass-btn" onClick={(e) => openMenu(e, more)} title={t.common.more} data-testid="playlist-more">
                <MoreHorizontal size={18} />
              </button>
            ) : (
              <>
                <button className="btn glass-btn" onClick={() => playRadio(`playlist:${pl.uid}:${pl.kind}`, pl.title)} disabled={!tracks.length} data-testid="radio">
                  <Radio size={16} /> {t.common.radio}
                </button>
                <button className="btn glass-btn" onClick={sharePlaylist} title={t.menu.share} data-testid="share">
                  <Share size={16} /> {t.menu.share}
                </button>
                {complete && tracks.length > 0 && (
                  <button className="icon-btn" onClick={() => exportCsv(tracks, pl.title)} title={t.menu.csv} data-testid="export-csv">
                    <FileDown size={18} />
                  </button>
                )}
                {!own && (
                  <button className={cx('icon-btn', saved && 'on like')} onClick={() => togglePlaylistLike(pl)} title={saved ? t.playlist.unsave : t.playlist.save} data-testid="playlist-like">
                    <Heart size={19} fill={saved ? 'currentColor' : 'none'} />
                  </button>
                )}
                {own && (
                  <>
                    {transport.canUpload && (
                      <button className="btn glass-btn" onClick={() => fileInput.current?.click()} disabled={!!uploading} title={t.playlist.uploadHint}>
                        <Upload size={16} /> {t.playlist.upload}
                      </button>
                    )}
                    {canClose && (
                      <button className={cx('icon-btn', closed && 'on')} onClick={togglePrivate} title={closed ? t.playlist.privateOn : t.playlist.privateOff} data-testid="playlist-private" data-closed={closed || undefined}>
                        {closed ? <Lock size={17} /> : <LockOpen size={17} />}
                      </button>
                    )}
                    <button className="icon-btn" onClick={rename} title={t.playlist.rename}>
                      <Pencil size={17} />
                    </button>
                    <button className="icon-btn" onClick={destroy} title={t.playlist.delete}>
                      <Trash2 size={17} />
                    </button>
                  </>
                )}
              </>
            )}
            {own && <input ref={fileInput} type="file" accept="audio/mpeg,.mp3" multiple hidden onChange={(e) => upload(e.target.files)} />}
          </>
        }
      />
      {/* a friend's playlist: his own uploads, shared through his Disk (src/share) */}
      {!own && <SharedBanner pl={pl} />}
      {uploading && (
        <div className="notice glass">
          <Spinner label={uploading} />
        </div>
      )}
      {search.field}
      {tracks.length ? (
        <TrackList
          tracks={tracks}
          filter={search.query}
          onPlay={(i) => playTracks(tracks, i, pl.title, from)}
          onRemove={editable ? edit : undefined}
          onMove={editable ? edit : undefined}
          reordering={reordering}
          onReorderDone={() => setReordering(false)}
        />
      ) : complete ? (
        <div className="empty-hint">{own ? t.playlist.emptyOwn : t.playlist.empty}</div>
      ) : null}
      {loadError || missing ? (
        <ErrorBox error={loadError || t.playlist.missing} onRetry={retry} />
      ) : !complete && (
        <div className="list-loading" data-testid="list-loading">
          <Loader2 size={16} className="spin" /> {listComplete ? t.shared.looking : t.playlist.loadingMore(yandexTracks.length, listTotal)}
        </div>
      )}
    </div>
  );
}

/** A friend's playlist (their Liked too): the button to all their uploads, shared through their
 * Disk (src/share), when any of their playlists has the mark. */
function SharedBanner({ pl }: { pl: Playlist }) {
  const t = useT();
  const link = useAsync(() => shareLinkOf(pl, (uid) => api.userPlaylists(uid)), [pl.uid, pl.kind, pl.description]).data;
  if (!link) return null;
  const name = pl.owner?.name || pl.owner?.login || '';
  return (
    <button className="shared-banner glass" onClick={() => navigate({ name: 'shared', link, owner: name })} data-testid="shared-banner">
      <span className="shared-banner-title">{t.shared.banner(name)}</span>
      <span className="shared-banner-hint">{t.shared.bannerHint}</span>
    </button>
  );
}
