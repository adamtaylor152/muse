// Shared settings UI primitives (extracted from settings.tsx to eliminate circular imports).
import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, useApi } from './api.ts';
import { toast } from './library.ts';

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export type Saver = { save: () => Promise<string | undefined>; reset: () => void };
export const SaveContext = createContext<((id: string, s?: Saver) => void) | null>(null);

/** Where a page's own actions go: beside its title. Set by the Settings shell; absent anywhere else a Panel is used. */
export const PageActionsContext = createContext<HTMLElement | null>(null);

export function useRegisterSave(dirty: boolean, save: () => Promise<string | undefined>, reset: () => void) {
  const register = useContext(SaveContext);
  const id = useId();
  const latest = useRef({ save, reset });
  latest.current = { save, reset };
  useEffect(() => {
    if (!register || !dirty) return;
    register(id, { save: () => latest.current.save(), reset: () => latest.current.reset() });
    return () => register(id);
  }, [register, id, dirty]);
  return Boolean(register);
}

/**
 * A titled group of settings. In Settings its title sits one level under the page title.
 * `bare` is for the panel a page is about: the page header already names and describes it,
 * so only its status and actions are kept, and they move up beside the page title.
 */
export function Panel({ title, lede, actions, badge, id, bare, children }: { title: string; lede?: string; actions?: ReactNode; badge?: ReactNode; id?: string; bare?: boolean; children: ReactNode }) {
  const inSettings = useContext(SaveContext) !== null;
  const pageActions = useContext(PageActionsContext);
  const Title = inSettings ? 'h3' : 'h2';
  return (
    <section className="panel" id={id ?? slug(title)}>
      {bare && pageActions ? createPortal(<>{badge}{actions}</>, pageActions) : (
        <div className="panel-head">
          <div className="panel-head-main">
            <div className="panel-head-title">
              <Title>{title}</Title>
              {badge}
            </div>
            {lede && <p className="muted">{lede}</p>}
          </div>
          {actions && <div className="panel-head-actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * One setting: what it is and one plain line about it on the left, its control on the right.
 * `control` gets the ids that tie the label and help to it. `state` is a short word on how it stands ("On", "Not set").
 */
export function SettingRow({ label, hint, state, name, control }: { label: ReactNode; hint?: ReactNode; state?: ReactNode; name?: string; control: (ids: { id: string; 'aria-describedby'?: string }) => ReactNode }) {
  const id = useId();
  return (
    <div className="setting-row" data-setting={name}>
      <div className="setting-row-main">
        <label className="setting-row-title" htmlFor={id}>{label}</label>
        {hint && <small id={`${id}-hint`}>{hint}</small>}
      </div>
      <div className="setting-row-control">
        {state && <span className="setting-row-state">{state}</span>}
        {control({ id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      </div>
    </div>
  );
}

/** A setting that is only on or off. */
export function SettingSwitch({ label, hint, name, checked, disabled, onChange }: { label: ReactNode; hint?: ReactNode; name?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <SettingRow label={label} hint={hint} name={name} control={(ids) => <span className="switch"><input type="checkbox" role="switch" {...ids} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /></span>} />;
}

/** Settings most people never change, closed until asked for. Search opens it when it finds something inside. */
export function Advanced({ label = 'Advanced', children }: { label?: string; children: ReactNode }) {
  return (
    // A field in here that fails validation would be blocked with nothing to see, so open up for it.
    <details className="settings-advanced" onInvalidCapture={(e) => { e.currentTarget.open = true; }}>
      <summary>{label}</summary>
      <div className="settings-advanced-body">{children}</div>
    </details>
  );
}

/** Nothing here yet: say so, and say what to do about it. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="settings-empty"><p>{children}</p>{action}</div>;
}

/** A panel that could not load says what failed and offers another go, instead of showing nothing. */
export function LoadError({ what, error, retry }: { what: string; error: string; retry: () => void }) {
  return (
    <div className="settings-error" role="alert">
      <p><strong>Couldn’t load {what}.</strong> {error}</p>
      <button type="button" className="pill pill-glass pill-sm" onClick={retry}>Try again</button>
    </div>
  );
}

export function KindTag({ kind }: { kind: string }) {
  const cls = kind === 'movie' ? 'kind-movie' : kind === 'series' || kind === 'tv' || kind === 'show' ? 'kind-series' : kind === 'music' || kind === 'artist' || kind === 'album' || kind === 'track' ? 'kind-music' : '';
  const label = kind === 'movie' ? 'Movies' : kind === 'series' || kind === 'tv' || kind === 'show' ? 'TV' : kind === 'artist' ? 'Artist' : kind === 'album' ? 'Album' : kind === 'track' ? 'Song' : kind === 'music' ? 'Music' : kind;
  return <span className={`kind-tag ${cls}`}>{label}</span>;
}

export function StatusPill({ tone = 'muted', children }: { tone?: 'ok' | 'warn' | 'bad' | 'info' | 'muted'; children: ReactNode }) {
  return <span className={`status-pill${tone !== 'muted' ? ` status-${tone}` : ''}`}>{children}</span>;
}

export function CopyBox({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable in this browser.');
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast(label ? `Copied ${label}.` : 'Copied.');
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      toast('Could not copy automatically. Select the text to copy it manually.');
    }
  };
  return (
    <div className="copy-box">
      <code title="Click Copy to copy">{value}</code>
      <button type="button" className="pill pill-glass pill-sm" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** `size` is a number of MB shown with an MB/GB picker. `zero` is what an empty number box means (0 is saved). `unit` follows the box. `example` shows what the value gives. */
export type Field = { name: string; label: string; type?: 'text' | 'password' | 'number' | 'url' | 'select' | 'checkbox' | 'size'; options?: [string, string][]; datalist?: string[]; placeholder?: string; required?: boolean; hint?: string; unit?: string; zero?: string; group?: string; mono?: boolean; example?: (value: string) => string; /** Tucked under "Advanced" at the end of the form. */ advanced?: boolean };

function SizeInput({ mb, zero, onChange }: { mb: string; zero?: string; onChange: (mb: string) => void }) {
  const [gb, setGb] = useState(() => Number(mb) >= 1024 && Number(mb) % 1024 === 0);
  const per = gb ? 1024 : 1;
  return (
    <span className="with-unit">
      <input type="number" min={0} step="any" placeholder={zero} value={Number(mb) ? String(Number(mb) / per) : ''} onChange={(e) => onChange(e.target.value ? String(Math.round(Number(e.target.value) * per)) : '')} />
      <select aria-label="Unit" value={gb ? 'GB' : 'MB'} onChange={(e) => { const to = e.target.value === 'GB'; onChange(Number(mb) ? String(Math.round((Number(mb) / per) * (to ? 1024 : 1))) : ''); setGb(to); }}><option>MB</option><option>GB</option></select>
    </span>
  );
}

function FragmentGroup({ group, children }: { group?: string; children: ReactNode }) {
  return (
    <>
      {group && <div className="field-group-label">{group}</div>}
      {children}
    </>
  );
}

/**
 * A form from a field list. Values are strings (checkbox: 'true'/''), shaped by onSubmit.
 * With `submit` it is an action with its own button. Without, it is a settings form: it saves from the page's "Unsaved changes" bar.
 */
export function Form({
  fields,
  submit,
  onCancel,
  onSubmit,
  initial = {},
  patch,
  extraAction,
}: {
  fields: Field[];
  submit?: string;
  onCancel?: () => void;
  onSubmit: (v: Record<string, string>) => Promise<unknown>;
  initial?: Record<string, string>;
  patch?: { seq: number; values: Record<string, string> };
  extraAction?: (v: Record<string, string>, applyPatch: (values: Record<string, string>) => void) => ReactNode;
}) {
  const fill = () => Object.fromEntries(fields.map((f) => [f.name, initial[f.name] ?? (f.type === 'select' ? f.options![0]![0] : '')]));
  const [v, setV] = useState<Record<string, string>>(fill);
  const [saved, setSaved] = useState(v);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const register = useContext(SaveContext);
  const id = useId();
  const dirty = !submit && JSON.stringify(v) !== JSON.stringify(saved);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  // Sync server refreshes only when the user does not have unsaved local edits in flight.
  const initialKey = JSON.stringify(initial);
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return; }
    const next = fill();
    setSaved(next);
    if (!dirtyRef.current) setV(next);
  }, [initialKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!patch) return;
    setV((old) => ({ ...old, ...patch.values }));
  }, [patch?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(v);
      if (!submit) {
        // Secrets are never shown back: empty their boxes once they're saved.
        const kept = Object.fromEntries(fields.map((f) => [f.name, f.type === 'password' ? '' : v[f.name]!]));
        setV(kept);
        setSaved(kept);
      }
      return undefined;
    } catch (err) {
      setError((err as Error).message);
      return (err as Error).message;
    } finally {
      setBusy(false);
    }
  };
  const latest = useRef({ save: send, reset: () => setV(saved) });
  latest.current = { save: send, reset: () => { setV(saved); setError(undefined); } };
  useEffect(() => {
    if (!register || !dirty) return;
    register(id, { save: () => latest.current.save(), reset: () => latest.current.reset() });
    return () => register(id);
  }, [register, id, dirty]);
  const set = (name: string, value: string) => setV((old) => ({ ...old, [name]: value }));
  let lastGroup: string | undefined;
  const row = (f: Field) => {
        const showGroup = f.group && f.group !== lastGroup;
        if (f.group) lastGroup = f.group;
        return (
          <FragmentGroup key={f.name} group={showGroup ? f.group : undefined}>
            <label data-setting={f.name} className={f.type === 'checkbox' ? 'field field-switch switch' : 'field'}>
              <span className="field-label">{f.label}</span>
              {f.type === 'checkbox' ? <input type="checkbox" checked={v[f.name] === 'true'} onChange={(e) => set(f.name, e.target.checked ? 'true' : '')} />
                : f.type === 'select' ? <select value={v[f.name]} onChange={(e) => set(f.name, e.target.value)}>{f.options!.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                : f.type === 'size' ? <SizeInput mb={v[f.name]!} zero={f.zero} onChange={(mb) => set(f.name, mb)} />
                : f.unit ? <span className="with-unit"><input className={f.mono ? 'input-mono' : undefined} type={f.type ?? 'text'} min={f.type === 'number' ? 0 : undefined} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete="off" /><span>{f.unit}</span></span>
                : <>
                    <input className={f.mono ? 'input-mono' : undefined} type={f.type ?? 'text'} list={f.datalist?.length ? `${id}-${f.name}-dl` : undefined} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete={f.type === 'password' ? 'new-password' : 'off'} />
                    {f.datalist?.length ? (
                      <datalist id={`${id}-${f.name}-dl`}>
                        {f.datalist.map((opt) => <option key={opt} value={opt} />)}
                      </datalist>
                    ) : null}
                  </>}
              {(f.hint || f.example) && <small className="muted">{f.example && <code className="example">{f.example(v[f.name]!)}</code>}{f.hint}</small>}
            </label>
          </FragmentGroup>
        );
      };
  const tucked = fields.filter((f) => f.advanced);
  // A required box inside a closed "Advanced" can't take focus, so the browser would refuse to save and show nothing: open it.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = formRef.current;
    const open = (e: Event) => { (e.target as Element).closest('details')?.setAttribute('open', ''); };
    form?.addEventListener('invalid', open, true);
    return () => form?.removeEventListener('invalid', open, true);
  }, []);
  return (
    <form ref={formRef} className="form settings-form" onSubmit={send}>
      {fields.filter((f) => !f.advanced).map(row)}
      {tucked.length > 0 && <Advanced>{(lastGroup = undefined, tucked.map(row))}</Advanced>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {(submit || onCancel || extraAction) && (
        <div className="form-actions">
          {submit && <button className="pill pill-white" disabled={busy}>{busy ? 'Checking…' : submit}</button>}
          {extraAction?.(v, (values) => setV((old) => ({ ...old, ...values })))}
          {onCancel && <button type="button" className="pill pill-glass" disabled={busy} onClick={onCancel}>Cancel</button>}
        </div>
      )}
    </form>
  );
}

export const clean = (v: Record<string, string | undefined>) => Object.fromEntries(Object.entries(v).filter(([, x]) => x));

export const toForm = (fields: Field[], values: Record<string, unknown>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? (values[f.name] ? 'true' : '') : f.zero && !values[f.name] ? '' : String(values[f.name] ?? '')]));

export const fromForm = (fields: Field[], v: Record<string, string>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? v[f.name] === 'true' : f.type === 'number' || f.type === 'size' ? Number(v[f.name] || 0) : v[f.name] === '' && f.type === 'select' ? null : v[f.name] ?? '']));

export type ServerCounts = { id: string; name: string; unmatched?: { movie: number; show: number } };

/** "N films on Plex aren't in your library": add them, as not wanted. Shown in Settings and on an empty library. */
export function AddFromServers({ kinds }: { kinds: ('movie' | 'show')[] }) {
  const { data } = useApi<ServerCounts[]>('/media-servers');
  const [adding, setAdding] = useState(false);
  const n = (data ?? []).reduce((sum, s) => sum + kinds.reduce((k, kind) => k + (s.unmatched?.[kind] ?? 0), 0), 0);
  if (!n) return null;
  const names = (data ?? []).filter((s) => kinds.some((k) => s.unmatched?.[k])).map((s) => s.name).join(' and ');
  const what = kinds.length > 1 ? (n === 1 ? 'title' : 'titles') : kinds[0] === 'movie' ? (n === 1 ? 'film' : 'films') : (n === 1 ? 'show' : 'shows');
  return (
    <div className="server-offer">
      <p>{adding ? `Adding ${n.toLocaleString()} ${what} from ${names}. They show up in your library as Muse 360 reads each one.`
        : `${n.toLocaleString()} ${what} on ${names} aren’t in your library yet. They come in as not wanted, so nothing downloads until you ask.`}</p>
      {!adding && (
        <button className="pill pill-white" onClick={async () => {
          try { await api('/media-servers/sync', { json: { importMissing: true } }); setAdding(true); } catch (e) { toast((e as Error).message); }
        }}>Add them to the library</button>
      )}
    </div>
  );
}
