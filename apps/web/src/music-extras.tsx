// Music Power Suite UI components: 30s Audio Preview Player, Release Radar, Complete-the-Album Folding,
// Playlist Import (M3U / Text / URL), Music Health Audit, Song Lyrics & Credits, and Music Stats.
import { Link } from '@tanstack/react-router';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img, type Status } from './data.ts';
import { reloadLibrary, toast } from './library.ts';
import { LogoMark } from './logo.tsx';
import { Icon, Shelf } from './ui.tsx';
import { MusicCardTile, type MusicCardData } from './music.tsx';

// ---------- 1. Global 30-second Audio Preview Player ----------
type PreviewState = {
  key: string;
  title: string;
  artist: string;
  coverUrl?: string | null;
  url?: string;
  loading: boolean;
  playing: boolean;
  progress: number;
};

let previewState: PreviewState | null = null;
let audioEl: HTMLAudioElement | null = null;
let previewSeq = 0;
const previewSubs = new Set<() => void>();
const emitPreview = () => previewSubs.forEach((s) => s());
const setPreview = (next: PreviewState | null) => { previewState = next; emitPreview(); };

export function stopMusicPreview() {
  previewSeq += 1;
  setPreview(null);
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
  }
}

export async function toggleMusicPreview(opts: { key: string; title: string; artist: string; coverUrl?: string | null }) {
  if (previewState?.key === opts.key) {
    if (audioEl && !previewState.loading) {
      if (audioEl.paused) {
        const seq = previewSeq;
        try {
          await audioEl.play();
          if (seq === previewSeq && previewState?.key === opts.key && !audioEl.paused) {
            setPreview({ ...previewState, playing: true });
          }
        } catch {
          if (seq === previewSeq && previewState?.key === opts.key) {
            setPreview({ ...previewState, playing: false });
            toast(`Couldn’t resume preview for “${opts.title}”.`);
          }
        }
      } else {
        audioEl.pause();
        setPreview({ ...previewState, playing: false });
      }
    }
    return;
  }
  const seq = ++previewSeq;
  if (audioEl) audioEl.pause();
  setPreview({ key: opts.key, title: opts.title, artist: opts.artist, coverUrl: opts.coverUrl, loading: true, playing: false, progress: 0 });
  try {
    const res = await api<{ previewUrl?: string | null }>(`/music/preview?artist=${encodeURIComponent(opts.artist)}&title=${encodeURIComponent(opts.title)}`);
    if (seq !== previewSeq) return;
    if (!res.previewUrl) {
      setPreview(null);
      toast(`No 30-second preview available for “${opts.title}”.`);
      return;
    }
    if (!audioEl) {
      audioEl = new Audio();
      audioEl.addEventListener('timeupdate', () => {
        if (!previewState || !audioEl || !audioEl.duration) return;
        setPreview({ ...previewState, progress: Math.min(1, audioEl.currentTime / audioEl.duration) });
      });
      audioEl.addEventListener('ended', () => {
        if (!previewState) return;
        setPreview(null);
      });
      audioEl.addEventListener('error', () => {
        if (!previewState || !audioEl?.getAttribute('src')) return;
        previewSeq += 1;
        setPreview(null);
        toast('Couldn’t play audio preview.');
      });
    }
    audioEl.src = res.previewUrl;
    await audioEl.play();
    if (seq !== previewSeq) {
      if (audioEl.getAttribute('src') === res.previewUrl) audioEl.pause();
      return;
    }
    setPreview({ key: opts.key, title: opts.title, artist: opts.artist, coverUrl: opts.coverUrl, url: res.previewUrl, loading: false, playing: true, progress: 0 });
  } catch {
    if (seq !== previewSeq) return;
    setPreview(null);
    toast(`Couldn’t load preview for “${opts.title}”.`);
  }
}

export function useMusicPreview() {
  return useSyncExternalStore((l) => (previewSubs.add(l), () => previewSubs.delete(l)), () => previewState);
}

export function PreviewButton({ trackKey, title, artist, coverUrl, label }: {
  trackKey: string; title: string; artist: string; coverUrl?: string | null; label?: string;
}) {
  const cur = useMusicPreview();
  const active = cur?.key === trackKey;
  const playing = active && cur.playing;
  const loading = active && cur.loading;
  return (
    <button
      type="button"
      className={label ? 'pill pill-glass pill-lg' : 'preview-btn'}
      aria-label={playing ? `Pause preview of ${title}` : `Preview ${title}`}
      aria-pressed={playing}
      disabled={loading}
      onClick={(e) => { e.stopPropagation(); void toggleMusicPreview({ key: trackKey, title, artist, coverUrl }); }}
      title={playing ? 'Pause 30s preview' : 'Play 30s preview'}
    >
      {loading ? '…' : playing ? '❚❚' : <Icon.play />}
      {label && <span>{loading ? 'Loading…' : playing ? 'Pause preview' : label}</span>}
    </button>
  );
}

export function MusicPreviewBar() {
  const cur = useMusicPreview();
  if (!cur) return null;
  return (
    <div className="preview-bar" role="region" aria-label="Audio preview player">
      {cur.coverUrl && <img className="preview-art" src={img(cur.coverUrl)} alt="" />}
      <div className="preview-meta">
        <strong className="preview-title">{cur.title}</strong>
        <small className="muted">{cur.artist} · 30s preview</small>
        <div className="meter preview-meter"><span style={{ width: `${Math.round(cur.progress * 100)}%` }} /></div>
      </div>
      <button type="button" className="pill pill-glass pill-sm" onClick={() => void toggleMusicPreview({ key: cur.key, title: cur.title, artist: cur.artist, coverUrl: cur.coverUrl })}>
        {cur.loading ? '…' : cur.playing ? 'Pause' : 'Play'}
      </button>
      <button type="button" className="pill pill-glass pill-sm" aria-label="Close preview" onClick={stopMusicPreview}>×</button>
    </div>
  );
}

// ---------- 2. New Release Radar Shelf ----------
type RadarItem = MusicCardData & { source: 'library' | 'listenbrainz'; upcoming: boolean };

export function MusicRadarShelf() {
  const { data } = useApi<{ releases: RadarItem[]; artistCount: number }>('/music/radar');
  if (!data?.releases.length) return null;
  return (
    <Shelf title="New from your artists">
      {data.releases.slice(0, 16).map((r) => (
        <MusicCardTile
          key={r.mbid}
          item={r}
          sub={[r.artistName, r.upcoming ? `Coming ${r.releaseDate}` : r.releaseDate, r.primaryType !== 'Album' ? r.primaryType : null].filter(Boolean).join(' · ')}
        />
      ))}
    </Shelf>
  );
}

// ---------- 3. Smart Single → Album Folding Banners ----------
type FoldableAlbum = {
  albumMbid: string; albumTitle: string; artistName: string; artistMbid: string | null;
  year: number | null; coverUrl: string; songCount: number; ownedFileCount: number;
  songs: { workId: string; title: string; mbid: string | null; hasFile: boolean }[];
};

export function FoldSuggestionsBanner() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<{ items: FoldableAlbum[] }>('/music/fold-suggestions', ['activity']);
  const [busy, setBusy] = useState<string>();
  const items = data?.items.filter((i) => i.songCount >= 2) ?? [];
  if (!admin || !items.length) return null;

  const complete = async (a: FoldableAlbum) => {
    setBusy(a.albumMbid);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${a.albumMbid}/complete`, { method: 'POST' });
      toast(`Added full album “${a.albumTitle}” and folded ${r.foldedSongs} individual songs.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  return (
    <section className="panel fold-banner" aria-label="Complete the album suggestions">
      <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <strong>Complete the album</strong>
        <span className="muted" style={{ fontSize: 13 }}>You added several songs from these albums — grab the full album and fold them cleanly.</span>
      </div>
      <ul className="rows">
        {items.slice(0, 4).map((a) => (
          <li key={a.albumMbid} className="row">
            <img className="row-poster" src={img(a.coverUrl)} alt="" style={{ width: 44, height: 44, objectFit: 'cover' }} />
            <div className="row-main">
              <Link to="/music/album/$mbid" params={{ mbid: a.albumMbid }} className="row-title">{a.albumTitle}{a.year ? ` (${a.year})` : ''}</Link>
              <small className="muted">{a.artistName} · {a.songCount} individual songs in library</small>
            </div>
            <button className="pill pill-white pill-sm" disabled={busy === a.albumMbid} onClick={() => void complete(a)}>
              {busy === a.albumMbid ? 'Completing…' : 'Get full album'}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CompleteAlbumBanner({ albumMbid, albumTitle, songCount, onDone }: {
  albumMbid: string; albumTitle: string; songCount: number; onDone: () => void;
}) {
  const me = useMe();
  const [busy, setBusy] = useState(false);
  if (!canDo(me, 'admin') || songCount < 1) return null;
  const run = async () => {
    setBusy(true);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${albumMbid}/complete`, { method: 'POST' });
      toast(`Added “${albumTitle}” and folded ${r.foldedSongs} individual ${r.foldedSongs === 1 ? 'song' : 'songs'}.`);
      void reloadLibrary();
      onDone();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="panel" style={{ margin: '1rem 0', padding: '0.9rem 1.1rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
      <div>
        <strong>You already have {songCount} individual {songCount === 1 ? 'song' : 'songs'} from this album</strong>
        <p className="muted" style={{ margin: '0.2rem 0 0', fontSize: 13 }}>Upgrade to the full album to download the remaining tracks and fold your existing files together without duplicates.</p>
      </div>
      <button className="pill pill-white" disabled={busy} onClick={() => void run()}>
        {busy ? 'Upgrading…' : 'Get the rest of this album'}
      </button>
    </div>
  );
}

// ---------- 4. Song Credits & Lyrics (LRCLIB) ----------
type SongCredit = { role: string; artistName: string; artistMbid: string };
type LyricsRes = { found: boolean; instrumental?: boolean; plainLyrics: string | null; syncedLyrics: string | null };

export function SongLyricsAndCredits({ artistName, title, albumTitle, lengthMs, credits }: {
  artistName: string; title: string; albumTitle?: string | null; lengthMs?: number | null; credits: SongCredit[];
}) {
  const [open, setOpen] = useState(false);
  const [syncedView, setSyncedView] = useState(false);
  const qs = new URLSearchParams({
    artist: artistName,
    title,
    ...(albumTitle ? { album: albumTitle } : {}),
    ...(lengthMs ? { duration: String(Math.round(lengthMs / 1000)) } : {}),
  }).toString();
  const { data: lyrics, error: lyricsError, reload: reloadLyrics } = useApi<LyricsRes>(open ? `/music/lyrics?${qs}` : null);
  useEffect(() => { setOpen(false); }, [artistName, title]);

  const text = syncedView && lyrics?.syncedLyrics ? lyrics.syncedLyrics : (lyrics?.plainLyrics ?? lyrics?.syncedLyrics ?? null);

  return (
    <section className="title-band" aria-label="Lyrics and credits">
      <div className="song-extras-grid">
        <div className="panel song-lyrics-card">
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <div>
              <span className="section-kicker kicker-music">Lyrics · LRCLIB</span>
              <h3 style={{ margin: '0.15rem 0 0' }}>Lyrics</h3>
            </div>
            <div className="row-actions">
              {open && lyrics?.syncedLyrics && lyrics?.plainLyrics && (
                <button className="pill pill-glass pill-sm" aria-pressed={syncedView} onClick={() => setSyncedView((v) => !v)}>
                  {syncedView ? 'Plain text' : 'Synced LRC'}
                </button>
              )}
              <button className="pill pill-glass pill-sm" onClick={() => setOpen((v) => !v)}>
                {open ? 'Hide lyrics' : 'Load lyrics'}
              </button>
            </div>
          </div>
          {!open ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>Fetch synced or plain-text lyrics from LRCLIB (keyless).</p>
          ) : lyricsError ? (
            <div className="toolbar" style={{ justifyContent: 'space-between', gap: '0.75rem' }}>
              <p className="s-problem" style={{ margin: 0 }}>{lyricsError}</p>
              <button type="button" className="pill pill-glass pill-sm" onClick={reloadLyrics}>Retry</button>
            </div>
          ) : !lyrics ? (
            <p className="muted" style={{ margin: 0 }}>Searching LRCLIB…</p>
          ) : lyrics.instrumental ? (
            <p className="muted" style={{ margin: 0 }}>Instrumental track.</p>
          ) : !text ? (
            <p className="muted" style={{ margin: 0 }}>No lyrics found on LRCLIB for this recording.</p>
          ) : (
            <pre className="lyrics-box">{text}</pre>
          )}
        </div>

        {credits.length > 0 && (
          <div className="panel song-credits-card">
            <span className="section-kicker kicker-music">Credits · MusicBrainz</span>
            <h3 style={{ margin: '0.15rem 0 0.75rem' }}>Credits</h3>
            <dl className="credits-list">
              {[...Map.groupBy(credits, (c) => c.role).entries()].slice(0, 12).map(([role, people]) => (
                <div key={role} className="credit-row">
                  <dt>{role}</dt>
                  <dd>
                    {people.map((p, idx) => (
                      <span key={`${p.artistMbid}-${idx}`}>
                        {idx > 0 && ', '}
                        <Link to="/music/artist/$mbid" params={{ mbid: p.artistMbid }}>{p.artistName}</Link>
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- 5. Playlist Import Panel (M3U / Text / Public URL) ----------
type ImportHit = {
  query: { artist: string; title: string };
  match: (MusicCardData & { albumTitle: string | null; albumMbid: string | null; lengthMs: number | null }) | null;
};

export function PlaylistImportPanel() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [addingAll, setAddingAll] = useState(false);
  const [res, setRes] = useState<{ title: string | null; totalParsed: number; processed: number; matchedCount: number; items: ImportHit[] }>();
  const [addedMbids, setAddedMbids] = useState<Set<string>>(new Set());
  const [requestedMbids, setRequestedMbids] = useState<Set<string>>(new Set());

  const runImport = async () => {
    const val = input.trim();
    if (!val) return;
    const isUrl = /^https?:\/\//i.test(val) && !val.includes('\n');
    if (isUrl && !admin) {
      toast('Only admins can import playlists by URL. Paste M3U text or “Artist - Song” lines instead.');
      return;
    }
    setBusy(true);
    setRes(undefined);
    try {
      const data = await api<NonNullable<typeof res>>('/music/playlists/import', { json: isUrl ? { url: val } : { text: val } });
      setRes(data);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addOne = async (m: NonNullable<ImportHit['match']>): Promise<boolean> => {
    try {
      if (admin) {
        await api('/music/tracks', {
          json: { mbid: m.mbid, title: m.title, artistName: m.artistName, artistMbid: m.artistMbid, albumTitle: m.albumTitle, albumMbid: m.albumMbid, year: m.year, lengthMs: m.lengthMs },
        });
        setAddedMbids((s) => new Set(s).add(m.mbid));
      } else {
        const r = await api<{ status?: string }>('/requests/music', { json: { type: 'track', mbid: m.mbid, title: m.title, artistName: m.artistName ?? undefined, albumTitle: m.albumTitle ?? undefined, albumMbid: m.albumMbid ?? undefined, year: m.year ?? null } });
        if (r?.status === 'approved') {
          setAddedMbids((s) => new Set(s).add(m.mbid));
        } else {
          setRequestedMbids((s) => new Set(s).add(m.mbid));
        }
      }
      void reloadLibrary();
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    }
  };

  const addAll = async () => {
    const todo = (res?.items ?? []).map((i) => i.match).filter((m): m is NonNullable<ImportHit['match']> => Boolean(m && !m.inLibrary && !addedMbids.has(m.mbid) && !requestedMbids.has(m.mbid)));
    if (!todo.length) return;
    setAddingAll(true);
    let ok = 0;
    for (const m of todo) {
      if (await addOne(m)) ok++;
    }
    setAddingAll(false);
    if (ok > 0) {
      toast(
        ok === todo.length
          ? `${admin ? 'Added' : 'Requested'} ${ok} ${ok === 1 ? 'song' : 'songs'} from playlist.`
          : `${admin ? 'Added' : 'Requested'} ${ok} of ${todo.length} songs from playlist.`,
      );
    }
  };

  if (!open) {
    return (
      <div className="panel" style={{ padding: '0.85rem 1.1rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <strong>Import a playlist</strong>
          <p className="muted" style={{ margin: '0.15rem 0 0', fontSize: 13 }}>
            {admin
              ? 'Paste M3U text, “Artist - Song” lines, or a public Spotify / Apple Music playlist link to match & add individual songs.'
              : 'Paste M3U text or “Artist - Song” lines to match & request individual songs.'}
          </p>
        </div>
        <button className="pill pill-glass" onClick={() => setOpen(true)}><Icon.plus /> Import playlist</button>
      </div>
    );
  }

  return (
    <section className="panel" style={{ padding: '1.1rem 1.25rem', display: 'grid', gap: '0.85rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between' }}>
        <strong>Import a playlist</strong>
        <button className="link-btn" onClick={() => setOpen(false)}>Close</button>
      </div>
      <textarea
        rows={4}
        aria-label={admin ? 'Playlist tracks or URL' : 'Playlist tracks'}
        placeholder={admin
          ? 'Paste a public playlist URL, M3U text, or one song per line:\nRadiohead - Weird Fishes/Arpeggi\nDaft Punk - Instant Crush\nKhruangbin - White Gloves'
          : 'Paste M3U text or one song per line:\nRadiohead - Weird Fishes/Arpeggi\nDaft Punk - Instant Crush\nKhruangbin - White Gloves'}
        value={input}
        onChange={(e) => setInput(e.target.value)}
      />
      <div className="toolbar">
        <button className="pill pill-white" disabled={busy || !input.trim()} onClick={() => void runImport()}>
          {busy ? 'Matching on MusicBrainz…' : 'Match songs'}
        </button>
        {res && res.matchedCount > 0 && (
          <button className="pill pill-glass" disabled={addingAll} onClick={() => void addAll()}>
            {addingAll ? 'Adding…' : `${admin ? 'Add' : 'Ask for'} all ${res.matchedCount} matched songs`}
          </button>
        )}
        {res && <span className="muted" style={{ fontSize: 13 }}>{res.matchedCount} of {res.processed} matched{res.totalParsed > res.processed ? ` (first ${res.processed} of ${res.totalParsed})` : ''}.</span>}
      </div>
      {res && (
        <ul className="rows">
          {res.items.map((it, idx) => (
            <li key={idx} className="row">
              {it.match?.coverUrl && <img className="row-poster" src={img(it.match.coverUrl)} alt="" style={{ width: 40, height: 40, objectFit: 'cover' }} />}
              <div className="row-main">
                {it.match ? (
                  <>
                    <Link to="/music/song/$mbid" params={{ mbid: it.match.mbid }} className="row-title">{it.match.title}</Link>
                    <small className="muted">{[it.match.artistName, it.match.albumTitle, it.match.year].filter(Boolean).join(' · ')}</small>
                  </>
                ) : (
                  <>
                    <span className="row-title muted">{it.query.artist ? `${it.query.artist} – ${it.query.title}` : it.query.title}</span>
                    <small className="muted">No MusicBrainz match</small>
                  </>
                )}
              </div>
              {it.match && (
                <div className="row-actions">
                  <PreviewButton trackKey={`imp-${it.match.mbid}`} title={it.match.title} artist={it.match.artistName ?? ''} coverUrl={it.match.coverUrl} />
                  {it.match.inLibrary ? (
                    <span className="s-available" style={{ fontSize: 13 }}>In library</span>
                  ) : addedMbids.has(it.match.mbid) ? (
                    <span className="s-available" style={{ fontSize: 13 }}>Added</span>
                  ) : requestedMbids.has(it.match.mbid) ? (
                    <span className="s-pending" style={{ fontSize: 13 }}>Requested</span>
                  ) : (
                    <button className="pill pill-glass pill-sm" onClick={() => void addOne(it.match!)}>{admin ? '+ Add song' : '+ Ask for song'}</button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- 6. Music Health Tab (/music?tab=health) ----------
type MusicHealthData = {
  incompleteAlbums: { id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; have: number; total: number }[];
  lossyAlbums: { id: string; kind: string; title: string; artistName: string | null; mbid: string | null; year: number | null; format: string; size: number }[];
  missingCover: { id: string; title: string; artistName: string | null; mbid: string; path: string }[];
  unmatchedAudio: { workId: string; title: string; artistName: string | null; mbid: string | null; count: number; samplePath: string }[];
  foldableSingles: FoldableAlbum[];
  acoustIdReady: boolean;
};

export function MusicHealthTab() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<MusicHealthData>('/music/health', ['activity']);
  const [busy, setBusy] = useState<string>();

  if (error) {
    return (
      <div className="empty-card">
        <p className="s-problem">{error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="empty">Auditing your music library…</p>;
  const totalIssues = data.incompleteAlbums.length + data.lossyAlbums.length + data.missingCover.length + data.unmatchedAudio.length + data.foldableSingles.length;

  const fetchCovers = async (workIds?: string[]) => {
    setBusy('covers');
    try {
      const r = await api<{ checked: number; saved: number }>('/music/health/fetch-covers', { json: workIds ? { workIds } : {} });
      toast(`Saved ${r.saved} cover.jpg ${r.saved === 1 ? 'file' : 'files'} from Cover Art Archive.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const fingerprint = async (workId: string, title: string) => {
    setBusy(workId);
    try {
      const r = await api<{ unmatchedRemaining: number }>(`/music/health/fingerprint/${workId}`, { method: 'POST' });
      toast(r.unmatchedRemaining === 0 ? `Matched every track for ${title}.` : `${r.unmatchedRemaining} tracks still unmatched for ${title}.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const completeAlbum = async (a: FoldableAlbum) => {
    setBusy(a.albumMbid);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${a.albumMbid}/complete`, { method: 'POST' });
      toast(`Added “${a.albumTitle}” and folded ${r.foldedSongs} individual songs.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  if (totalIssues === 0) {
    return (
      <div className="empty-card">
        <LogoMark size={30} />
        <p className="empty">Your music library looks spotless — complete albums, lossless audio, local cover art, and cleanly matched tracks.</p>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      <div className="stat-strip">
        <div className="stat-tile"><strong>{data.incompleteAlbums.length}</strong><small>Incomplete albums</small></div>
        <div className="stat-tile"><strong>{data.lossyAlbums.length}</strong><small>Lossy → FLAC upgrades</small></div>
        <div className="stat-tile"><strong>{data.missingCover.length}</strong><small>Missing cover.jpg</small></div>
        <div className="stat-tile"><strong>{data.unmatchedAudio.length}</strong><small>Unmatched audio</small></div>
        <div className="stat-tile"><strong>{data.foldableSingles.length}</strong><small>Single → Album upgrades</small></div>
      </div>

      {data.incompleteAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Incomplete albums ({data.incompleteAlbums.length})</h3>
          <ul className="rows">
            {data.incompleteAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.have} of {a.total} tracks on disk ({a.total - a.have} missing)</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" onClick={async () => { await api(`/works/${a.id}/search`, { method: 'POST' }); toast(`Searching for ${a.title}.`); }}>
                    Search
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.lossyAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Lossy → FLAC upgrade candidates ({data.lossyAlbums.length})</h3>
          <ul className="rows">
            {data.lossyAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? (a.kind === 'track' ? '/music/song/$mbid' : '/music/album/$mbid') : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.format.toUpperCase()} · {bytes(a.size)}</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" onClick={async () => { try { await api(`/works/${a.id}/search`, { method: 'POST' }); toast(`Searching for an upgrade for ${a.title}…`); } catch (e) { toast((e as Error).message); } }}>
                    Search upgrade
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.missingCover.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 style={{ margin: 0 }}>Albums missing local cover.jpg ({data.missingCover.length})</h3>
            {admin && (
              <button className="pill pill-white pill-sm" disabled={busy === 'covers'} onClick={() => void fetchCovers()}>
                {busy === 'covers' ? 'Fetching…' : 'Fetch all cover art'}
              </button>
            )}
          </div>
          <ul className="rows">
            {data.missingCover.slice(0, 15).map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to="/music/album/$mbid" params={{ mbid: a.mbid }} className="row-title">{a.title}</Link>
                  <small className="muted">{a.artistName} · {a.path}</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" disabled={busy === 'covers'} onClick={() => void fetchCovers([a.id])}>Fetch cover</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.unmatchedAudio.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 style={{ margin: 0 }}>Unmatched audio files ({data.unmatchedAudio.length})</h3>
            {!data.acoustIdReady && <small className="muted">Set ACOUSTID_KEY in .env to enable audio fingerprinting.</small>}
          </div>
          <ul className="rows">
            {data.unmatchedAudio.map((a) => (
              <li key={a.workId} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.workId }} className="row-title">{a.title}</Link>
                  <small className="muted">{a.artistName} · {a.count} unmatched {a.count === 1 ? 'file' : 'files'}</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" disabled={busy === a.workId} onClick={() => void fingerprint(a.workId, a.title)}>
                    {busy === a.workId ? 'Identifying…' : 'Identify tracks'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.foldableSingles.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Individual songs ready to upgrade to full albums ({data.foldableSingles.length})</h3>
          <ul className="rows">
            {data.foldableSingles.map((a) => (
              <li key={a.albumMbid} className="row">
                <img className="row-poster" src={img(a.coverUrl)} alt="" style={{ width: 42, height: 42, objectFit: 'cover' }} />
                <div className="row-main">
                  <Link to="/music/album/$mbid" params={{ mbid: a.albumMbid }} className="row-title">{a.albumTitle}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.songCount} individual {a.songCount === 1 ? 'song' : 'songs'} ({a.songs.map((s) => s.title).slice(0, 3).join(', ')})</small>
                </div>
                {admin && (
                  <button className="pill pill-white pill-sm" disabled={busy === a.albumMbid} onClick={() => void completeAlbum(a)}>
                    {busy === a.albumMbid ? 'Upgrading…' : 'Complete album'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// ---------- 7. Music Stats Section (for /stats) ----------
type MusicStatsData = {
  days: number;
  totals: { artists: number; albums: number; songs: number; files: number; bytes: number };
  listening: { plays: number; minutes: number; listeners: number };
  losslessPct: number;
  formats: { format: string; lossless: boolean; files: number; bytes: number }[];
  topArtists: { name: string; plays: number; minutes: number }[];
  topAlbums: { title: string; artist: string | null; plays: number; minutes: number }[];
  topTracks: { title: string; artist: string | null; album: string | null; plays: number; minutes: number }[];
  unplayedAlbums: { id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; bytes: number; addedAt: string }[];
};

export function MusicStatsSection({ days = 365 }: { days?: number }) {
  const { data, error, reload } = useApi<MusicStatsData>(`/stats/music?days=${days}`);
  if (error) {
    return (
      <div className="empty-card">
        <p className="s-problem">{error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="empty">Loading music stats…</p>;

  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      <div className="stat-strip">
        <div className="stat-tile"><strong>{data.totals.artists}</strong><small>Artists</small></div>
        <div className="stat-tile"><strong>{data.totals.albums}</strong><small>Albums</small></div>
        <div className="stat-tile"><strong>{data.totals.songs}</strong><small>Individual songs</small></div>
        <div className="stat-tile"><strong>{data.losslessPct}%</strong><small>Lossless audio</small></div>
        <div className="stat-tile"><strong>{bytes(data.totals.bytes)}</strong><small>Music storage</small></div>
        <div className="stat-tile"><strong>{data.listening.plays}</strong><small>Track plays ({Math.round(data.listening.minutes / 60)}h)</small></div>
      </div>

      {data.formats.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Audio quality breakdown</h3>
          <div className="meter" style={{ height: 10, marginBottom: '0.75rem' }}>
            <span style={{ width: `${data.losslessPct}%` }} />
          </div>
          <ul className="rows">
            {data.formats.map((f) => (
              <li key={f.format} className="row">
                <div className="row-main">
                  <span className="row-title">{f.format} {f.lossless && <span className="tag tag-res">Lossless</span>}</span>
                  <small className="muted">{f.files} {f.files === 1 ? 'file' : 'files'}</small>
                </div>
                <span className="muted">{bytes(f.bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="stats-music-grid">
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Top artists</h3>
          {!data.topArtists.length ? <p className="muted">No listening activity in this period yet.</p> : (
            <ol className="rows">
              {data.topArtists.map((a) => (
                <li key={a.name} className="row">
                  <div className="row-main"><span className="row-title">{a.name}</span><small className="muted">{a.minutes} min</small></div>
                  <strong>{a.plays} {a.plays === 1 ? 'play' : 'plays'}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Top albums</h3>
          {!data.topAlbums.length ? <p className="muted">No listening activity in this period yet.</p> : (
            <ol className="rows">
              {data.topAlbums.map((a) => (
                <li key={`${a.artist}-${a.title}`} className="row">
                  <div className="row-main"><span className="row-title">{a.title}</span><small className="muted">{a.artist}</small></div>
                  <strong>{a.plays} {a.plays === 1 ? 'play' : 'plays'}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Top tracks</h3>
          {!data.topTracks.length ? <p className="muted">No track plays recorded yet.</p> : (
            <ol className="rows">
              {data.topTracks.map((t) => (
                <li key={`${t.artist}-${t.title}`} className="row">
                  <div className="row-main"><span className="row-title">{t.title}</span><small className="muted">{[t.artist, t.album].filter(Boolean).join(' · ')}</small></div>
                  <strong>{t.plays}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      {data.unplayedAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 1.25rem' }}>
          <h3 style={{ marginTop: 0 }}>Largest unplayed albums</h3>
          <ul className="rows">
            {data.unplayedAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName}</small>
                </div>
                <span className="muted">{bytes(a.bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
