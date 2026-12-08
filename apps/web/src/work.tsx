// Library side of a title: monitoring, episodes, manual release search, files and renames. Plus artist pages.
import { localDay } from './ui.tsx';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type React from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { hue, img, tmdbImg } from './data.ts';
import { reloadLibrary, toast, type Entry } from './library.ts';
import { ReportProblem } from './requests.tsx';

type Unit = { id: string; title: string | null; airDate: string | null; monitored: boolean; status: string; hasFile: boolean; number: number; numbering?: { absolute?: number; dvd?: { season: number; episode: number } } };
type Season = Unit & { episodes: Unit[] };
type FileRow = { id: string; path: string; size: number; unitIds: string[]; facts: { resolution?: string; source?: string; videoCodec?: string; releaseGroup?: string; version?: string }; importedAt: string | null };
export type WorkDetail = { entry: Entry; files: FileRow[]; seasons: Season[]; activity: { id: string; at: string; message: string }[] };
type Target = { id: string; name: string; isDefault: boolean };

/** /work/:id: library titles from TMDB open their discovery page; music and unmatched titles get a plain header. */
export function WorkPage() {
  const { id } = useParams({ from: '/work/$id' });
  const navigate = useNavigate();
  const { data, error } = useApi<WorkDetail>(`/works/${id}`);
  useEffect(() => {
    if (data?.entry.tmdbId && data.entry.type !== 'music') void navigate({ to: '/title/$id', params: { id: `${data.entry.type}-${data.entry.tmdbId}` }, replace: true });
  }, [data, navigate]);
  if (error) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">{error}</p></div>;
  if (!data || data.entry.tmdbId && data.entry.type !== 'music') return <div className="hero hero-loading" aria-busy="true" />;
  if (data.entry.kind === 'artist') return <Artist entry={data.entry} />;
  const e = data.entry;
  return (
    <article className="page">
      <div className="work-head">
        {e.posterPath ? <img className={e.type === 'music' ? 'work-cover square' : 'work-cover'} src={e.posterPath.startsWith('http') ? img(e.posterPath) : tmdbImg('w342', e.posterPath)} alt="" /> : <div className="work-cover art-fallback" style={{ '--h': hue(e.title) } as CSSProperties}><span>{e.title}</span></div>}
        <div>
          <h1 className="page-title">{e.title}</h1>
          <p className="muted">{[e.kind === 'album' ? 'Album' : e.type === 'tv' ? 'TV show' : 'Movie', e.year].filter(Boolean).join(', ')}</p>
        </div>
      </div>
      <WorkPanel workId={id} standalone />
    </article>
  );
}

/** Everything about a title that only the library knows. */
export function WorkPanel({ workId, standalone = false }: { workId: string; standalone?: boolean }) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<WorkDetail>(`/works/${workId}`, ['activity', 'queue']);
  const { data: targets } = useApi<Target[]>(admin ? '/quality/targets' : null);
  const [search, setSearch] = useState<{ season?: number; episode?: number; label: string }>();
  const [rename, setRename] = useState(false);
  const [edition, setEdition] = useState(false);
  // Episode rows render only for opened seasons: a long-running daily show can have thousands.
  const [openSeasons, setOpenSeasons] = useState<ReadonlySet<string>>(new Set());
  if (!data) return null;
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
  const monitorUnit = async (u: Unit, monitored: boolean) => {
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
  const unmatched = data.seasons.length ? data.files.filter((f) => !f.unitIds.length) : [];
  const drop = (unitId: string) => ({
    onDragOver: (ev: React.DragEvent) => { if (ev.dataTransfer.types.includes('application/x-muse-file')) { ev.preventDefault(); ev.currentTarget.classList.add('drop'); } },
    onDragLeave: (ev: React.DragEvent) => ev.currentTarget.classList.remove('drop'),
    onDrop: (ev: React.DragEvent) => { ev.preventDefault(); ev.currentTarget.classList.remove('drop'); void matchFile(ev.dataTransfer.getData('application/x-muse-file'), [unitId]); },
  });
  const searchNow = async () => {
    await api(`/works/${workId}/search`, { method: 'POST' });
    toast(`Searching for ${e.title}. Results show up in Activity.`);
  };

  return (
    <section className="work-panel" aria-label="In your library">
      {admin && (
        <div className="toolbar">
          <label className="switch"><input type="checkbox" checked={e.monitored} onChange={(x) => patch({ monitored: x.target.checked })} /> <span>Download new releases</span></label>
          {targets && (
            <label className="select-label">Quality
              <select value={e.targetId ?? ''} onChange={(x) => patch({ targetId: x.target.value || null })}>
                <option value="">Default ({targets.find((t) => t.isDefault)?.name ?? 'Balanced 1080p'})</option>
                {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          )}
          {targets && e.kind !== 'album' && (
            <div className="select-label" role="group" aria-label="Also keep">Also keep
              <div className="versions">
              {(e.versions ?? []).map((v) => (
                <span key={v} className="chip">{targets.find((t) => t.id === v)?.name ?? 'Unknown'}
                  <button aria-label={`Stop keeping the ${targets.find((t) => t.id === v)?.name} copy`} onClick={() => patch({ versions: (e.versions ?? []).filter((x) => x !== v) })}>×</button>
                </span>
              ))}
              <select aria-label="Add another version" value="" onChange={(x) => x.target.value && patch({ versions: [...(e.versions ?? []), x.target.value] })}>
                <option value="">Add a version…</option>
                {targets.filter((t) => t.id !== (e.targetId ?? targets.find((d) => d.isDefault)?.id) && !(e.versions ?? []).includes(t.id)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              </div>
            </div>
          )}
          {e.kind === 'series' && (
            <label className="select-label">Episode order
              <select value={e.ordering ?? 'aired'} onChange={(x) => patch({ ordering: x.target.value })}>
                <option value="aired">As aired</option>
                <option value="dvd">DVD</option>
                <option value="absolute">Absolute (anime)</option>
              </select>
            </label>
          )}
          {standalone && <button className="pill pill-glass" onClick={searchNow}>Search now</button>}
          <button className="pill pill-glass" onClick={() => setSearch({ label: e.title })}>Choose a release</button>
          {data.files.length > 0 && <button className="pill pill-glass" onClick={() => setRename(true)}>Rename files</button>}
          {e.kind === 'album' && <button className="pill pill-glass" onClick={() => setEdition(true)}>Choose an edition</button>}
        </div>
      )}
      <div className="work-facts muted">
        {e.path && <span>Folder: {e.path}</span>}
        {e.sizeOnDisk > 0 && <span>{bytes(e.sizeOnDisk)} on disk</span>}
        {e.episodes && <span>{e.episodes.have} of {e.episodes.total} episodes</span>}
      </div>

      {admin && unmatched.length > 0 && (
        <div className="callout">
          <strong>{unmatched.length} {unmatched.length === 1 ? 'file isn’t' : 'files aren’t'} matched to an episode</strong>
          <p className="muted">Drag a file onto its episode below, or pick the episode from the list.</p>
          <ul className="unmatched">
            {unmatched.map((f) => (
              <li key={f.id} draggable onDragStart={(ev) => { ev.dataTransfer.setData('application/x-muse-file', f.id); ev.dataTransfer.effectAllowed = 'link'; }}>
                <span className="file-name">{f.path.split('/').pop()}</span>
                <select aria-label={`Episode for ${f.path.split('/').pop()}`} value="" onChange={(ev) => ev.target.value && matchFile(f.id, [ev.target.value])}>
                  <option value="">Pick an episode…</option>
                  {data.seasons.map((s) => <optgroup key={s.id} label={s.number === 0 ? 'Specials' : `Season ${s.number}`}>{s.episodes.map((ep) => <option key={ep.id} value={ep.id}>{ep.number}. {ep.title ?? `Episode ${ep.number}`}</option>)}</optgroup>)}
                </select>
              </li>
            ))}
          </ul>
        </div>
      )}

      {data.seasons.length > 0 && (
        <div className="season-list">
          <div className="section-head">
            <h2>Seasons</h2>
            {admin && <button className="link-btn" onClick={async () => { await api(`/works/${workId}/monitor-future`, { method: 'POST' }); reload(); toast('Only new episodes will be downloaded.'); }}>Only download new episodes</button>}
          </div>
          {[...data.seasons].reverse().map((s) => {
            const have = s.episodes.filter((x) => x.hasFile).length;
            return (
              <details key={s.id} className="season" onToggle={(x) => { const open = x.currentTarget.open; setOpenSeasons((o) => { const n = new Set(o); if (open) n.add(s.id); else n.delete(s.id); return n; }); }}>
                <summary>
                  <span className="season-name">{s.number === 0 ? 'Specials' : `Season ${s.number}`}</span>
                  <span className="muted">{have} of {s.episodes.length}</span>
                  <span className={have === s.episodes.length && have ? 'badge badge-available' : s.monitored ? 'badge badge-wanted' : 'badge badge-off'}>{have === s.episodes.length && have ? 'Complete' : s.monitored ? 'Wanted' : 'Skipped'}</span>
                </summary>
                <div className="season-tools">
                  {admin && <label className="switch"><input type="checkbox" checked={s.monitored} onChange={(x) => monitorUnit(s, x.target.checked)} /> <span>Download this season</span></label>}
                  {admin && <button className="link-btn" onClick={() => setSearch({ season: s.number, label: `${e.title}, season ${s.number}` })}>Choose a season pack</button>}
                </div>
                {openSeasons.has(s.id) && <ol className="episodes">
                  {s.episodes.map((ep) => (
                    <li key={ep.id} className={ep.status === 'orphaned' ? 'orphaned' : ''} {...(admin && unmatched.length ? drop(ep.id) : {})}>
                      <span className="ep-num">{ep.number}{e.ordering === 'absolute' && ep.numbering?.absolute ? <small className="muted" title="Absolute number"> #{ep.numbering.absolute}</small> : e.ordering === 'dvd' && ep.numbering?.dvd ? <small className="muted" title="DVD order"> DVD {ep.numbering.dvd.season}×{ep.numbering.dvd.episode}</small> : null}</span>
                      <span className="ep-title">{ep.title ?? `Episode ${ep.number}`}{ep.status === 'orphaned' && <small className="muted"> (removed upstream)</small>}</span>
                      <small className="muted">{ep.airDate ? new Date(`${ep.airDate.slice(0, 10)}T12:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'No date'}</small>
                      <span className={ep.hasFile ? 's-available' : ep.monitored ? 's-wanted' : 'muted'}>{ep.hasFile ? 'Have it' : ep.monitored ? (ep.airDate && ep.airDate.slice(0, 10) > localDay() ? 'Upcoming' : 'Missing') : 'Skipped'}</span>
                      {admin && <>
                        <input type="checkbox" aria-label={`Download episode ${ep.number}`} checked={ep.monitored} onChange={(x) => monitorUnit(ep, x.target.checked)} />
                        <button className="icon-link" aria-label={`Choose a release for episode ${ep.number}`} onClick={() => setSearch({ season: s.number, episode: ep.number, label: `${e.title} S${s.number} E${ep.number}` })}>Search</button>
                      </>}
                    </li>
                  ))}
                </ol>}
              </details>
            );
          })}
        </div>
      )}

      {data.files.length > 0 && (
        <div>
          <h2>Files</h2>
          <ul className="files">
            {data.files.map((f) => (
              <li key={f.id}>
                <span className="file-name">{f.path.split('/').pop()}</span>
                <small className="muted">{[f.facts.version && `${targets?.find((t) => t.id === f.facts.version)?.name ?? 'Extra'} copy`, f.facts.resolution, f.facts.source, f.facts.videoCodec, f.facts.releaseGroup, bytes(f.size)].filter(Boolean).join(', ')}</small>
              </li>
            ))}
          </ul>
        </div>
      )}

      {data.activity.length > 0 && (
        <div>
          <h2>History</h2>
          <ol className="timeline compact">{data.activity.slice(0, 8).map((a) => <li key={a.id}><time dateTime={a.at}>{ago(a.at)}</time><div className="timeline-body"><p>{a.message}</p></div></li>)}</ol>
        </div>
      )}
      <div><ReportProblem workId={workId} title={e.title} /></div>
      {search && <ReleaseSearch workId={workId} {...search} onClose={() => setSearch(undefined)} />}
      {edition && <EditionPicker workId={workId} onClose={() => { setEdition(false); reload(); }} />}
      {rename && <RenamePreview workId={workId} onClose={() => { setRename(false); reload(); }} />}
    </section>
  );
}

// ---------- Manual release search ----------
type Release = { guid: string; title: string; sizeBytes?: number; seeders?: number; protocol: 'torrent' | 'usenet'; indexer: string; publishedAt?: string };
type Decision = { release: Release; accepted: boolean; verdict: string; rejections: string[]; unitIds: string[] };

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

function ReleaseSearch({ workId, season, episode, label, onClose }: { workId: string; season?: number; episode?: number; label: string; onClose: () => void }) {
  const qs = season === undefined ? '' : `?season=${season}${episode !== undefined ? `&episode=${episode}` : ''}`;
  const { data, error } = useApi<Decision[]>(`/works/${workId}/releases${qs}`);
  const [showAll, setShowAll] = useState(false);
  const grab = async (d: Decision) => {
    try {
      await api(`/works/${workId}/grab`, { json: { release: d.release, unitIds: d.unitIds, verdict: d.verdict } });
      toast(`Downloading ${d.release.title}.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const shown = data?.filter((d) => showAll || d.accepted) ?? [];
  return (
    <Modal title={`Releases for ${label}`} onClose={onClose}>
      {error ? <p className="form-error">{error}</p> : !data ? <p className="empty">Asking your indexers…</p> : (
        <>
          <p className="muted">{data.filter((d) => d.accepted).length} of {data.length} releases fit the quality target, best first.
            {data.some((d) => !d.accepted) && <button className="link-btn" onClick={() => setShowAll(!showAll)}>{showAll ? ' Hide the rest' : ' Show all'}</button>}
          </p>
          <ul className="releases">
            {shown.map((d, i) => (
              <li key={d.release.guid} className={d.accepted ? '' : 'rejected'}>
                <div className="row-main">
                  <span className="release-title">{d.release.title}</span>
                  <small className="muted">{[d.release.indexer, d.release.sizeBytes && bytes(d.release.sizeBytes), d.release.protocol === 'torrent' ? `${d.release.seeders ?? 0} seeders` : 'Usenet', d.release.publishedAt && ago(d.release.publishedAt)].filter(Boolean).join(', ')}</small>
                  <small className={d.accepted ? 's-available' : 's-problem'}>{d.accepted ? (i === 0 ? `Best match: ${d.verdict}` : d.verdict) : d.rejections.join('; ')}</small>
                </div>
                <button className={d.accepted && i === 0 ? 'pill pill-white' : 'pill pill-glass'} onClick={() => grab(d)}>Download</button>
              </li>
            ))}
            {!shown.length && <li className="empty">No releases found. Check that an indexer is connected in Settings.</li>}
          </ul>
        </>
      )}
    </Modal>
  );
}

function RenamePreview({ workId, onClose }: { workId: string; onClose: () => void }) {
  const { data } = useApi<{ fileId: string; from: string; to: string }[]>(`/works/${workId}/rename`);
  const apply = async () => {
    const r = await api<{ renamed: number }>(`/works/${workId}/rename`, { method: 'POST' });
    toast(`Renamed ${r.renamed} files. You can undo this from Activity.`);
    onClose();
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
type Edition = { mbid: string; title: string; date: string | null; country: string | null; status: string | null; disambiguation: string; formats: string[]; tracks: number; current: boolean };

/** Pick which pressing of an album MUSE follows: its track list decides what counts as complete. */
function EditionPicker({ workId, onClose }: { workId: string; onClose: () => void }) {
  const { data } = useApi<Edition[]>(`/music/albums/${workId}/editions`);
  const choose = async (mbid: string | null, label: string) => {
    try {
      await api(`/music/albums/${workId}/edition`, { method: 'PUT', json: { mbid } });
      toast(mbid ? `Following the ${label} track list.` : 'MUSE will pick the edition again.');
      onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <Modal title="Choose an edition" onClose={onClose}>
      <p className="muted">The edition decides which tracks this album should have. Files you already have are matched to the new track list.</p>
      {!data ? <p className="empty">Looking up editions on MusicBrainz…</p> : (
        <ul className="rows">
          {data.map((ed) => (
            <li key={ed.mbid} className="row">
              <div className="row-main">
                <span className="row-title">{ed.title}{ed.disambiguation ? ` (${ed.disambiguation})` : ''}</span>
                <small className="muted">{[ed.date?.slice(0, 4), ed.country, ed.formats.join(' + '), `${ed.tracks} tracks`, ed.status && ed.status !== 'Official' ? ed.status : null].filter(Boolean).join(', ')}</small>
              </div>
              {ed.current ? <span className="s-available">Following</span> : <button className="pill pill-glass" onClick={() => choose(ed.mbid, ed.title)}>Use this</button>}
            </li>
          ))}
        </ul>
      )}
      <button className="link-btn" onClick={() => choose(null, '')}>Let MUSE choose</button>
    </Modal>
  );
}

type Album ={ id: string; title: string; year: number | null; monitored: boolean; cover: string | null; type: string | null; tracks: number; have: number; files: number };

function Artist({ entry }: { entry: Entry }) {
  const { data } = useApi<{ albums: Album[] }>(`/music/artists/${entry.id}`, ['activity']);
  const admin = canDo(useMe(), 'admin');
  const monitor = async (a: Album) => {
    await api(`/works/${a.id}`, { method: 'PATCH', json: { monitored: !a.monitored } });
    toast(a.monitored ? `${a.title} won’t be downloaded.` : `Looking for ${a.title}.`);
  };
  return (
    <div className="page">
      <h1 className="page-title">{entry.title}</h1>
      <p className="muted">{data ? `${data.albums.length} albums and EPs` : 'Loading…'}</p>
      <div className="grid grid-square">
        {data?.albums.map((a) => (
          <div key={a.id} className="card poster-card square">
            <Link to="/work/$id" params={{ id: a.id }} className="card-frame">
              {a.cover ? <img className="art" src={img(a.cover)} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} /> : null}
              <span className={`badge badge-${a.have && a.have >= a.tracks ? 'available' : a.monitored ? 'wanted' : 'off'}`}>{a.have && a.have >= a.tracks ? 'Have it' : a.have ? `${a.have} of ${a.tracks}` : a.monitored ? 'Wanted' : 'Skipped'}</span>
            </Link>
            <span className="card-title">{a.title}</span>
            <span className="card-sub">{[a.year, a.type === 'EP' ? 'EP' : null].filter(Boolean).join(', ')}{admin && <button className="link-btn" onClick={() => monitor(a)}>{a.monitored ? 'Skip' : 'Download'}</button>}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Search MusicBrainz and add an artist (Music page). */
export function AddArtist() {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<{ mbid: string; name: string; disambiguation: string; country: string | null; inLibrary: boolean }[]>();
  const navigate = useNavigate();
  const find = async () => {
    if (!q.trim()) return;
    setHits(undefined);
    setHits(await api(`/music/search?q=${encodeURIComponent(q)}`).catch((e: Error) => { toast(e.message); return []; }) as typeof hits);
  };
  const add = async (mbid: string, name: string) => {
    try {
      const { id } = await api<{ id: string }>('/music/artists', { json: { mbid } });
      toast(`Added ${name} with their albums.`);
      void reloadLibrary();
      void navigate({ to: '/work/$id', params: { id } });
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="add-artist">
      <div className="inline-form">
        <input aria-label="Find an artist" placeholder="Find an artist to add" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && find()} />
        <button className="pill pill-glass" onClick={find}>Find</button>
      </div>
      {hits && (
        <ul className="rows">
          {hits.map((h) => (
            <li key={h.mbid} className="row">
              <div className="row-main"><span className="row-title">{h.name}</span><small className="muted">{[h.disambiguation, h.country].filter(Boolean).join(', ')}</small></div>
              {h.inLibrary ? <span className="s-available">In library</span> : <button className="pill pill-white" onClick={() => add(h.mbid, h.name)}>Add artist</button>}
            </li>
          ))}
          {!hits.length && <li className="empty">No artists found.</li>}
        </ul>
      )}
    </div>
  );
}

/** Match a title MUSE couldn't identify: search TMDB and pick the right one. */
export function Identify({ workId, title, kind }: { workId: string; title: string; kind: string }) {
  const type = kind === 'movie' ? 'movie' : 'tv';
  const [q, setQ] = useState(title);
  const [hits, setHits] = useState<{ id: number; title?: string; name?: string; release_date?: string; first_air_date?: string }[]>();
  const find = async () => setHits((await api<{ results: NonNullable<typeof hits> }>(`/tmdb/search/${type}?query=${encodeURIComponent(q)}`)).results.slice(0, 6));
  const pick = async (id: number) => {
    try {
      await api(`/works/${workId}/match`, { json: { type, tmdbId: id } });
      toast(`Matched ${title}. Fresh details are on the way.`);
      setHits([]);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="identify">
      <div className="inline-form">
        <input aria-label={`Search for ${title}`} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && find()} />
        <button className="pill pill-glass" onClick={find}>Search</button>
      </div>
      {hits && <div className="chips">{hits.map((h) => <button key={h.id} onClick={() => pick(h.id)}>{h.title ?? h.name} ({(h.release_date || h.first_air_date || '').slice(0, 4) || 'no year'})</button>)}{!hits.length && <span className="muted">No matches.</span>}</div>}
    </div>
  );
}
