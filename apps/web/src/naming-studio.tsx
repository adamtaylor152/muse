// Naming (presets, Plex/Jellyfin/MediaInfo tokens, live preview, bulk library rename)
// and Release Push (autobrr / cross-seed) setup & dry-run tester.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { absolute, api, useApi } from './api.ts';
import { toast } from './library.ts';
import { CopyBox, KindTag, LoadError, Panel, SettingRow, SettingSwitch, StatusPill, useRegisterSave } from './settings-primitives.tsx';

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

type MediaGroup = 'movie' | 'series' | 'music';
type NamingKey = keyof NamingFormat;

const GROUP_FIELDS: { group: MediaGroup; title: string; defaultField: NamingKey; fields: { key: NamingKey; label: string; fallback?: string }[] }[] = [
  {
    group: 'movie',
    title: 'Movies',
    defaultField: 'movieFile',
    fields: [
      { key: 'movieFolder', label: 'Movie folder' },
      { key: 'movieFile', label: 'Movie file' },
    ],
  },
  {
    group: 'series',
    title: 'TV shows',
    defaultField: 'episodeFile',
    fields: [
      { key: 'seriesFolder', label: 'Show folder' },
      { key: 'seasonFolder', label: 'Season folder' },
      { key: 'episodeFile', label: 'Episode file' },
    ],
  },
  {
    group: 'music',
    title: 'Music',
    defaultField: 'trackFile',
    fields: [
      { key: 'artistFolder', label: 'Artist folder', fallback: '{artist}' },
      { key: 'albumFolder', label: 'Album folder', fallback: '{album} ({year})' },
      { key: 'trackFile', label: 'Track file', fallback: '{track:00} - {trackTitle}' },
    ],
  },
];

const normalizeNaming = (n: NamingFormat): Required<NamingFormat> => ({
  movieFolder: n.movieFolder,
  movieFile: n.movieFile,
  seriesFolder: n.seriesFolder,
  seasonFolder: n.seasonFolder,
  episodeFile: n.episodeFile,
  artistFolder: n.artistFolder ?? '{artist}',
  albumFolder: n.albumFolder ?? '{album} ({year})',
  trackFile: n.trackFile ?? '{track:00} - {trackTitle}',
});

const sameNaming = (a: NamingFormat, b: NamingFormat) =>
  JSON.stringify(normalizeNaming(a)) === JSON.stringify(normalizeNaming(b));

export function NamingStudio() {
  const { data, error, reload } = useApi<{ naming: NamingFormat; hardlinkOnly: boolean; shareRuleTags: boolean }>('/settings/media');
  const { data: meta } = useApi<PresetsRes>('/naming/presets');
  const [naming, setNaming] = useState<Required<NamingFormat> | null>(null);
  const [hardlinkOnly, setHardlinkOnly] = useState(false);
  const [shareRuleTags, setShareRuleTags] = useState(false);
  const [preview, setPreview] = useState<PreviewRes | null>(null);
  const [saving, setSaving] = useState(false);
  const [renamePlan, setRenamePlan] = useState<BulkRenamePlan | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [focusedField, setFocusedField] = useState<Partial<Record<MediaGroup, NamingKey>>>({});
  const [activeGroup, setActiveGroup] = useState<MediaGroup>('movie');
  const inputRefs = useRef<Partial<Record<NamingKey, HTMLInputElement | null>>>({});

  const serverKey = data ? JSON.stringify({ naming: normalizeNaming(data.naming), hardlinkOnly: data.hardlinkOnly, shareRuleTags: data.shareRuleTags }) : '';
  useEffect(() => {
    if (!data) return;
    setNaming(normalizeNaming(data.naming));
    setHardlinkOnly(data.hardlinkOnly);
    setShareRuleTags(data.shareRuleTags);
  }, [serverKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!naming) return;
    const t = setTimeout(() => {
      void api<PreviewRes>('/naming/preview', { method: 'POST', json: { naming } }).then(setPreview, () => undefined);
    }, 180);
    return () => clearTimeout(t);
  }, [naming]);

  const dirty = Boolean(
    data && naming && (
      !sameNaming(naming, data.naming) ||
      hardlinkOnly !== data.hardlinkOnly ||
      shareRuleTags !== data.shareRuleTags
    ),
  );

  const persist = async (): Promise<string | undefined> => {
    if (!naming) return undefined;
    setSaving(true);
    try {
      await api('/settings/media', { method: 'PUT', json: { naming, hardlinkOnly, shareRuleTags } });
      toast('Saved naming format.');
      reload();
      return undefined;
    } catch (err) {
      return (err as Error).message;
    } finally {
      setSaving(false);
    }
  };

  const reset = () => {
    if (!data) return;
    setNaming(normalizeNaming(data.naming));
    setHardlinkOnly(data.hardlinkOnly);
    setShareRuleTags(data.shareRuleTags);
  };

  const hasSaveBar = useRegisterSave(dirty, persist, reset);

  if (!data || !naming) return error ? <Panel title="Naming"><LoadError what="the naming settings" error={error} retry={reload} /></Panel> : null;

  const setField = (k: NamingKey, v: string) => setNaming({ ...naming, [k]: v });

  const insertToken = (group: MediaGroup, defaultField: NamingKey, token: string) => {
    const key = focusedField[group] ?? defaultField;
    const input = inputRefs.current[key];
    const current = naming[key] ?? '';
    if (input && typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number') {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const before = current.slice(0, start);
      const after = current.slice(end);
      const needsSpace = before.length > 0 && !/[\s([{/_-]$/.test(before);
      const inserted = (needsSpace ? ' ' : '') + token;
      const next = before + inserted + after;
      setField(key, next);
      requestAnimationFrame(() => {
        input.focus();
        const pos = start + inserted.length;
        input.setSelectionRange(pos, pos);
      });
    } else {
      const sep = current.length > 0 && !/\s$/.test(current) ? ' ' : '';
      setField(key, `${current}${sep}${token}`);
    }
  };

  const loadLibraryPlan = async () => {
    setRenaming(true);
    try {
      if (dirty) {
        const err = await persist();
        if (err) {
          toast(err);
          return;
        }
      }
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

  const activePreset = meta?.presets.find((p) => sameNaming(naming, p.format));

  return (
    <Panel
      title="Naming"
      lede="Choose how Muse 360 names the folders and files in your library, from a preset or with your own patterns."
      badge={dirty ? <StatusPill tone="warn">Unsaved</StatusPill> : activePreset ? <StatusPill tone="info">{activePreset.label.split(' (')[0]}</StatusPill> : <StatusPill tone="muted">Custom</StatusPill>}
      actions={
        <button type="button" className="pill pill-glass" disabled={renaming || saving} onClick={() => void loadLibraryPlan()}>
          {renaming ? 'Checking…' : dirty ? 'Save and preview rename' : 'Preview library rename'}
        </button>
      }
    >
      {meta?.presets && (
        <div className="settings-list">
          <SettingRow
            label="Preset"
            hint={activePreset?.description ?? 'Fills in every pattern below, and you can still change any of them.'}
            control={(ids) => (
              <select
                {...ids}
                value={activePreset?.id ?? ''}
                onChange={(e) => {
                  const p = meta.presets.find((x) => x.id === e.target.value);
                  if (p) setNaming(normalizeNaming(p.format));
                }}
              >
                {!activePreset && <option value="">Custom</option>}
                {meta.presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            )}
          />
        </div>
      )}

      {preview && (
        <div className="naming-preview" aria-live="polite">
          <div className="naming-preview-head">
            <span className="sub-label">Example names</span>
            <small className="muted">Updates as you type</small>
          </div>
          <div className="naming-preview-rows">
            <div className="naming-preview-row">
              <KindTag kind="movie" />
              <code>{preview.movie}</code>
            </div>
            <div className="naming-preview-row">
              <KindTag kind="series" />
              <code>{preview.episode}</code>
            </div>
            <div className="naming-preview-row">
              <KindTag kind="music" />
              <code>{preview.album}</code>
            </div>
          </div>
        </div>
      )}

      <div className="naming-groups">
        {GROUP_FIELDS.map(({ group, title, defaultField, fields }) => {
          const tokens = meta?.tokens[group] ?? [];
          const targetKey = focusedField[group] ?? defaultField;
          const targetLabel = fields.find((f) => f.key === targetKey)?.label ?? fields[0]!.label;
          return (
            <div key={group} className={`naming-group${activeGroup === group ? ' is-focused' : ''}`}>
              <div className="naming-group-head">
                <span className="row-title">
                  <KindTag kind={group} />
                  <span>{title}</span>
                </span>
              </div>
              <div className="naming-fields">
                {fields.map((f) => (
                  <label key={f.key} data-setting={f.key} className="naming-field-row">
                    <span>{f.label}</span>
                    <input
                      ref={(el) => { inputRefs.current[f.key] = el; }}
                      className="input-mono"
                      value={naming[f.key] ?? f.fallback ?? ''}
                      onFocus={() => {
                        setActiveGroup(group);
                        setFocusedField((prev) => ({ ...prev, [group]: f.key }));
                      }}
                      onChange={(e) => setField(f.key, e.target.value)}
                    />
                  </label>
                ))}
              </div>
              {tokens.length > 0 && (
                <div className="token-bar" role="group" aria-label={`Insert token into ${targetLabel}`}>
                  <span className="token-bar-label">Insert into {targetLabel}:</span>
                  {tokens.map((tok) => (
                    <button
                      key={tok}
                      type="button"
                      className="token-chip"
                      onClick={() => insertToken(group, defaultField, tok)}
                    >
                      {tok}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="settings-note">Add an ID such as {'{tmdb-{tmdbId}}'} or {'[tmdbid-{tmdbId}]'} to a folder name so Plex and Jellyfin match the title exactly.</p>

      <div className="settings-list">
        <SettingSwitch
          name="hardlinkOnly"
          label="Only hardlink, never copy"
          hint="Keeps torrents seeding without using extra disk space, and fails instead of making a full copy."
          checked={hardlinkOnly}
          onChange={setHardlinkOnly}
        />
        <SettingSwitch
          name="shareRuleTags"
          label="Share custom rule patterns"
          hint="Helps Muse 360 learn new release tags over time."
          checked={shareRuleTags}
          onChange={setShareRuleTags}
        />
      </div>

      {!hasSaveBar && (
        <div className="settings-actions">
          <button type="button" className="pill pill-white" disabled={saving || !dirty} onClick={() => void persist()}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      )}

      {renamePlan && renamePlan.totalFiles > 0 && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>{renamePlan.totalFiles} {renamePlan.totalFiles === 1 ? 'file' : 'files'} across {renamePlan.totalWorks} {renamePlan.totalWorks === 1 ? 'title' : 'titles'} ready to rename</strong>
            <div className="toolbar">
              <button type="button" className="pill pill-white pill-sm" disabled={renaming} onClick={() => void applyLibraryRenames()}>Rename all</button>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setRenamePlan(null)}>Dismiss</button>
            </div>
          </div>
          <ul className="rows rename-diff-list">
            {renamePlan.items.slice(0, 40).map((it) => (
              <li key={it.fileId} className="row">
                <div className="row-main">
                  <code className="rename-diff-from">{it.from.split('/').slice(-2).join('/')}</code>
                  <code className="rename-diff-to">→ {it.to.split('/').slice(-2).join('/')}</code>
                </div>
              </li>
            ))}
          </ul>
          {renamePlan.items.length > 40 && (
            <small className="muted">Showing first 40 of {renamePlan.totalFiles} files.</small>
          )}
        </div>
      )}
    </Panel>
  );
}

const PUSH_DECISION: Record<string, string> = { 'would-grab': 'Would download', grabbed: 'Downloaded', delayed: 'Waiting' };
const PUSH_SAMPLE_BODY = '{"title":"...","downloadUrl":"...","protocol":"torrent","indexer":"...","sizeBytes":0,"seeders":10}';

export function ReleasePushPanel() {
  const [title, setTitle] = useState('');
  const [protocol, setProtocol] = useState<'torrent' | 'usenet'>('torrent');
  const [result, setResult] = useState<{ matched: boolean; workTitle?: string; decision: string; verdict: string } | null>(null);
  const [testing, setTesting] = useState(false);

  const endpoint = absolute('api/release/push');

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
    <Panel
      title="Release push"
      lede="Lets autobrr or cross-seed send a release to Muse 360 the moment it is announced, using your API key in the X-Api-Key header."
      badge={<StatusPill tone="info">autobrr · cross-seed</StatusPill>}
    >
      <div className="settings-stack">
        <div className="setting-row-main">
          <span className="sub-label">Send a POST request to</span>
          <CopyBox value={endpoint} label="endpoint URL" />
        </div>
        <div className="setting-row-main">
          <span className="sub-label">With a JSON body like this</span>
          <CopyBox value={PUSH_SAMPLE_BODY} label="JSON body" />
        </div>
      </div>

      <h4 className="settings-subhead">Test a release name</h4>
      <form className="settings-stack" onSubmit={(e) => void runDryPush(e)}>
        <p className="settings-note">Shows what Muse 360 would do with the release, without downloading anything.</p>
        <div className="settings-list">
          <SettingRow
            label="Release name"
            control={(ids) => <input {...ids} className="input-mono" placeholder="Paper.Lanterns.2001.2160p.WEB-DL.DV.H.265-GRP" value={title} onChange={(e) => setTitle(e.target.value)} />}
          />
          <SettingRow
            label="Protocol"
            control={(ids) => (
              <select {...ids} value={protocol} onChange={(e) => setProtocol(e.target.value as 'torrent' | 'usenet')}>
                <option value="torrent">Torrent</option>
                <option value="usenet">Usenet</option>
              </select>
            )}
          />
        </div>
        <div className="settings-actions">
          <button type="submit" className="pill pill-white" disabled={testing || !title.trim()}>{testing ? 'Testing…' : 'Test release'}</button>
        </div>
        {result && (
          <div className={`callout${result.decision === 'would-grab' || result.decision === 'grabbed' ? ' callout-ok' : result.decision === 'delayed' ? ' callout-warn' : ''}`}>
            <span className="row-title">
              <StatusPill tone={result.decision === 'would-grab' || result.decision === 'grabbed' ? 'ok' : result.decision === 'delayed' ? 'warn' : 'muted'}>
                {PUSH_DECISION[result.decision] ?? result.decision}
              </StatusPill>
              {result.workTitle && <strong>{result.workTitle}</strong>}
            </span>
            <p className="muted">{result.verdict}</p>
          </div>
        )}
      </form>
    </Panel>
  );
}
