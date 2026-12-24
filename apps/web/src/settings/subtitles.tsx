import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Panel, StatusPill } from '../settings-primitives.tsx';

const SUB_LANGS: [string, string][] = [['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean']];
type SubPolicyRes = { enabled: boolean; languages: string[]; fix4kBurnIn: boolean; hearingImpaired: boolean; autoClean?: boolean; configured: boolean; source?: 'aggregator' | 'direct' | 'none'; providers?: { name: string; available: boolean }[] };

export function SubtitlesPanel() {
  const { data, reload } = useApi<SubPolicyRes>('/settings/subtitles');
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  if (!data) return null;
  const save = async (patch: Partial<SubPolicyRes>) => {
    setBusy(true);
    try {
      await api('/settings/subtitles', { method: 'PUT', json: patch });
      reload();
      toast('Subtitle policy saved.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggleLang = (code: string) => {
    const has = data.languages.includes(code);
    const next = has ? data.languages.filter((l) => l !== code) : [...data.languages, code];
    if (!next.length) return;
    void save({ languages: next });
  };
  const runNow = async () => {
    setSyncing(true);
    try {
      const r = await api<{ scanned: number; downloaded: number; skipped: number }>('/subtitles/sync', { json: {} });
      toast(`Scanned ${r.scanned} ${r.scanned === 1 ? 'file' : 'files'}: downloaded ${r.downloaded} SRT ${r.downloaded === 1 ? 'subtitle' : 'subtitles'}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };
  return (
    <Panel
      title="Automatic subtitles" bare
      lede="Fetch clean SRT sidecar subtitles through the Muse Aggregator (multi-provider, zero local keys required) or your own OpenSubtitles key after imports and on a 6-hour schedule."
      badge={<StatusPill tone={data.configured ? (data.enabled ? 'ok' : 'muted') : 'warn'}>{data.source === 'aggregator' ? (data.enabled ? 'Aggregator · Active' : 'Aggregator · Ready') : data.configured ? (data.enabled ? 'Active' : 'Off') : 'Key needed'}</StatusPill>}
      actions={
        <button type="button" className="pill pill-glass" disabled={syncing || !data.configured} onClick={() => void runNow()}>
          {syncing ? 'Scanning library…' : 'Scan for missing subtitles now'}
        </button>
      }
    >
      {!data.configured && (
        <div className="callout callout-warn">
          <strong>OpenSubtitles key needed</strong>
          <p className="muted">Add your OpenSubtitles API key in <a href="#/settings?s=keys" className="link-btn">Settings → Metadata keys</a> (or set <code>OPENSUBTITLES_API_KEY</code>) to enable automatic SRT downloads.</p>
        </div>
      )}
      <div className="settings-list">
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Automatically fetch missing SRT subtitles</span>
            <small className="muted">Runs right after each import and checks the library every 6 hours.</small>
          </span>
          <input type="checkbox" checked={data.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked })} />
        </label>
        <div className="setting-row setting-row-block">
          <div className="setting-row-main">
            <span className="setting-row-title">Preferred languages</span>
            <small className="muted">Pick one or more languages to download as sidecar <code>.srt</code> files.</small>
          </div>
          <div className="chips" role="group" aria-label="Preferred subtitle languages">
            {SUB_LANGS.map(([code, label]) => (
              <button key={code} type="button" aria-pressed={data.languages.includes(code)} disabled={busy} onClick={() => toggleLang(code)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Replace 4K PGS/ASS burn-in traps with clean SRT sidecars</span>
            <small className="muted">Prevents image subtitles from forcing expensive 4K HDR video transcodes.</small>
          </span>
          <input type="checkbox" checked={data.fix4kBurnIn} disabled={busy} onChange={(e) => void save({ fix4kBurnIn: e.target.checked })} />
        </label>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Automatically strip HI cues &amp; ad watermarks on download</span>
            <small className="muted">Cleans bracketed sound tags like [music playing] and uploader ads from downloaded SRTs.</small>
          </span>
          <input type="checkbox" checked={Boolean(data.autoClean)} disabled={busy} onChange={(e) => void save({ autoClean: e.target.checked })} />
        </label>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Prefer SDH (hearing impaired) subtitles</span>
            <small className="muted">Include speaker labels and sound descriptions when available.</small>
          </span>
          <input type="checkbox" checked={data.hearingImpaired} disabled={busy} onChange={(e) => void save({ hearingImpaired: e.target.checked })} />
        </label>
      </div>
    </Panel>
  );
}
