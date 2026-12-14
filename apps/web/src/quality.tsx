// Quality Targets: one plain-language rule set per title, with a live "what would this pick?" tester.
import { useEffect, useState } from 'react';
import { api, useApi } from './api.ts';
import { toast } from './library.ts';
import { KindTag, Panel, StatusPill } from './settings-primitives.tsx';

type Rule = 'must' | 'prefer' | 'avoid' | 'never';
type Rules = Record<string, Rule>;
type CustomRule = { pattern: string; rule: Rule; label?: string };
type Config = {
  name: string;
  kind?: 'video' | 'music';
  resolutions?: Rules;
  sources?: Rules;
  hdr?: Rules;
  videoCodecs?: Rules;
  audio?: Rules;
  languages?: Rules;
  indexerFlags?: Rules;
  groups?: { trusted?: string[]; blocked?: string[] };
  sizeMbPerHour?: { min?: number; max?: number; prefer?: 'smaller' | 'larger' };
  sizeAround?: { episodeMb?: number; movieMb?: number };
  upgrade?: { until?: { resolution?: string; source?: string; audio?: string }; stopAfterDays?: number };
  delay?: { minutes: number; protocol?: 'usenet' | 'torrent' };
  criteriaOrder: string[];
  customRules?: CustomRule[];
};
type Target = { id: string; name: string; config: Config; isDefault: boolean; isMusicDefault?: boolean; titles: number };
type Preset = Config & { id: string };
type TestResult = { total: number; accepted: number; chosen?: string; commonRejections: { reason: string; count: number }[]; results: { title: string; accepted: boolean; verdict: string }[] };

type GroupKey = 'resolutions' | 'sources' | 'hdr' | 'videoCodecs' | 'audio' | 'languages' | 'indexerFlags';
const VIDEO_GROUPS: { key: GroupKey; label: string; keys: [string, string][] }[] = [
  { key: 'resolutions', label: 'Resolution', keys: [['2160p', '4K'], ['1080p', '1080p'], ['720p', '720p'], ['576p', '576p'], ['480p', 'SD']] },
  { key: 'sources', label: 'Source', keys: [['remux', 'Remux'], ['bluray', 'Blu-ray'], ['webdl', 'WEB-DL'], ['webrip', 'WEBRip'], ['web', 'WEB'], ['hdtv', 'TV'], ['dvd', 'DVD'], ['telesync', 'Telesync'], ['cam', 'Cam']] },
  { key: 'hdr', label: 'HDR', keys: [['dv', 'Dolby Vision'], ['dvNoHdr', 'DV Profile 5 (no HDR10)'], ['hdr10plus', 'HDR10+'], ['hdr10', 'HDR10'], ['hlg', 'HLG'], ['sdr', 'SDR']] },
  { key: 'videoCodecs', label: 'Video codec', keys: [['av1', 'AV1'], ['h265', 'H.265 (HEVC)'], ['h264', 'H.264 (AVC)'], ['xvid', 'XviD']] },
  { key: 'audio', label: 'Audio', keys: [['atmos', 'Atmos'], ['truehd', 'TrueHD'], ['dts-x', 'DTS:X'], ['dts-hd-ma', 'DTS-HD MA'], ['ddp', 'DD+'], ['dd', 'DD'], ['aac', 'AAC'], ['flac', 'FLAC']] },
  { key: 'languages', label: 'Languages', keys: [['original', 'Original language'], ['dual', 'Dual audio'], ['english', 'English'], ['japanese', 'Japanese'], ['spanish', 'Spanish'], ['french', 'French'], ['german', 'German'], ['korean', 'Korean']] },
  { key: 'indexerFlags', label: 'Tracker flags', keys: [['freeleech', 'Freeleech'], ['halfleech', 'Half leech'], ['doubleupload', 'Double upload'], ['internal', 'Internal'], ['scene', 'Scene'], ['golden', 'Golden']] },
];

const MUSIC_GROUPS: { key: GroupKey; label: string; keys: [string, string][] }[] = [
  {
    key: 'audio',
    label: 'Music format',
    keys: [
      ['flac-24bit', 'FLAC 24-bit (Hi-Res)'],
      ['flac', 'FLAC (Lossless)'],
      ['alac', 'ALAC (Lossless)'],
      ['wav', 'WAV (Uncompressed)'],
      ['mp3-320', 'MP3 320 kbps'],
      ['mp3-v0', 'MP3 V0'],
      ['aac', 'AAC / M4A'],
      ['opus', 'Opus'],
      ['mp3-256', 'MP3 256 kbps'],
      ['mp3-192', 'MP3 192 kbps'],
      ['mp3-128', 'MP3 128 kbps'],
    ],
  },
  { key: 'indexerFlags', label: 'Tracker flags', keys: [['freeleech', 'Freeleech'], ['halfleech', 'Half leech'], ['doubleupload', 'Double upload'], ['internal', 'Internal'], ['scene', 'Scene']] },
];

const QUICK_CUSTOM_RULES: CustomRule[] = [
  { label: 'IMAX Enhanced', pattern: 'IMAX', rule: 'prefer' },
  { label: 'Director’s / Extended Cut', pattern: '(directors?\\.?cut|extended)', rule: 'prefer' },
  { label: 'Remastered', pattern: 'remaster(ed)?', rule: 'prefer' },
  { label: 'No Hardcoded Subs', pattern: '(hardcoded|hc|korsub)', rule: 'never' },
  { label: 'No 3D Releases', pattern: '\\b3D\\b', rule: 'never' },
  { label: 'Avoid Upscaled / AI', pattern: '(upscale|ai\\.upscale)', rule: 'avoid' },
];

const RULES: [Rule | '', string][] = [['must', 'Must'], ['prefer', 'Prefer'], ['', 'Either'], ['avoid', 'Avoid'], ['never', 'Never']];

function uniqueTargetName(base: string, existingNames: ReadonlySet<string>): string {
  if (!existingNames.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} ${i}`;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} (${Date.now()})`;
}

export function QualityTargets() {
  const { data, reload } = useApi<Target[]>('/quality/targets', ['activity']);
  const { data: presets } = useApi<Preset[]>('/quality/presets');
  const [editing, setEditing] = useState<{ id?: string; config: Config; isDefault: boolean }>();
  const existingTargets = data ?? [];
  const existingNames = new Set(existingTargets.map((t) => t.name.trim().toLowerCase()));
  const musicTargets = existingTargets.filter((t) => t.config.kind === 'music');
  const videoTargets = existingTargets.filter((t) => t.config.kind !== 'music');
  const portablePreset = presets?.find((p) => p.id === 'portableMusic');

  if (editing) {
    return (
      <Editor
        {...editing}
        existingTargets={existingTargets}
        onDone={() => { setEditing(undefined); reload(); }}
      />
    );
  }

  const makeDefault = async (t: Target) => {
    try {
      await api(`/quality/targets/${t.id}/make-default`, { method: 'POST' });
      toast(t.config.kind === 'music' ? `Set ${t.name} as the default Music target.` : `Set ${t.name} as the default Movies & TV target.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Panel id="quality-targets" title="Quality" lede="A Quality Target says what a good release looks like in plain language — no custom format scoring spreadsheets needed. Muse 360 picks the best release that fits and upgrades until it reaches your goal. Movies & TV and Music each keep their own default target.">
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((t) => {
            const isMusic = t.config.kind === 'music';
            const isActiveDefault = isMusic ? Boolean(t.isMusicDefault) : t.isDefault;
            const canDelete = isMusic ? (!t.isMusicDefault || musicTargets.length <= 1) : !t.isDefault;
            return (
              <li key={t.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {t.name}
                    {isMusic && <KindTag kind="music" />}
                    {isActiveDefault && <StatusPill tone="ok">{isMusic ? 'Music default' : 'Default'}</StatusPill>}
                  </span>
                  <small className="muted">
                    {t.titles} {t.titles === 1 ? 'title uses' : 'titles use'} it
                    {t.config.customRules?.length ? ` · ${t.config.customRules.length} custom ${t.config.customRules.length === 1 ? 'rule' : 'rules'}` : ''}
                  </small>
                </div>
                <div className="row-actions">
                  <button className="pill pill-glass" onClick={() => setEditing({ id: t.id, config: structuredClone(t.config), isDefault: isActiveDefault })}>Edit</button>
                  <button className="pill pill-glass" onClick={() => setEditing({ config: { ...structuredClone(t.config), name: uniqueTargetName(`${t.name} (copy)`, existingNames) }, isDefault: false })}>Duplicate</button>
                  {!isActiveDefault && <button className="pill pill-glass" onClick={() => void makeDefault(t)}>Make default</button>}
                  {canDelete && <button className="pill pill-glass pill-danger" onClick={async () => { if (confirm(`Delete ${t.name}?`)) { await api(`/quality/targets/${t.id}`, { method: 'DELETE' }).catch((e: Error) => toast(e.message)); reload(); } }}>Delete</button>}
                </div>
              </li>
            );
          })}
        </ul>
      ) : data ? (
        <div className="settings-empty">
          <p>No targets yet. Muse 360 uses “1080p Balanced” for Movies &amp; TV and “Lossless Music (FLAC)” for Music until you pick presets below.</p>
        </div>
      ) : null}

      {data && data.length > 0 && musicTargets.length === 0 && (
        <div className="settings-subcard">
          <div className="row">
            <div className="row-main">
              <span className="row-title">
                Music downloads currently use the built-in Lossless Music (FLAC) target
                <KindTag kind="music" />
              </span>
              <small className="muted">
                Want MP3 or AAC instead of FLAC? Save the Portable Music preset (or customize a Music target) — it won’t affect your Movies &amp; TV default.
              </small>
            </div>
            {portablePreset && (
              <div className="row-actions">
                <button
                  type="button"
                  className="pill pill-glass"
                  onClick={() => {
                    const { id: _presetId, ...cfg } = portablePreset;
                    setEditing({ config: structuredClone(cfg), isDefault: true });
                  }}
                >
                  Use MP3 (Portable Music)
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {presets && presets.length > 0 && (
        <div className="panel-sub">
          <h3 className="sub-label">Create or edit a target from a preset</h3>
          <div className="chips">
            {presets.map(({ id, ...p }) => {
              const existing = existingTargets.find((t) => t.name.trim().toLowerCase() === p.name.trim().toLowerCase());
              const chipLabel = existing
                ? `${p.name} ✓`
                : id === 'portableMusic'
                  ? `+ ${p.name} (MP3 / AAC)`
                  : id === 'losslessMusic'
                    ? `+ ${p.name} (FLAC)`
                    : `+ ${p.name}`;
              return (
                <button
                  key={id}
                  type="button"
                  title={existing ? `${p.name} is already saved — click to edit it` : `Create a new target from the ${p.name} preset`}
                  onClick={() => {
                    if (existing) {
                      const isMusic = existing.config.kind === 'music';
                      setEditing({
                        id: existing.id,
                        config: structuredClone(existing.config),
                        isDefault: isMusic ? Boolean(existing.isMusicDefault) : existing.isDefault,
                      });
                    } else {
                      const defaultForKind = p.kind === 'music' ? musicTargets.length === 0 : videoTargets.length === 0;
                      setEditing({ config: structuredClone(p), isDefault: defaultForKind });
                    }
                  }}
                >
                  {chipLabel}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Panel>
  );
}

function Editor({
  id,
  config: initial,
  isDefault: initialIsDefault,
  existingTargets,
  onDone,
}: {
  id?: string;
  config: Config;
  isDefault: boolean;
  existingTargets: Target[];
  onDone: () => void;
}) {
  const [c, setC] = useState<Config>(initial);
  const [makeDefault, setMakeDefault] = useState<boolean>(initialIsDefault);
  const [test, setTest] = useState<TestResult>();
  const [sampleInput, setSampleInput] = useState('');
  const [ruleLabel, setRuleLabel] = useState('');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleKind, setRuleKind] = useState<Rule>('prefer');

  useEffect(() => {
    const sampleTitles = sampleInput.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const t = setTimeout(() => {
      void api<TestResult>('/quality/test', {
        json: { config: c, ...(sampleTitles.length ? { sampleTitles } : {}) },
      }).then(setTest, () => undefined);
    }, 350);
    return () => clearTimeout(t);
  }, [c, sampleInput]);

  const setRule = (group: GroupKey, key: string, rule: Rule | '') => {
    const next = { ...(c[group] ?? {}) };
    if (rule) next[key] = rule; else delete next[key];
    setC({ ...c, [group]: next });
  };
  const moveUp = (group: GroupKey, key: string) => {
    const entries = Object.entries(c[group] ?? {});
    const i = entries.findIndex(([k]) => k === key);
    if (i > 0) [entries[i - 1], entries[i]] = [entries[i]!, entries[i - 1]!];
    setC({ ...c, [group]: Object.fromEntries(entries) });
  };
  const addCustomRule = (r: CustomRule) => {
    if (!r.pattern.trim()) return;
    const existing = c.customRules ?? [];
    if (existing.some((x) => x.pattern === r.pattern.trim())) return;
    setC({ ...c, customRules: [...existing, { pattern: r.pattern.trim(), rule: r.rule, label: r.label?.trim() || r.pattern.trim() }] });
  };
  const removeCustomRule = (idx: number) => {
    setC({ ...c, customRules: (c.customRules ?? []).filter((_, i) => i !== idx) });
  };

  const trimmedName = c.name.trim();
  const duplicateName = existingTargets.some((t) => t.id !== id && t.name.trim().toLowerCase() === trimmedName.toLowerCase());

  const save = async () => {
    if (!trimmedName) {
      toast('Enter a name for this Quality Target.');
      return;
    }
    if (duplicateName) {
      toast(`A Quality Target named “${trimmedName}” already exists. Pick a different name or edit the existing one.`);
      return;
    }
    try {
      await api(id ? `/quality/targets/${id}` : '/quality/targets', {
        method: id ? 'PUT' : 'POST',
        json: { name: trimmedName, config: { ...c, name: trimmedName }, isDefault: makeDefault },
      });
      toast(`Saved ${trimmedName}.`);
      onDone();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const isMusic = c.kind === 'music';
  const groups = isMusic ? MUSIC_GROUPS : VIDEO_GROUPS;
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
      <Panel
        title={id ? `Edit ${initial.name}` : 'New Quality Target'}
        badge={isMusic ? <KindTag kind="music" /> : <StatusPill tone="info">Movies &amp; TV</StatusPill>}
        actions={
          <>
            <button type="button" className="pill pill-glass" onClick={onDone}>Cancel</button>
            <button type="button" className="pill pill-white" onClick={save}>Save</button>
          </>
        }
      >
        <div className="field-grid">
          <label className="stacked-field">Name
            <input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} />
            {duplicateName && <small className="form-error">Another target is already named “{trimmedName}”. Pick a different name.</small>}
          </label>
          {!id && (
            <label className="stacked-field">Media
              <select value={c.kind ?? 'video'} onChange={(e) => setC({ ...c, kind: e.target.value as 'video' | 'music' })}>
                <option value="video">Movies &amp; TV</option>
                <option value="music">Music</option>
              </select>
            </label>
          )}
          {!isMusic && (
            <label className="stacked-field">Encoding preference
              <select value={encoding} onChange={(e) => setEncoding(e.target.value)}>
                <option value="">No preference</option>
                <option value="h265">Prefer H.265 (HEVC): smaller files, same picture</option>
                <option value="h264">Prefer H.264: plays on older devices</option>
              </select>
            </label>
          )}
        </div>
        {!initialIsDefault && (
          <div className="settings-list">
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Use as default for {isMusic ? 'Music' : 'Movies & TV'}</span>
                <small className="muted">
                  {isMusic
                    ? 'Applies to all albums and tracks without a custom target. Your Movies & TV default is unchanged.'
                    : 'Applies to all movies and TV shows without a custom target. Your Music default is unchanged.'}
                </small>
              </span>
              <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} />
            </label>
          </div>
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
                    {RULES.map(([r, rl]) => <button key={rl} type="button" role="radio" aria-checked={(c[g.key]?.[k] ?? '') === r} className={`seg-${r || 'either'}`} onClick={() => setRule(g.key, k, r)}>{rl}</button>)}
                  </div>
                  {i > 0 && i < ruled.length ? <button type="button" className="icon-link" aria-label={`Prefer ${label} over the one above`} onClick={() => moveUp(g.key, k)}>↑ Move up</button> : <span />}
                </div>
              ))}
            </fieldset>
          );
        })}

        <fieldset className="rule-group">
          <legend>Custom keyword rules (replaces Custom Formats)</legend>
          <small className="muted block">Match any word or regex pattern in a release title without wrestling with scoring spreadsheets.</small>
          <div className="chips">
            {QUICK_CUSTOM_RULES.map((qr) => (
              <button key={qr.pattern} type="button" onClick={() => addCustomRule(qr)}>+ {qr.label}</button>
            ))}
          </div>
          {(c.customRules ?? []).length > 0 && (
            <ul className="rows">
              {(c.customRules ?? []).map((cr, idx) => (
                <li key={`${cr.pattern}-${idx}`} className="row">
                  <div className="row-main">
                    <span className="row-title">
                      {cr.label || cr.pattern}
                      <StatusPill tone={cr.rule === 'must' || cr.rule === 'prefer' ? 'ok' : cr.rule === 'never' ? 'bad' : 'warn'}>{cr.rule.toUpperCase()}</StatusPill>
                    </span>
                    <small className="muted"><code>{cr.pattern}</code></small>
                  </div>
                  <div className="row-actions">
                    <button type="button" className="pill pill-glass pill-danger" onClick={() => removeCustomRule(idx)}>Remove</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="inline-form">
            <input aria-label="Rule label" placeholder="Label (e.g. IMAX)" value={ruleLabel} onChange={(e) => setRuleLabel(e.target.value)} />
            <input aria-label="Word or pattern" className="input-mono grow" placeholder="Word or regex (e.g. IMAX)" value={rulePattern} onChange={(e) => setRulePattern(e.target.value)} />
            <select aria-label="Rule action" value={ruleKind} onChange={(e) => setRuleKind(e.target.value as Rule)}>
              <option value="must">Must have</option>
              <option value="prefer">Prefer</option>
              <option value="avoid">Avoid</option>
              <option value="never">Never allow</option>
            </select>
            <button type="button" className="pill pill-glass" disabled={!rulePattern.trim()} onClick={() => { addCustomRule({ label: ruleLabel, pattern: rulePattern, rule: ruleKind }); setRuleLabel(''); setRulePattern(''); }}>Add rule</button>
          </div>
        </fieldset>

        <fieldset className="rule-group">
          <legend>Size and upgrades</legend>
          <div className="field-grid">
            <label className="stacked-field">Smallest (MB per hour)
              <input type="number" min={0} placeholder="No min" value={c.sizeMbPerHour?.min ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, min: e.target.value ? Number(e.target.value) : undefined } })} />
            </label>
            <label className="stacked-field">Largest (MB per hour)
              <input type="number" min={0} placeholder="No max" value={c.sizeMbPerHour?.max ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, max: e.target.value ? Number(e.target.value) : undefined } })} />
            </label>
            {!isMusic && (
              <>
                <label className="stacked-field">Prefer episodes around (MB)
                  <input type="number" min={0} placeholder="e.g. 1000" value={c.sizeAround?.episodeMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, episodeMb: mb(e.target.value) } })} />
                </label>
                <label className="stacked-field">Prefer movies around (MB)
                  <input type="number" min={0} placeholder="e.g. 2000" value={c.sizeAround?.movieMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, movieMb: mb(e.target.value) } })} />
                </label>
              </>
            )}
          </div>
          {!isMusic && (
            <div className="settings-list">
              <label className="setting-row is-switch switch">
                <span className="setting-row-main">
                  <span className="setting-row-title">Size counts more than HDR, audio and encoding</span>
                  <small className="muted">The release closest to your size wins. Season packs count per episode. {sizeFirst ? 'Resolution and source still come first.' : 'Otherwise size only decides between releases that are equally good on everything else.'}</small>
                </span>
                <input type="checkbox" checked={sizeFirst} onChange={(e) => setSizeFirst(e.target.checked)} />
              </label>
            </div>
          )}
          <div className="field-grid">
            {isMusic ? (
              <label className="stacked-field">Keep upgrading until format
                <select value={c.upgrade?.until?.audio ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, audio: e.target.value || undefined } } })}>
                  <option value="">Any format</option>
                  {MUSIC_GROUPS[0]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </label>
            ) : (
              <>
                <label className="stacked-field">Keep upgrading until
                  <select value={c.upgrade?.until?.resolution ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, resolution: e.target.value || undefined } } })}>
                    <option value="">Any resolution</option>{VIDEO_GROUPS[0]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </label>
                <label className="stacked-field">From source
                  <select value={c.upgrade?.until?.source ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, source: e.target.value || undefined } } })}>
                    <option value="">Any source</option>{VIDEO_GROUPS[1]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </label>
              </>
            )}
            <label className="stacked-field">Stop upgrading after (days)
              <input type="number" min={0} placeholder="Never" value={c.upgrade?.stopAfterDays ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, stopAfterDays: e.target.value === '' ? undefined : Number(e.target.value) } })} />
            </label>
          </div>
          <div className="field-grid">
            <label className="stacked-field">Wait for better releases (minutes)
              <input
                type="number"
                min={0}
                placeholder="0 (grab immediately)"
                value={c.delay?.minutes ?? ''}
                onChange={(e) => setC({
                  ...c,
                  delay: Number(e.target.value) > 0
                    ? { minutes: Number(e.target.value), ...(c.delay?.protocol ? { protocol: c.delay.protocol } : {}) }
                    : undefined,
                })}
              />
            </label>
            {c.delay?.minutes ? (
              <label className="stacked-field">Only wait on
                <select
                  value={c.delay.protocol ?? ''}
                  onChange={(e) => setC({
                    ...c,
                    delay: { minutes: c.delay!.minutes, ...(e.target.value ? { protocol: e.target.value as 'usenet' | 'torrent' } : {}) },
                  })}
                >
                  <option value="">{isMusic ? 'Any protocol (Usenet, Torrent & Soulseek)' : 'Any protocol (Usenet & Torrent)'}</option>
                  <option value="torrent">{isMusic ? 'Torrents only (grab Usenet & Soulseek immediately)' : 'Torrents only (grab Usenet immediately)'}</option>
                  <option value="usenet">{isMusic ? 'Usenet only (grab Torrents & Soulseek immediately)' : 'Usenet only (grab Torrents immediately)'}</option>
                </select>
              </label>
            ) : null}
          </div>
          {c.delay?.minutes ? (
            <small className="muted block">
              Held releases appear in Downloads → Pending with a countdown and a Grab now button. Releases that already hit your upgrade goal skip the wait automatically.
              {isMusic ? ' Soulseek releases have no publish timestamp, so under “Any protocol” the wait is measured from first-seen discovery time.' : ''}
            </small>
          ) : null}
        </fieldset>

        <fieldset className="rule-group">
          <legend>Release groups</legend>
          <div className="field-grid">
            <label className="stacked-field">Trusted (comma separated)
              <input value={c.groups?.trusted?.join(', ') ?? ''} placeholder="FLUX, NTb, Framestor" onChange={(e) => setC({ ...c, groups: { ...c.groups, trusted: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} />
            </label>
            <label className="stacked-field">Never use (comma separated)
              <input value={c.groups?.blocked?.join(', ') ?? ''} placeholder="YIFY, RARBG" onChange={(e) => setC({ ...c, groups: { ...c.groups, blocked: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} />
            </label>
          </div>
          <GroupLists add={(l) => setC({ ...c, groups: {
            trusted: [...new Set([...(c.groups?.trusted ?? []), ...(l.trusted ?? [])])],
            blocked: [...new Set([...(c.groups?.blocked ?? []), ...(l.blocked ?? [])])],
          } })} />
        </fieldset>

        <div className="form-actions">
          <button type="button" className="pill pill-white" onClick={save}>Save</button>
          <button type="button" className="pill pill-glass" onClick={onDone}>Cancel</button>
        </div>
      </Panel>

      <aside className="panel test-panel" aria-live="polite">
        <div className="panel-head">
          <div className="panel-head-main">
            <h2>What this would pick</h2>
            <p className="muted">Live ranking against pasted or recent releases.</p>
          </div>
        </div>
        <label className="stacked-field">
          Paste release names to test (one per line)
          <textarea
            rows={4}
            className="input-mono"
            aria-label="Test release names"
            placeholder={isMusic ? 'Radiohead - In Rainbows (2007) [FLAC 24bit 96kHz]' : 'Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H.265-FLUX'}
            value={sampleInput}
            onChange={(e) => setSampleInput(e.target.value)}
          />
        </label>
        {!test ? <p className="muted">Testing…</p> : !test.total ? <p className="muted">Paste any release name above — or run a search — to preview how this target ranks and filters releases.</p> : (
          <div className="settings-stack">
            <div className="test-summary">
              <span><strong>{test.accepted}</strong> of {test.total} {sampleInput.trim() ? 'pasted' : 'recent'} releases fit.</span>
              {test.chosen && <span className="muted">Best: <strong className="s-available">{test.chosen}</strong></span>}
              {test.commonRejections.slice(0, 4).map((r) => <small key={r.reason} className="muted">{r.count} rejected: {r.reason}</small>)}
            </div>
            <ul className="verdicts">{test.results.slice(0, 12).map((r) => <li key={r.title} className={r.accepted ? 'ok' : 'no'}><span>{r.title}</span><small className="muted">{r.verdict}</small></li>)}</ul>
          </div>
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
  const keys = data ? Object.keys(data) : [];
  if (!keys.length) return null;
  return (
    <div className="group-lists">
      <small className="muted">Add a community list (TRaSH Guides):</small>
      <div className="chips">{keys.map((k) => <button key={k} type="button" onClick={() => add(data![k]!)}>+ {LIST_NAMES[k] ?? k}</button>)}</div>
    </div>
  );
}
