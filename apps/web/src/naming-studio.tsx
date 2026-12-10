// Naming Format Studio 2.0 (presets, rich Plex/Jellyfin/MediaInfo tokens, live preview, bulk library rename)
// and Release Push (autobrr / cross-seed) setup & dry-run tester.
import { useEffect, useState, type FormEvent } from 'react';
import { api, useApi } from './api.ts';
import { toast } from './library.ts';

type NamingFormat = {
  movieFolder: string;
  movieFile: string;
  seriesFolder: string;
  seasonFolder: string;
  episodeFile: string;
  artistFolder?: string;
  albumFolder?: string;
  trackFile?: string;
};

type Preset = { id: string; label: string; description: string; format: NamingFormat };
type PresetsRes = { presets: Preset[]; tokens: { movie: string[]; series: string[]; music: string[] } };
type PreviewRes = { movie: string; episode: string; album: string };
type BulkRenamePlan = { totalFiles: number; totalWorks: number; items: { workId: string; title: string; kind: string; fileId: string; from: string; to: string }[] };

export function NamingStudio() {
  const { data, reload } = useApi<{ naming: NamingFormat; hardlinkOnly: boolean; shareRuleTags: boolean }>('/settings/media');
  const { data: meta } = useApi<PresetsRes>('/naming/presets');
  const [naming, setNaming] = useState<NamingFormat | null>(null);
  const [hardlinkOnly, setHardlinkOnly] = useState(false);
  const [shareRuleTags, setShareRuleTags] = useState(false);
  const [preview, setPreview] = useState<PreviewRes | null>(null);
  const [saving, setSaving] = useState(false);
  const [renamePlan, setRenamePlan] = useState<BulkRenamePlan | null>(null);
  const [renaming, setRenaming] = useState(false);

  useEffect(() => {
    if (data && !naming) {
      setNaming(data.naming);
      setHardlinkOnly(data.hardlinkOnly);
      setShareRuleTags(data.shareRuleTags);
    }
  }, [data, naming]);

  useEffect(() => {
    if (!naming) return;
    const t = setTimeout(() => {
      void api<PreviewRes>('/naming/preview', { method: 'POST', json: { naming } }).then(setPreview, () => undefined);
    }, 180);
    return () => clearTimeout(t);
  }, [naming]);

  if (!data || !naming) return null;

  const setField = (k: keyof NamingFormat, v: string) => setNaming({ ...naming, [k]: v });

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api('/settings/media', { method: 'PUT', json: { naming, hardlinkOnly, shareRuleTags } });
      toast('Saved naming format.');
      reload();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const loadLibraryPlan = async () => {
    setRenaming(true);
    try {
      const plan = await api<BulkRenamePlan>('/rename/library?limit=200');
      setRenamePlan(plan);
      if (!plan.totalFiles) toast('Every file in your library already matches this naming format.');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setRenaming(false);
    }
  };

  const applyLibraryRenames = async () => {
    if (!renamePlan?.totalFiles) return;
    if (!confirm(`Rename ${renamePlan.totalFiles} files across ${renamePlan.totalWorks} titles? Every rename can be undone from Activity.`)) return;
    setRenaming(true);
    try {
      const r = await api<{ works: number; renamed: number }>('/rename/library', { method: 'POST', json: {} });
      toast(`Renamed ${r.renamed} files across ${r.works} titles.`);
      setRenamePlan(null);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setRenaming(false);
    }
  };

  return (
    <section className="panel" id="naming">
      <h2>Naming</h2>
      <p className="muted">Pick a Plex, Jellyfin, or MediaInfo preset or customize any pattern. Embed <code>{'{tmdb-{tmdbId}}'}</code> or <code>{'[tmdbid-{tmdbId}]'}</code> for zero-ambiguity matching.</p>

      {meta?.presets && (
        <div className="chips" role="group" aria-label="Naming presets" style={{ marginBottom: '0.85rem' }}>
          {meta.presets.map((p) => (
            <button key={p.id} type="button" title={p.description} onClick={() => setNaming({ ...p.format })}>
              {p.label}
            </button>
          ))}
        </div>
      )}

      {preview && (
        <div className="callout" style={{ marginBottom: '1rem' }}>
          <strong>Live preview</strong>
          <div style={{ display: 'grid', gap: '0.25rem', marginTop: '0.35rem', fontFamily: 'monospace', fontSize: '0.82rem', wordBreak: 'break-all' }}>
            <div><span className="muted">Movie:</span> {preview.movie}</div>
            <div><span className="muted">TV:</span> {preview.episode}</div>
            <div><span className="muted">Music:</span> {preview.album}</div>
          </div>
        </div>
      )}

      <form className="form" onSubmit={(e) => void save(e)}>
        <label>Movie folder<input value={naming.movieFolder} onChange={(e) => setField('movieFolder', e.target.value)} /></label>
        <label>Movie file<input value={naming.movieFile} onChange={(e) => setField('movieFile', e.target.value)} /></label>
        <label>Show folder<input value={naming.seriesFolder} onChange={(e) => setField('seriesFolder', e.target.value)} /></label>
        <label>Season folder<input value={naming.seasonFolder} onChange={(e) => setField('seasonFolder', e.target.value)} /></label>
        <label>Episode file<input value={naming.episodeFile} onChange={(e) => setField('episodeFile', e.target.value)} /></label>
        <div className="inline-form">
          <label className="field grow">Artist folder<input value={naming.artistFolder ?? '{artist}'} onChange={(e) => setField('artistFolder', e.target.value)} /></label>
          <label className="field grow">Album folder<input value={naming.albumFolder ?? '{album} ({year})'} onChange={(e) => setField('albumFolder', e.target.value)} /></label>
        </div>

        {meta?.tokens && (
          <small className="muted block">
            Tokens: <code>{meta.tokens.movie.join(' ')}</code> · TV adds <code>{'{season:00} {episode:00} {episodeTitle} {tvdbId}'}</code> · Music adds <code>{'{artist} {album} {audioFormat}'}</code>.
          </small>
        )}

        <label className="switch"><input type="checkbox" checked={hardlinkOnly} onChange={(e) => setHardlinkOnly(e.target.checked)} /> <span>Only hardlink, never copy <small className="muted">(keeps seeding without using extra space)</small></span></label>
        <label className="switch"><input type="checkbox" checked={shareRuleTags} onChange={(e) => setShareRuleTags(e.target.checked)} /> <span>Share custom rule patterns <small className="muted">(helps Muse 360 learn new release tags)</small></span></label>

        <div className="toolbar">
          <button type="submit" className="pill pill-white" disabled={saving}>{saving ? 'Saving…' : 'Save naming'}</button>
          <button type="button" className="pill pill-glass" disabled={renaming} onClick={() => void loadLibraryPlan()}>
            {renaming ? 'Checking…' : 'Preview library rename'}
          </button>
        </div>
      </form>

      {renamePlan && renamePlan.totalFiles > 0 && (
        <div className="callout" style={{ marginTop: '1rem' }}>
          <div className="toolbar" style={{ marginBottom: '0.5rem' }}>
            <strong>{renamePlan.totalFiles} files across {renamePlan.totalWorks} titles ready to rename</strong>
            <div className="toolbar">
              <button type="button" className="pill pill-white pill-sm" disabled={renaming} onClick={() => void applyLibraryRenames()}>Rename all</button>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setRenamePlan(null)}>Dismiss</button>
            </div>
          </div>
          <ul className="rows" style={{ maxHeight: '16rem', overflowY: 'auto' }}>
            {renamePlan.items.slice(0, 40).map((it) => (
              <li key={it.fileId} className="row">
                <div className="row-main" style={{ fontSize: '0.82rem' }}>
                  <span className="muted">{it.from.split('/').slice(-2).join('/')}</span>
                  <span>→ <code>{it.to.split('/').slice(-2).join('/')}</code></span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function ReleasePushPanel() {
  const [title, setTitle] = useState('');
  const [protocol, setProtocol] = useState<'torrent' | 'usenet'>('torrent');
  const [result, setResult] = useState<{ matched: boolean; workTitle?: string; decision: string; verdict: string } | null>(null);
  const [testing, setTesting] = useState(false);

  const endpoint = `${window.location.origin}/api/release/push`;

  const runDryPush = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setTesting(true);
    try {
      const r = await api<{ matched: boolean; workTitle?: string; decision: string; verdict: string }>('/release/push', {
        method: 'POST',
        json: {
          title: title.trim(),
          downloadUrl: 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000',
          protocol,
          indexer: 'autobrr-test',
          dryRun: true,
        },
      });
      setResult(r);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="panel" id="release-push-autobrr-cross-seed">
      <h2>Release push (autobrr &amp; cross-seed)</h2>
      <p className="muted">Push newly announced releases directly into Muse 360’s Quality Target engine in milliseconds — no waiting for RSS polling. Authenticate with your API key in the <code>X-Api-Key</code> header.</p>
      <div className="callout" style={{ marginBottom: '0.85rem' }}>
        <small className="muted block">POST endpoint</small>
        <code className="copy">{endpoint}</code>
        <small className="muted block" style={{ marginTop: '0.4rem' }}>
          Body: <code>{'{"title":"...","downloadUrl":"...","protocol":"torrent","indexer":"...","sizeBytes":0,"seeders":10}'}</code>
        </small>
      </div>
      <form className="inline-form" onSubmit={(e) => void runDryPush(e)}>
        <label className="field grow">Test a release name (dry run)
          <input placeholder="Dune.Part.Two.2024.2160p.WEB-DL.DV.H.265-FLUX" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="select-label">Protocol
          <select value={protocol} onChange={(e) => setProtocol(e.target.value as 'torrent' | 'usenet')}>
            <option value="torrent">Torrent</option>
            <option value="usenet">Usenet</option>
          </select>
        </label>
        <button type="submit" className="pill pill-glass" disabled={testing || !title.trim()}>{testing ? 'Testing…' : 'Dry-run push'}</button>
      </form>
      {result && (
        <p className={result.decision === 'would-grab' || result.decision === 'grabbed' ? 's-available' : result.decision === 'delayed' ? 's-wanted' : 'muted'} style={{ marginTop: '0.5rem' }}>
          <strong>{result.decision.toUpperCase()}</strong>{result.workTitle ? ` (${result.workTitle})` : ''}: {result.verdict}
        </p>
      )}
    </section>
  );
}
