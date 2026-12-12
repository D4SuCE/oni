import { Radio, Share, Shuffle } from 'lucide-react';
import { CatalogLikeButton } from '../components/CatalogLikeButton.tsx';
import { useEffect, useRef, useState } from 'react';
import { aiArtist, lookAiArtists, useAi } from '../recs/ai.ts';
import { api } from '../api/client.ts';
import type { Track } from '../api/types.ts';
import { artistCover } from '../api/yandex.ts';
import { AlbumCard, ArtistCard, ErrorBox, ListPlayButton, PageHeader, Section, Shelf, Spinner } from '../components/Common.tsx';
import { TrackList } from '../components/TrackList.tsx';
import { useLang, useT } from '../i18n.ts';
import { playRadio, playShuffled, playTracks } from '../player/player.ts';
import { errorText, toast, useApp } from '../store.ts';
import { share } from '../ui/share.ts';
import { useAsync } from '../ui/util.ts';

/** slopless.art's word on the artist (recs/ai.ts): how many of the tracks are AI-made, if any. */
function ArtistAi({ id }: { id: number | string }) {
  const t = useT();
  const info = useAi((s) => (s.mark && s.v >= 0 ? aiArtist(id) : undefined));
  useEffect(() => {
    void lookAiArtists([id]);
  }, [id]);
  if (!info?.ai) return null;
  return (
    <div className="artist-ai" data-testid="artist-ai">
      <span className="badge ai">{t.settings.aiBadge}</span> {t.settings.aiArtist(info.ai, info.total)}
    </div>
  );
}

export function ArtistView({ id }: { id: number | string }) {
  const { data, loading, error, reload } = useAsync(() => api.artist(id), [id]);
  const [showAll, setShowAll] = useState(false);
  // Expanding and playing from this page share the same catalog request.
  const tracksRequest = useRef<Promise<Track[]> | null>(null);
  const loadTracks = () => (tracksRequest.current ??= api.allArtistTracks(id).catch((e) => {
    tracksRequest.current = null;
    throw e;
  }));
  const full = useAsync(() => showAll ? loadTracks() : Promise.resolve(undefined), [id, showAll]);
  const playRequest = useRef(0);
  const t = useT();
  const lang = useLang((s) => s.lang);
  const genres = useAsync(() => api.genreTitles(), [lang]);
  if (loading) return <Spinner />;
  if (error || !data) return <ErrorBox error={error} onRetry={reload} />;
  const { artist, popularTracks, albums, alsoAlbums, similarArtists } = data;
  const preview = (popularTracks || []).slice(0, 5);
  const tracks = showAll ? full.data : preview;
  const list = `artist:${artist.id}`;
  const play = async (shuffle: boolean, selected?: Track) => {
    const request = ++playRequest.current;
    const route = useApp.getState().route;
    const wanted = () => request === playRequest.current && route === useApp.getState().route;
    try {
      const all = await loadTracks();
      if (!wanted()) return;
      const start = selected ? all.findIndex((track) => track.id === selected.id) : 0;
      if (start < 0) {
        toast(t.player.cantPlay(selected?.title ?? artist.name));
        return;
      }
      if (shuffle) await playShuffled(all, artist.name, undefined, { list });
      else await playTracks(all, start, artist.name, undefined, { list });
    } catch (e) {
      if (wanted()) toast(errorText(e));
    }
  };
  return (
    <div className="page">
      <PageHeader
        cover={artistCover(artist, 600)}
        round
        icon="user"
        kicker={t.common.artist}
        title={artist.name}
        meta={
          <>
            {artist.genres?.length ? artist.genres.map((g) => genres.data?.[g] || g).join(', ') : null}
            <ArtistAi id={artist.id} />
          </>
        }
        actions={
          <>
            <ListPlayButton list={list} onPlay={() => play(false)} />
            <button className="btn glass-btn" onClick={() => play(true)}>
              <Shuffle size={16} /> {t.common.shuffle}
            </button>
            <CatalogLikeButton kind="artist" id={artist.id} />
            <button className="btn glass-btn" onClick={() => {
              playRequest.current++;
              void playRadio(list, artist.name);
            }} data-testid="radio">
              <Radio size={16} /> {t.common.radio}
            </button>
            <button className="btn glass-btn" onClick={() => share({ kind: 'artist', id: String(artist.id) }, artist.name)} title={t.menu.share} data-testid="share">
              <Share size={16} /> {t.menu.share}
            </button>
          </>
        }
      />
      {preview.length > 0 && (
        <Section
          title={t.artist.popular}
          action={
            <button className="btn ghost small" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}>
              {showAll ? t.artist.showLess : t.artist.showAll}
            </button>
          }
        >
          {tracks ? <TrackList tracks={tracks} onPlay={(i) => play(false, tracks[i])} /> :
            full.error && !full.loading ? <ErrorBox error={full.error} onRetry={full.reload} /> : <Spinner />}
        </Section>
      )}
      {albums?.length > 0 && (
        <Section title={t.common.albums}>
          <Shelf>
            {albums.map((a) => (
              <AlbumCard key={a.id} album={a} />
            ))}
          </Shelf>
        </Section>
      )}
      {!!alsoAlbums?.length && (
        <Section title={t.artist.appearsOn}>
          <Shelf>
            {alsoAlbums.map((a) => (
              <AlbumCard key={a.id} album={a} />
            ))}
          </Shelf>
        </Section>
      )}
      {similarArtists?.length > 0 && (
        <Section title={t.artist.similar}>
          <Shelf>
            {similarArtists.map((a) => (
              <ArtistCard key={a.id} artist={a} />
            ))}
          </Shelf>
        </Section>
      )}
    </div>
  );
}
