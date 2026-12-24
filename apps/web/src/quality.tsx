// Quality Targets: one plain-language rule set per title, with a live "what would this pick?" tester.
import { useEffect, useState } from 'react';
import { api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Empty, KindTag, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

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
  const { data, error, reload } = useApi<Target[]>('/quality/targets', ['activity']);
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
    <Panel id="quality-targets" title="Quality targets" lede="A quality target describes the releases you want, and Muse 360 picks the best match and keeps upgrading until it gets there.">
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
        <Empty>No targets yet. Muse 360 uses “1080p Balanced” for Movies &amp; TV and “Lossless Music (FLAC)” for Music until you create one from a preset below.</Empty>
      ) : error ? (
        <LoadError what="your quality targets" error={error} retry={reload} />
      ) : null}

      {data && data.length > 0 && musicTargets.length === 0 && (
        <div className="settings-subcard">
          <div className="row">
            <div className="row-main">
              <span className="row-title">
                Music uses the built-in Lossless Music (FLAC) target
                <KindTag kind="music" />
              </span>
              <small className="muted">
                To get MP3 or AAC instead, save the Portable Music preset, which leaves your Movies &amp; TV default as it is.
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
                  Use Portable Music
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {presets && presets.length > 0 && (
        <>
          <h4 className="settings-subhead">Start from a preset</h4>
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
                  title={existing ? `${p.name} is already saved. Select it to edit.` : `Create a new target from the ${p.name} preset`}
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
        </>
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
      toast('Enter a name for this quality target.');
      return;
    }
    if (duplicateName) {
      toast(`A quality target named “${trimmedName}” already exists. Pick a different name or edit the existing one.`);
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
        title={id ? `Edit ${initial.name}` : 'New quality target'}
        badge={isMusic ? <KindTag kind="music" /> : <StatusPill tone="info">Movies &amp; TV</StatusPill>}
      >
        <div className="settings-list">
          <SettingRow
            label="Name"
            hint={duplicateName ? <span className="form-error">Another target is already named “{trimmedName}”. Pick a different name.</span> : undefined}
            control={(ids) => <input {...ids} value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} />}
          />
          {!id && (
            <SettingRow
              label="Media"
              control={(ids) => (
                <select {...ids} value={c.kind ?? 'video'} onChange={(e) => setC({ ...c, kind: e.target.value as 'video' | 'music' })}>
                  <option value="video">Movies &amp; TV</option>
                  <option value="music">Music</option>
                </select>
              )}
            />
          )}
          {!isMusic && (
            <SettingRow
              label="Preferred encoding"
              hint="H.265 gives smaller files with the same picture, and H.264 plays on older devices."
              control={(ids) => (
                <select {...ids} value={encoding} onChange={(e) => setEncoding(e.target.value)}>
                  <option value="">No preference</option>
                  <option value="h265">H.265 (HEVC)</option>
                  <option value="h264">H.264</option>
                </select>
              )}
            />
          )}
          {!initialIsDefault && (
            <SettingSwitch
              label={`Use as default for ${isMusic ? 'Music' : 'Movies & TV'}`}
              hint={isMusic
                ? 'Applies to every album and track without its own target, and leaves your Movies & TV default as it is.'
                : 'Applies to every movie and show without its own target, and leaves your Music default as it is.'}
              checked={makeDefault}
              onChange={setMakeDefault}
            />
          )}
        </div>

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
          <legend>Custom keyword rules</legend>
          <small className="muted block">Match a word or regular expression in the release name.</small>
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
                      <StatusPill tone={cr.rule === 'must' || cr.rule === 'prefer' ? 'ok' : cr.rule === 'never' ? 'bad' : 'warn'}>{RULES.find(([r]) => r === cr.rule)?.[1] ?? cr.rule}</StatusPill>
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
            <input aria-label="Rule label" placeholder="Label, such as IMAX" value={ruleLabel} onChange={(e) => setRuleLabel(e.target.value)} />
            <input aria-label="Word or pattern" className="input-mono grow" placeholder="Word or regular expression" value={rulePattern} onChange={(e) => setRulePattern(e.target.value)} />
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
          <div className="settings-list">
            <SettingRow
              label="Smallest size"
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" min={0} placeholder="No minimum" value={c.sizeMbPerHour?.min ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, min: e.target.value ? Number(e.target.value) : undefined } })} />
                  <span>MB per hour</span>
                </span>
              )}
            />
            <SettingRow
              label="Largest size"
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" min={0} placeholder="No maximum" value={c.sizeMbPerHour?.max ?? ''} onChange={(e) => setC({ ...c, sizeMbPerHour: { ...c.sizeMbPerHour, max: e.target.value ? Number(e.target.value) : undefined } })} />
                  <span>MB per hour</span>
                </span>
              )}
            />
            {!isMusic && (
              <>
                <SettingRow
                  label="Preferred episode size"
                  control={(ids) => (
                    <span className="with-unit">
                      <input {...ids} type="number" min={0} placeholder="1000" value={c.sizeAround?.episodeMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, episodeMb: mb(e.target.value) } })} />
                      <span>MB</span>
                    </span>
                  )}
                />
                <SettingRow
                  label="Preferred movie size"
                  control={(ids) => (
                    <span className="with-unit">
                      <input {...ids} type="number" min={0} placeholder="2000" value={c.sizeAround?.movieMb ?? ''} onChange={(e) => setC({ ...c, sizeAround: { ...c.sizeAround, movieMb: mb(e.target.value) } })} />
                      <span>MB</span>
                    </span>
                  )}
                />
                <SettingSwitch
                  label="Size counts more than HDR, audio and encoding"
                  hint={`The release closest to your size wins, and season packs count per episode. ${sizeFirst ? 'Resolution and source still come first.' : 'Otherwise size only decides between releases that are equally good on everything else.'}`}
                  checked={sizeFirst}
                  onChange={setSizeFirst}
                />
              </>
            )}
            {isMusic ? (
              <SettingRow
                label="Keep upgrading until format"
                control={(ids) => (
                  <select {...ids} value={c.upgrade?.until?.audio ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, audio: e.target.value || undefined } } })}>
                    <option value="">Any format</option>
                    {MUSIC_GROUPS[0]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                )}
              />
            ) : (
              <>
                <SettingRow
                  label="Keep upgrading until resolution"
                  control={(ids) => (
                    <select {...ids} value={c.upgrade?.until?.resolution ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, resolution: e.target.value || undefined } } })}>
                      <option value="">Any resolution</option>{VIDEO_GROUPS[0]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  )}
                />
                <SettingRow
                  label="Keep upgrading until source"
                  control={(ids) => (
                    <select {...ids} value={c.upgrade?.until?.source ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, until: { ...c.upgrade?.until, source: e.target.value || undefined } } })}>
                      <option value="">Any source</option>{VIDEO_GROUPS[1]!.keys.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  )}
                />
              </>
            )}
            <SettingRow
              label="Stop upgrading after"
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" min={0} placeholder="Never" value={c.upgrade?.stopAfterDays ?? ''} onChange={(e) => setC({ ...c, upgrade: { ...c.upgrade, stopAfterDays: e.target.value === '' ? undefined : Number(e.target.value) } })} />
                  <span>days</span>
                </span>
              )}
            />
            <SettingRow
              label="Wait for better releases"
              hint="Leave empty to download straight away."
              control={(ids) => (
                <span className="with-unit">
                  <input
                    {...ids}
                    type="number"
                    min={0}
                    placeholder="0"
                    value={c.delay?.minutes ?? ''}
                    onChange={(e) => setC({
                      ...c,
                      delay: Number(e.target.value) > 0
                        ? { minutes: Number(e.target.value), ...(c.delay?.protocol ? { protocol: c.delay.protocol } : {}) }
                        : undefined,
                    })}
                  />
                  <span>minutes</span>
                </span>
              )}
            />
            {c.delay?.minutes ? (
              <SettingRow
                label="Only wait on"
                hint="Releases from the other protocols download straight away."
                control={(ids) => (
                  <select
                    {...ids}
                    value={c.delay!.protocol ?? ''}
                    onChange={(e) => setC({
                      ...c,
                      delay: { minutes: c.delay!.minutes, ...(e.target.value ? { protocol: e.target.value as 'usenet' | 'torrent' } : {}) },
                    })}
                  >
                    <option value="">Any protocol</option>
                    <option value="torrent">Torrents only</option>
                    <option value="usenet">Usenet only</option>
                  </select>
                )}
              />
            ) : null}
          </div>
          {c.delay?.minutes ? (
            <p className="settings-note">
              Releases that are waiting show under Downloads, Pending, with a countdown and a Grab now button. A release that already meets your upgrade goal skips the wait.
              {isMusic ? ' Soulseek releases have no publish time, so with “Any protocol” the wait starts when Muse 360 first sees them.' : ''}
            </p>
          ) : null}
        </fieldset>

        <fieldset className="rule-group">
          <legend>Release groups</legend>
          <div className="settings-list">
            <SettingRow
              label="Trusted groups"
              hint="Separate names with commas."
              control={(ids) => <input {...ids} value={c.groups?.trusted?.join(', ') ?? ''} placeholder="GroupA, GroupB" onChange={(e) => setC({ ...c, groups: { ...c.groups, trusted: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} />}
            />
            <SettingRow
              label="Groups to never use"
              hint="Separate names with commas."
              control={(ids) => <input {...ids} value={c.groups?.blocked?.join(', ') ?? ''} placeholder="GroupC, GroupD" onChange={(e) => setC({ ...c, groups: { ...c.groups, blocked: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} />}
            />
          </div>
        </fieldset>

        <div className="settings-actions">
          <button type="button" className="pill pill-white" onClick={save}>Save changes</button>
          <button type="button" className="pill pill-glass" onClick={onDone}>Cancel</button>
        </div>
      </Panel>

      <aside className="panel test-panel" aria-live="polite">
        <div className="panel-head">
          <div className="panel-head-main">
            <h2>What this would pick</h2>
            <p className="muted">Ranks the release names you paste, or recent releases if you paste none.</p>
          </div>
        </div>
        <label className="stacked-field">
          Release names to test, one per line
          <textarea
            rows={4}
            className="input-mono"
            aria-label="Test release names"
            placeholder={isMusic ? 'Quiet Harbour - Low Tide (2003) [FLAC 24bit 96kHz]' : 'Paper.Lanterns.2001.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H.265-GRP'}
            value={sampleInput}
            onChange={(e) => setSampleInput(e.target.value)}
          />
        </label>
        {!test ? <p className="muted">Testing…</p> : !test.total ? <p className="muted">Paste a release name above, or run a search, to see how this target ranks it.</p> : (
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

