// Muse Music Studio — Spotify-style 3-column listening workspace (Option B inside Muse 360 + Option A standalone PWA).
import { desktopBridge } from './desktop.ts';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img, useImageFailed } from './data.ts';
import { toast } from './library.ts';
import { Logo } from './logo.tsx';
import {
  addToMusicQueue,
  formatQualityLabel,
  isTrackLiked,
  PlayerLyricsDrawer,
  PlayerQueueDrawer,
  playMusicQueue,
  playNextInQueue,
  resolveAppliedReplayGain,
  STREAM_PROFILE_LABELS,
  togglePlayerEq,
  togglePlayerStage,
  toggleTrackLike,
  useArtAccent,
  useMusicLikes,
  useMusicPreview,
  type PlayableTrack,
} from './music-extras.tsx';
import {
  computeOfflineUsedBytes,
  flushOfflineScrobbles,
  OFFLINE_BUDGET_PRESETS,
  pinOfflineBundle,
  setOfflineAutoEvict,
  setOfflineBudget,
  setOfflineProfile,
  unpinOfflineBundle,
  useMusicOffline,
  type OfflineProfile,
} from './music-offline.ts';
import { MusicDailyMixesShelf } from './music-mobile-mixes.tsx';
import { ExpandedMixesShelf, MuseWrappedView, RadioAndDjsView } from './music-intelligence.tsx';
import { LiveRadioView } from './music-radio.tsx';
import { MobilePairingCard } from './music-mobile-pair.tsx';
import { SpotifyImportView, SpotifyMark, spotifyTrackUrlFromTargetId } from './music-spotify.tsx';
import { AddToPlaylistButton, ListeningNowStrip, MusicPlaylistsShelf, type SharedPlaylistSummary } from './music-social.tsx';
import { Icon } from './ui.tsx';

// One line-icon set for the side rail, drawn like the icons in ui.tsx (24px grid, round caps).
const RAIL_ICON: Record<string, ReactNode> = {
  home: <><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-6h3v6H18a1 1 0 0 0 1-1V9.5" /></>,
  discover: <><circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5z" /></>,
  dj: <><circle cx="12" cy="12" r="2" /><path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2" /></>,
  radio: <><rect x="3" y="8" width="18" height="12" rx="2" /><path d="m7 8 9-5M14 12h4M14 16h4" /><circle cx="8" cy="14" r="2.5" /></>,
  artists: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
  albums: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2.5" /></>,
  songs: <><path d="M9 18V5l10-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="16" cy="16" r="3" /></>,
  lists: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />,
  offline: <><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></>,
  focus: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.8" /></>,
  wrapped: <><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" /><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" /></>,
  spotify: <><path d="M4 12h12M12 8l4 4-4 4" /><path d="M20 5v14" /></>,
  health: <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />,
};

export type StudioSection =
  | 'home'
  | 'focus'
  | 'liked'
  | 'dj'
  | 'wrapped'
  | 'offline'
  | 'radio'
  | 'spotify'
  | 'playlist'
  | 'discover'
  | 'artists'
  | 'albums'
  | 'songs'
  | 'lists'
  | 'health';

type StudioTrack = {
  fileId: string;
  workId: string;
  unitId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  year: number | null;
  coverUrl: string | null;
  durationMs: number | null;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  lossless: boolean;
  hiRes: boolean;
  genres: string[];
  plays: number;
  liked: boolean;
  addedAt: string | null;
};

type TracksResponse = {
  items: StudioTrack[];
  total: number;
  filteredTotal: number;
  offset: number;
  limit: number;
  facets: {
    losslessCount: number;
    hiresCount: number;
    likedCount: number;
    unplayedCount: number;
    genres: string[];
  };
};

type StudioHomeResponse = {
  stats: {
    totalTracks: number;
    totalAlbums: number;
    totalArtists: number;
    totalPlaylists: number;
    likedCount: number;
    losslessPct: number;
    hiresCount: number;
  };
  quickAccess: {
    kind: 'liked' | 'playlist' | 'album';
    id: string;
    title: string;
    subtitle: string;
    coverUrl: string | null;
    mbid?: string | null;
    pinned?: boolean;
  }[];
};

type MusicLikeItem = {
  kind: 'track' | 'album' | 'artist' | 'playlist';
  targetId: string;
  rating: number | null;
  title: string;
  artistName: string | null;
  albumTitle: string | null;
  coverUrl: string | null;
  fileId: string | null;
  workId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  durationMs: number | null;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  lossless: boolean;
  spotifyId?: string | null;
  spotifyUrl?: string | null;
  explicit?: boolean;
  createdAt: string;
};

type PlaylistTrackRow = {
  id: string;
  position: number;
  workId: string | null;
  fileId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  spotifyId?: string | null;
  spotifyUrl?: string | null;
  explicit?: boolean;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: string;
};

type PlaylistDetail = SharedPlaylistSummary & {
  collaborators: { userId: string; username: string; avatar: string | null; role: 'editor' | 'viewer'; addedAt: string }[];
  tracks: PlaylistTrackRow[];
};

function fmtDur(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function greetingLabel(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function shuffleCopy<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const studioTrackToPlayable = (t: StudioTrack): PlayableTrack => ({
  key: `file:${t.fileId}`,
  title: t.title,
  artist: t.artistName,
  album: t.albumTitle,
  coverUrl: t.coverUrl,
  fileId: t.fileId,
  workId: t.workId,
  mbid: t.mbid,
  albumMbid: t.albumMbid,
  durationMs: t.durationMs,
  audioFormat: t.audioFormat,
  bitDepth: t.bitDepth,
  sampleRateKhz: t.sampleRateKhz,
  bitrateKbps: t.bitrateKbps,
});

const likeToPlayable = (l: MusicLikeItem): PlayableTrack => ({
  key: l.fileId ? `file:${l.fileId}` : l.targetId,
  title: l.title,
  artist: l.artistName ?? 'Unknown artist',
  album: l.albumTitle,
  coverUrl: l.coverUrl,
  fileId: l.fileId,
  workId: l.workId,
  mbid: l.mbid,
  albumMbid: l.albumMbid,
  durationMs: l.durationMs,
  audioFormat: l.audioFormat,
  bitDepth: l.bitDepth,
  sampleRateKhz: l.sampleRateKhz,
});

const plTrackToPlayable = (t: PlaylistTrackRow): PlayableTrack => ({
  key: t.fileId ? `file:${t.fileId}` : t.mbid ? `track:${t.mbid}` : `pl:${t.id}`,
  title: t.title,
  artist: t.artistName,
  album: t.albumTitle,
  coverUrl: t.coverUrl,
  fileId: t.fileId,
  workId: t.workId,
  mbid: t.mbid,
  albumMbid: t.albumMbid,
  durationMs: t.durationMs,
});

function QualityPill({ track }: { track: { fileId?: string | null; audioFormat?: string | null; bitDepth?: number | null; sampleRateKhz?: number | null; lossless?: boolean; hiRes?: boolean } }) {
  const label = formatQualityLabel(track);
  const cls = track.hiRes ? 'studio-q-pill is-hires' : track.lossless ? 'studio-q-pill is-lossless' : !track.fileId ? 'studio-q-pill is-preview' : 'studio-q-pill';
  return <span className={cls}>{label}</span>;
}

export async function playAlbumByWorkId(workId: string): Promise<boolean> {
  try {
    const collected: StudioTrack[] = [];
    let offset = 0;
    for (;;) {
      const d = await api<TracksResponse>(`/music/tracks?workId=${encodeURIComponent(workId)}&limit=250&offset=${offset}`);
      collected.push(...d.items);
      if (collected.length >= d.filteredTotal || !d.items.length) break;
      offset = collected.length;
    }
    if (collected.length) {
      return await playMusicQueue(collected.map(studioTrackToPlayable), 0);
    }
    toast('No streamable audio files found for this album yet. Scan your music folder or check path mapping in Settings.');
    return false;
  } catch (e) {
    toast((e as Error).message);
    return false;
  }
}

const FOCUS_PAGE_SIZE = 100;

function FocusTracksView({
  heading = 'Your Tracks',
  initialGenre,
  totalAlbums,
  standaloneSinglesNode,
}: {
  heading?: string;
  initialGenre?: string;
  totalAlbums?: number;
  standaloneSinglesNode?: ReactNode;
} = {}) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const cur = useMusicPreview();
  const likes = useMusicLikes();
  const [mode, setMode] = useState<'all' | 'singles'>('all');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [quality, setQuality] = useState<'all' | 'hires' | 'lossless' | 'lossy'>('all');
  const [likedOnly, setLikedOnly] = useState(false);
  const [unplayedOnly, setUnplayedOnly] = useState(false);
  const [genre, setGenre] = useState<string | null>(initialGenre ?? null);
  useEffect(() => {
    if (initialGenre) setGenre(initialGenre);
  }, [initialGenre]);
  const [sort, setSort] = useState<'recent' | 'title' | 'artist' | 'album' | 'year' | 'plays' | 'quality'>('recent');
  const [extraItems, setExtraItems] = useState<StudioTrack[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [playAllBusy, setPlayAllBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);

  const baseQs = useMemo(() => {
    const p = new URLSearchParams({ sort });
    if (debouncedQ) p.set('q', debouncedQ);
    if (quality !== 'all') p.set('quality', quality);
    if (likedOnly) p.set('liked', 'true');
    if (unplayedOnly) p.set('unplayed', 'true');
    if (genre) p.set('genre', genre);
    return p.toString();
  }, [debouncedQ, quality, likedOnly, unplayedOnly, genre, sort]);

  const baseQsRef = useRef(baseQs);
  baseQsRef.current = baseQs;

  useEffect(() => {
    setExtraItems([]);
    setMoreError(null);
    setLoadingMore(false);
  }, [baseQs]);

  const { data, error, reload } = useApi<TracksResponse>(
    mode === 'all' ? `/music/tracks?${baseQs}&limit=${FOCUS_PAGE_SIZE}&offset=0` : null,
    ['activity'],
  );
  const items = useMemo(() => {
    const first = data?.items ?? [];
    if (!extraItems.length) return first;
    const seen = new Set(first.map((t) => t.fileId));
    return [...first, ...extraItems.filter((t) => !seen.has(t.fileId))];
  }, [data?.items, extraItems]);
  const queue = useMemo(() => items.map(studioTrackToPlayable), [items]);
  const hasActiveFilters = Boolean(debouncedQ || quality !== 'all' || likedOnly || unplayedOnly || genre);

  const loadMore = async () => {
    if (!data || loadingMore || items.length >= data.filteredTotal) return;
    setLoadingMore(true);
    setMoreError(null);
    const reqQs = baseQs;
    try {
      const next = await api<TracksResponse>(`/music/tracks?${reqQs}&limit=${FOCUS_PAGE_SIZE}&offset=${items.length}`);
      if (reqQs !== baseQsRef.current) return;
      if (next.items.length) {
        setExtraItems((prev) => [...prev, ...next.items]);
      }
    } catch (e) {
      if (reqQs !== baseQsRef.current) return;
      setMoreError((e as Error).message);
    } finally {
      if (reqQs === baseQsRef.current) setLoadingMore(false);
    }
  };

  const playAll = async (shuffled = false) => {
    if (!queue.length || playAllBusy) return;
    const reqQs = baseQs;
    if (!data || data.filteredTotal <= items.length) {
      void playMusicQueue(shuffled ? shuffleCopy(queue) : queue, 0);
      return;
    }
    setPlayAllBusy(true);
    try {
      const collected = [...items];
      const seen = new Set(collected.map((t) => t.fileId));
      const cap = Math.min(data.filteredTotal, 2000);
      while (collected.length < cap) {
        const next = await api<TracksResponse>(`/music/tracks?${reqQs}&limit=250&offset=${collected.length}`);
        if (reqQs !== baseQsRef.current) return;
        if (!next.items.length) break;
        for (const t of next.items) {
          if (!seen.has(t.fileId)) {
            seen.add(t.fileId);
            collected.push(t);
          }
        }
        if (collected.length >= next.filteredTotal) break;
      }
      if (reqQs !== baseQsRef.current) return;
      const fullQueue = collected.map(studioTrackToPlayable);
      void playMusicQueue(shuffled ? shuffleCopy(fullQueue) : fullQueue, 0);
    } catch (e) {
      if (reqQs === baseQsRef.current) toast((e as Error).message);
    } finally {
      setPlayAllBusy(false);
    }
  };

  return (
    <div className="studio-section">
      <div className="studio-section-head">
        <div>
          <h1 className="studio-h1">{heading}</h1>
          <p className="muted" style={{ fontSize: 13, marginTop: 2 }}>
            {mode === 'singles'
              ? 'Individually tracked single songs (including wanted singles)'
              : data
                ? `${data.filteredTotal.toLocaleString()} of ${data.total.toLocaleString()} playable songs`
                : 'Loading library…'}
          </p>
        </div>
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          {standaloneSinglesNode && (
            <div className="chips" role="group" aria-label="Songs scope">
              <button type="button" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>All songs</button>
              <button type="button" aria-pressed={mode === 'singles'} onClick={() => setMode('singles')}>Standalone singles</button>
            </div>
          )}
          {mode === 'all' && (
            <>
              <button type="button" className="pill pill-brand pill-sm" disabled={!queue.length || playAllBusy} onClick={() => void playAll(false)}>
                <Icon.play /> {playAllBusy ? 'Loading…' : 'Play all'}
              </button>
              <button type="button" className="pill pill-glass pill-sm" disabled={!queue.length || playAllBusy} onClick={() => void playAll(true)}>
                ⇄ Shuffle
              </button>
            </>
          )}
        </div>
      </div>

      {mode === 'singles' && standaloneSinglesNode ? (
        standaloneSinglesNode
      ) : (
        <>
          <div className="studio-focus-controls">
            <div className="studio-search-box">
              <Icon.search />
              <input
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Filter songs, artists, albums…"
                aria-label="Filter library tracks"
              />
            </div>
            <select
              className="studio-select"
              aria-label="Sort tracks"
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
            >
              <option value="recent">Recently added</option>
              <option value="title">Title (A–Z)</option>
              <option value="artist">Artist (A–Z)</option>
              <option value="album">Album</option>
              <option value="plays">Most played</option>
              <option value="quality">Highest quality</option>
              <option value="year">Release year</option>
            </select>
          </div>

          <div className="chips chips-scroll" role="group" aria-label="Focus filters" style={{ marginBottom: '0.85rem' }}>
            <button type="button" aria-pressed={quality === 'all' && !likedOnly && !unplayedOnly && !genre} onClick={() => { setQuality('all'); setLikedOnly(false); setUnplayedOnly(false); setGenre(null); }}>
              All{data ? ` (${data.total.toLocaleString()})` : ''}
            </button>
            <button type="button" aria-pressed={quality === 'hires'} onClick={() => setQuality(quality === 'hires' ? 'all' : 'hires')}>
              ✦ Hi-Res 24-bit{data ? ` (${data.facets.hiresCount.toLocaleString()})` : ''}
            </button>
            <button type="button" aria-pressed={quality === 'lossless'} onClick={() => setQuality(quality === 'lossless' ? 'all' : 'lossless')}>
              Lossless{data ? ` (${data.facets.losslessCount.toLocaleString()})` : ''}
            </button>
            <button type="button" aria-pressed={quality === 'lossy'} onClick={() => setQuality(quality === 'lossy' ? 'all' : 'lossy')}>
              Lossy
            </button>
            <button type="button" aria-pressed={likedOnly} onClick={() => setLikedOnly((v) => !v)}>
              ♥ Liked{data ? ` (${data.facets.likedCount.toLocaleString()})` : ''}
            </button>
            <button type="button" aria-pressed={unplayedOnly} onClick={() => setUnplayedOnly((v) => !v)}>
              Unplayed{data ? ` (${data.facets.unplayedCount.toLocaleString()})` : ''}
            </button>
            {(data?.facets.genres ?? []).slice(0, 8).map((g) => (
              <button key={g} type="button" aria-pressed={genre === g} onClick={() => setGenre(genre === g ? null : g)}>
                {g}
              </button>
            ))}
          </div>

          {error ? (
            <div className="panel" style={{ padding: '1.25rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span className="s-problem">{error}</span>
              <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
            </div>
          ) : !data ? (
            <p className="muted">Loading tracks…</p>
          ) : items.length === 0 ? (
            <div className="panel" style={{ padding: '1.5rem', textAlign: 'center' }}>
              {data.total === 0 ? (
                <>
                  <p style={{ margin: '0 0 0.5rem', fontWeight: 600 }}>
                    {totalAlbums && totalAlbums > 0
                      ? `No playable audio files linked yet across your ${totalAlbums.toLocaleString()} albums.`
                      : 'No playable songs in your library yet.'}
                  </p>
                  <p className="muted" style={{ maxWidth: 560, margin: '0 auto 1rem', fontSize: 13 }}>
                    {totalAlbums && totalAlbums > 0
                      ? 'Your albums are in the catalog, but no local audio files (.flac, .mp3, .m4a, .opus, etc.) are linked yet — scan your music folder or check imported folder path mappings in Settings.'
                      : 'Import your music folder or add albums to start playing your library here.'}
                  </p>
                  {admin && (
                    <div className="toolbar" style={{ justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <a className="pill pill-brand pill-sm" href="#/library-import?kind=music">Import music folder</a>
                      <a className="pill pill-glass pill-sm" href="#/settings">Check folders &amp; path mapping</a>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="muted" style={{ marginBottom: hasActiveFilters ? '0.75rem' : 0 }}>No tracks match these filters.</p>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      onClick={() => { setQ(''); setQuality('all'); setLikedOnly(false); setUnplayedOnly(false); setGenre(null); }}
                    >
                      Clear filters
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
        <>
          <div className="studio-table-wrap">
            <table className="studio-table">
              <thead>
                <tr>
                  <th style={{ width: 38 }}>#</th>
                  <th>Title</th>
                  <th className="studio-col-album">Album</th>
                  <th className="studio-col-format">Format</th>
                  <th className="studio-col-plays" style={{ textAlign: 'right' }}>Plays</th>
                  <th style={{ width: 36, textAlign: 'center' }} aria-label="Like">♥</th>
                  <th style={{ width: 58, textAlign: 'right' }}>Time</th>
                  <th style={{ width: 112 }} aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((t, idx) => {
                  const pt = studioTrackToPlayable(t);
                  const active = cur?.key === pt.key;
                  const playing = active && cur.playing;
                  const liked = isTrackLiked(likes, pt);
                  return (
                    <tr
                      key={t.fileId}
                      className={active ? 'is-active' : undefined}
                      onClick={() => void playMusicQueue(queue, idx)}
                    >
                      <td className="studio-td-num">
                        {playing ? (
                          <span className="studio-eq-bars" aria-label="Playing">
                            <i /><i /><i />
                          </span>
                        ) : (
                          <span>{idx + 1}</span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="studio-track-cell studio-title-play-btn"
                          aria-label={`Play ${t.title} by ${t.artistName}`}
                          onClick={(e) => { e.stopPropagation(); void playMusicQueue(queue, idx); }}
                        >
                          {t.coverUrl ? (
                            <img className="studio-track-art" src={img(t.coverUrl, { w: 96 })} alt="" loading="lazy" />
                          ) : (
                            <span className="studio-track-art studio-track-art-ph" aria-hidden="true">♪</span>
                          )}
                          <span className="studio-track-text">
                            <strong className={active ? 'studio-accent-text' : undefined}>{t.title}</strong>
                            <small className="muted">{t.artistName}</small>
                          </span>
                        </button>
                      </td>
                      <td className="studio-col-album muted">{t.albumTitle ?? 'Single'}</td>
                      <td className="studio-col-format"><QualityPill track={t} /></td>
                      <td className="studio-col-plays muted tabular-nums" style={{ textAlign: 'right' }}>{t.plays || '—'}</td>
                      <td style={{ textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`studio-heart-btn${liked ? ' is-liked' : ''}`}
                          aria-pressed={liked}
                          aria-label={liked ? `Remove ${t.title} from Liked Songs` : `Like ${t.title}`}
                          onClick={() => void toggleTrackLike(pt)}
                        >
                          {liked ? '♥' : '♡'}
                        </button>
                      </td>
                      <td className="muted tabular-nums" style={{ textAlign: 'right' }}>{fmtDur(t.durationMs)}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="studio-row-actions">
                          <button type="button" className="queue-icon-btn" title="Play next" aria-label={`Play ${t.title} next`} onClick={() => playNextInQueue(pt)}>↷</button>
                          <button type="button" className="queue-icon-btn" title="Add to queue" aria-label={`Add ${t.title} to queue`} onClick={() => addToMusicQueue(pt)}>+</button>
                          <AddToPlaylistButton
                            compact
                            track={{
                              workId: t.workId,
                              fileId: t.fileId,
                              mbid: t.mbid,
                              albumMbid: t.albumMbid,
                              title: t.title,
                              artistName: t.artistName,
                              albumTitle: t.albumTitle,
                              coverUrl: t.coverUrl,
                              durationMs: t.durationMs,
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {moreError && (
            <p className="s-problem" style={{ textAlign: 'center', fontSize: 12, marginTop: 8 }}>{moreError}</p>
          )}
          {data.filteredTotal > items.length && (
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: '1rem' }}>
              <button type="button" className="pill pill-glass pill-sm" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? 'Loading more…' : `Show more (${items.length} / ${data.filteredTotal})`}
              </button>
            </div>
          )}
        </>
          )}
        </>
      )}
    </div>
  );
}

export function OfflinePinButton({
  kind,
  id,
  mbid,
  bundleKey,
  size = 'sm',
  disabled = false,
}: {
  kind: 'playlist' | 'album' | 'liked';
  id?: string;
  mbid?: string;
  bundleKey: string;
  size?: 'sm' | 'lg';
  disabled?: boolean;
}) {
  const off = useMusicOffline();
  const pinned = Boolean(off.bundles[bundleKey]);
  const active = off.activeJob?.bundleKey === bundleKey ? off.activeJob : null;
  const busyOther = Boolean(off.activeJob && off.activeJob.bundleKey !== bundleKey);
  if (!off.supported) return null;

  // Keep Remove enabled for already-downloaded collections even when offline or empty.
  const isDisabled = Boolean(active) || busyOther || (!pinned && (disabled || !off.isOnline || !off.canPin));
  const titleText = pinned
    ? 'Click to remove offline download'
    : !off.canPin
      ? (off.swStatus === 'needs-reload'
        ? 'Reload the app once to activate offline downloads'
        : off.swStatus === 'failed'
          ? `Offline service worker failed: ${off.swError ?? 'reload to retry'}`
          : 'Activating offline service worker…')
      : `Download for offline playback (${STREAM_PROFILE_LABELS[off.profile]})`;

  return (
    <button
      type="button"
      className={`pill ${pinned ? 'pill-white' : 'pill-glass'} pill-${size}`}
      disabled={isDisabled}
      aria-pressed={pinned}
      title={titleText}
      onClick={() => {
        if (pinned) void unpinOfflineBundle(bundleKey);
        else void pinOfflineBundle({ kind, id, mbid });
      }}
    >
      {active
        ? (active.total > 0 ? `↓ ${active.done}/${active.total}` : '↓ Preparing…')
        : pinned
          ? '↓ Downloaded'
          : '↓ Offline'}
    </button>
  );
}

function OfflineDownloadsView() {
  const off = useMusicOffline();
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  const bundles = useMemo(
    () => Object.values(off.bundles).sort((a, b) => Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt)),
    [off.bundles],
  );
  const totalBytes = useMemo(() => computeOfflineUsedBytes(off.bundles), [off.bundles]);
  const totalTracks = Object.keys(off.cachedFileUrls).length;
  const budgetPct = off.budgetBytes > 0 ? Math.min(100, Math.round((totalBytes / off.budgetBytes) * 100)) : 0;
  const overBudget = off.budgetBytes > 0 && totalBytes > off.budgetBytes;

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
    let alive = true;
    void navigator.storage.estimate().then((est) => {
      if (alive && typeof est.usage === 'number' && typeof est.quota === 'number') {
        setQuota({ usage: est.usage, quota: est.quota });
      }
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [bundles.length, totalBytes]);

  return (
    <div className="studio-section">
      <div className="studio-section-head">
        <div>
          <h1 className="studio-h1">Offline Downloads</h1>
          <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>
            Pin playlists, albums, or Liked Songs to this device — audio, waveforms, EBU R128 loudness, cover art, and synced lyrics all work offline.
          </p>
        </div>
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className={`studio-q-pill ${off.isOnline ? 'is-lossless' : 'is-preview'}`}>
            {off.isOnline ? '● Online' : '○ Offline Mode'}
          </span>
          <label className="eq-inline-select">
            <span className="muted">Download quality</span>
            <select
              className="player-xfade-select"
              aria-label="Offline download audio quality"
              value={off.profile}
              onChange={(e) => setOfflineProfile(e.target.value as OfflineProfile)}
            >
              <option value="high">{STREAM_PROFILE_LABELS.high}</option>
              <option value="medium">{STREAM_PROFILE_LABELS.medium}</option>
              <option value="low">{STREAM_PROFILE_LABELS.low}</option>
              <option value="original">{STREAM_PROFILE_LABELS.original}</option>
            </select>
          </label>
          <label className="eq-inline-select">
            <span className="muted">Storage cap</span>
            <select
              className="player-xfade-select"
              aria-label="Offline audio storage budget cap"
              value={String(off.budgetBytes)}
              onChange={(e) => setOfflineBudget(Number(e.target.value))}
            >
              {OFFLINE_BUDGET_PRESETS.map((p) => (
                <option key={p.bytes} value={String(p.bytes)}>{p.label}</option>
              ))}
            </select>
          </label>
          {off.budgetBytes > 0 && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={off.autoEvict}
                onChange={(e) => setOfflineAutoEvict(e.target.checked)}
              />
              <span className="muted">Auto-evict oldest</span>
            </label>
          )}
        </div>
      </div>

      {!off.supported ? (
        <div className="panel" style={{ padding: '1rem 1.25rem', marginBottom: '1rem' }}>
          <p className="s-problem" style={{ margin: 0 }}>
            Offline caching requires a secure HTTPS (or localhost) context with browser Cache Storage enabled.
          </p>
        </div>
      ) : off.swStatus !== 'ready' && (
        <div className="panel" style={{ padding: '0.9rem 1.15rem', marginBottom: '1rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <p className={off.swStatus === 'failed' ? 's-problem' : 'muted'} style={{ margin: 0, fontSize: 13 }}>
            {off.swStatus === 'needs-reload'
              ? 'Offline service worker is installed — reload once to take control and enable offline downloads.'
              : off.swStatus === 'failed'
                ? `Couldn’t register the offline service worker${off.swError ? ` (${off.swError})` : ''}. Reload or check browser PWA permissions.`
                : 'Activating offline service worker…'}
          </p>
          {(off.swStatus === 'needs-reload' || off.swStatus === 'failed') && (
            <button type="button" className="pill pill-white pill-sm" onClick={() => window.location.reload()}>
              Reload app
            </button>
          )}
        </div>
      )}

      <div className="stat-strip" style={{ marginBottom: '1.25rem' }}>
        <div className="stat-tile"><strong>{bundles.length}</strong><small>Downloaded collections</small></div>
        <div className="stat-tile"><strong>{totalTracks}</strong><small>Offline tracks ready</small></div>
        <div className="stat-tile">
          <strong className={overBudget ? 's-problem' : undefined}>{bytes(totalBytes)}</strong>
          <small>{off.budgetBytes > 0 ? `of ${bytes(off.budgetBytes)} cap (${budgetPct}%)` : 'Audio cache size'}</small>
        </div>
        <div className="stat-tile">
          <strong>{quota ? bytes(quota.usage) : '—'}</strong>
          <small>{quota ? `Browser storage (${bytes(quota.quota)} max)` : 'Browser storage'}</small>
        </div>
      </div>

      {off.budgetBytes > 0 && (
        <div className="panel" style={{ padding: '0.8rem 1.15rem', marginBottom: '1.25rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', fontSize: 12.5 }}>
            <span>
              Offline storage budget · <strong>{bytes(totalBytes)}</strong> / {bytes(off.budgetBytes)}
            </span>
            <span className={overBudget ? 's-problem' : 'muted'}>
              {overBudget
                ? 'Over budget — unpin a collection or raise cap'
                : off.autoEvict
                  ? 'Auto-evicts oldest collection when full'
                  : 'Manual cleanup when full'}
            </span>
          </div>
          <div className="audio-analysis-bar" role="progressbar" aria-valuenow={budgetPct} aria-valuemin={0} aria-valuemax={100}>
            <div
              className="audio-analysis-bar-fill"
              style={{
                width: `${budgetPct}%`,
                background: overBudget ? 'var(--bad, #f87171)' : budgetPct >= 85 ? 'var(--warn, #fbbf24)' : undefined,
              }}
            />
          </div>
        </div>
      )}

      {off.outbox.length > 0 && (
        <div className="panel" style={{ padding: '0.9rem 1.15rem', marginBottom: '1.25rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <strong>{off.outbox.length} queued offline {off.outbox.length === 1 ? 'play' : 'plays'}</strong>
            <p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>
              {off.isOnline
                ? 'Ready to sync into your listening history and ListenBrainz.'
                : 'Will automatically sync once this device reconnects.'}
            </p>
          </div>
          {off.isOnline && (
            <button type="button" className="pill pill-white pill-sm" disabled={off.flushingOutbox} onClick={() => void flushOfflineScrobbles(false)}>
              {off.flushingOutbox ? 'Syncing…' : 'Sync plays now'}
            </button>
          )}
        </div>
      )}

      {off.activeJob && (
        <div className="panel" style={{ padding: '0.9rem 1.15rem', marginBottom: '1.25rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between' }}>
            <strong>Downloading “{off.activeJob.title}”…</strong>
            <span className="muted tabular-nums">{off.activeJob.done} / {off.activeJob.total} tracks</span>
          </div>
          <div className="audio-analysis-bar">
            <div
              className="audio-analysis-bar-fill"
              style={{ width: `${Math.round((off.activeJob.done / Math.max(1, off.activeJob.total)) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {bundles.length === 0 ? (
        <div className="panel" style={{ padding: '1.75rem', textAlign: 'center' }}>
          <p className="muted" style={{ marginBottom: '0.9rem' }}>
            Nothing downloaded yet. Open Liked Songs, any Playlist, or any Album and tap <strong>↓ Offline</strong> — or pin your Liked Songs right now.
          </p>
          {off.canPin && off.isOnline && (
            <button type="button" className="pill pill-brand pill-sm" onClick={() => void pinOfflineBundle({ kind: 'liked' })}>
              ↓ Download Liked Songs
            </button>
          )}
        </div>
      ) : (
        <div className="offline-bundle-grid">
          {bundles.map((b) => {
            const queue: PlayableTrack[] = b.tracks.map((t) => ({
              key: t.key,
              title: t.title,
              artist: t.artist,
              album: t.album ?? null,
              coverUrl: t.coverUrl ?? null,
              fileId: t.fileId,
              workId: t.workId ?? null,
              mbid: t.mbid ?? null,
              albumMbid: t.albumMbid ?? null,
              durationMs: t.durationMs ?? null,
              audioFormat: t.audioFormat ?? null,
              bitDepth: t.bitDepth ?? null,
              sampleRateKhz: t.sampleRateKhz ?? null,
              bitrateKbps: t.bitrateKbps ?? null,
              offlineStreamUrl: t.streamUrl,
            }));
            return (
              <div key={b.bundleKey} className="offline-bundle-card panel">
                <div className="offline-bundle-top">
                  {b.kind === 'liked' ? (
                    <span className="studio-pl-thumb studio-liked-art" aria-hidden="true">♥</span>
                  ) : b.coverUrl ? (
                    <img className="studio-pl-thumb" src={img(b.coverUrl, { w: 120 })} alt="" />
                  ) : (
                    <span className="studio-pl-thumb studio-track-art-ph" aria-hidden="true">♪</span>
                  )}
                  <div className="offline-bundle-meta">
                    <strong>{b.title}</strong>
                    <small className="muted">
                      {b.tracks.length} {b.tracks.length === 1 ? 'track' : 'tracks'} · {bytes(b.bytesCached)} · {STREAM_PROFILE_LABELS[b.profile]}
                    </small>
                  </div>
                </div>
                <div className="toolbar" style={{ gap: 8, marginTop: '0.75rem', flexWrap: 'wrap' }}>
                  <button type="button" className="pill pill-brand pill-sm" onClick={() => void playMusicQueue(queue, 0)}>
                    <Icon.play /> Play offline
                  </button>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void playMusicQueue(shuffleCopy(queue), 0)}>
                    ⇄ Shuffle
                  </button>
                  <button type="button" className="link-btn s-problem" style={{ marginLeft: 'auto' }} onClick={() => void unpinOfflineBundle(b.bundleKey)}>
                    Remove
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LikedSongsView() {
  const me = useMe();
  const canAcquire = canDo(me, 'admin') || canDo(me, 'request');
  const cur = useMusicPreview();
  const { data, error, reload } = useApi<{ items: MusicLikeItem[]; total: number }>('/music/likes?kind=track', ['activity']);
  const [filter, setFilter] = useState('');
  const [acquiring, setAcquiring] = useState(false);
  const all = data?.items ?? [];
  const missingCount = useMemo(() => all.filter((x) => !x.fileId && (x.mbid || x.albumMbid)).length, [all]);
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((x) => `${x.title} ${x.artistName ?? ''} ${x.albumTitle ?? ''}`.toLowerCase().includes(q));
  }, [all, filter]);
  const queue = useMemo(() => filtered.map(likeToPlayable), [filtered]);

  async function acquireMissingLiked() {
    setAcquiring(true);
    try {
      const res = await api<{ queued: number; requested: number; skipped: number; errors?: string[] }>('/music/likes/acquire-missing', { method: 'POST', json: {} });
      const parts: string[] = [];
      if (res.queued) parts.push(`${res.queued} queued`);
      if (res.requested) parts.push(`${res.requested} requested`);
      if (res.skipped) parts.push(`${res.skipped} skipped`);
      if (res.errors?.length) parts.push(`${res.errors.length} failed (${res.errors[0]})`);
      toast(parts.length ? `Liked Songs: ${parts.join(', ')}` : 'No new missing liked songs to acquire');
      reload();
    } catch (err) {
      toast((err as Error).message || 'Could not acquire missing liked songs');
    } finally {
      setAcquiring(false);
    }
  }

  return (
    <div className="studio-section">
      <div className="studio-hero studio-hero-liked">
        <div className="studio-hero-art studio-liked-art" aria-hidden="true">♥</div>
        <div className="studio-hero-meta">
          <h1 className="studio-h1">Liked Songs</h1>
          <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>
            {all.length} {all.length === 1 ? 'song' : 'songs'} · Synced to your Muse profile
          </p>
          <div className="toolbar" style={{ gap: 8, marginTop: '0.85rem', flexWrap: 'wrap' }}>
            <button type="button" className="pill pill-brand pill-sm" disabled={!queue.length} onClick={() => void playMusicQueue(queue, 0)}>
              <Icon.play /> Play
            </button>
            <button type="button" className="pill pill-glass pill-sm" disabled={!queue.length} onClick={() => void playMusicQueue(shuffleCopy(queue), 0)}>
              ⇄ Shuffle
            </button>
            <OfflinePinButton kind="liked" bundleKey="liked" disabled={!all.some((x) => Boolean(x.fileId))} />
            {canAcquire && missingCount > 0 && (
              <button type="button" className="pill pill-glass pill-sm" disabled={acquiring} onClick={() => void acquireMissingLiked()}>
                {acquiring ? 'Acquiring…' : `↓ Acquire missing (${missingCount})`}
              </button>
            )}
          </div>
        </div>
      </div>

      {all.length > 0 && (
        <div className="studio-search-box" style={{ maxWidth: 340, marginBottom: '0.85rem' }}>
          <Icon.search />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter liked songs…"
            aria-label="Filter liked songs"
          />
        </div>
      )}

      {error ? (
        <div className="panel" style={{ padding: '1.25rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span className="s-problem">{error}</span>
          <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
        </div>
      ) : !data ? (
        <p className="muted">Loading liked songs…</p>
      ) : filtered.length === 0 ? (
        <div className="panel" style={{ padding: '1.5rem', textAlign: 'center' }}>
          <p className="muted">{all.length === 0 ? 'Tap ♡ on any track in the Focus Library, playlists, or player bar to build your Liked Songs.' : 'No liked songs match your filter.'}</p>
        </div>
      ) : (
        <div className="studio-table-wrap">
          <table className="studio-table">
            <thead>
              <tr>
                <th style={{ width: 38 }}>#</th>
                <th>Title</th>
                <th className="studio-col-album">Album</th>
                <th className="studio-col-format">Format</th>
                <th style={{ width: 36, textAlign: 'center' }}>♥</th>
                <th style={{ width: 58, textAlign: 'right' }}>Time</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item, idx) => {
                const pt = likeToPlayable(item);
                const active = cur?.key === pt.key;
                return (
                  <tr key={item.targetId} className={active ? 'is-active' : undefined} onClick={() => void playMusicQueue(queue, idx)}>
                    <td className="studio-td-num">{idx + 1}</td>
                    <td>
                      <button
                        type="button"
                        className="studio-track-cell studio-title-play-btn"
                        aria-label={`Play ${item.title} by ${item.artistName ?? 'Unknown artist'}`}
                        onClick={(e) => { e.stopPropagation(); void playMusicQueue(queue, idx); }}
                      >
                        {item.coverUrl ? (
                          <img className="studio-track-art" src={img(item.coverUrl, { w: 96 })} alt="" loading="lazy" />
                        ) : (
                          <span className="studio-track-art studio-track-art-ph" aria-hidden="true">♪</span>
                        )}
                        <span className="studio-track-text">
                          <strong className={active ? 'studio-accent-text' : undefined}>
                            {item.title}
                            {item.explicit && (
                              <span className="spotify-explicit-badge" title="Explicit content" aria-label="Explicit">E</span>
                            )}
                          </strong>
                          <small className="muted">{item.artistName ?? 'Unknown artist'}</small>
                        </span>
                      </button>
                    </td>
                    <td className="studio-col-album muted">{item.albumTitle ?? '—'}</td>
                    <td className="studio-col-format">
                      {(() => {
                        const spTrackUrl = !item.fileId ? (item.spotifyUrl ?? spotifyTrackUrlFromTargetId(item.targetId)) : null;
                        if (spTrackUrl) {
                          return (
                            <a
                              className="spotify-open-link spotify-open-link-compact"
                              href={spTrackUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <SpotifyMark size={21} tone="green" />
                              <span>Open on Spotify ↗</span>
                            </a>
                          );
                        }
                        return <QualityPill track={item} />;
                      })()}
                    </td>
                    <td style={{ textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="studio-heart-btn is-liked"
                        aria-label={`Remove ${item.title} from Liked Songs`}
                        onClick={() => void api(`/music/likes/track/${encodeURIComponent(item.targetId)}`, { method: 'DELETE' }).then(() => reload()).catch((err) => toast((err as Error).message || 'Could not remove like'))}
                      >
                        ♥
                      </button>
                    </td>
                    <td className="muted tabular-nums" style={{ textAlign: 'right' }}>{fmtDur(item.durationMs)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function InlinePlaylistView({ playlistId, onDeleted, onChanged }: { playlistId: string; onDeleted: () => void; onChanged: () => void }) {
  const me = useMe();
  const cur = useMusicPreview();
  const likes = useMusicLikes();
  const canAcquire = canDo(me, 'admin') || canDo(me, 'request');
  const { data: rawPl, error, reload } = useApi<PlaylistDetail>(`/music/playlists/${encodeURIComponent(playlistId)}`, ['activity']);
  const pl = rawPl && rawPl.id === playlistId ? rawPl : null;
  const [acquiring, setAcquiring] = useState(false);

  const queue = useMemo(() => (pl?.tracks ?? []).map(plTrackToPlayable), [pl?.tracks]);
  const missingCount = useMemo(() => (pl?.tracks ?? []).filter((t) => !t.fileId && (t.mbid || t.albumMbid)).length, [pl?.tracks]);

  if (error) {
    return (
      <div className="panel" style={{ padding: '1.25rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span className="s-problem">{error}</span>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!pl) return <p className="muted">Loading playlist…</p>;

  const togglePin = async () => {
    try {
      await api(`/music/playlists/${pl.id}/studio`, { method: 'PATCH', json: { pinned: !pl.pinned } });
      toast(pl.pinned ? `Unpinned “${pl.title}”.` : `Pinned “${pl.title}” to your Library rail.`);
      reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const setFolder = async () => {
    const next = window.prompt('Playlist folder name (leave blank to remove from folder):', pl.folderName ?? '');
    if (next === null) return;
    try {
      await api(`/music/playlists/${pl.id}/studio`, { method: 'PATCH', json: { folderName: next.trim() || null } });
      toast(next.trim() ? `Moved to folder “${next.trim()}”.` : 'Removed from folder.');
      reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const acquireMissing = async () => {
    setAcquiring(true);
    try {
      const r = await api<{ totalMissing: number; queued: number; requested?: number; skipped: number; errors: string[] }>(
        `/music/playlists/${pl.id}/acquire-missing`,
        { method: 'POST' },
      );
      const parts: string[] = [];
      if (r.queued > 0) parts.push(`Queued ${r.queued} ${r.queued === 1 ? 'track' : 'tracks'} for download`);
      if (r.requested && r.requested > 0) parts.push(`Submitted ${r.requested} ${r.requested === 1 ? 'request' : 'requests'} for approval`);
      if (r.errors.length > 0) parts.push(`${r.errors.length} failed (${r.errors[0]})`);
      toast(parts.length ? `${parts.join(' · ')}.` : 'No acquirable tracks with MusicBrainz IDs found.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setAcquiring(false);
    }
  };

  const moveTrack = async (from: number, to: number) => {
    if (to < 0 || to >= pl.tracks.length) return;
    const ids = pl.tracks.map((t) => t.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved!);
    try {
      await api(`/music/playlists/${pl.id}/reorder`, { method: 'PUT', json: { trackIds: ids } });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const removeTrack = async (trackId: string) => {
    try {
      await api(`/music/playlists/${pl.id}/tracks/${trackId}`, { method: 'DELETE' });
      reload();
      onChanged();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const deletePlaylist = async () => {
    if (!window.confirm(`Delete playlist “${pl.title}”?`)) return;
    try {
      await api(`/music/playlists/${pl.id}`, { method: 'DELETE' });
      toast(`Deleted “${pl.title}”.`);
      onChanged();
      onDeleted();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const copyShare = async () => {
    if (!pl.shareToken) return;
    const base = window.location.href.split('#')[0];
    const url = `${base}#/music?playlist=${encodeURIComponent(pl.shareToken)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Copied share link.');
    } catch {
      toast(url);
    }
  };

  return (
    <div className="studio-section">
      <div className="studio-hero">
        <div className={`studio-hero-art${pl.artwork.length >= 4 ? ' is-mosaic' : ''}`}>
          {pl.artwork.length >= 4 ? (
            pl.artwork.slice(0, 4).map((u, i) => <img key={i} src={img(u, { w: 180 })} alt="" />)
          ) : pl.artwork[0] ? (
            <img src={img(pl.artwork[0], { w: 300 })} alt="" />
          ) : (
            <span aria-hidden="true">♪</span>
          )}
        </div>
        <div className="studio-hero-meta">
          <span className="page-kicker kicker-music">
            {pl.collaborative ? 'Collaborative Playlist' : 'Playlist'}
            {pl.folderName ? ` · 📁 ${pl.folderName}` : ''}
            {pl.externalSource === 'spotify' ? ' · Imported from Spotify' : ''}
          </span>
          <h1 className="studio-h1">{pl.title}</h1>
          {pl.description && <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>{pl.description}</p>}
          <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            By {pl.ownerName} · {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
          </p>
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8, marginTop: '0.85rem' }}>
            <button type="button" className="pill pill-brand pill-sm" disabled={!queue.length} onClick={() => void playMusicQueue(queue, 0)}>
              <Icon.play /> Play
            </button>
            <button type="button" className="pill pill-glass pill-sm" disabled={!queue.length} onClick={() => void playMusicQueue(shuffleCopy(queue), 0)}>
              ⇄ Shuffle
            </button>
            <OfflinePinButton
              kind="playlist"
              id={pl.id}
              bundleKey={`playlist:${pl.id}`}
              disabled={!pl.tracks.some((t) => Boolean(t.fileId))}
            />
            {canAcquire && missingCount > 0 && (
              <button type="button" className="pill pill-white pill-sm" disabled={acquiring} onClick={() => void acquireMissing()}>
                {acquiring ? 'Acquiring…' : `+ Acquire missing (${missingCount})`}
              </button>
            )}
            {pl.canEdit && (
              <>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void togglePin()}>
                  {pl.pinned ? '📌 Pinned' : 'Pin to rail'}
                </button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void setFolder()}>
                  📁 {pl.folderName ? 'Change folder' : 'Folder'}
                </button>
              </>
            )}
            <a className="pill pill-glass pill-sm" href={`api/music/playlists/${pl.id}/export.m3u8`} download>
              Export .m3u8
            </a>
            {pl.externalSource === 'spotify' && pl.spotifyUrl && (
              <a
                className="spotify-open-link"
                href={pl.spotifyUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <SpotifyMark size={21} tone="green" />
                <span>Open on Spotify ↗</span>
              </a>
            )}
            {pl.shareToken && (
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyShare()}>
                Share link
              </button>
            )}
            {pl.canManage && (
              <button type="button" className="link-btn s-problem" onClick={() => void deletePlaylist()}>
                Delete
              </button>
            )}
          </div>
        </div>
      </div>

      {pl.tracks.length === 0 ? (
        <div className="panel" style={{ padding: '1.5rem', textAlign: 'center' }}>
          <p className="muted">This playlist is empty. Add songs from Focus Library, albums, or save your current Play Queue.</p>
        </div>
      ) : (
        <div className="studio-table-wrap">
          <table className="studio-table">
            <thead>
              <tr>
                <th style={{ width: 38 }}>#</th>
                <th>Title</th>
                <th className="studio-col-album">Album</th>
                <th className="studio-col-format">Status</th>
                <th style={{ width: 36, textAlign: 'center' }}>♥</th>
                <th style={{ width: 58, textAlign: 'right' }}>Time</th>
                {pl.canEdit && <th style={{ width: 92 }} aria-label="Reorder or remove" />}
              </tr>
            </thead>
            <tbody>
              {pl.tracks.map((t, idx) => {
                const pt = plTrackToPlayable(t);
                const active = cur?.key === pt.key;
                const liked = isTrackLiked(likes, pt);
                return (
                  <tr key={t.id} className={active ? 'is-active' : undefined} onClick={() => void playMusicQueue(queue, idx)}>
                    <td className="studio-td-num">{idx + 1}</td>
                    <td>
                      <button
                        type="button"
                        className="studio-track-cell studio-title-play-btn"
                        aria-label={`Play ${t.title} by ${t.artistName}`}
                        onClick={(e) => { e.stopPropagation(); void playMusicQueue(queue, idx); }}
                      >
                        {t.coverUrl ? (
                          <img className="studio-track-art" src={img(t.coverUrl, { w: 96 })} alt="" loading="lazy" />
                        ) : (
                          <span className="studio-track-art studio-track-art-ph" aria-hidden="true">♪</span>
                        )}
                        <span className="studio-track-text">
                          <strong className={active ? 'studio-accent-text' : undefined}>
                            {t.title}
                            {t.explicit && (
                              <span className="spotify-explicit-badge" title="Explicit content" aria-label="Explicit">E</span>
                            )}
                          </strong>
                          <small className="muted">{t.artistName}</small>
                        </span>
                      </button>
                    </td>
                    <td className="studio-col-album muted">{t.albumTitle ?? '—'}</td>
                    <td className="studio-col-format">
                      {!t.fileId && t.spotifyUrl ? (
                        <a
                          className="spotify-open-link spotify-open-link-compact"
                          href={t.spotifyUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <SpotifyMark size={21} tone="green" />
                          <span>Open on Spotify ↗</span>
                        </a>
                      ) : (
                        <span className={`studio-q-pill${t.fileId ? ' is-lossless' : ' is-preview'}`}>
                          {t.fileId ? 'Owned' : '30s preview'}
                        </span>
                      )}
                    </td>
                    <td style={{ textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className={`studio-heart-btn${liked ? ' is-liked' : ''}`}
                        aria-pressed={liked}
                        onClick={() => void toggleTrackLike(pt)}
                      >
                        {liked ? '♥' : '♡'}
                      </button>
                    </td>
                    <td className="muted tabular-nums" style={{ textAlign: 'right' }}>{fmtDur(t.durationMs)}</td>
                    {pl.canEdit && (
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="studio-row-actions">
                          <button type="button" className="queue-icon-btn" disabled={idx === 0} aria-label="Move up" onClick={() => void moveTrack(idx, idx - 1)}>↑</button>
                          <button type="button" className="queue-icon-btn" disabled={idx === pl.tracks.length - 1} aria-label="Move down" onClick={() => void moveTrack(idx, idx + 1)}>↓</button>
                          <button type="button" className="queue-icon-btn" aria-label="Remove track" onClick={() => void removeTrack(t.id)}>×</button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StudioRightPanel({ onClose }: { onClose: () => void }) {
  const cur = useMusicPreview();
  const likes = useMusicLikes();
  const [tab, setTab] = useState<'lyrics' | 'queue' | 'signal'>('lyrics');
  const accentRgb = useArtAccent(cur?.coverUrl, cur ? `${cur.artist}-${cur.album ?? cur.title}` : 'muse');
  const nowArtSrc = cur?.coverUrl ? img(cur.coverUrl, { w: 640 }) : null;
  const [nowArtFailed, onNowArtError] = useImageFailed(nowArtSrc);

  const playLikedQuick = async () => {
    try {
      const res = await api<{ items: MusicLikeItem[] }>('/music/likes?kind=track');
      if (res.items.length) {
        void playMusicQueue(res.items.map(likeToPlayable), 0);
        return;
      }
      const tr = await api<TracksResponse>('/music/tracks?limit=50');
      if (tr.items.length) void playMusicQueue(tr.items.map(studioTrackToPlayable), 0);
      else toast('Add some music to your library first.');
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <aside className="studio-context" aria-label="Now playing studio panel" style={{ ['--player-accent' as string]: accentRgb }}>
      <div className="studio-context-head">
        <div className="studio-seg" role="tablist" aria-label="Now playing view">
          <button type="button" role="tab" aria-selected={tab === 'lyrics'} onClick={() => setTab('lyrics')}>Lyrics</button>
          <button type="button" role="tab" aria-selected={tab === 'queue'} onClick={() => setTab('queue')}>
            Queue{cur && cur.queue.length > 1 ? ` (${cur.queue.length})` : ''}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'signal'} onClick={() => setTab('signal')}>Signal</button>
        </div>
        <button type="button" className="queue-icon-btn" aria-label="Collapse right panel" title="Collapse panel" onClick={onClose}>×</button>
      </div>

      {!cur ? (
        <div className="studio-context-empty">
          <div className="studio-empty-disc" aria-hidden="true">♪</div>
          <strong>Ready to listen</strong>
          <p className="muted" style={{ fontSize: 13 }}>
            Pick any track, album, playlist, or Smart Mix to see live karaoke lyrics, queue, and your audio signal path here.
          </p>
          <button type="button" className="pill pill-brand pill-sm" onClick={() => void playLikedQuick()}>
            <Icon.play /> Start listening
          </button>
        </div>
      ) : (
        <div className="studio-context-body">
          <div className={`studio-now-card${tab === 'lyrics' ? ' is-large' : ''}`}>
            <button type="button" className="studio-now-art-btn" onClick={() => togglePlayerStage(true)} title="Open Full-Screen Stage (F)">
              {nowArtSrc && !nowArtFailed ? (
                <img key={nowArtSrc} className="studio-now-art" src={nowArtSrc} alt="" onError={onNowArtError} />
              ) : (
                <span className="studio-now-art studio-track-art-ph">{cur.isLiveRadio ? '📻' : '♪'}</span>
              )}
            </button>
            <div className="studio-now-meta">
              <div className="studio-now-title-row">
                <strong>{cur.title}</strong>
                <button
                  type="button"
                  className={`studio-heart-btn${isTrackLiked(likes, cur) ? ' is-liked' : ''}`}
                  aria-pressed={isTrackLiked(likes, cur)}
                  onClick={() => void toggleTrackLike(cur)}
                >
                  {isTrackLiked(likes, cur) ? '♥' : '♡'}
                </button>
              </div>
              <small className="muted">{cur.artist}{cur.album ? ` · ${cur.album}` : ''}</small>
              <div className="toolbar" style={{ gap: 6, marginTop: 6 }}>
                <QualityPill track={{ ...cur, lossless: Boolean(cur.audioFormat && /flac|alac|wav/i.test(cur.audioFormat)), hiRes: Boolean((cur.bitDepth ?? 0) >= 24 || (cur.sampleRateKhz ?? 0) > 48) }} />
                <button type="button" className="link-btn" style={{ fontSize: 11 }} onClick={() => togglePlayerStage(true)}>Stage ⤢</button>
              </div>
            </div>
          </div>

          {tab === 'lyrics' && (
            <div className="studio-context-scroll studio-lyrics-scroll">
              <PlayerLyricsDrawer track={cur} currentTimeSec={cur.currentTimeSec} isFullTrack={cur.isFullTrack} inline hideTrack />
            </div>
          )}

          {tab === 'queue' && (
            <div className="studio-context-scroll">
              <PlayerQueueDrawer queue={cur.queue} currentIndex={cur.queueIndex} inline />
            </div>
          )}

          {tab === 'signal' && (() => {
            const analysis = cur.audioMeta?.analysis;
            const rg = resolveAppliedReplayGain(cur, cur.eq);
            const activeProfile = cur.url?.includes('profile=low')
              ? 'low'
              : cur.url?.includes('profile=medium')
                ? 'medium'
                : cur.url?.includes('profile=high')
                  ? 'high'
                  : 'original';
            const fmtCue = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
            const eqActive = Boolean(cur.eq && cur.eq.gains.some((g) => Math.abs(g) > 0.05));
            return (
              <div className="studio-context-scroll">
                <div className="studio-signal-path">
                  <div className="studio-signal-step">
                    <span className="studio-signal-dot is-cyan" />
                    <div>
                      <strong>Source &amp; Transport</strong>
                      <small className="muted">
                        {formatQualityLabel(cur)}
                        {cur.bitrateKbps ? ` · ${cur.bitrateKbps.toLocaleString()} kbps` : ''}
                        {cur.isFullTrack
                          ? ` · ${activeProfile === 'original' ? 'Direct Play (Bit-exact)' : `Transcode (${STREAM_PROFILE_LABELS[activeProfile]})`}`
                          : ' · Remote 30s Preview'}
                      </small>
                    </div>
                  </div>
                  <div className="studio-signal-step">
                    <span className="studio-signal-dot is-green" />
                    <div>
                      <strong>EBU R128 Loudness</strong>
                      <small className="muted">
                        {analysis?.trackLufs != null
                          ? `${analysis.trackLufs.toFixed(1)} LUFS${analysis.albumLufs != null ? ` · Album ${analysis.albumLufs.toFixed(1)} LUFS` : ''}${analysis.loudnessRange != null ? ` · LRA ${analysis.loudnessRange.toFixed(1)} LU` : ''}`
                          : cur.isFullTrack
                            ? 'Analyzing track loudness…'
                            : 'Preview stream'}
                      </small>
                      <small className="muted">
                        {rg.source === 'album'
                          ? `Applied Album Gain: ${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB + True-Peak Limiter (-1 dBFS)`
                          : rg.source === 'track'
                            ? `Applied Track Gain: ${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB + True-Peak Limiter (-1 dBFS)`
                            : rg.source === 'compressor'
                              ? 'Active · Dynamic leveling (pending EBU R128 scan)'
                              : 'Bypassed (Bit-faithful gain)'}
                      </small>
                    </div>
                  </div>
                  <div className="studio-signal-step">
                    <span className="studio-signal-dot is-violet" />
                    <div>
                      <strong>10-Band Web Audio EQ</strong>
                      <small className="muted">
                        {eqActive ? `Active (${cur.eq!.preset}) · 32 Hz – 16 kHz` : 'Flat · Transparent'}
                      </small>
                    </div>
                  </div>
                  <div className="studio-signal-step">
                    <span className="studio-signal-dot is-indigo" />
                    <div>
                      <strong>Transitions &amp; Track DNA</strong>
                      <small className="muted">
                        {cur.crossfadeSec === 'sweet'
                          ? 'Sweet Fades (Adaptive intro/outro overlap)'
                          : cur.crossfadeSec > 0
                            ? `Smooth Crossfade (${cur.crossfadeSec}s)`
                            : 'Gapless Preload'}
                      </small>
                      {analysis && (
                        <small className="muted">
                          {[
                            analysis.bpm != null ? `${Math.round(analysis.bpm)} BPM` : null,
                            analysis.musicalKey ? `Key ${analysis.musicalKey}` : null,
                            analysis.outroStartSec != null ? `Outro cue ${fmtCue(analysis.outroStartSec)}` : null,
                            analysis.waveformPeaks.length > 0 ? `${analysis.waveformPeaks.length}-bar waveform` : null,
                          ].filter(Boolean).join(' · ') || 'Waveform ready'}
                        </small>
                      )}
                    </div>
                  </div>
                  <div className="studio-signal-step">
                    <span className="studio-signal-dot is-white" />
                    <div>
                      <strong>Output Endpoint</strong>
                      <small className="muted">
                        {eqActive || rg.source !== 'bypass'
                          ? 'Muse Web Audio DSP · This Browser'
                          : 'Direct Browser Audio Output'}
                      </small>
                    </div>
                  </div>
                </div>
                <div className="toolbar" style={{ gap: 8, marginTop: '0.85rem' }}>
                  <button type="button" className="pill pill-glass pill-sm" onClick={togglePlayerEq}>Audio Engine &amp; EQ</button>
                  {cur.albumMbid && (
                    <Link to="/music/album/$mbid" params={{ mbid: cur.albumMbid }} className="pill pill-glass pill-sm">Open Album</Link>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </aside>
  );
}

export function MusicStudio({
  section,
  onSelectSection,
  selectedPlaylistId,
  onSelectPlaylist,
  addMusicNode,
  discoverNode,
  artistsNode,
  albumsNode,
  songsNode,
  listsNode,
  healthNode,
  homeExtraShelves,
  initialGenre,
}: {
  section: StudioSection;
  onSelectSection: (s: StudioSection) => void;
  selectedPlaylistId: string | null;
  onSelectPlaylist: (id: string) => void;
  addMusicNode: ReactNode;
  discoverNode: ReactNode;
  artistsNode: ReactNode;
  albumsNode: ReactNode;
  songsNode: ReactNode;
  listsNode: ReactNode;
  healthNode: ReactNode;
  homeExtraShelves: ReactNode;
  initialGenre?: string;
}) {
  const me = useMe();
  const cur = useMusicPreview();
  const likes = useMusicLikes();
  const offline = useMusicOffline();
  const offlineBundleCount = Object.keys(offline.bundles).length;
  const accentRgb = useArtAccent(cur?.coverUrl, cur ? `${cur.artist}-${cur.album ?? cur.title}` : 'muse');

  const [rightOpen, setRightOpen] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [creatingPl, setCreatingPl] = useState(false);
  const [newPlTitle, setNewPlTitle] = useState('');
  // In Muse 360 Desktop, Music always takes the whole window (one set of navigation, not two) with a way back to 360.
  const desktop = Boolean(desktopBridge());
  const [standaloneMode, setStandaloneMode] = useState(() => {
    if (typeof window === 'undefined') return false;
    return desktop || window.location.hash.includes('standalone=1') || window.matchMedia('(display-mode: standalone)').matches && window.location.hash.startsWith('#/music');
  });

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (standaloneMode) document.documentElement.dataset.musicStandalone = '1';
    else delete document.documentElement.dataset.musicStandalone;
    return () => { delete document.documentElement.dataset.musicStandalone; };
  }, [standaloneMode]);

  // Swap the active web app manifest to music.webmanifest while in Muse Music Studio so "Install App" launches directly into Music.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!link) return;
    const prevHref = link.getAttribute('href') || 'manifest.webmanifest';
    link.setAttribute('href', 'music.webmanifest');
    return () => { link.setAttribute('href', prevHref); };
  }, []);

  const { data: homeData } = useApi<StudioHomeResponse>('/music/studio/home', ['activity']);
  const { data: playlistsData, reload: reloadPlaylists } = useApi<{ playlists: SharedPlaylistSummary[] }>('/music/playlists', ['activity']);
  const playlists = playlistsData?.playlists ?? [];

  const createPlaylist = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPlTitle.trim()) return;
    try {
      const created = await api<{ id: string; title: string }>('/music/playlists', {
        method: 'POST',
        json: { title: newPlTitle.trim(), collaborative: true, isShared: true },
      });
      setNewPlTitle('');
      setCreatingPl(false);
      reloadPlaylists();
      onSelectPlaylist(created.id);
      toast(`Created playlist “${created.title}”.`);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const quickPlayPlaylist = async (id: string) => {
    try {
      const d = await api<PlaylistDetail>(`/music/playlists/${id}`);
      if (!d.tracks.length) {
        toast(`“${d.title}” has no tracks yet.`);
        return;
      }
      void playMusicQueue(d.tracks.map(plTrackToPlayable), 0);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const quickPlayLiked = async () => {
    try {
      const d = await api<{ items: MusicLikeItem[] }>('/music/likes?kind=track');
      if (!d.items.length) {
        toast('No liked songs yet — tap ♡ on any track to add one.');
        return;
      }
      void playMusicQueue(d.items.map(likeToPlayable), 0);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const quickPlayAlbum = (workId: string) => playAlbumByWorkId(workId);

  const openQuickTile = (tile: StudioHomeResponse['quickAccess'][number]) => {
    if (tile.kind === 'liked') onSelectSection('liked');
    else if (tile.kind === 'playlist') onSelectPlaylist(tile.id);
    else if (tile.mbid) window.location.hash = `#/music/album/${encodeURIComponent(tile.mbid)}`;
    else onSelectSection('albums');
  };

  const likedCount = likes.loaded ? likes.trackCount : (homeData?.stats.likedCount ?? 0);

  return (
    <div
      className={`music-studio${rightOpen ? ' has-right' : ''}${standaloneMode ? ' is-standalone' : ''}`}
      style={{ ['--player-accent' as string]: accentRgb }}
    >
      {/* Desktop app: the way back to Muse 360 sits in the window's title strip, above the columns. */}
      {desktop && <Link to="/" className="studio-back" aria-label="Back to Muse 360">‹ Muse 360</Link>}
      {/* COLUMN 1: LEFT LIBRARY RAIL */}
      <aside className="studio-rail" aria-label="Music navigation and library">
        {standaloneMode && (
          <div className="studio-rail-brand">
            {/* Same lockup as the Muse Music mobile apps: the brand wordmark with "music" in the spectrum gradient. */}
            <Logo height={desktop ? 26 : 18} music label="Muse Music" />
            {!desktop && (
              <button type="button" className="studio-switch-btn" onClick={() => setStandaloneMode(false)} title="Show Muse 360 top navigation">
                ⇄ 360
              </button>
            )}
          </div>
        )}

        <nav className="studio-rail-nav" aria-label="Music sections">
          {(
            [
              // The desktop app's sidebar already has a Home, so Music's own is Overview there.
              [null, [['home', desktopBridge() ? 'Overview' : 'Home'], ['discover', 'Discover'], ['dj', 'Radio & DJs'], ['radio', 'Live Radio']]],
              ['Library', [['artists', 'Artists'], ['albums', 'Albums'], ['songs', 'Songs'], ['lists', 'Lists & charts'], ['offline', 'Offline'], ['focus', 'Focus Library']]],
              ['More', [['wrapped', 'Muse Wrapped'], ['spotify', 'Import Spotify'], ['health', 'Health & Mobile']]],
            ] as const
          ).map(([group, items]) => (
            <div key={group ?? 'top'} className="studio-rail-group" role="group" aria-label={group ?? 'Listen'}>
              {group && <h2>{group}</h2>}
              {items.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`studio-rail-btn${section === id ? ' is-active' : ''}`}
                  aria-current={section === id ? 'page' : undefined}
                  onClick={() => onSelectSection(id)}
                >
                  <svg className="studio-rail-ico" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{RAIL_ICON[id]}</svg>
                  <span>{label}</span>
                  {id === 'offline' && offlineBundleCount > 0 && <span className="studio-rail-count">{offlineBundleCount}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="studio-rail-lib">
          <div className="studio-rail-lib-head">
            <span>Your library</span>
            <button
              type="button"
              className="queue-icon-btn"
              title="New playlist"
              aria-label="New playlist"
              onClick={() => setCreatingPl((v) => !v)}
            >
              +
            </button>
          </div>

          {creatingPl && (
            <form className="studio-new-pl" onSubmit={(e) => void createPlaylist(e)}>
              <input
                type="text"
                value={newPlTitle}
                onChange={(e) => setNewPlTitle(e.target.value)}
                placeholder="Playlist name…"
                autoFocus
              />
              <button type="submit" className="pill pill-brand pill-sm">Create</button>
            </form>
          )}

          <div className="studio-rail-list">
            <div
              className={`studio-pl-item${section === 'liked' ? ' is-active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => onSelectSection('liked')}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectSection('liked'); } }}
            >
              <span className="studio-pl-thumb studio-liked-art" aria-hidden="true">♥</span>
              <span className="studio-pl-text">
                <strong>Liked Songs</strong>
                <small className="muted">Pinned · {likedCount} {likedCount === 1 ? 'track' : 'tracks'}</small>
              </span>
              <button
                type="button"
                className="studio-pl-play"
                aria-label="Play Liked Songs"
                onClick={(e) => { e.stopPropagation(); void quickPlayLiked(); }}
              >
                ▶
              </button>
            </div>

            {playlists.map((p) => {
              const active = section === 'playlist' && selectedPlaylistId === p.id;
              return (
                <div
                  key={p.id}
                  className={`studio-pl-item${active ? ' is-active' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectPlaylist(p.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectPlaylist(p.id); } }}
                >
                  {p.artwork[0] ? (
                    <img className="studio-pl-thumb" src={img(p.artwork[0], { w: 96 })} alt="" loading="lazy" />
                  ) : (
                    <span className="studio-pl-thumb studio-track-art-ph" aria-hidden="true">♪</span>
                  )}
                  <span className="studio-pl-text">
                    <strong>{p.title}</strong>
                    <small className="muted">
                      {p.pinned ? 'Pinned · ' : ''}
                      {p.folderName ? `${p.folderName} · ` : ''}
                      {p.trackCount} {p.trackCount === 1 ? 'track' : 'tracks'}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="studio-pl-play"
                    aria-label={`Play ${p.title}`}
                    onClick={(e) => { e.stopPropagation(); void quickPlayPlaylist(p.id); }}
                  >
                    ▶
                  </button>
                </div>
              );
            })}
          </div>

          <div className="studio-rail-foot">
            <button type="button" className="link-btn" onClick={() => onSelectSection('health')}>
              {homeData ? `${homeData.stats.losslessPct}% lossless` : 'Health'}
            </button>
            {!desktop && (
              <button
                type="button"
                className="link-btn"
                onClick={() => setStandaloneMode((v) => !v)}
                title={standaloneMode ? 'Show Muse 360 top navigation' : 'Hide top nav for distraction-free Focus mode'}
              >
                {standaloneMode ? 'Show navigation' : 'Focus mode'}
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* COLUMN 2: CENTER STAGE */}
      <div className="studio-main">
        <div className="studio-main-ambient" aria-hidden="true" />
        <div className="studio-main-toolbar">
          <div className="studio-mobile-pills chips chips-scroll" role="tablist" aria-label="Music view">
            <button type="button" aria-pressed={section === 'home'} onClick={() => onSelectSection('home')}>Home</button>
            <button type="button" aria-pressed={section === 'focus'} onClick={() => onSelectSection('focus')}>Focus</button>
            <button type="button" aria-pressed={section === 'dj'} onClick={() => onSelectSection('dj')}>〰️ DJs</button>
            <button type="button" aria-pressed={section === 'wrapped'} onClick={() => onSelectSection('wrapped')}>✨ Wrapped</button>
            <button type="button" aria-pressed={section === 'liked'} onClick={() => onSelectSection('liked')}>♥ Liked</button>
            <button type="button" aria-pressed={section === 'radio'} onClick={() => onSelectSection('radio')}>📻 Radio</button>
            <button type="button" aria-pressed={section === 'offline'} onClick={() => onSelectSection('offline')}>
              ↓ Offline{offlineBundleCount > 0 ? ` (${offlineBundleCount})` : ''}
            </button>
            <button type="button" aria-pressed={section === 'discover'} onClick={() => onSelectSection('discover')}>Discover</button>
            <button type="button" aria-pressed={section === 'artists'} onClick={() => onSelectSection('artists')}>Artists</button>
            <button type="button" aria-pressed={section === 'albums'} onClick={() => onSelectSection('albums')}>Albums</button>
            <button type="button" aria-pressed={section === 'songs'} onClick={() => onSelectSection('songs')}>Songs</button>
            <button type="button" aria-pressed={section === 'lists'} onClick={() => onSelectSection('lists')}>Lists</button>
            <button type="button" aria-pressed={section === 'spotify'} onClick={() => onSelectSection('spotify')}>⇄ Spotify</button>
            <button type="button" aria-pressed={section === 'health'} onClick={() => onSelectSection('health')}>Health</button>
          </div>
          <div className="toolbar" style={{ gap: 8, marginLeft: 'auto' }}>
            {(canDo(me, 'admin') || canDo(me, 'request')) && (
              <button type="button" className={`pill ${showAdd ? 'pill-white' : 'pill-glass'} pill-sm`} onClick={() => setShowAdd((v) => !v)}>
                + Add music
              </button>
            )}
            <button
              type="button"
              className={`pill ${rightOpen ? 'pill-white' : 'pill-glass'} pill-sm studio-desktop-only`}
              aria-pressed={rightOpen}
              onClick={() => setRightOpen((v) => !v)}
            >
              Now Playing
            </button>
          </div>
        </div>

        <div className="studio-main-scroll">
          {!offline.isOnline && (
            <div className="studio-offline-banner" role="status">
              <span>○ Offline Mode — playing downloaded music from this device.</span>
              {section !== 'offline' && (
                <button type="button" className="pill pill-white pill-sm" onClick={() => onSelectSection('offline')}>
                  Open Offline ({offlineBundleCount})
                </button>
              )}
            </div>
          )}
          {showAdd && <div style={{ marginBottom: '1rem' }}>{addMusicNode}</div>}

          {section === 'home' && (
            <div className="studio-section">
              <div className="studio-section-head">
                <div>
                  <h1 className="studio-h1">{greetingLabel()}</h1>
                </div>
                {homeData && (
                  <div className="studio-stat-pills">
                    <span className="studio-q-pill is-lossless">{homeData.stats.losslessPct}% Lossless</span>
                    {homeData.stats.hiresCount > 0 && (
                      <span className="studio-q-pill is-hires">✦ {homeData.stats.hiresCount} Hi-Res</span>
                    )}
                    <span className="studio-q-pill">{homeData.stats.totalTracks.toLocaleString()} tracks</span>
                  </div>
                )}
              </div>

              {/* Spotify-style 6-Tile Quick Access Grid */}
              {homeData && homeData.quickAccess.length > 0 && (
                <div className="studio-quick-grid" aria-label="Quick access">
                  {homeData.quickAccess.map((tile) => (
                    <div
                      key={`${tile.kind}-${tile.id}`}
                      className="studio-quick-tile"
                      role="button"
                      tabIndex={0}
                      onClick={() => openQuickTile(tile)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter' && e.key !== ' ') return;
                        e.preventDefault();
                        openQuickTile(tile);
                      }}
                    >
                      {tile.kind === 'liked' ? (
                        <span className="studio-quick-art studio-liked-art" aria-hidden="true">♥</span>
                      ) : tile.coverUrl ? (
                        <img className="studio-quick-art" src={img(tile.coverUrl, { w: 120 })} alt="" />
                      ) : (
                        <span className="studio-quick-art studio-track-art-ph" aria-hidden="true">♪</span>
                      )}
                      <span className="studio-quick-meta">
                        <strong>{tile.title}</strong>
                        <small className="muted">{tile.subtitle}</small>
                      </span>
                      <button
                        type="button"
                        className="studio-quick-play"
                        aria-label={`Play ${tile.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (tile.kind === 'liked') void quickPlayLiked();
                          else if (tile.kind === 'playlist') void quickPlayPlaylist(tile.id);
                          else void quickPlayAlbum(tile.id);
                        }}
                      >
                        ▶
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="shelves music-shelves" style={{ marginTop: '1.25rem' }}>
                <ListeningNowStrip />
                <ExpandedMixesShelf />
                <MusicDailyMixesShelf />
                <MusicPlaylistsShelf />
                {homeExtraShelves}
              </div>
            </div>
          )}

          {section === 'focus' && <FocusTracksView key="focus" heading="Your Tracks" totalAlbums={homeData?.stats.totalAlbums} />}
          {section === 'dj' && <RadioAndDjsView />}
          {section === 'wrapped' && <MuseWrappedView />}
          {section === 'liked' && <LikedSongsView />}
          {section === 'radio' && <LiveRadioView />}
          {section === 'spotify' && <SpotifyImportView onImported={reloadPlaylists} />}
          {section === 'offline' && <OfflineDownloadsView />}
          {section === 'playlist' && selectedPlaylistId && (
            <InlinePlaylistView
              key={selectedPlaylistId}
              playlistId={selectedPlaylistId}
              onChanged={reloadPlaylists}
              onDeleted={() => onSelectSection('home')}
            />
          )}
          {section === 'discover' && discoverNode}
          {section === 'artists' && artistsNode}
          {section === 'albums' && albumsNode}
          {section === 'songs' && (
            <FocusTracksView
              key="songs"
              heading="Songs"
              initialGenre={initialGenre}
              totalAlbums={homeData?.stats.totalAlbums}
              standaloneSinglesNode={songsNode}
            />
          )}
          {section === 'lists' && listsNode}
          {section === 'health' && (
            <>
              <MobilePairingCard />
              {healthNode}
            </>
          )}
        </div>
      </div>

      {/* COLUMN 3: RIGHT CONTEXTUAL PANEL */}
      {rightOpen && <StudioRightPanel onClose={() => setRightOpen(false)} />}

      {/* MOBILE BOTTOM TAB BAR (Standalone PWA / Focus Mode only — rendered outside Studio stacking context so Shell mobile bar never overlaps) */}
      {standaloneMode && typeof document !== 'undefined' && createPortal(
        <nav className="studio-mobile-nav" aria-label="Music mobile navigation">
          {(
            [
              ['home', '⌂', 'Home'],
              ['focus', '⊞', 'Library'],
              ['liked', '♥', 'Liked'],
              ['offline', '↓', 'Offline'],
              ['discover', '✦', 'Discover'],
            ] as const
          ).map(([id, icon, label]) => (
            <button
              key={id}
              type="button"
              className={`studio-mobile-nav-btn${section === id ? ' is-active' : ''}`}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => onSelectSection(id)}
            >
              <span aria-hidden="true">{icon}</span>
              <small>{label}</small>
            </button>
          ))}
        </nav>,
        document.body,
      )}
    </div>
  );
}
