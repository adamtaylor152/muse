// Quality Targets: one plain-language rule set per title, with a live "what would this pick?" test.
import { useEffect, useState } from 'react';
import { api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Panel } from './settings.tsx';

type Rule = 'must' | 'prefer' | 'avoid' | 'never';
type Rules = Record<string, Rule>;
type Config = {
  name: string; kind?: 'video' | 'music';
  resolutions?: Rules; sources?: Rules; hdr?: Rules; videoCodecs?: Rules; audio?: Rules; languages?: Rules;
  groups?: { trusted?: string[]; blocked?: string[] };
  sizeMbPerHour?: { min?: number; max?: number; prefer?: 'smaller' | 'larger' };
  sizeAround?: { episodeMb?: number; movieMb?: number };
  upgrade?: { until?: { resolution?: string; source?: string }; stopAfterDays?: number };
  delay?: { minutes: number };
  criteriaOrder: string[];
  customRules?: { pattern: string; rule: Rule; label?: string }[];
};
type Target = { id: string; name: string; config: Config; isDefault: boolean; titles: number };
type Preset = Config & { id: string };
type TestResult = { total: number; accepted: number; chosen?: string; commonRejections: { reason: string; count: number }[]; results: { title: string; accepted: boolean; verdict: string }[] };

const GROUPS: { key: 'resolutions' | 'sources' | 'hdr' | 'videoCodecs' | 'audio'; label: string; keys: [string, string][]; music?: boolean }[] = [
  { key: 'resolutions', label: 'Resolution', keys: [['2160p', '4K'], ['1080p', '1080p'], ['720p', '720p'], ['576p', '576p'], ['480p', 'SD']] },
  { key: 'sources', label: 'Source', keys: [['remux', 'Remux'], ['bluray', 'Blu-ray'], ['webdl', 'WEB-DL'], ['webrip', 'WEBRip'], ['web', 'WEB'], ['hdtv', 'TV'], ['dvd', 'DVD'], ['telesync', 'Telesync'], ['cam', 'Cam']] },
  { key: 'hdr', label: 'HDR', keys: [['dv', 'Dolby Vision'], ['hdr10plus', 'HDR10+'], ['hdr10', 'HDR10'], ['hlg', 'HLG'], ['sdr', 'SDR']] },
  { key: 'videoCodecs', label: 'Video codec', keys: [['av1', 'AV1'], ['h265', 'H.265 (HEVC)'], ['h264', 'H.264 (AVC)'], ['xvid', 'XviD']] },
  { key: 'audio', label: 'Audio', music: true, keys: [['atmos', 'Atmos'], ['truehd', 'TrueHD'], ['dts-hd-ma', 'DTS-HD MA'], ['ddp', 'DD+'], ['dd', 'DD'], ['aac', 'AAC'], ['flac', 'FLAC'], ['mp3', 'MP3']] },
];
const RULES: [Rule | '', string][] = [['must', 'Must'], ['prefer', 'Prefer'], ['', 'Either'], ['avoid', 'Avoid'], ['never', 'Never']];

export function QualityTargets() {
  const { data, reload } = useApi<Target[]>('/quality/targets');
  const { data: presets } = useApi<Preset[]>('/quality/presets');
  const [editing, setEditing] = useState<{ id?: string; config: Config; isDefault: boolean }>();
  if (editing) return <Editor {...editing} onDone={() => { setEditing(undefined); reload(); }} />;
  return (
    <Panel title="Quality" lede="A Quality Target says what a good release looks like for a title. MUSE picks the best release that fits and upgrades until it reaches your goal.">
      <ul className="rows">
        {data?.map((t) => (
          <li key={t.id} className="row">
            <div className="row-main"><span className="row-title">{t.name}{t.isDefault && <small className="muted"> (default)</small>}</span><small className="muted">{t.titles} titles use it</small></div>
            <div className="row-actions">
              <button className="pill pill-glass" onClick={() => setEditing({ id: t.id, config: t.config, isDefault: t.isDefault })}>Edit</button>
              {!t.isDefault && <button className="pill pill-glass" onClick={async () => { await api(`/quality/targets/${t.id}`, { method: 'PUT', json: { name: t.name, config: t.config, isDefault: true } }); reload(); }}>Make default</button>}
              {!t.isDefault && <button className="pill pill-glass" onClick={async () => { if (confirm(`Delete ${t.name}?`)) { await api(`/quality/targets/${t.id}`, { method: 'DELETE' }).catch((e: Error) => toast(e.message)); reload(); } }}>Delete</button>}
            </div>
          </li>
        ))}
        {data && !data.length && <li className="empty">No targets yet. MUSE uses “1080p Balanced” until you pick one.</li>}
      </ul>
      <p className="muted">Start from a preset:</p>
      <div className="chips">
        {presets?.map(({ id, ...p }) => <button key={id} onClick={() => setEditing({ config: p, isDefault: !data?.length })}>{p.name}</button>)}
      </div>
    </Panel>
  );
}

function Editor({ id, config: initial, isDefault, onDone }: { id?: string; config: Config; isDefault: boolean; onDone: () => void }) {
  const [c, setC] = useState<Config>(initial);
  const [test, setTest] = useState<TestResult>();
  useEffect(() => {
    const t = setTimeout(() => void api<TestResult>('/quality/test', { json: { config: c } }).then(setTest, () => undefined), 400);
    return () => clearTimeout(t);
  }, [c]);

  const setRule = (group: (typeof GROUPS)[number]['key'], key: string, rule: Rule | '') => {
    const next = { ...(c[group] ?? {}) };
    if (rule) next[key] = rule; else delete next[key];
    setC({ ...c, [group]: next });
  };
  const moveUp = (group: (typeof GROUPS)[number]['key'], key: string) => {
    const entries = Object.entries(c[group] ?? {});
    const i = entries.findIndex(([k]) => k === key);
    if (i > 0) [entries[i - 1], entries[i]] = [entries[i]!, entries[i - 1]!];
    setC({ ...c, [group]: Object.fromEntries(entries) });
  };
  const save = async () => {
    try {
      await api(id ? `/quality/targets/${id}` : '/quality/targets', { method: id ? 'PUT' : 'POST', json: { name: c.name, config: c, isDefault } });
      toast(`Saved ${c.name}.`);
      onDone();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const groups = GROUPS.filter((g) => c.kind !== 'music' || g.music);
  // H.265 or H.264 first: both stay preferred, and the first one wins between otherwise equal releases.
  const codecs = Object.entries(c.videoCodecs ?? {});
  const encoding = codecs.find(([k, r]) => (k === 'h265' || k === 'h264') && (r === 'prefer' || r === 'must'))?.[0] ?? '';
  const setEncoding = (first: string) => {
    const rest = codecs.filter(([k]) => k !== 'h265' && k !== 'h264');
    const keep = (k: string) => (c.videoCodecs?.[k] === 'never' || c.videoCodecs?.[k] === 'must' ? c.videoCodecs[k]! : 'prefer');
    const pair = first === 'h265' ? [['h265', keep('h265')], ['h264', keep('h264')]] : first === 'h264' ? [['h264', keep('h264')], ['h265', keep('h265')]] : [];
    setC({ ...c, videoCodecs: Object.fromEntries([...pair, ...rest]) as Rules });
  };
  const sizeFirst = c.criteriaOrder.indexOf('size') !== -1 && c.criteriaOrder.indexOf('size') < c.criteriaOrder.indexOf('hdr');
  const setSizeFirst = (on: boolean) => {
    const rest = c.criteriaOrder.filter((k) => k !== 'size');
    const at = on ? rest.indexOf('source') + 1 : rest.length;
    setC({ ...c, criteriaOrder: [...rest.slice(0, at), 'size', ...rest.slice(at)] });
  };
  const mb = (v: string) => (v ? Number(v) : undefined);

  return (
    <div className="quality-editor">
      <Panel title={id ? `Edit ${initial.name}` : 'New Quality Target'}>
        <label className="field">Name<input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} /></label>
        {c.kind !== 'music' && (
          <label className="select-label">Encoding
            <select value={encoding} onChange={(e) => setEncoding(e.target.value)}>
              <option value="">No preference</option>
              <option value="h265">Prefer H.265 (HEVC): smaller files, same picture</option>
              <option value="h264">Prefer H.264: plays on older devices</option>
            </select>
          </label>
        )}
        {groups.map((g) => {
          // Rows in preference order: ruled keys first (their order matters), then the rest.
          const ruled = Object.keys(c[g.key] ?? {});
          const keys = [...ruled.map((k) => g.keys.find(([x]) => x === k) ?? [k, k] as [string, string]), ...g.keys.filter(([k]) => !ruled.includes(k))];
          return (
            <fieldset key={g.key} className="rule-group">
              <legend>{g.label}</legend>
              {keys.map(([k, label], i) => (
                <div key={k} className="rule-row">
                  <span>{label}</span>
                  <div className="segmented" role="radiogroup" aria-label={`${label}`}>
                    {RULES.map(([r, rl]) => <button key={rl} role="radio" aria-checked={(c[g.key]?.[k] ?? '') === r} className={`seg-${r || 'either'}`} onClick={() => setRule(g.key, k, r)}>{rl}</button>)}
                  </div>
                  {i > 0 && i < ruled.length ? <button className="icon-link" aria-label={`Prefer ${label} over the one above`} onClick={() => moveUp(g.key, k)}>Move up</button> : <span />}
                </div>
              ))}
            </fieldset>
          );
        })}
        <fieldset className="rule-group">
          <legend>Size and upgrades</legend>
          <div className="inline-form">
            <label className="select-label">Smallest (MB per hour)<input type="number" value={c.sizeMbPerHour?.min ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, min: e.target.value ? Number(e.target.value) : undefined } })} /></label>
            <label className="select-label">Largest (MB per hour)<input type="number" value={c.sizeMbPerHour?.max ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, max: e.target.value ? Number(e.target.value) : undefined } })} /></label>
          </div>
          {c.kind !== 'music' && <>
            <div className="inline-form">
              <label className="select-label">Prefer episodes around (MB)<input type="number" min={0} placeholder="e.g. 1000" value={c.sizeAround?.episodeMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, episodeMb: mb(e.target.value) } })} /></label>
              <label className="select-label">Prefer movies around (MB)<input type="number" min={0} placeholder="e.g. 2000" value={c.sizeAround?.movieMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, movieMb: mb(e.target.value) } })} /></label>
            </div>
            <label className="switch"><input type="checkbox" checked={sizeFirst} onChange={(e) => setSizeFirst(e.target.checked)} /> <span>Size counts more than HDR, audio and encoding</span></label>
            <small className="muted block">The release closest to your size wins. Season packs count per episode. {sizeFirst ? 'Resolution and source still come first.' : 'Otherwise size only decides between releases that are equally good on everything else.'}</small>
          </>}
          <div className="inline-form">
            <label className="select-label">Keep upgrading until
              <select value={c.upgrade?.until?.resolution ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, resolution: e.target.value || undefined } } })}>
                <option value="">Any resolution</option>{GROUPS[0]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
            <label className="select-label">from
              <select value={c.upgrade?.until?.source ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, source: e.target.value || undefined } } })}>
                <option value="">Any source</option>{GROUPS[1]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
            <label className="select-label">Stop upgrading after (days)<input type="number" value={c.upgrade?.stopAfterDays ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, stopAfterDays: e.target.value === '' ? undefined : Number(e.target.value) } })} /></label>
            <label className="select-label">Wait for better releases (minutes)<input type="number" value={c.delay?.minutes ?? ''} onChange={(e) => setC({ ...c, delay: e.target.value ? { minutes: Number(e.target.value) } : undefined })} /></label>
          </div>
        </fieldset>
        <fieldset className="rule-group">
          <legend>Release groups</legend>
          <label className="field">Trusted (comma separated)<input value={c.groups?.trusted?.join(', ') ?? ''} onChange={(e) => setC({ ...c, groups: { ...c.groups, trusted: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} /></label>
          <label className="field">Never use (comma separated)<input value={c.groups?.blocked?.join(', ') ?? ''} onChange={(e) => setC({ ...c, groups: { ...c.groups, blocked: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} /></label>
          <GroupLists add={(l) => setC({ ...c, groups: {
            trusted: [...new Set([...(c.groups?.trusted ?? []), ...(l.trusted ?? [])])],
            blocked: [...new Set([...(c.groups?.blocked ?? []), ...(l.blocked ?? [])])],
          } })} />
        </fieldset>
        <div className="toolbar">
          <button className="pill pill-white" onClick={save}>Save</button>
          <button className="pill pill-glass" onClick={onDone}>Cancel</button>
        </div>
      </Panel>
      <aside className="panel test-panel" aria-live="polite">
        <h2>What this would pick</h2>
        {!test ? <p className="muted">Testing…</p> : !test.total ? <p className="muted">MUSE tests against releases it has seen in searches and files already in your library. Run a search first to see results here.</p> : (
          <>
            <p><strong>{test.accepted}</strong> of {test.total} recent releases fit.</p>
            {test.chosen && <p className="muted">Best: <span className="s-available">{test.chosen}</span></p>}
            {test.commonRejections.slice(0, 4).map((r) => <p key={r.reason} className="muted">{r.count} rejected: {r.reason}</p>)}
            <ul className="verdicts">{test.results.slice(0, 12).map((r) => <li key={r.title} className={r.accepted ? 'ok' : 'no'}><span>{r.title}</span><small className="muted">{r.verdict}</small></li>)}</ul>
          </>
        )}
      </aside>
    </div>
  );
}

type GroupList = { trusted?: string[]; blocked?: string[] };
const LIST_NAMES: Record<string, string> = { web: 'Good web groups', remux: 'Good remux groups', bluray: 'Good Blu-ray encoders', anime: 'Anime: good groups, and ones to avoid', 'low-quality': 'Low-quality groups to avoid' };

/** Community lists (TRaSH Guides, via MUSE's attribute pack): one click copies them in, to edit like any other entry. */
function GroupLists({ add }: { add: (l: GroupList) => void }) {
  const { data } = useApi<Record<string, GroupList>>('/quality/group-lists');
  const lists = Object.entries(data ?? {}).filter(([, l]) => l.trusted?.length || l.blocked?.length);
  if (!lists.length) return null;
  return (
    <div className="group-lists">
      <small className="muted">Add a community list (from TRaSH Guides):</small>
      {lists.map(([name, l]) => (
        <button key={name} type="button" className="pill pill-glass" onClick={() => { add(l); toast(`Added ${LIST_NAMES[name] ?? name}. Save to keep it.`); }}
          title={[l.trusted?.length && `${l.trusted.length} trusted`, l.blocked?.length && `${l.blocked.length} to avoid`].filter(Boolean).join(', ')}>
          {LIST_NAMES[name] ?? name}
        </button>
      ))}
    </div>
  );
}
