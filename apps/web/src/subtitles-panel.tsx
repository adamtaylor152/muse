// Interactive Subtitle Manager per Work (Bazarr UI parity): inspect embedded + sidecar tracks, search OpenSubtitles, download or remove SRTs.
import { useState } from 'react';
import { api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';

type Sidecar = { path: string; name: string; language: string; format: string; size: number };
type SubFileRow = {
  fileId: string;
  path: string;
  name: string;
  season: number | null;
  episode: number | null;
  embeddedLanguages: string[];
  embeddedCodecs: string[];
  hasImageSubtitles: boolean;
  hasTextSubtitles: boolean;
  sidecars: Sidecar[];
};
type SubListRes = { configured: boolean; languages: string[]; files: SubFileRow[] };
type SubCandidate = { fileId: number; release: string; language: string; hearingImpaired: boolean; downloadCount: number; ratings: number; fromTrusted: boolean };

const LANG_OPTIONS: [string, string][] = [
  ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
  ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean'],
  ['nl', 'Dutch'], ['sv', 'Swedish'], ['pl', 'Polish'], ['zh', 'Chinese'],
];

export function SubtitlesTab({ workId }: { workId: string }) {
  const { data, error, reload } = useApi<SubListRes>(`/works/${workId}/subtitles`, ['activity']);
  const [lang, setLang] = useState('en');
  const [searchingFile, setSearchingFile] = useState<SubFileRow | null>(null);
  const [searchedLang, setSearchedLang] = useState<string>('en');
  const [candidates, setCandidates] = useState<SubCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);

  const searchFor = async (file: SubFileRow, targetLang = lang) => {
    setSearchingFile(file);
    setSearchedLang(targetLang);
    setCandidates(null);
    setBusy(true);
    try {
      const qs = new URLSearchParams({
        language: targetLang,
        ...(file.season !== null && file.episode !== null ? { season: String(file.season), episode: String(file.episode) } : {}),
      });
      const r = await api<{ results: SubCandidate[] }>(`/works/${workId}/subtitles/search?${qs}`);
      setCandidates(r.results);
    } catch (e) {
      toast((e as Error).message);
      setCandidates([]);
    } finally {
      setBusy(false);
    }
  };

  const download = async (file: SubFileRow, c: SubCandidate) => {
    setBusy(true);
    try {
      await api(`/works/${workId}/subtitles/download`, {
        method: 'POST',
        json: { targetFileId: file.fileId, fileId: c.fileId, language: c.language || lang },
      });
      toast(`Downloaded ${c.language.toUpperCase()} SRT for ${file.name}.`);
      setSearchingFile(null);
      setCandidates(null);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeSidecar = async (s: Sidecar) => {
    if (!confirm(`Delete sidecar subtitle ${s.name}?`)) return;
    try {
      await api(`/works/${workId}/subtitles`, { method: 'DELETE', json: { path: s.path } });
      toast(`Removed ${s.name}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  if (error) {
    return (
      <div className="callout">
        <p className="s-problem">{error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="hub-empty muted">Checking subtitle tracks…</p>;
  if (!data.files.length) return <p className="hub-empty muted">No video files on disk yet.</p>;

  return (
    <div style={{ display: 'grid', gap: '0.85rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
        <label className="select-label">
          <span>Search language</span>
          <select value={lang} onChange={(e) => { setLang(e.target.value); setSearchingFile(null); setCandidates(null); }}>
            {LANG_OPTIONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
        {!data.configured && (
          <small className="s-wanted">Add an OpenSubtitles API key in Settings → Metadata keys to search and download SRTs.</small>
        )}
      </div>

      <ul className="rows">
        {data.files.map((f) => (
          <li key={f.fileId} className="row" style={{ alignItems: 'flex-start' }}>
            <div className="row-main">
              <span className="row-title">
                {f.season !== null && f.episode !== null ? `S${String(f.season).padStart(2, '0')}E${String(f.episode).padStart(2, '0')} · ` : ''}
                {f.name}
              </span>
              <small className="muted row-sub">
                Embedded: {f.embeddedLanguages.length ? f.embeddedLanguages.map((l) => l.toUpperCase()).join(', ') : 'None detected'}
                {f.hasImageSubtitles ? ' · PGS/VobSub image subs (burn-in risk on 4K)' : f.hasTextSubtitles ? ' · Clean embedded text subs' : ''}
              </small>
              {f.sidecars.length > 0 ? (
                <div className="chips" style={{ marginTop: '0.35rem', gap: '0.35rem' }}>
                  {f.sidecars.map((s) => (
                    <span key={s.path} className="chip" title={`${s.name} (${bytes(s.size)})`}>
                      {s.language.toUpperCase()} .{s.format}
                      <button type="button" aria-label={`Delete ${s.name}`} onClick={() => void removeSidecar(s)}>×</button>
                    </span>
                  ))}
                </div>
              ) : (
                <small className="muted">No sidecar .srt files yet.</small>
              )}
            </div>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              disabled={!data.configured || busy}
              onClick={() => void searchFor(f)}
            >
              Search {lang.toUpperCase()} SRT
            </button>
          </li>
        ))}
      </ul>

      {searchingFile && (
        <div className="callout">
          <div className="toolbar" style={{ marginBottom: '0.5rem' }}>
            <strong>OpenSubtitles ({searchedLang.toUpperCase()}) for {searchingFile.name}</strong>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setSearchingFile(null); setCandidates(null); }}>Close</button>
          </div>
          {candidates === null ? (
            <p className="muted">Searching OpenSubtitles…</p>
          ) : !candidates.length ? (
            <p className="muted">No matching subtitles found for {searchedLang.toUpperCase()}.</p>
          ) : (
            <ul className="rows">
              {candidates.slice(0, 10).map((c) => (
                <li key={c.fileId} className="row">
                  <div className="row-main">
                    <span className="row-title" style={{ fontSize: '0.88rem' }}>{c.release}</span>
                    <small className="muted">
                      {[c.fromTrusted && 'Trusted', c.hearingImpaired && 'SDH', `${c.downloadCount.toLocaleString()} downloads`, c.ratings > 0 && `★ ${c.ratings.toFixed(1)}`].filter(Boolean).join(' · ')}
                    </small>
                  </div>
                  <button type="button" className="pill pill-white pill-sm" disabled={busy} onClick={() => void download(searchingFile, c)}>
                    Download
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
