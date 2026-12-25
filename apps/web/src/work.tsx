// Library side of a title: monitoring, episodes, manual release search, files and renames. Plus artist pages.
import { clock, playedFile, tracksText, versionText, type FileStreams } from './file-info.ts';
import { Icon, localDay } from './ui.tsx';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type React from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { AddToButton } from './collections.tsx';
import { hue, img, tmdbImg } from './data.ts';
import { reloadLibrary, remember, toast, type Entry } from './library.ts';
import { ReportProblem } from './requests.tsx';
import type { QueueRow } from './activity.tsx';
import { Face, markWatched, useWorkPlays, Watchers, WatchHistory } from './history.tsx';
import { PlexWorkTab } from './plex-panel.tsx';
import { SubtitlesTab } from './subtitles-panel.tsx';
import { EditDetails, MoveFile } from './manage-title.tsx';
import { SceneMappingsTab } from './power-intelligence-panels.tsx';

type Unit = { id: string; museId?: string | null; title: string | null; airDate: string | null; monitored: boolean; status: string; hasFile: boolean; number: number; numbering?: { absolute?: number; dvd?: { season: number; episode: number } }; poster?: string | null; still?: string | null; overview?: string | null; runtime?: number | null };
/** One person's watching of one episode (GET /works/:id/episode-watchers). */
type EpisodeWatch = { unitId: string; account: string; userId: string | null; name: string; avatar: string | null; finished: boolean; lastAt: string };
type Season = Unit & { episodes: Unit[] };
type MediaInfoFacts = {
  width?: number; height?: number; resolution?: string; videoCodec?: string; hdr?: string[];
  audioCodecs?: string[]; audioChannels?: string; atmos?: boolean; bitrateKbps?: number; durationSec?: number;
  subtitleLanguages?: string[]; embeddedSubCodecs?: string[]; hasImageSubtitles?: boolean; hasTextSubtitles?: boolean;
  audioBitDepth?: number; audioSampleRateKhz?: number; musicFormat?: string; probedAt?: string;
};
type FileRow = { id: string; path: string; extra?: string | null; size: number; unitIds: string[]; facts: { resolution?: string; source?: string; videoCodec?: string; hdr?: string[]; audioCodecs?: string[]; audioChannels?: string; atmos?: boolean; releaseGroup?: string; version?: string; mediaInfo?: MediaInfoFacts }; importedAt: string | null };
type TrackRow = { id: string; museId?: string | null; title: string | null; disc: number; track: number; lengthMs: number | null; recordingMbid: string | null; monitored: boolean; status: string; hasFile: boolean };
export type WorkExternalIds = {
  muse?: string | null;
  tmdb?: string | null;
  tvdb?: string | null;
  imdb?: string | null;
  musicbrainz?: string | null;
};
export type WorkDetail = {
  entry: Entry;
  externalIds?: WorkExternalIds;
  files: FileRow[];
  seasons: Season[];
  tracks?: TrackRow[];
  music?: {
    mbid: string | null; artistMbid: string | null; parentWorkId: string | null; artistName: string | null;
    genres: string[]; edition: { mbid?: string; title?: string; date?: string | null; country?: string | null; pinned?: boolean } | null;
    releaseDate: string | null; primaryType: string | null; country: string | null; begin: string | null; end: string | null;
    links: { label: string; url: string }[];
  } | null;
  activity: { id: string; at: string; message: string }[];
  upgradeStatus?: { wanted: boolean; summary: string } | null;
};
type Target = { id: string; name: string; isDefault: boolean };

function MuseIdPill({
  workId,
  museId,
  externalIds,
  admin,
  onUpdated,
}: {
  workId: string;
  museId?: string | null;
  externalIds?: WorkExternalIds;
  admin: boolean;
  onUpdated: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'nfo' | 'refresh' | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (ev: MouseEvent) => {
      if (ref.current && !ref.current.contains(ev.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  const canonicalId = museId ?? externalIds?.muse ?? null;
  const rows: { label: string; value: string }[] = [
    ...(canonicalId ? [{ label: 'MuseID', value: canonicalId }] : []),
    ...(externalIds?.tmdb ? [{ label: 'TMDB', value: externalIds.tmdb }] : []),
    ...(externalIds?.tvdb ? [{ label: 'TVDB', value: externalIds.tvdb }] : []),
    ...(externalIds?.imdb ? [{ label: 'IMDb', value: externalIds.imdb }] : []),
    ...(externalIds?.musicbrainz ? [{ label: 'MusicBrainz', value: externalIds.musicbrainz }] : []),
  ];
  if (!canonicalId && !rows.length && !admin) return null;

  const copyId = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast(`Copied ${label}: ${value}`);
    } catch {
      toast(value);
    }
  };

  const writeNfo = async () => {
    setBusy('nfo');
    try {
      const r = await api<{ written: string[]; skipped: string[] }>(`/works/${workId}/nfo`, { method: 'POST' });
      toast(r.written.length > 0 ? `Wrote ${r.written.length} .nfo sidecar${r.written.length === 1 ? '' : 's'}.` : 'No local media folder available for .nfo export.');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const refreshFromMuse = async () => {
    setBusy('refresh');
    try {
      await api(`/works/${workId}/refresh`, { method: 'POST' });
      toast('Refreshed metadata from canonical MuseID.');
      onUpdated();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const shortId = canonicalId ? `${canonicalId.slice(0, 11)}…${canonicalId.slice(-4)}` : 'IDs';

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button
        type="button"
        className="pill pill-glass pill-sm"
        title={canonicalId ? `Canonical MuseID: ${canonicalId}` : 'View external ID crosswalk'}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: '0.78rem', gap: '0.35rem' }}
      >
        <span>{shortId}</span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Canonical MuseID crosswalk"
          style={{
            position: 'absolute',
            top: 'calc(100% + 0.45rem)',
            left: 0,
            zIndex: 40,
            minWidth: '18.5rem',
            maxWidth: '24rem',
            padding: '0.85rem',
            borderRadius: '0.75rem',
            background: 'var(--bg-elevated, #181a20)',
            border: '1px solid var(--line, rgba(255,255,255,0.12))',
            boxShadow: '0 14px 36px rgba(0,0,0,0.42)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.55rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '0.84rem' }}>Canonical ID crosswalk</strong>
            <button type="button" className="link-btn small" onClick={() => setOpen(false)}>Close</button>
          </div>
          {rows.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
              {rows.map((row) => (
                <button
                  key={`${row.label}:${row.value}`}
                  type="button"
                  onClick={() => void copyId(row.label, row.value)}
                  title={`Click to copy ${row.label}`}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.6rem',
                    width: '100%',
                    padding: '0.35rem 0.5rem',
                    borderRadius: '0.45rem',
                    border: '1px solid var(--line, rgba(255,255,255,0.08))',
                    background: 'rgba(255,255,255,0.03)',
                    color: 'inherit',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <span className="muted" style={{ fontSize: '0.74rem', flexShrink: 0 }}>{row.label}</span>
                  <code style={{ fontSize: '0.74rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.value}</code>
                </button>
              ))}
            </div>
          ) : (
            <small className="muted">No canonical MuseID linked yet.</small>
          )}
          {admin && (
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', paddingTop: '0.25rem', borderTop: '1px solid var(--line, rgba(255,255,255,0.08))' }}>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy !== null} onClick={() => void refreshFromMuse()}>
                {busy === 'refresh' ? 'Refreshing…' : 'Refresh from MuseID'}
              </button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy !== null} onClick={() => void writeNfo()}>
                {busy === 'nfo' ? 'Writing…' : 'Write .nfo'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** /work/:id: library titles from TMDB or MusicBrainz open their discovery page; unmatched titles get a plain header. */
export function WorkPage() {
  const { id } = useParams({ from: '/work/$id' });
  const navigate = useNavigate();
  const { data, error } = useApi<WorkDetail>(`/works/${id}`, ['activity']);
  useEffect(() => {
    if (!data) return;
    if (data.entry.tmdbId && data.entry.type !== 'music') {
      void navigate({ to: '/title/$id', params: { id: `${data.entry.type}-${data.entry.tmdbId}` }, replace: true });
    } else if (data.entry.mbid && data.entry.kind === 'artist') {
      void navigate({ to: '/music/artist/$mbid', params: { mbid: data.entry.mbid }, replace: true });
    } else if (data.entry.mbid && data.entry.kind === 'album') {
      void navigate({ to: '/music/album/$mbid', params: { mbid: data.entry.mbid }, replace: true });
    } else if (data.entry.mbid && data.entry.kind === 'track') {
      void navigate({ to: '/music/song/$mbid', params: { mbid: data.entry.mbid }, replace: true });
    }
  }, [data, navigate]);
  if (error) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">{error}</p></div>;
  if (!data || (data.entry.tmdbId && data.entry.type !== 'music') || (data.entry.mbid && (data.entry.kind === 'artist' || data.entry.kind === 'album' || data.entry.kind === 'track'))) {
    return <div className="hero hero-loading" aria-busy="true" />;
  }
  if (data.entry.kind === 'artist') return <Artist entry={data.entry} />;
  return <WorkFiles id={id} e={data.entry} />;
}

/** /work/:id/files: a title's files, searches and download rules. Album and song pages play music, so they link here instead of holding these. */
export function WorkFilesPage() {
  const { id } = useParams({ from: '/work/$id/files' });
  const { data, error } = useApi<WorkDetail>(`/works/${id}`, ['activity']);
  if (error) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">{error}</p></div>;
  if (!data) return <div className="hero hero-loading" aria-busy="true" />;
  if (data.entry.kind === 'artist') return <Artist entry={data.entry} back />;
  return <WorkFiles id={id} e={data.entry} back />;
}

function WorkFiles({ id, e, back = false }: { id: string; e: WorkDetail['entry']; back?: boolean }) {
  const me = useMe();
  return (
    <article className="page">
      {back && <Link to="/work/$id" params={{ id }} className="back-link">‹ {e.title}</Link>}
      <div className="work-head">
        {e.posterPath ? <img className={e.type === 'music' ? 'work-cover square' : 'work-cover'} src={e.posterPath.startsWith('http') ? img(e.posterPath) : tmdbImg('w342', e.posterPath)} alt="" /> : <div className="work-cover art-fallback" style={{ '--h': hue(e.title) } as CSSProperties}><span>{e.title}</span></div>}
        <div>
          <h1 className="page-title">{e.title}</h1>
          <p className="muted">{[e.kind === 'track' ? 'Song' : e.kind === 'album' ? 'Album' : e.type === 'tv' ? 'TV show' : 'Movie', e.artistName, e.year, e.contentRating, e.rating ? `★ ${e.rating.toFixed(1)}` : null].filter(Boolean).join(' · ')}</p>
          <Watchers workId={id} movie={e.type === 'movie' && e.kind !== 'album' && e.kind !== 'track'} rate />
          {canDo(me, 'admin') && !e.tmdbId && (e.kind === 'movie' || e.kind === 'series') && (
            <div className="work-identify">
              <p className="muted">No catalogue match yet, so this title has no artwork or details. Pick the match and Muse 360 fetches them.</p>
              <Identify workId={id} title={e.title} kind={e.kind} />
            </div>
          )}
        </div>
      </div>
      <WorkPanel workId={id} standalone />
    </article>
  );
}

/** Everything about a title that only the library knows. */
/** `season`: show just that season's episodes (the season page) instead of the whole title. */
export function WorkPanel({ workId, standalone = false, between, season }: { workId: string; standalone?: boolean; between?: ReactNode; season?: number }) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  // The Plex tab is for a household that runs Plex beside Muse; without one it would only say nothing is matched.
  const { data: mediaServers } = useApi<{ kind: string }[]>(admin ? '/media-servers' : null);
  const hasPlex = mediaServers?.some((m) => m.kind === 'plex') ?? false;
  const { data, reload } = useApi<WorkDetail>(`/works/${workId}`, ['activity', 'queue']);
  const { data: targets } = useApi<Target[]>(admin ? '/quality/targets' : null);
  const { data: queue } = useApi<QueueRow[]>('/queue', ['queue']);
  const { data: watched } = useApi<EpisodeWatch[]>(`/works/${workId}/episode-watchers`, ['watched']);
  const { data: plays } = useWorkPlays(workId);
  const mine = new Set((watched ?? []).filter((w) => w.finished && w.userId === me?.id).map((w) => w.unitId));
  // For everyone, not only admins: what each episode's file is and where this person left it.
  const { data: fileTracks } = useApi<FileStreams[]>(me && data?.entry.type === 'tv' ? `/works/${workId}/streams` : null);
  const { data: state } = useApi<{ units: { unitId: string; watched: boolean; positionMs: number }[] }>(me && data?.entry.type === 'tv' ? `/works/${workId}/watch-state` : null, ['watched', 'activity']);
  // What an episode row says of its file: the largest, in a few words. Nothing until the file has been read.
  const tracksOf = (unitId: string) => {
    const streams = playedFile(fileTracks, unitId)?.streams;
    return streams && [versionText(streams), tracksText(streams)].filter(Boolean).join('. ');
  };
  const leftAt = (unitId: string) => state?.units.find((u) => u.unitId === unitId && !u.watched && u.positionMs > 0)?.positionMs;
  const mark = (body: { watched: boolean; season?: number; unitId?: string }) => markWatched(workId, body);
  const [search, setSearch] = useState<{ season?: number; episode?: number; label: string }>();
  const [rename, setRename] = useState(false);
  const [edition, setEdition] = useState(false);
  const [details, setDetails] = useState(false);
  const [moving, setMoving] = useState<{ id: string; name: string }>();
  const [showHistory, setShowHistory] = useState(false);
  const [hubTab, setHubTab] = useState<'file' | 'subtitles' | 'scene' | 'watch' | 'log' | 'plex'>();
  const [tagDraft, setTagDraft] = useState('');
  const [probing, setProbing] = useState(false);
  if (!data) return <>{between}</>;
  const e = data.entry;

  const patch = async (body: object) => {
    try {
      await api(`/works/${workId}`, { method: 'PATCH', json: body });
      reload();
      void reloadLibrary();
    } catch (err) {
      toast((err as Error).message);
    }
  };
  const monitorUnit = async (u: { id: string }, monitored: boolean) => {
    await api(`/units/${u.id}`, { method: 'PATCH', json: { monitored } }).catch((err: Error) => toast(err.message));
    reload();
  };
  const matchFile = async (fileId: string, unitIds: string[]) => {
    try {
      await api(`/files/${fileId}`, { method: 'PATCH', json: { unitIds } });
      toast('Matched.');
      reload();
    } catch (err) {
      toast((err as Error).message);
    }
  };
  const tracks = data.tracks ?? [];
  const unmatched = data.seasons.length ? data.files.filter((f) => !f.unitIds.length) : [];
  const unmatchedTracks = e.kind === 'album' && tracks.length ? data.files.filter((f) => !f.unitIds.length) : [];
  // A series shows each file on its episode's row; the flat Files list is for movies and albums.
  const downloading = new Map((queue ?? []).filter((q) => q.workId === workId && ['grabbed', 'downloading', 'importing'].includes(q.status)).flatMap((q) => q.unitIds.map((u) => [u, q] as const)));
  const fileOf = new Map(data.files.flatMap((f) => f.unitIds.map((u) => [u, f] as const)));
  const fileSpecs = (f: FileRow) => {
    const mi = f.facts.mediaInfo;
    const quality = [f.facts.resolution && (RES_LABEL[f.facts.resolution] ?? f.facts.resolution), SOURCE_LABEL[f.facts.source ?? ''] ?? f.facts.source].filter(Boolean).join(' · ');
    const video = [CODEC_LABEL[f.facts.videoCodec ?? ''], ...(f.facts.hdr ?? []).map((h) => HDR_LABEL[h] ?? h), mi?.bitrateKbps && (mi.bitrateKbps >= 1000 ? `${(mi.bitrateKbps / 1000).toFixed(1)} Mbps` : `${mi.bitrateKbps} kbps`)].filter(Boolean).join(' · ');
    const audio = [
      mi?.musicFormat ? mi.musicFormat.toUpperCase() : (f.facts.audioCodecs?.[0] && (AUDIO_LABEL[f.facts.audioCodecs[0]] ?? f.facts.audioCodecs[0])),
      mi?.audioChannels ?? f.facts.audioChannels,
      f.facts.atmos && 'Atmos',
      mi?.audioBitDepth && `${mi.audioBitDepth}-bit`,
      mi?.audioSampleRateKhz && `${mi.audioSampleRateKhz} kHz`,
    ].filter(Boolean).join(' ');
    const subs = mi?.subtitleLanguages?.length
      ? `${mi.subtitleLanguages.slice(0, 4).map((l) => l.toUpperCase()).join(', ')}${mi.hasImageSubtitles ? ' (image subs)' : ''}`
      : mi?.hasImageSubtitles ? 'Image subs (PGS/VobSub)' : '';
    return [
      quality && { label: 'Quality', value: quality, accent: Boolean(f.facts.resolution) },
      video && { label: 'Video', value: video, accent: false },
      audio && { label: 'Audio', value: audio, accent: false },
      subs && { label: 'Subtitles', value: subs, accent: false },
      { label: 'Size', value: bytes(f.size), accent: false },
    ].filter(Boolean) as { label: string; value: string; accent: boolean }[];
  };
  const drop = (unitId: string) => ({
    onDragOver: (ev: React.DragEvent) => { if (ev.dataTransfer.types.includes('application/x-muse-file')) { ev.preventDefault(); ev.currentTarget.classList.add('drop'); } },
    onDragLeave: (ev: React.DragEvent) => ev.currentTarget.classList.remove('drop'),
    onDrop: (ev: React.DragEvent) => { ev.preventDefault(); ev.currentTarget.classList.remove('drop'); void matchFile(ev.dataTransfer.getData('application/x-muse-file'), [unitId]); },
  });
  const searchNow = async () => {
    try {
      await api(`/works/${workId}/search`, { method: 'POST' });
      toast(`Searching for ${e.title}. Results show up in Activity.`);
    } catch (err) {
      toast((err as Error).message);
    }
  };
  const inspectFiles = async () => {
    setProbing(true);
    try {
      const r = await api<{ total: number; probed: number }>(`/works/${workId}/probe`, { method: 'POST' });
      toast(`Inspected ${r.probed} of ${r.total} ${r.total === 1 ? 'file' : 'files'} with ffprobe.`);
      reload();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setProbing(false);
    }
  };

  const defaultName = targets?.find((t) => t.isDefault)?.name ?? 'Balanced 1080p';
  const history = data.activity.slice(0, showHistory ? 12 : 4);
  const series = data.seasons.length > 0;
  const playsCount = plays?.length ?? 0;
  const defaultTab: 'file' | 'subtitles' | 'watch' | 'log' | 'plex' = series ? (playsCount > 0 ? 'watch' : 'log') : 'file';
  const activeTab = hubTab && (!series || hubTab !== 'file') ? hubTab : defaultTab;
  const status = e.episodes
    ? `${e.episodes.have} of ${e.episodes.total} episodes${e.sizeOnDisk > 0 ? ` · ${bytes(e.sizeOnDisk)}` : ''}`
    : data.files.length ? undefined
    : e.monitored ? 'Not downloaded yet. Muse 360 is looking for it.' : 'Not downloaded, and new releases aren’t being downloaded.';

  const moveButton = (f: FileRow, small = false) => <button type="button" className={small ? 'link-btn small' : 'link-btn'} onClick={() => setMoving({ id: f.id, name: f.path.split('/').pop()! })}>Move to another title</button>;
  const moveModal = moving && <Modal title="Move a file to another title" onClose={() => setMoving(undefined)}><MoveFile fileId={moving.id} name={moving.name} from={workId} onMoved={() => { setMoving(undefined); reload(); }} /></Modal>;

  const unmatchedCallout = admin && unmatched.length > 0 && (
    <div className="callout">
      <strong>{unmatched.length} {unmatched.length === 1 ? 'file isn’t' : 'files aren’t'} matched to an episode</strong>
      <p className="muted">{season !== undefined ? 'Drag a file onto its episode below, or pick the episode from the list.' : 'Drag a file onto its episode on its season page, or pick the episode from the list.'}</p>
      <ul className="unmatched">
        {unmatched.map((f) => (
          <li key={f.id} draggable onDragStart={(ev) => { ev.dataTransfer.setData('application/x-muse-file', f.id); ev.dataTransfer.effectAllowed = 'link'; }}>
            <span className="file-name">{f.path.split('/').pop()}</span>
            <select aria-label={`Episode for ${f.path.split('/').pop()}`} value="" onChange={(ev) => ev.target.value && matchFile(f.id, [ev.target.value])}>
              <option value="">Pick an episode…</option>
              {data.seasons.map((s) => <optgroup key={s.id} label={s.number === 0 ? 'Specials' : `Season ${s.number}`}>{s.episodes.map((ep) => <option key={ep.id} value={ep.id}>{ep.number}. {ep.title ?? `Episode ${ep.number}`}</option>)}</optgroup>)}
            </select>
            {moveButton(f)}
          </li>
        ))}
      </ul>
    </div>
  );

  const unmatchedTrackCallout = admin && unmatchedTracks.length > 0 && (
    <div className="callout">
      <strong>{unmatchedTracks.length} {unmatchedTracks.length === 1 ? 'audio file isn’t' : 'audio files aren’t'} matched to a track</strong>
      <p className="muted">Pick the matching track from the list below to map it by hand.</p>
      <ul className="unmatched">
        {unmatchedTracks.map((f) => (
          <li key={f.id}>
            <span className="file-name">{f.path.split('/').pop()}</span>
            <select aria-label={`Track for ${f.path.split('/').pop()}`} value="" onChange={(ev) => ev.target.value && matchFile(f.id, [ev.target.value])}>
              <option value="">Pick a track…</option>
              {tracks.map((t) => <option key={t.id} value={t.id}>{t.disc > 1 ? `${t.disc}-` : ''}{String(t.track).padStart(2, '0')}. {t.title ?? `Track ${t.track}`}</option>)}
            </select>
          </li>
        ))}
      </ul>
    </div>
  );

  if (season !== undefined) {
    const s = data.seasons.find((x) => x.number === season);
    return (
      <div className="work-panel work-panel-season">
        <div className="title-col">
          {unmatchedCallout}
          {!s ? <p className="empty">There’s no season {season}.</p> : (
            <div>
              <div className="season-tools">
                {admin && <>
                  <label className="switch"><input type="checkbox" checked={s.monitored} onChange={(x) => monitorUnit(s, x.target.checked)} /> <span>Download this season</span></label>
                  <button className="pill pill-glass pill-sm" onClick={async () => {
                    try {
                      const r = await api<{ grabbed: boolean; release?: string; message?: string }>(`/works/${workId}/season/${s.number}/search`, { method: 'POST' });
                      toast(r.grabbed ? `Downloading ${r.release}.` : r.message ?? `No matching releases found for Season ${s.number}.`);
                    } catch (err) { toast((err as Error).message); }
                  }}>Search season now</button>
                  <button className="pill pill-glass pill-sm" onClick={() => setSearch({ season: s.number, label: `${e.title} — ${seasonLabel(s.number)}` })}>
                    <Icon.search /> Interactive search
                  </button>
                  {data.files.length > 0 && (
                    <button type="button" className="pill pill-glass pill-sm" disabled={probing} onClick={() => void inspectFiles()}>
                      {probing ? 'Inspecting…' : 'Inspect files'}
                    </button>
                  )}
                </>}
                {me && s.episodes.length > 0 && (s.episodes.every((ep) => mine.has(ep.id))
                  ? <button className="link-btn" onClick={() => mark({ watched: false, season: s.number })}>Mark season unwatched</button>
                  : <button className="link-btn" onClick={() => mark({ watched: true, season: s.number })}>Mark season watched</button>)}
              </div>
              {s.episodes.length === 0 ? <p className="empty">No episodes announced yet.</p> : (
                <ol className="episodes episode-cards">
                  {s.episodes.map((ep) => {
                    const who = (watched ?? []).filter((w) => w.unitId === ep.id);
                    return (
                      <li key={ep.id} id={`episode-${ep.number}`} className={ep.status === 'orphaned' ? 'orphaned' : ''} {...(admin && unmatched.length ? drop(ep.id) : {})}>
                        {(() => {
                          const still = ep.still ? <img className="ep-still" src={tmdbImg('w300', ep.still)} alt="" loading="lazy" /> : <span className="ep-still ep-still-none" aria-hidden="true">{ep.number}</span>;
                          return still;
                        })()}
                        <div className="ep-main">
                          <span className="ep-title"><span className="ep-num">{ep.number}{e.ordering === 'absolute' && ep.numbering?.absolute ? <small className="muted" title="Absolute number"> #{ep.numbering.absolute}</small> : e.ordering === 'dvd' && ep.numbering?.dvd ? <small className="muted" title="DVD order"> DVD {ep.numbering.dvd.season}×{ep.numbering.dvd.episode}</small> : null}</span> {ep.title ?? `Episode ${ep.number}`}{ep.status === 'orphaned' && <small className="muted"> (removed upstream)</small>}</span>
                          <small className="muted">{[ep.airDate ? new Date(`${ep.airDate.slice(0, 10)}T12:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'No date', ep.runtime && `${ep.runtime} min`].filter(Boolean).join(' · ')}</small>
                          {ep.overview && <p className="ep-overview">{ep.overview}</p>}
                          {ep.hasFile && tracksOf(ep.id) && <small className="muted ep-tracks">{tracksOf(ep.id)}</small>}
                          {ep.hasFile && leftAt(ep.id) != null && <small className="muted">Stopped at {clock(leftAt(ep.id)!)}</small>}
                          {me && <button className="link-btn small" aria-pressed={mine.has(ep.id)} onClick={() => mark({ watched: !mine.has(ep.id), unitId: ep.id })}>{mine.has(ep.id) ? 'Watched ✓' : 'Mark watched'}</button>}
                          {ep.hasFile && <AddToButton workId={workId} unitId={ep.id} small />}
                          {admin && fileOf.get(ep.id)?.path && moveButton(fileOf.get(ep.id)!, true)}
                        </div>
                        <span className="ep-watchers" aria-label={who.length ? `Watched by ${who.map((w) => w.name).join(', ')}` : undefined}>
                          {who.slice(0, 3).map((w) => <span key={w.account} title={`${w.name}: ${w.finished ? 'watched' : 'started'}, ${ago(w.lastAt)}`}><Ring name={w.name} avatar={w.avatar} share={w.finished ? 1 : 0.5} size={24} /></span>)}
                          {who.length > 3 && <span className="ep-watchers-more">+{who.length - 3}</span>}
                        </span>
                        {ep.hasFile && fileOf.get(ep.id)
                          ? <FileFacts f={fileOf.get(ep.id)!} />
                          : downloading.has(ep.id) ? <DownloadState q={downloading.get(ep.id)!} />
                          : <span className={ep.monitored ? 's-wanted' : 'muted'}>{ep.monitored ? (ep.airDate && ep.airDate.slice(0, 10) > localDay() ? 'Upcoming' : 'Missing') : 'Skipped'}</span>}
                        {admin && <>
                          <input type="checkbox" aria-label={`Download episode ${ep.number}`} checked={ep.monitored} onChange={(x) => monitorUnit(ep, x.target.checked)} />
                          <button className="pill pill-glass pill-sm" aria-label={`Interactive search for episode ${ep.number}`} onClick={() => setSearch({ season: s.number, episode: ep.number, label: `${e.title} S${String(s.number).padStart(2, '0')}E${String(ep.number).padStart(2, '0')}` })}>
                            <Icon.search /> Interactive search
                          </button>
                        </>}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          )}
        </div>
        {search && <ReleaseSearch workId={workId} seasons={data.seasons} {...search} onClose={() => setSearch(undefined)} />}
        {moveModal}
      </div>
    );
  }

  return (
    <>
      {series && (
        <section className={standalone ? 'seasons-band' : 'title-band seasons-band'} aria-labelledby="seasons-heading">
          <div className="band-head">
            <div className="band-title-group">
              <div className="band-title-row">
                <h2 id="seasons-heading">Seasons</h2>
                {status && <span className="band-meta muted">{status}</span>}
              </div>
              {e.episodes && e.episodes.total > 0 && <div className="meter band-meter"><span style={{ width: `${(100 * e.episodes.have) / e.episodes.total}%` }} /></div>}
            </div>
            {admin && (
              <label className="select-label">
                <span className="sr-only">Episode monitoring strategy</span>
                <select
                  aria-label="Monitoring strategy"
                  defaultValue=""
                  onChange={async (ev) => {
                    const preset = ev.target.value;
                    ev.target.value = '';
                    if (!preset) return;
                    try {
                      await api(`/works/${workId}/monitor-preset`, { json: { preset } });
                      reload();
                      toast(`Updated monitoring strategy (${preset.replace('-', ' ')}).`);
                    } catch (err) { toast((err as Error).message); }
                  }}
                >
                  <option value="">Monitor preset…</option>
                  <option value="all">All episodes</option>
                  <option value="future">Future episodes only</option>
                  <option value="missing">Missing episodes only</option>
                  <option value="latest-season">Latest season only</option>
                  <option value="first-season">First season only</option>
                  <option value="none">Unmonitor all</option>
                </select>
              </label>
            )}
          </div>
          <ul className="season-cards">
            {seasonOrder(data.seasons).map((s) => (
              <SeasonCard
                key={s.id}
                workId={workId}
                show={e.title}
                s={s}
                watched={watched ?? []}
                onSearch={admin ? () => setSearch({ season: s.number, label: `${e.title} — ${seasonLabel(s.number)}` }) : undefined}
              />
            ))}
          </ul>
        </section>
      )}

      {between}

      <section className={standalone ? 'library-hub' : 'title-band library-hub'} aria-label="Your copy">
        <div className="band-head">
          <div className="band-title-group">
            <div className="band-title-row" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
              <h2>{standalone ? 'Files and activity' : 'Your copy'}</h2>
              <MuseIdPill workId={workId} museId={e.museId} externalIds={data.externalIds} admin={admin} onUpdated={reload} />
            </div>
          </div>
          <div className="hub-actions">
            {admin && standalone && <button className="pill pill-glass hub-btn" onClick={searchNow}>Search now</button>}
            {admin && standalone && <button className="pill pill-glass hub-btn" onClick={() => setSearch({ label: e.title })}><Icon.search /> Interactive search</button>}
            {admin && data.files.length > 0 && <button className="pill pill-glass hub-btn" onClick={() => setRename(true)}>Rename files</button>}
            {admin && data.files.length > 0 && (
              <button type="button" className="pill pill-glass hub-btn" disabled={probing} onClick={() => void inspectFiles()}>
                {probing ? 'Inspecting…' : 'Inspect files'}
              </button>
            )}
            {admin && (e.kind === 'movie' || e.kind === 'series') && <button className="pill pill-glass hub-btn" onClick={() => setDetails(true)}>Edit details</button>}
            {admin && e.kind === 'album' && <button className="pill pill-glass hub-btn" onClick={() => setEdition(true)}>Choose an edition</button>}
            <ReportProblem workId={workId} title={e.title} defaultKind={e.type === 'music' ? 'audio' : 'video'} />
          </div>
        </div>

        {unmatchedCallout}
        {unmatchedTrackCallout}

        {admin && standalone && e.kind === 'album' && tracks.length > 0 && (
          <details className="setting-group">
            <summary>Tracks to download ({tracks.filter((t) => t.monitored).length} of {tracks.length})</summary>
            <ul className="rows">
              {tracks.map((t) => (
                <li key={t.id} className="row">
                  <label className="switch"><input type="checkbox" checked={t.monitored} onChange={(x) => void monitorUnit(t, x.target.checked)} /> <span>{t.disc > 1 ? `${t.disc}-` : ''}{t.track}. {t.title ?? `Track ${t.track}`}</span></label>
                  <small className="muted">{t.hasFile ? 'Have' : t.monitored ? 'Missing' : 'Skipped'}</small>
                </li>
              ))}
            </ul>
          </details>
        )}

        <div className={admin ? 'hub-grid' : 'hub-grid hub-grid-single'}>
          <div className="hub-card hub-main">
            <div className="hub-card-head">
              <div className="hub-tabs" role="tablist" aria-label="Library details">
                {!series && (
                  <button role="tab" aria-selected={activeTab === 'file'} onClick={() => setHubTab('file')}>
                    {data.files.length > 1 ? `Files (${data.files.length})` : 'File'}
                  </button>
                )}
                <button role="tab" aria-selected={activeTab === 'watch'} onClick={() => setHubTab('watch')}>
                  {e.type === 'music' ? 'Listening history' : 'Watch history'}{playsCount > 0 ? <span className="hub-tab-count">{playsCount}{playsCount === 20 ? '+' : ''}</span> : null}
                </button>
                <button role="tab" aria-selected={activeTab === 'log'} onClick={() => setHubTab('log')}>
                  Download log{data.activity.length > 0 ? <span className="hub-tab-count">{data.activity.length}</span> : null}
                </button>
                {admin && e.kind !== 'album' && data.files.length > 0 && (
                  <button role="tab" aria-selected={activeTab === 'subtitles'} onClick={() => setHubTab('subtitles')}>
                    Subtitles
                  </button>
                )}
                {admin && e.kind === 'series' && (
                  <button role="tab" aria-selected={activeTab === 'scene'} onClick={() => setHubTab('scene')}>
                    Scene numbering
                  </button>
                )}
                {admin && hasPlex && (
                  <button role="tab" aria-selected={activeTab === 'plex'} onClick={() => setHubTab('plex')}>
                    Plex
                  </button>
                )}
              </div>
            </div>

            <div className="hub-card-body">
              {activeTab === 'subtitles' && admin && <SubtitlesTab key={workId} workId={workId} />}
              {activeTab === 'scene' && admin && e.kind === 'series' && <SceneMappingsTab key={workId} workId={workId} />}
              {activeTab === 'plex' && admin && <PlexWorkTab key={workId} workId={workId} files={data.files} />}
              {activeTab === 'file' && !series && (
                data.files.length > 0 ? (
                  <ul className="hub-files">
                    {data.upgradeStatus && (
                      <li className="hub-file hub-goal">
                        <span className={`status-pill ${data.upgradeStatus.wanted ? 's-wanted' : 's-available'}`}>{data.upgradeStatus.wanted ? 'Looking for a better copy' : 'Quality goal reached'}</span>
                        <span className="muted">{data.upgradeStatus.summary}</span>
                      </li>
                    )}
                    {data.files.map((f) => (
                      <li key={f.id} className="hub-file">
                        <dl className="spec-strip">
                          {fileSpecs(f).map((spec) => (
                            <div key={spec.label}>
                              <dt>{spec.label}</dt>
                              <dd className={spec.accent ? 'spec-accent' : undefined}>{spec.value}</dd>
                            </div>
                          ))}
                        </dl>
                        <div className="hub-file-foot">
                          <span className="file-name">{f.path?.split('/').pop()}</span>
                          {admin && e.kind === 'movie' && f.path && !f.extra && moveButton(f)}
                          <small className="muted">{[f.facts.version && `${targets?.find((t) => t.id === f.facts.version)?.name ?? 'Extra'} copy`, f.importedAt && `Added ${ago(f.importedAt)}`, f.facts.releaseGroup && `Released by ${f.facts.releaseGroup}`].filter(Boolean).join(' · ')}</small>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="hub-empty muted">{status}</p>
                )
              )}

              {activeTab === 'watch' && <WatchHistory workId={workId} embedded />}

              {activeTab === 'log' && (
                data.activity.length > 0 ? (
                  <div className="hub-log-wrap">
                    <ol className="hub-list history">{history.map((a) => <li key={a.id}><span title={a.message}>{a.message}</span><time className="muted" dateTime={a.at}>{ago(a.at)}</time></li>)}</ol>
                    {data.activity.length > 4 && (
                      <div className="hub-list-foot">
                        <span className="muted">{data.activity.length} events</span>
                        <button className="link-btn" onClick={() => setShowHistory(!showHistory)}>{showHistory ? 'Show less' : 'Show more'}</button>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="hub-empty muted">No download activity recorded yet.</p>
                )
              )}
            </div>
          </div>

          {admin && (
            <aside className="hub-card hub-rules" aria-label="Download settings">
              <div className="hub-card-head">
                <h3>Library rules</h3>
              </div>
              <ul className="hub-rules-list">
                <li><label className="setting switch"><span>Download new releases</span><input type="checkbox" checked={e.monitored} onChange={(x) => patch({ monitored: x.target.checked })} /></label></li>
                {targets && (
                  <li><label className="setting"><span>Quality</span>
                    <select value={e.targetId ?? ''} onChange={(x) => patch({ targetId: x.target.value || null })}>
                      <option value="">{defaultName} (default)</option>
                      {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </label></li>
                )}
                {targets && e.kind !== 'album' && (
                  <li><div className="setting" role="group" aria-label="Also keep"><span>Also keep</span>
                    <div className="versions">
                      {(e.versions ?? []).map((v) => (
                        <span key={v} className="chip">{targets.find((t) => t.id === v)?.name ?? 'Unknown'}
                          <button aria-label={`Stop keeping the ${targets.find((t) => t.id === v)?.name} copy`} onClick={() => patch({ versions: (e.versions ?? []).filter((x) => x !== v) })}>×</button>
                        </span>
                      ))}
                      <select aria-label="Add another version" value="" onChange={(x) => x.target.value && patch({ versions: [...(e.versions ?? []), x.target.value] })}>
                        <option value="">{e.versions?.length ? 'Add another…' : 'Only one copy'}</option>
                        {targets.filter((t) => t.id !== (e.targetId ?? targets.find((d) => d.isDefault)?.id) && !(e.versions ?? []).includes(t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    </div>
                  </div></li>
                )}
                {e.kind === 'series' && (
                  <li><label className="setting"><span>Episode order</span>
                    <select value={e.ordering ?? 'aired'} onChange={(x) => patch({ ordering: x.target.value })}>
                      <option value="aired">As aired</option>
                      <option value="dvd">DVD</option>
                      <option value="absolute">Absolute (anime)</option>
                    </select>
                  </label></li>
                )}
                <li>
                  <div className="setting" role="group" aria-label="Tags">
                    <span>Tags</span>
                    <div className="versions" style={{ flexWrap: 'wrap', gap: '0.35rem' }}>
                      {(e.tags ?? []).map((t) => (
                        <span key={t} className="chip">
                          #{t}
                          <button type="button" aria-label={`Remove tag ${t}`} onClick={() => patch({ tags: (e.tags ?? []).filter((x) => x !== t) })}>×</button>
                        </span>
                      ))}
                      <form
                        style={{ display: 'inline-flex', gap: '0.25rem' }}
                        onSubmit={(ev) => {
                          ev.preventDefault();
                          const clean = tagDraft.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '');
                          if (!clean) return;
                          setTagDraft('');
                          void patch({ tags: [...new Set([...(e.tags ?? []), clean])] });
                        }}
                      >
                        <input
                          aria-label="Add tag"
                          placeholder="Add tag…"
                          value={tagDraft}
                          onChange={(ev) => setTagDraft(ev.target.value)}
                          style={{ width: '7.5rem', fontSize: '0.82rem', padding: '0.25rem 0.45rem' }}
                        />
                      </form>
                    </div>
                  </div>
                </li>
              </ul>
              {e.path && (
                <div className="hub-path" title={e.path}>
                  <span>{data.files.length ? 'Folder' : 'Target folder'}</span>
                  <code>{e.path}</code>
                </div>
              )}
            </aside>
          )}
        </div>
      </section>

      {search && <ReleaseSearch workId={workId} seasons={series ? data.seasons : undefined} {...search} onClose={() => setSearch(undefined)} />}
      {edition && <EditionPicker workId={workId} onClose={() => { setEdition(false); reload(); }} />}
      {rename && <RenamePreview workId={workId} onClose={() => { setRename(false); reload(); }} />}
      {details && <Modal title={`Details of ${e.title}`} onClose={() => { setDetails(false); reload(); }}><EditDetails entry={e} onChanged={reload} /></Modal>}
      {moveModal}
    </>
  );
}

// ---------- Seasons as cards, and a page for each ----------
const seasonLabel = (n: number) => (n === 0 ? 'Specials' : `Season ${n}`);
/** Season 1 first, specials last. */
const seasonOrder = (seasons: Season[]) => [...seasons].sort((a, b) => (a.number === 0 ? 1 : b.number === 0 ? -1 : a.number - b.number));

/**
 * Each person who watched any of a season: episodes finished and started, and how far round their ring goes
 * (an episode they're partway through counts as half). Most watched first.
 */
function seasonPeople(s: Season, watched: EpisodeWatch[]) {
  const ids = new Set(s.episodes.map((e) => e.id));
  const by = new Map<string, EpisodeWatch & { done: number; started: number }>();
  for (const w of watched) {
    if (!ids.has(w.unitId)) continue;
    const p = by.get(w.account) ?? { ...w, done: 0, started: 0 };
    if (w.finished) p.done++; else p.started++;
    by.set(w.account, p);
  }
  const total = s.episodes.length || 1;
  return [...by.values()].map((p) => ({ ...p, share: (p.done + p.started / 2) / total, said: p.done === s.episodes.length ? 'All watched' : p.done ? `${p.done} of ${s.episodes.length} watched` : 'Started' }))
    .sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

/** A face with a ring around it, filled to `share` (0–1). */
export function Ring({ name, avatar, share, size = 32 }: { name: string; avatar: string | null; share: number; size?: number }) {
  const box = size + 8;
  const r = box / 2 - 1.5;
  const c = 2 * Math.PI * r;
  return (
    <span className="ring" style={{ width: box, height: box }}>
      <svg viewBox={`0 0 ${box} ${box}`} aria-hidden="true">
        <circle className="ring-track" cx={box / 2} cy={box / 2} r={r} />
        {share > 0 && <circle className={share >= 1 ? 'ring-fill ring-done' : 'ring-fill'} cx={box / 2} cy={box / 2} r={r} strokeDasharray={`${c * Math.min(share, 1)} ${c}`} transform={`rotate(-90 ${box / 2} ${box / 2})`} />}
      </svg>
      <Face name={name} avatar={avatar} size={size} />
    </span>
  );
}

function SeasonCard({ workId, show, s, watched, onSearch }: { workId: string; show: string; s: Season; watched: EpisodeWatch[]; onSearch?: () => void }) {
  const total = s.episodes.length;
  const have = s.episodes.filter((x) => x.hasFile).length;
  const missing = s.episodes.filter((x) => !x.hasFile && x.monitored && x.airDate && x.airDate.slice(0, 10) <= localDay()).length;
  const [badge, tone] = total === 0 ? ['Coming', 'badge-off'] : have === total ? ['Complete', 'badge-available'] : s.monitored ? ['Wanted', 'badge-wanted'] : ['Skipped', 'badge-off'];
  const people = seasonPeople(s, watched);
  return (
    <li className="season-card">
      <Link to="/work/$id/season/$season" params={{ id: workId, season: String(s.number) }} className="season-card-link">
        <div className="season-poster">
          {s.poster ? <img src={tmdbImg('w342', s.poster)} alt="" loading="lazy" /> : <div className="art-fallback" style={{ '--h': hue(show) } as CSSProperties}><span>{seasonLabel(s.number)}</span></div>}
          <span className={`badge ${tone} season-badge`}>{badge}</span>
        </div>
        <span className="season-card-name">{seasonLabel(s.number)}</span>
        <span className="season-card-count muted">
          {!total ? 'Not announced yet' : missing > 0 ? <>{have} of {total} · <span className="s-wanted">{missing} missing</span></> : `${have} of ${total} ${total === 1 ? 'episode' : 'episodes'}`}
        </span>
        {total > 0 && <span className="meter season-card-meter"><span style={{ width: `${(100 * have) / total}%` }} /></span>}
      </Link>
      {onSearch && (
        <button type="button" className="pill pill-glass pill-sm season-card-search" aria-label={`Interactive search for ${seasonLabel(s.number)}`} onClick={onSearch}>
          <Icon.search /> Interactive search
        </button>
      )}
      {people.length > 0 && (
        <ul className="season-rings" aria-label={`Watched by ${people.map((p) => `${p.name} (${p.said})`).join(', ')}`}>
          {people.slice(0, 4).map((p) => <li key={p.account} title={`${p.name}: ${p.said}`}><Ring name={p.name} avatar={p.avatar} share={p.share} size={26} /></li>)}
          {people.length > 4 && <li className="ring-more">+{people.length - 4}</li>}
        </ul>
      )}
    </li>
  );
}

/** /work/:id/season/:season: one season, its artwork, who's watching it, and every episode. */
export function SeasonPage() {
  const { id, season } = useParams({ from: '/work/$id/season/$season' });
  const n = Number(season);
  const { data, error } = useApi<WorkDetail>(`/works/${id}`, ['activity', 'queue']);
  const { data: watched } = useApi<EpisodeWatch[]>(`/works/${id}/episode-watchers`, ['watched']);
  if (error) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">{error}</p></div>;
  if (!data) return <div className="hero hero-loading" aria-busy="true" />;
  const e = data.entry;
  const s = data.seasons.find((x) => x.number === n);
  const total = s?.episodes.length ?? 0;
  const have = s?.episodes.filter((x) => x.hasFile).length ?? 0;
  const people = s ? seasonPeople(s, watched ?? []) : [];
  const title = e.tmdbId && e.type !== 'music' ? `${e.type}-${e.tmdbId}` : null;
  return (
    <article className="page season-page">
      {title ? <Link to="/title/$id" params={{ id: title }} className="back-link">‹ {e.title}</Link> : <Link to="/work/$id" params={{ id }} className="back-link">‹ {e.title}</Link>}
      <div className="season-head">
        <div className="season-poster">
          {s?.poster ? <img src={tmdbImg('w342', s.poster)} alt="" /> : <div className="art-fallback" style={{ '--h': hue(e.title) } as CSSProperties}><span>{seasonLabel(n)}</span></div>}
        </div>
        <div className="season-info">
          <h1 className="page-title">{seasonLabel(n)}</h1>
          <p className="muted">{[e.title, s?.airDate?.slice(0, 4), total ? `${total} ${total === 1 ? 'episode' : 'episodes'}` : null].filter(Boolean).join(' · ')}</p>
          {s?.overview && <p className="season-overview">{s.overview}</p>}
          {total > 0 && <>
            <p className="season-have">{have} of {total} in your library</p>
            <span className="meter"><span style={{ width: `${(100 * have) / total}%` }} /></span>
          </>}
          {people.length > 0 && (
            <ul className="season-people" aria-label="Who's watched this season">
              {people.map((p) => (
                <li key={p.account}>
                  <Ring name={p.name} avatar={p.avatar} share={p.share} size={36} />
                  <span>{p.name}<small className="muted">{p.said}</small></span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {data.seasons.length > 1 && (
        <nav className="season-switch" aria-label="Seasons">
          {seasonOrder(data.seasons).map((x) => <Link key={x.id} to="/work/$id/season/$season" params={{ id, season: String(x.number) }} className={x.number === n ? 'chip chip-on' : 'chip'} aria-current={x.number === n ? 'page' : undefined}>{seasonLabel(x.number)}</Link>)}
        </nav>
      )}
      <WorkPanel workId={id} standalone season={n} />
    </article>
  );
}

// ---------- Manual release search ----------
type Release = { guid: string; title: string; sizeBytes?: number; seeders?: number; peers?: number; protocol: 'torrent' | 'usenet'; indexer: string; publishedAt?: string; flags?: string[] };
type Facts = { quality: string; resolution: string | null; source: string | null; codec: string | null; hdr: string[]; audio: string[]; edition: string | null; service: string | null; proper: boolean; languages: string[]; group: string | null; season: number | null; episodes: number[] | null; seasonPack: boolean; title: string };
type Decision = { rank: number; release: Release; accepted: boolean; verdict: string; rejections: string[]; unitIds: string[]; facts: Facts };
type SortKey = 'rank' | 'quality' | 'size' | 'age' | 'seeders' | 'indexer';

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <dialog className="sheet" open aria-label={title} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="sheet-head">
        <h2>{title}</h2>
        <button className="pill pill-glass" onClick={onClose} autoFocus>Close</button>
      </div>
      {children}
    </dialog>
  );
}

const RES_ORDER: Record<string, number> = { '2160p': 4, '1080p': 3, '720p': 2, '576p': 1, '480p': 0 };
const ageOf = (d: Decision) => (d.release.publishedAt ? Date.now() - new Date(d.release.publishedAt).getTime() : Infinity);
const SORTS: Record<SortKey, (a: Decision, b: Decision) => number> = {
  rank: (a, b) => a.rank - b.rank,
  quality: (a, b) => (RES_ORDER[b.facts.resolution ?? ''] ?? -1) - (RES_ORDER[a.facts.resolution ?? ''] ?? -1) || a.rank - b.rank,
  size: (a, b) => (b.release.sizeBytes ?? 0) - (a.release.sizeBytes ?? 0),
  age: (a, b) => ageOf(a) - ageOf(b),
  seeders: (a, b) => (b.release.seeders ?? -1) - (a.release.seeders ?? -1),
  indexer: (a, b) => a.release.indexer.localeCompare(b.release.indexer) || a.rank - b.rank,
};
const SORT_LABEL: [SortKey, string][] = [['rank', 'Best'], ['quality', 'Quality'], ['size', 'Size'], ['age', 'Newest'], ['seeders', 'Seeders'], ['indexer', 'Indexer']];
export const RES_LABEL: Record<string, string> = { '2160p': '4K', '1080p': '1080p', '720p': '720p', '576p': 'SD', '480p': 'SD' };
/** A file on an episode row: a check, its resolution (and HDR) as chips, an icon for where it came from, and its codec. */
function FileFacts({ f }: { f: FileRow }) {
  const res = f.facts.resolution ? RES_LABEL[f.facts.resolution] ?? f.facts.resolution : null;
  const src = f.facts.source;
  const hdr = f.facts.hdr?.[0];
  const codec = CODEC_LABEL[f.facts.videoCodec ?? ''];
  const said = [res, src && `${SOURCE_SAY[src] ?? SOURCE_LABEL[src] ?? src} (${SOURCE_LABEL[src] ?? src})`, hdr && (HDR_LABEL[hdr] ?? hdr), codec && `${codec} video`, bytes(f.size)].filter(Boolean).join(' · ');
  const icon = src ? SOURCE_ICON[src] : undefined;
  return (
    <span className="ep-file" title={f.path ? `${said}\n${f.path.split('/').pop()}` : said}>
      <span className="sr-only">{said}</span>
      <span className="ep-have" aria-hidden="true">{Icon.check()}</span>
      {res && <span className={`q-chip${res === '4K' ? ' q-chip-4k' : ''}`} aria-hidden="true">{res}</span>}
      {hdr && <span className="q-chip q-chip-hdr" aria-hidden="true">{hdr === 'dv' ? 'DV' : 'HDR'}</span>}
      {src && <span className="q-src" aria-hidden="true">{icon ? Icon[icon]() : SOURCE_LABEL[src] ?? src}</span>}
      {codec && <span className="q-codec" aria-hidden="true">{codec}</span>}
    </span>
  );
}

/** A download under way for an episode: an arrow, how it's going (the same words as the queue), and a thin bar once it has started. */
function DownloadState({ q }: { q: QueueRow }) {
  const pct = Math.min(99, Math.round(q.progress * 100)); // 99.9% isn't done: still downloading
  const started = q.progress > 0 && q.progress < 1 && q.status !== 'importing';
  const label = q.status === 'importing' ? 'Importing'
    : q.state === 'completed' || q.state === 'seeding' ? 'Ready to import'
    : q.state === 'stalled' ? (started ? `Stalled at ${pct}%` : 'Stalled')
    : started ? `${pct}%`
    : 'Waiting to start';
  return (
    <span className={`ep-dl s-pending${q.state === 'stalled' ? ' ep-dl-stalled' : ''}`} title={`${q.release}${q.client ? ` in ${q.client}` : ''}`}>
      {Icon.download()}
      <span>{label === `${pct}%` && <span className="sr-only">Downloading, </span>}{label}</span>
      {started && <span className="ep-dl-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>}
    </span>
  );
}

const SOURCE_ICON: Record<string, 'web' | 'disc' | 'antenna'> = { webdl: 'web', webrip: 'web', web: 'web', remux: 'disc', bluray: 'disc', dvd: 'disc', hdtv: 'antenna' };
const SOURCE_SAY: Record<string, string> = { webdl: 'Web download', webrip: 'Recorded from a stream', web: 'From the web', remux: 'Straight from the disc', bluray: 'Blu-ray', dvd: 'DVD', hdtv: 'TV broadcast', telesync: 'Telesync', cam: 'Filmed in a cinema' };
const SOURCE_LABEL: Record<string, string> = { remux: 'Remux', bluray: 'Blu-ray', webdl: 'WEB-DL', webrip: 'WEBRip', web: 'Web', hdtv: 'HDTV', dvd: 'DVD', telesync: 'Telesync', cam: 'Cam' };
const CODEC_LABEL: Record<string, string> = { h265: 'H.265', h264: 'H.264', av1: 'AV1', xvid: 'XviD', vc1: 'VC-1', mpeg2: 'MPEG-2' };
const HDR_LABEL: Record<string, string> = { dv: 'Dolby Vision', hdr10plus: 'HDR10+', hdr10: 'HDR10', hdr: 'HDR', hlg: 'HLG' };
const AUDIO_LABEL: Record<string, string> = { truehd: 'TrueHD', 'dts-hd-ma': 'DTS-HD MA', 'dts-x': 'DTS:X', 'dts-hd': 'DTS-HD', dts: 'DTS', ddp: 'DD+', dd: 'DD', aac: 'AAC', flac: 'FLAC', opus: 'Opus', pcm: 'PCM', mp3: 'MP3', atmos: 'Atmos' };
const SERVICE_LABEL: Record<string, string> = { AMZN: 'Amazon', NF: 'Netflix', DSNP: 'Disney+', ATVP: 'Apple TV+', HMAX: 'Max', MAX: 'Max', HULU: 'Hulu', PCOK: 'Peacock', PMTP: 'Paramount+', CRAV: 'Crave', STAN: 'Stan', CR: 'Crunchyroll', iT: 'iTunes', ROKU: 'Roku', VUDU: 'Vudu' };
const audioOf = (f: Facts) => f.audio.map((a) => AUDIO_LABEL[a] ?? a).join(' ');
const coverage = (f: Facts) => f.season === null ? '' : f.seasonPack ? `Season ${f.season}` : f.episodes?.length ? `S${String(f.season).padStart(2, '0')}${f.episodes.map((e) => `E${String(e).padStart(2, '0')}`).join('')}` : '';

export type SearchSeason = {
  number: number;
  episodeCount?: number;
  episodes?: { number: number; title?: string | null }[];
};

export type PreviewTarget =
  | {
      type: 'movie' | 'tv';
      tmdbId: number;
      title: string;
      year?: number | null;
      imdbId?: string | null;
      tvdbId?: number | null;
    }
  | {
      type: 'album' | 'track';
      mbid: string;
      title: string;
      artist?: string | null;
      artistMbid?: string | null;
      albumTitle?: string | null;
      albumMbid?: string | null;
      year?: number | null;
      lengthMs?: number | null;
    };

/**
 * Interactive search across every connected indexer (Prowlarr / Jackett) for a movie, TV series, season, or episode.
 * Shows all releases by default (Quality Target matches first, followed by rejected releases with clear reasons and
 * "Download anyway"), sortable/filterable, with a TV season/episode scope picker and custom free-text query override.
 */
export function ReleaseSearch({
  workId,
  preview,
  season,
  episode,
  seasons: propSeasons,
  isSeries,
  label,
  onClose,
}: {
  workId?: string;
  preview?: PreviewTarget;
  season?: number;
  episode?: number;
  seasons?: SearchSeason[];
  isSeries?: boolean;
  label: string;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [fresh, setFresh] = useState(0);
  const [pickedSeason, setPickedSeason] = useState<number | undefined>(season);
  const [pickedEpisode, setPickedEpisode] = useState<number | undefined>(episode);
  const [grabbingGuid, setGrabbingGuid] = useState<string | null>(null);

  // Load seasons/episodes when opened from a TV series hero that only passed workId.
  const { data: workDetail } = useApi<WorkDetail>(workId && !propSeasons && isSeries ? `/works/${workId}` : null);
  const seasons: SearchSeason[] = propSeasons ?? (workDetail?.seasons ?? []);
  const orderedSeasons = seasons.length
    ? [...seasons].sort((a, b) => (a.number === 0 ? 1 : b.number === 0 ? -1 : a.number - b.number))
    : [];
  const activeSeason = pickedSeason !== undefined ? orderedSeasons.find((s) => s.number === pickedSeason) : undefined;
  const seasonEpisodes: { number: number; title?: string | null }[] = activeSeason
    ? (activeSeason.episodes?.length
        ? activeSeason.episodes
        : Array.from({ length: activeSeason.episodeCount ?? 0 }, (_, idx) => ({ number: idx + 1 })))
    : [];
  const showSeriesScope = orderedSeasons.length > 0;

  const params = new URLSearchParams();
  if (workId) {
    if (pickedSeason !== undefined) params.set('season', String(pickedSeason));
    else if (showSeriesScope || isSeries) params.set('scope', 'all');
    if (pickedEpisode !== undefined) params.set('episode', String(pickedEpisode));
    if (query) params.set('q', query);
    if (fresh) params.set('fresh', String(fresh));
  } else if (preview) {
    params.set('type', preview.type);
    if (preview.type === 'movie' || preview.type === 'tv') {
      params.set('tmdbId', String(preview.tmdbId));
      if (preview.imdbId && /^tt\d{4,12}$/.test(preview.imdbId.trim())) params.set('imdbId', preview.imdbId.trim());
      if (preview.tvdbId && Number.isInteger(preview.tvdbId) && preview.tvdbId > 0) params.set('tvdbId', String(preview.tvdbId));
    } else if (preview.type === 'album' || preview.type === 'track') {
      if (preview.mbid && /^[0-9a-f-]{36}$/i.test(preview.mbid)) params.set('mbid', preview.mbid);
      if (preview.artist?.trim()) params.set('artist', preview.artist.trim());
    }
    if (preview.title?.trim()) params.set('title', preview.title.trim());
    if (preview.year && Number.isInteger(preview.year) && preview.year >= 1000 && preview.year <= 9999) params.set('year', String(preview.year));
    if (pickedSeason !== undefined) params.set('season', String(pickedSeason));
    if (pickedEpisode !== undefined) params.set('episode', String(pickedEpisode));
    if (query) params.set('q', query);
    if (fresh) params.set('fresh', String(fresh));
  }
  const searchUrl = workId
    ? `/works/${workId}/releases?${params}`
    : preview
      ? `/releases/search?${params}`
      : null;
  const { data, error } = useApi<Decision[]>(searchUrl);
  const [matchFilter, setMatchFilter] = useState<'all' | 'fit' | 'rejected'>('all');
  const [sort, setSort] = useState<SortKey>('rank');
  const [res, setRes] = useState('');
  const [indexer, setIndexer] = useState('');
  const [protocol, setProtocol] = useState('');
  const [codec, setCodec] = useState('');
  const [hdr, setHdr] = useState('');
  const [freeleechOnly, setFreeleechOnly] = useState(false);
  const [packFilter, setPackFilter] = useState<'' | 'pack' | 'single'>('');
  const [losslessOnly, setLosslessOnly] = useState(false);
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<string>();
  const [override, setOverride] = useState<Record<string, { season: string; episodes: string }>>({});
  // A search in your own words can find anything, so every result shows and you say which episodes it covers.
  const own = Boolean(query);

  const blockRelease = async (d: Decision) => {
    if (!workId) return;
    try {
      await api(`/works/${workId}/blocklist`, { json: { title: d.release.title, guid: d.release.guid } });
      setBlocked((prev) => new Set([...prev, d.release.guid]));
      toast(`Blocklisted ${d.release.title}.`);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const grab = async (d: Decision) => {
    if (!d.accepted && !confirm(`This release doesn’t fit your Quality Target:\n\n• ${d.rejections.join('\n• ')}\n\nDownload it anyway?`)) return;
    setGrabbingGuid(d.release.guid);
    try {
      let targetWorkId = workId;
      if (!targetWorkId && preview) {
        if (preview.type === 'movie' || preview.type === 'tv') {
          const added = await api<Entry>('/library', { json: { type: preview.type, tmdbId: preview.tmdbId, search: false } });
          remember([added]);
          targetWorkId = added.id;
        } else if (preview.type === 'album') {
          const added = await api<{ id: string }>('/music/albums', { json: { mbid: preview.mbid, search: false } });
          targetWorkId = added.id;
        } else if (preview.type === 'track') {
          const added = await api<{ id: string }>('/music/tracks', {
            json: {
              mbid: preview.mbid,
              title: preview.title,
              artistName: preview.artist ?? null,
              artistMbid: preview.artistMbid ?? null,
              albumTitle: preview.albumTitle ?? null,
              albumMbid: preview.albumMbid ?? null,
              year: preview.year ?? null,
              lengthMs: preview.lengthMs ?? null,
              search: false,
            },
          });
          targetWorkId = added.id;
        }
      }
      if (!targetWorkId) throw new Error('Could not resolve library title to grab release');
      const o = override[d.release.guid];
      const eps = (o?.episodes ?? '').split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const body = o && (o.season !== '' || eps.length)
        ? { release: d.release, verdict: d.verdict, season: Number(o.season || pickedSeason || 1), episodes: eps.length ? eps : undefined }
        : !workId && pickedSeason !== undefined
          ? { release: d.release, verdict: d.verdict, season: pickedSeason, ...(pickedEpisode !== undefined ? { episodes: [pickedEpisode] } : {}) }
          : { release: d.release, verdict: d.verdict, unitIds: d.unitIds };
      await api(`/works/${targetWorkId}/grab`, { json: body });
      toast(`Downloading ${d.release.title}.`);
      if (!workId) void reloadLibrary();
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setGrabbingGuid(null);
    }
  };

  const all = (data ?? []).filter((d) => !blocked.has(d.release.guid));
  const indexers = [...new Set(all.map((d) => d.release.indexer))].sort();
  const resolutions = [...new Set(all.map((d) => d.facts.resolution).filter(Boolean) as string[])].sort((a, b) => (RES_ORDER[b] ?? 0) - (RES_ORDER[a] ?? 0));
  const codecs = [...new Set(all.map((d) => d.facts.codec).filter(Boolean) as string[])].sort();
  const hasHdr = all.some((d) => d.facts.hdr.length) && all.some((d) => !d.facts.hdr.length);
  const hasFreeleech = all.some((d) => d.release.flags?.includes('freeleech'));
  const hasPacks = all.some((d) => d.facts.seasonPack) && all.some((d) => !d.facts.seasonPack);
  const hasMusic = all.some((d) => Boolean((d as Decision & { music?: { lossless?: boolean } | null }).music));
  const fits = all.filter((d) => d.accepted).length;
  const rejectedCount = all.length - fits;
  const shown = all
    .filter((d) => own || matchFilter === 'all' || (matchFilter === 'fit' ? d.accepted : !d.accepted))
    .filter((d) => (!res || d.facts.resolution === res) && (!indexer || d.release.indexer === indexer) && (!protocol || d.release.protocol === protocol)
      && (!codec || d.facts.codec === codec) && (!hdr || (hdr === 'hdr') === d.facts.hdr.length > 0)
      && (!freeleechOnly || Boolean(d.release.flags?.includes('freeleech')))
      && (!packFilter || (packFilter === 'pack' ? d.facts.seasonPack : !d.facts.seasonPack))
      && (!losslessOnly || Boolean((d as Decision & { music?: { lossless?: boolean } | null }).music?.lossless)))
    .sort(SORTS[sort]);
  const pickedUnits = pickedSeason !== undefined;
  const baseLabel = label.split(' — ')[0];
  const scopeLabel = pickedSeason === undefined
    ? label
    : pickedEpisode !== undefined
      ? `${baseLabel} · S${String(pickedSeason).padStart(2, '0')}E${String(pickedEpisode).padStart(2, '0')}`
      : `${baseLabel} · ${seasonLabel(pickedSeason)}`;

  return (
    <Modal title={`Interactive search — ${scopeLabel}`} onClose={onClose}>
      {showSeriesScope && (
        <div className="release-scope" role="group" aria-label="Search scope">
          <label className="select-label">
            <span>Season</span>
            <select
              aria-label="Search season"
              value={pickedSeason === undefined ? '' : String(pickedSeason)}
              onChange={(e) => {
                const next = e.target.value === '' ? undefined : Number(e.target.value);
                setPickedSeason(next);
                setPickedEpisode(undefined);
              }}
            >
              <option value="">All seasons (series search)</option>
              {orderedSeasons.map((s) => (
                <option key={s.number} value={String(s.number)}>{seasonLabel(s.number)}</option>
              ))}
            </select>
          </label>
          {pickedSeason !== undefined && (
            <label className="select-label">
              <span>Episode</span>
              <select
                aria-label="Search episode"
                value={pickedEpisode === undefined ? '' : String(pickedEpisode)}
                onChange={(e) => setPickedEpisode(e.target.value === '' ? undefined : Number(e.target.value))}
              >
                <option value="">All in {seasonLabel(pickedSeason)} (packs and episodes)</option>
                {seasonEpisodes.map((ep) => (
                  <option key={ep.number} value={String(ep.number)}>
                    E{String(ep.number).padStart(2, '0')}{ep.title ? ` — ${ep.title}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); setQuery(text.trim()); }}>
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Override search query (optional, e.g. original or alternate title)" aria-label="Search in your own words" />
        <button className="pill pill-glass">{text.trim() ? 'Search' : 'Reset query'}</button>
        <button type="button" className="link-btn" onClick={() => setFresh(Date.now())}>Refresh from indexers</button>
      </form>
      {error ? <p className="form-error">{error}</p> : !data ? <p className="empty">Querying your indexers…</p> : (
        <>
          <div className="toolbar release-tools">
            <label className="select-label">Sort by
              <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>{SORT_LABEL.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            </label>
            {resolutions.length > 1 && <label className="select-label">Quality
              <select value={res} onChange={(e) => setRes(e.target.value)}><option value="">Any</option>{resolutions.map((r) => <option key={r}>{r}</option>)}</select>
            </label>}
            {codecs.length > 1 && <label className="select-label">Encoding
              <select value={codec} onChange={(e) => setCodec(e.target.value)}><option value="">Any</option>{codecs.map((c) => <option key={c} value={c}>{CODEC_LABEL[c] ?? c}</option>)}</select>
            </label>}
            {hasHdr && <label className="select-label">HDR
              <select value={hdr} onChange={(e) => setHdr(e.target.value)}><option value="">Either</option><option value="hdr">HDR or Dolby Vision</option><option value="sdr">Not HDR</option></select>
            </label>}
            {indexers.length > 1 && <label className="select-label">Indexer
              <select value={indexer} onChange={(e) => setIndexer(e.target.value)}><option value="">All</option>{indexers.map((r) => <option key={r}>{r}</option>)}</select>
            </label>}
            {new Set(all.map((d) => d.release.protocol)).size > 1 && <label className="select-label">Kind
              <select value={protocol} onChange={(e) => setProtocol(e.target.value)}><option value="">Torrent and Usenet</option><option value="torrent">Torrent</option><option value="usenet">Usenet</option></select>
            </label>}
            {(hasFreeleech || hasPacks || hasMusic) && (
              <div className="chips" role="group" aria-label="Quick filters">
                {hasFreeleech && <button type="button" aria-pressed={freeleechOnly} onClick={() => setFreeleechOnly((v) => !v)}>Freeleech</button>}
                {hasPacks && <button type="button" aria-pressed={packFilter === 'pack'} onClick={() => setPackFilter(packFilter === 'pack' ? '' : 'pack')}>Season packs</button>}
                {hasPacks && <button type="button" aria-pressed={packFilter === 'single'} onClick={() => setPackFilter(packFilter === 'single' ? '' : 'single')}>Single episodes</button>}
                {hasMusic && <button type="button" aria-pressed={losslessOnly} onClick={() => setLosslessOnly((v) => !v)}>Lossless only</button>}
              </div>
            )}
          </div>
          <div className="release-summary-bar">
            <p className="muted" style={{ margin: 0 }}>
              {own
                ? `${all.length} release${all.length === 1 ? '' : 's'} for “${query}”.`
                : `${all.length} release${all.length === 1 ? '' : 's'} found · ${fits} match${fits === 1 ? 'es' : ''} your Quality Target${rejectedCount > 0 ? ` · ${rejectedCount} outside profile (downloadable anyway)` : ''}.`}
              {!workId && preview && ' Picking a release adds this title to your library automatically.'}
            </p>
            {!own && all.length > 0 && rejectedCount > 0 && (
              <div className="chips" role="group" aria-label="Profile match filter">
                <button type="button" aria-pressed={matchFilter === 'all'} onClick={() => setMatchFilter('all')}>All ({all.length})</button>
                <button type="button" aria-pressed={matchFilter === 'fit'} onClick={() => setMatchFilter('fit')}>Matches ({fits})</button>
                <button type="button" aria-pressed={matchFilter === 'rejected'} onClick={() => setMatchFilter('rejected')}>Outside profile ({rejectedCount})</button>
              </div>
            )}
          </div>
          <ul className="releases">
            {shown.map((d) => {
              const r = d.release;
              const why = open === r.guid;
              const o = override[r.guid];
              return (
                <li key={r.guid} className={d.accepted ? '' : 'rejected'}>
                  <div className="row-main">
                    <span className="release-title">{r.title}</span>
                    <span className="release-facts">
                      {d.facts.resolution && <span className="tag tag-res">{RES_LABEL[d.facts.resolution] ?? d.facts.resolution}</span>}
                      {d.facts.source && <span className="tag">{SOURCE_LABEL[d.facts.source] ?? d.facts.source}</span>}
                      {d.facts.codec && <span className="tag">{CODEC_LABEL[d.facts.codec] ?? d.facts.codec}</span>}
                      {d.facts.hdr.map((h) => <span key={h} className="tag">{HDR_LABEL[h] ?? h}</span>)}
                      {d.facts.audio.length > 0 && <span className="tag">{audioOf(d.facts)}</span>}
                      {d.facts.edition && <span className="tag">{d.facts.edition}</span>}
                      {d.facts.service && <span className="tag">{SERVICE_LABEL[d.facts.service] ?? d.facts.service}</span>}
                      {d.facts.proper && <span className="tag">Proper</span>}
                      {coverage(d.facts) && <span className="tag">{coverage(d.facts)}</span>}
                      {d.facts.languages.filter((l) => l !== 'english').slice(0, 3).map((l) => <span key={l} className="tag">{l[0]!.toUpperCase() + l.slice(1)}</span>)}
                      {r.flags?.map((f) => <span key={f} className="tag tag-info">{f === 'freeleech' ? 'Freeleech' : f === 'halfleech' ? 'Half leech' : f === 'doubleupload' ? 'Double upload' : f[0]!.toUpperCase() + f.slice(1)}</span>)}
                      {(() => {
                        const m = (d as Decision & { music?: { formats: string[]; lossless: boolean; bitDepth?: number; sampleRateKhz?: number; bitrateKbps?: number } | null }).music;
                        if (!m) return null;
                        return (
                          <>
                            <span className={`tag ${m.lossless ? 'tag-res' : ''}`}>{m.formats[0]?.toUpperCase()}{m.sampleRateKhz ? ` ${m.sampleRateKhz}kHz` : m.bitrateKbps ? ` ${m.bitrateKbps}kbps` : ''}</span>
                            {m.lossless && <span className="tag tag-info">Lossless</span>}
                          </>
                        );
                      })()}
                    </span>
                    <small className="muted">{[r.indexer, r.sizeBytes && bytes(r.sizeBytes), r.protocol === 'torrent' ? `${r.seeders ?? 0} seeders${r.peers !== undefined ? `, ${r.peers} peers` : ''}` : 'Usenet', r.publishedAt && ago(r.publishedAt), d.facts.group && `by ${d.facts.group}`].filter(Boolean).join(', ')}</small>
                    <small className={d.accepted ? 's-available' : 's-problem'}>
                      {d.accepted ? (d.rank === 1 && !own ? `Best match: ${d.verdict}` : d.verdict) : `Outside profile: ${d.rejections[0]}`}
                      {d.rejections.length > 1 && <> · <button className="link-btn" aria-expanded={why} onClick={() => setOpen(why ? undefined : r.guid)}>{why ? 'Less' : `+${d.rejections.length - 1} more`}</button></>}
                    </small>
                    {why && <ul className="why">{d.rejections.slice(1).map((x) => <li key={x}>{x}</li>)}</ul>}
                    {(own || (pickedUnits && !d.unitIds.length && Boolean(workId))) && (
                      <span className="episode-pick">
                        Covers <label>season <input type="number" min={0} value={o?.season ?? String(d.facts.season ?? pickedSeason ?? '')} onChange={(e) => setOverride({ ...override, [r.guid]: { season: e.target.value, episodes: o?.episodes ?? (d.facts.episodes?.join(', ') ?? '') } })} aria-label="Season" /></label>
                        <label>episodes <input value={o?.episodes ?? (d.facts.episodes?.join(', ') ?? '')} onChange={(e) => setOverride({ ...override, [r.guid]: { season: o?.season ?? String(d.facts.season ?? pickedSeason ?? ''), episodes: e.target.value } })} placeholder="all" aria-label="Episodes" /></label>
                      </span>
                    )}
                  </div>
                  <div className="row-actions">
                    <button
                      className={d.accepted && d.rank === 1 && !own ? 'pill pill-white' : 'pill pill-glass'}
                      disabled={grabbingGuid !== null}
                      onClick={() => void grab(d)}
                    >
                      {grabbingGuid === r.guid ? 'Sending…' : d.accepted ? 'Download' : 'Download anyway'}
                    </button>
                    {workId && (
                      <button type="button" className="pill pill-glass pill-sm" title="Blocklist this release so Muse 360 never picks it" onClick={() => void blockRelease(d)}>Block</button>
                    )}
                  </div>
                </li>
              );
            })}
            {!shown.length && <li className="empty">{all.length ? 'No releases match these filters.' : own ? `Nothing found for “${query}”.` : 'No releases found. Try an override query above, or verify Prowlarr / Jackett is connected in Settings → Indexers.'}</li>}
          </ul>
        </>
      )}
    </Modal>
  );
}

function RenamePreview({ workId, onClose }: { workId: string; onClose: () => void }) {
  const { data } = useApi<{ fileId: string; from: string; to: string }[]>(`/works/${workId}/rename`);
  const apply = async () => {
    try {
      const r = await api<{ renamed: number }>(`/works/${workId}/rename`, { method: 'POST' });
      toast(`Renamed ${r.renamed} files. You can undo this from Activity.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <Modal title="Rename files" onClose={onClose}>
      {!data ? <p className="empty">Working out new names…</p> : !data.length ? <p className="empty">Every file already matches your naming pattern.</p> : (
        <>
          <ul className="renames">{data.map((r) => <li key={r.fileId}><del>{r.from.split('/').pop()}</del><ins>{r.to.split('/').pop()}</ins></li>)}</ul>
          <button className="pill pill-white" onClick={apply}>Rename {data.length} files</button>
        </>
      )}
    </Modal>
  );
}

// ---------- Music ----------
type Edition = {
  mbid: string;
  title: string;
  date: string | null;
  country: string | null;
  status: string | null;
  disambiguation: string;
  formats: string[];
  tracks: number;
  current: boolean;
  coverUrl?: string;
  fallbackCoverUrl?: string;
  currentCover?: boolean;
};

/** Pick which pressing and/or Cover Art Archive sleeve an album uses: the edition controls its track list; the cover updates both MUSE and local cover.jpg. */
export function EditionPicker({ workId, onClose }: { workId: string; onClose: () => void }) {
  const { data, reload } = useApi<Edition[]>(`/music/albums/${workId}/editions`);
  const [busy, setBusy] = useState<string>();

  const chooseEdition = async (mbid: string | null, label: string, coverUrl?: string) => {
    setBusy(mbid ?? 'auto');
    try {
      const r = await api<{ writtenToDisk?: boolean } | undefined>(`/music/albums/${workId}/edition`, { method: 'PUT', json: coverUrl ? { mbid, coverUrl } : { mbid } });
      const baseMsg = mbid ? `Following the ${label} track list.` : 'Muse 360 will pick the edition again.';
      toast(coverUrl && r
        ? `${baseMsg} ${r.writtenToDisk ? 'Updated cover.jpg on disk.' : 'Cover metadata updated, but cover.jpg on disk wasn’t written.'}`
        : baseMsg);
      void reloadLibrary();
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const chooseCover = async (coverUrl: string | null, label: string) => {
    setBusy(`cover:${coverUrl ?? 'reset'}`);
    try {
      const r = await api<{ writtenToDisk: boolean }>(`/music/albums/${workId}/cover`, { method: 'PUT', json: { coverUrl } });
      toast(coverUrl
        ? `Switched cover art to ${label}${r.writtenToDisk ? ' and updated cover.jpg' : ''}.`
        : `Reset to default album cover${r.writtenToDisk ? ' and updated cover.jpg' : ''}.`);
      void reloadLibrary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Modal title="Editions and cover art" onClose={onClose}>
      <p className="muted">Pick a MusicBrainz pressing to change the expected track list, or switch album cover art (which also refreshes local cover.jpg on disk).</p>
      {!data ? <p className="empty">Looking up editions on MusicBrainz…</p> : (
        <ul className="rows">
          {data.map((ed) => (
            <li key={ed.mbid} className="row">
              {ed.coverUrl && (
                <img
                  className="edition-cover-thumb"
                  src={img(ed.coverUrl, { w: 120, fallback: ed.fallbackCoverUrl })}
                  alt=""
                  loading="lazy"
                />
              )}
              <div className="row-main">
                <span className="row-title">{ed.title}{ed.disambiguation ? ` (${ed.disambiguation})` : ''}</span>
                <small className="muted">{[ed.date?.slice(0, 4), ed.country, ed.formats.join(' + '), `${ed.tracks} tracks`, ed.status && ed.status !== 'Official' ? ed.status : null].filter(Boolean).join(', ')}</small>
              </div>
              <div className="row-actions">
                {ed.coverUrl && (
                  ed.currentCover
                    ? <span className="tag tag-res">Cover</span>
                    : <button className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void chooseCover(ed.coverUrl!, ed.title)}>Use cover</button>
                )}
                {ed.current
                  ? <span className="s-available" style={{ fontSize: 13 }}>Following</span>
                  : <button className="pill pill-white pill-sm" disabled={Boolean(busy)} onClick={() => void chooseEdition(ed.mbid, ed.title)}>Use edition</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="toolbar" style={{ marginTop: '0.75rem', justifyContent: 'space-between' }}>
        <button className="link-btn" disabled={Boolean(busy)} onClick={() => void chooseEdition(null, '')}>Let Muse 360 choose edition</button>
        <button className="link-btn" disabled={Boolean(busy)} onClick={() => void chooseCover(null, 'default')}>Reset to default cover</button>
      </div>
    </Modal>
  );
}

type Album ={ id: string; title: string; year: number | null; monitored: boolean; cover: string | null; type: string | null; tracks: number; have: number; files: number };

type AlbumStrategy = 'all' | 'future' | 'latest' | 'missing' | 'none';

function Artist({ entry, back = false }: { entry: Entry; back?: boolean }) {
  const { data, reload } = useApi<{ artist?: { metadata?: { monitorAlbums?: AlbumStrategy } }; albums: Album[] }>(`/music/artists/${entry.id}`, ['activity']);
  const admin = canDo(useMe(), 'admin');
  const [searching, setSearching] = useState(false);
  const monitor = async (a: Album) => {
    try {
      await api(`/works/${a.id}`, { method: 'PATCH', json: { monitored: !a.monitored } });
      toast(a.monitored ? `${a.title} won’t be downloaded.` : `Looking for ${a.title}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const setStrategy = async (monitorAlbums: AlbumStrategy) => {
    try {
      const r = await api<{ albumsUpdated: number }>(`/music/artists/${entry.id}/monitor`, { method: 'PATCH', json: { monitorAlbums, applyToExisting: true } });
      toast(`Monitoring set to “${monitorAlbums}” (${r.albumsUpdated} albums updated).`);
      reload();
    } catch (e) { toast((e as Error).message); }
  };
  const searchMissing = async () => {
    setSearching(true);
    try {
      const r = await api<{ queued: number }>(`/music/artists/${entry.id}/search-missing`, { method: 'POST' });
      toast(r.queued ? `Searching for ${r.queued} missing ${r.queued === 1 ? 'album' : 'albums'}.` : 'All monitored albums already have files.');
    } catch (e) { toast((e as Error).message); } finally { setSearching(false); }
  };
  return (
    <div className="page">
      {back && <Link to="/work/$id" params={{ id: entry.id }} className="back-link">‹ {entry.title}</Link>}
      <div className="page-head">
        <div>
          <h1 className="page-title">{entry.title}</h1>
          <p className="muted">{data ? `${data.albums.length} albums and EPs` : 'Loading…'}</p>
        </div>
        {admin && (
          <div className="toolbar">
            <label className="select-label">
              <span className="sr-only">Monitor albums</span>
              <select aria-label="Monitor albums" value={data?.artist?.metadata?.monitorAlbums ?? 'all'} onChange={(e) => void setStrategy(e.target.value as AlbumStrategy)}>
                <option value="all">Monitor all albums</option>
                <option value="future">Monitor future albums only</option>
                <option value="latest">Monitor the latest album only</option>
                <option value="missing">Monitor missing albums only</option>
                <option value="none">Don’t monitor albums</option>
              </select>
            </label>
            <button className="pill pill-white" disabled={searching} onClick={() => void searchMissing()}>{searching ? 'Searching…' : 'Search missing albums'}</button>
          </div>
        )}
      </div>
      <div className="grid grid-square">
        {data?.albums.map((a) => (
          <div key={a.id} className="card poster-card square">
            <Link to="/work/$id/files" params={{ id: a.id }} className="card-frame">
              {a.cover ? <img className="art" src={img(a.cover)} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} /> : null}
              <span className={`badge badge-${a.have && a.have >= a.tracks ? 'available' : a.monitored ? 'wanted' : 'off'}`}>{a.have && a.have >= a.tracks ? 'Have it' : a.have ? `${a.have} of ${a.tracks}` : a.monitored ? 'Wanted' : 'Skipped'}</span>
            </Link>
            <span className="card-title">{a.title}</span>
            <span className="card-sub">
              {[a.year, a.type === 'EP' ? 'EP' : null].filter(Boolean).join(', ')}
              {admin && (
                <>
                  {' · '}<button className="link-btn" onClick={() => void monitor(a)}>{a.monitored ? 'Skip' : 'Monitor'}</button>
                  {' · '}<button className="link-btn" onClick={() => void api(`/works/${a.id}/search`, { method: 'POST' }).then(() => toast(`Searching for ${a.title}.`), (e) => toast((e as Error).message))}>Search</button>
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Search MusicBrainz to add (admins) or request (household) artists, albums, and individual songs on the Music page. */
export function AddArtist({ defaultKind = 'artist', onAdded }: { defaultKind?: 'artist' | 'album' | 'track'; onAdded?: () => void } = {}) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [kind, setKind] = useState<'artist' | 'album' | 'track'>(defaultKind);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<{
    mbid: string; name: string; title?: string; artistName?: string | null; artistMbid?: string | null;
    albumTitle?: string | null; albumMbid?: string | null; lengthMs?: number | null; year?: number | null;
    primaryType?: string | null; disambiguation: string; country?: string | null; coverUrl?: string | null; inLibrary: boolean;
  }[]>();
  const [busy, setBusy] = useState<string>();
  const searchSeq = useRef(0);
  const activeKind = useRef<'artist' | 'album' | 'track'>(defaultKind);
  const navigate = useNavigate();
  const fmtLen = (ms?: number | null) => {
    if (!ms || ms <= 0) return '';
    const s = Math.round(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const linkFor = (h: { mbid: string }) =>
    kind === 'artist' ? ({ to: '/music/artist/$mbid' as const, params: { mbid: h.mbid } })
      : kind === 'album' ? ({ to: '/music/album/$mbid' as const, params: { mbid: h.mbid } })
      : ({ to: '/music/song/$mbid' as const, params: { mbid: h.mbid } });
  const selectKind = (next: 'artist' | 'album' | 'track') => {
    searchSeq.current += 1;
    activeKind.current = next;
    setKind(next);
    setHits(undefined);
  };
  const find = async (nextKind = kind) => {
    if (!q.trim()) return;
    const seq = ++searchSeq.current;
    activeKind.current = nextKind;
    setHits(undefined);
    try {
      const res = await api<NonNullable<typeof hits>>(`/music/search?q=${encodeURIComponent(q)}&type=${nextKind}`);
      if (seq !== searchSeq.current || activeKind.current !== nextKind) return;
      setHits(res);
    } catch (e) {
      if (seq !== searchSeq.current || activeKind.current !== nextKind) return;
      toast((e as Error).message);
      setHits([]);
    }
  };
  const add = async (h: NonNullable<typeof hits>[number]) => {
    setBusy(h.mbid);
    try {
      if (kind === 'track') {
        await api<{ id: string }>('/music/tracks', {
          json: {
            mbid: h.mbid,
            title: h.name,
            artistName: h.artistName ?? null,
            artistMbid: h.artistMbid ?? null,
            albumTitle: h.albumTitle ?? null,
            albumMbid: h.albumMbid ?? null,
            year: h.year ?? null,
            lengthMs: h.lengthMs ?? null,
          },
        });
        toast(`Added song “${h.name}”${h.artistName ? ` by ${h.artistName}` : ''} to your library.`);
        setHits((prev) => prev?.map((x) => (x.mbid === h.mbid ? { ...x, inLibrary: true } : x)));
        void reloadLibrary();
        onAdded?.();
      } else {
        await api<{ id: string }>(kind === 'artist' ? '/music/artists' : '/music/albums', { json: { mbid: h.mbid } });
        toast(kind === 'artist' ? `Added ${h.name} with their albums.` : `Added ${h.name} to your library.`);
        void reloadLibrary();
        onAdded?.();
        void navigate(linkFor(h));
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const request = async (h: NonNullable<typeof hits>[number]) => {
    setBusy(h.mbid);
    try {
      const r = await api<{ status: string }>('/requests/music', {
        json: {
          type: kind,
          mbid: h.mbid,
          title: h.name,
          artistName: h.artistName ?? undefined,
          ...(kind === 'track' && h.albumTitle ? { albumTitle: h.albumTitle } : {}),
          ...(kind === 'track' && h.albumMbid ? { albumMbid: h.albumMbid } : {}),
          year: h.year ?? null,
        },
      });
      toast(r.status === 'pending' ? `Asked for ${h.name}. You’ll hear when it’s approved.` : `Added ${h.name}. Muse 360 is looking for it.`);
      setHits((prev) => prev?.map((x) => (x.mbid === h.mbid ? { ...x, inLibrary: true } : x)));
      void reloadLibrary();
      onAdded?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const labelNoun = kind === 'artist' ? 'artist' : kind === 'album' ? 'album' : 'song';
  return (
    <div className="add-artist">
      <div className="toolbar">
        <div className="chips" role="group" aria-label="Search music by">
          <button type="button" aria-pressed={kind === 'track'} onClick={() => selectKind('track')}>Songs</button>
          <button type="button" aria-pressed={kind === 'album'} onClick={() => selectKind('album')}>Albums</button>
          <button type="button" aria-pressed={kind === 'artist'} onClick={() => selectKind('artist')}>Artists</button>
        </div>
        <div className="inline-form grow">
          <input
            aria-label={`Find a ${labelNoun}`}
            placeholder={kind === 'track' ? 'Find an individual song (e.g. Weird Fishes, Get Lucky)' : `Find an ${labelNoun} to add or request`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void find()}
          />
          <button className="pill pill-glass" onClick={() => void find()}>Find</button>
        </div>
      </div>
      {hits && (
        <ul className="rows">
          {hits.map((h) => (
            <li key={h.mbid} className="row">
              {h.coverUrl && (
                <Link {...linkFor(h)} aria-label={h.name}>
                  <img className="row-poster" src={img(h.coverUrl)} alt="" loading="lazy" style={{ width: 44, height: 44, objectFit: 'cover' }} />
                </Link>
              )}
              <div className="row-main">
                <Link {...linkFor(h)} className="row-title">
                  {h.name}{h.year ? ` (${h.year})` : ''}
                </Link>
                <small className="muted">
                  {[h.artistName, h.albumTitle, fmtLen(h.lengthMs), h.primaryType, h.disambiguation, h.country].filter(Boolean).join(' · ')}
                </small>
              </div>
              {h.inLibrary ? (
                <Link {...linkFor(h)} className="s-available">In library</Link>
              ) : (
                <div className="row-actions">
                  {admin ? (
                    <button className="pill pill-white" disabled={busy === h.mbid} onClick={() => void add(h)}>
                      {busy === h.mbid ? 'Adding…' : `Add ${labelNoun}`}
                    </button>
                  ) : (
                    <button className="pill pill-white" disabled={busy === h.mbid} onClick={() => void request(h)}>
                      {busy === h.mbid ? 'Asking…' : canDo(me, 'auto_approve') ? `Add ${labelNoun}` : 'Ask for this'}
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
          {!hits.length && <li className="empty">No {labelNoun}s found.</li>}
        </ul>
      )}
    </div>
  );
}

/** Match a title MUSE couldn't identify: search TMDB (movie/TV) or MusicBrainz (artist/album) and pick the right one. */
export function Identify({ workId, title, kind }: { workId: string; title: string; kind: string }) {
  const isMusic = kind === 'artist' || kind === 'album';
  const type = isMusic ? (kind as 'artist' | 'album') : kind === 'movie' ? 'movie' : 'tv';
  const [q, setQ] = useState(title);
  const [hits, setHits] = useState<{ id?: number; mbid?: string; title?: string; name?: string; artistName?: string | null; release_date?: string; first_air_date?: string; year?: number | null; country?: string | null }[]>();
  const find = async () => {
    try {
      if (isMusic) {
        setHits((await api<NonNullable<typeof hits>>(`/music/search?q=${encodeURIComponent(q)}&type=${type}`)).slice(0, 6));
      } else {
        setHits((await api<{ results: NonNullable<typeof hits> }>(`/tmdb/search/${type}?query=${encodeURIComponent(q)}`)).results.slice(0, 6));
      }
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const pick = async (h: NonNullable<typeof hits>[number]) => {
    try {
      await api(`/works/${workId}/match`, { json: isMusic ? { type, mbid: h.mbid } : { type, tmdbId: h.id } });
      toast(`Matched ${title}. Fresh details are on the way.`);
      setHits([]);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="identify">
      <div className="inline-form">
        <input aria-label={`Search for ${title}`} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void find()} />
        <button className="pill pill-glass" onClick={() => void find()}>Search</button>
      </div>
      {hits && (
        <div className="chips">
          {hits.map((h) => (
            <button key={h.mbid ?? h.id} onClick={() => void pick(h)}>
              {h.title ?? h.name}
              {h.artistName ? ` · ${h.artistName}` : ''}
              {isMusic ? (h.year ? ` (${h.year})` : h.country ? ` (${h.country})` : '') : ` (${(h.release_date || h.first_air_date || '').slice(0, 4) || 'no year'})`}
            </button>
          ))}
          {!hits.length && <span className="muted">No matches.</span>}
        </div>
      )}
    </div>
  );
}
