// Full Bazarr-grade Subtitle Studio per Work:
// searches multi-provider subtitles via MUSE's Aggregator API (zero local keys required),
// extracts embedded text SRTs, cleans hearing-impaired/ad cues, shifts ±ms timing, and runs audio auto-sync.
import { useState } from 'react';
import { api, ApiError, bytes, useApi } from './api.ts';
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
type SubListRes = { configured: boolean; source?: 'aggregator' | 'direct'; languages: string[]; files: SubFileRow[] };
export type SubCandidate = {
  id: string;
  provider: 'opensubtitles' | 'subdl' | 'podnapisi' | 'animetosho';
  fileId?: number;
  release: string;
  language: string;
  format: 'srt' | 'ass' | 'vtt';
  hearingImpaired: boolean;
  forced?: boolean;
  downloadCount: number;
  ratings: number;
  fromTrusted: boolean;
};

export const LANG_OPTIONS: [string, string][] = [
  ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
  ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean'],
  ['nl', 'Dutch'], ['sv', 'Swedish'], ['pl', 'Polish'], ['zh', 'Chinese'],
];

export const PROVIDER_LABELS: Record<SubCandidate['provider'], string> = {
  opensubtitles: 'OpenSubtitles',
  subdl: 'Subdl',
  podnapisi: 'Podnapisi',
  animetosho: 'AnimeTosho',
};

export function SubtitlesTab({ workId }: { workId: string }) {
  const { data, error, reload } = useApi<SubListRes>(`/works/${workId}/subtitles`, ['activity']);
  const [lang, setLang] = useState('en');
  const [searchingFile, setSearchingFile] = useState<SubFileRow | null>(null);
  const [searchedLang, setSearchedLang] = useState<string>('en');
  const [searchMeta, setSearchMeta] = useState<{ source?: string; providersQueried?: string[] }>({});
  const [candidates, setCandidates] = useState<SubCandidate[] | null>(null);
  const [shiftMs, setShiftMs] = useState<Record<string, string>>({});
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
      const r = await api<{ source?: string; providersQueried?: string[]; results: SubCandidate[] }>(`/works/${workId}/subtitles/search?${qs}`);
      setSearchMeta({ source: r.source, providersQueried: r.providersQueried });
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
    const send = (force: boolean) => api<{ provider?: string; cached?: boolean }>(`/works/${workId}/subtitles/download`, {
      method: 'POST',
      json: {
        candidateId: c.id,
        ...(c.fileId ? { fileId: c.fileId } : {}),
        targetFileId: file.fileId,
        language: c.language || lang,
        format: c.format,
        ...(force ? { force: true } : {}),
      },
    });
    try {
      let res: { provider?: string; cached?: boolean };
      try {
        res = await send(false);
      } catch (e) {
        const msg = (e as Error).message;
        const isConflict = (e instanceof ApiError && e.status === 409) || /already exists/i.test(msg);
        if (!isConflict) throw e;
        if (!window.confirm(`${msg}\n\nReplace the existing subtitle file?`)) return;
        res = await send(true);
      }
      toast(`Downloaded ${c.language.toUpperCase()} ${c.format.toUpperCase()} from ${PROVIDER_LABELS[c.provider] ?? res.provider ?? 'provider'}${res.cached ? ' (cached)' : ''}.`);
      setSearchingFile(null);
      setCandidates(null);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const extractEmbedded = async (file: SubFileRow) => {
    setBusy(true);
    try {
      await api(`/works/${workId}/subtitles/extract`, { method: 'POST', json: { targetFileId: file.fileId, language: lang } });
      toast(`Extracted embedded ${lang.toUpperCase()} SRT sidecar for ${file.name}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cleanSidecar = async (s: Sidecar) => {
    setBusy(true);
    try {
      const r = await api<{ removedCues: number; cleanedLines: number }>(`/works/${workId}/subtitles/clean`, { method: 'POST', json: { path: s.path } });
      toast(`Cleaned ${s.name}: ${r.removedCues} ad/HI cues removed, ${r.cleanedLines} lines tidied.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const shiftSidecar = async (s: Sidecar, ms: number) => {
    if (!ms) return;
    setBusy(true);
    try {
      const r = await api<{ shiftedCues: number }>(`/works/${workId}/subtitles/shift`, { method: 'POST', json: { path: s.path, offsetMs: ms } });
      toast(`Shifted ${s.name} by ${ms > 0 ? '+' : ''}${ms}ms (${r.shiftedCues} cues).`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const syncAudioSidecar = async (file: SubFileRow, s: Sidecar) => {
    setBusy(true);
    try {
      const r = await api<{ tool: string }>(`/works/${workId}/subtitles/sync-audio`, { method: 'POST', json: { targetFileId: file.fileId, path: s.path } });
      toast(`Auto-synced ${s.name} against audio using ${r.tool}.`);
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
        {data.source === 'aggregator' ? (
          <small className="s-available">Zero-config multi-provider subtitles powered by Muse Aggregator</small>
        ) : !data.configured ? (
          <small className="s-wanted">Connect the Muse Aggregator or add an OpenSubtitles API key in Settings → Metadata keys.</small>
        ) : null}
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
                <div style={{ display: 'grid', gap: '0.4rem', marginTop: '0.45rem' }}>
                  {f.sidecars.map((s) => (
                    <div key={s.path} className="toolbar" style={{ gap: '0.35rem', flexWrap: 'wrap' }}>
                      <span className="chip" title={`${s.name} (${bytes(s.size)})`}>
                        {s.language.toUpperCase()} .{s.format} · {bytes(s.size)}
                      </span>
                      {s.format === 'srt' && (
                        <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void cleanSidecar(s)}>Clean HI/ads</button>
                      )}
                      {(s.format === 'srt' || s.format === 'vtt') && (
                        <>
                          <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void shiftSidecar(s, -500)}>−0.5s</button>
                          <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void shiftSidecar(s, 500)}>+0.5s</button>
                          <input
                            type="number"
                            aria-label={`Custom ms offset for ${s.name}`}
                            placeholder="±ms"
                            value={shiftMs[s.path] ?? ''}
                            onChange={(e) => setShiftMs((prev) => ({ ...prev, [s.path]: e.target.value }))}
                            style={{ width: '5rem', fontSize: '0.78rem', padding: '0.2rem 0.4rem' }}
                          />
                          {Number(shiftMs[s.path]) !== 0 && Number.isFinite(Number(shiftMs[s.path])) && (
                            <button type="button" className="pill pill-white pill-sm" disabled={busy} onClick={() => void shiftSidecar(s, Number(shiftMs[s.path]))}>Shift</button>
                          )}
                        </>
                      )}
                      <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void syncAudioSidecar(f, s)}>Auto-sync</button>
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy} aria-label={`Delete ${s.name}`} onClick={() => void removeSidecar(s)}>×</button>
                    </div>
                  ))}
                </div>
              ) : (
                <small className="muted">No sidecar .srt files yet.</small>
              )}
            </div>
            <div className="row-actions">
              {f.hasTextSubtitles && (
                <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void extractEmbedded(f)}>
                  Extract embedded SRT
                </button>
              )}
              <button
                type="button"
                className="pill pill-white pill-sm"
                disabled={!data.configured || busy}
                onClick={() => void searchFor(f)}
              >
                Search {lang.toUpperCase()} subs
              </button>
            </div>
          </li>
        ))}
      </ul>

      {searchingFile && (
        <div className="callout">
          <div className="toolbar" style={{ marginBottom: '0.5rem', justifyContent: 'space-between' }}>
            <strong>
              Subtitles ({searchedLang.toUpperCase()}) for {searchingFile.name}
              {searchMeta.providersQueried?.length ? ` · ${searchMeta.providersQueried.join(', ')}` : ''}
            </strong>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setSearchingFile(null); setCandidates(null); }}>Close</button>
          </div>
          {candidates === null ? (
            <p className="muted">Searching subtitle providers…</p>
          ) : !candidates.length ? (
            <p className="muted">No matching subtitles found for {searchedLang.toUpperCase()}.</p>
          ) : (
            <ul className="rows">
              {candidates.slice(0, 15).map((c) => (
                <li key={c.id} className="row">
                  <div className="row-main">
                    <span className="row-title" style={{ fontSize: '0.88rem' }}>
                      {c.release}{' '}
                      <span className="tag" style={{ fontSize: 10 }}>{PROVIDER_LABELS[c.provider] ?? c.provider}</span>{' '}
                      <span className="tag" style={{ fontSize: 10 }}>.{c.format}</span>
                    </span>
                    <small className="muted">
                      {[c.fromTrusted && 'Trusted', c.hearingImpaired && 'SDH', c.forced && 'Forced', c.downloadCount > 0 && `${c.downloadCount.toLocaleString()} downloads`, c.ratings > 0 && `★ ${c.ratings.toFixed(1)}`].filter(Boolean).join(' · ')}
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
