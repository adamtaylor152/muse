// Settings → Move from another app: bringing a connected Plex, Jellyfin or Emby server's libraries, people, watched
// state, ratings, collections and playlists into Muse. It always checks first and shows what would change; nothing is written
// until "Bring it in", and the other server is only ever read (apps/server/src/migration.ts).
import { useEffect, useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Empty, LoadError, Panel } from '../settings-primitives.tsx';

type Line = { action: 'add' | 'update' | 'keep' | 'skip' | 'note'; text: string };
type Part = { key: string; title: string; lines: Line[]; changes: number; error?: string };
type Report = { server: { id: string; kind: string; name: string }; ran: boolean; parts: Part[] };
type Source = { id: string; kind: string; name: string; lastRun: string | null };

const KIND: Record<string, string> = { plex: 'Plex', jellyfin: 'Jellyfin', emby: 'Emby' };
// The word in front of each line: what happens to it, before and after the run.
const WORD: Record<Line['action'], [before: string, after: string]> = {
  add: ['New', 'Added'], update: ['Change', 'Changed'], keep: ['Already here', 'Already here'], skip: ['Left out', 'Left out'], note: ['Note', 'Note'],
};
const count = (n: number, ran: boolean) => (n ? `${n} ${n === 1 ? 'change' : 'changes'}${ran ? ' made' : ''}` : ran ? 'Nothing changed' : 'Nothing to change');

export function MoveFromServer() {
  const { data: sources, error, reload } = useApi<Source[]>('/migration/sources');
  const [serverId, setServerId] = useState<string>();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState<'check' | 'run'>();
  const [failed, setFailed] = useState<string>();
  const [off, setOff] = useState<Set<string>>(new Set()); // the parts left out of the run
  const source = sources?.find((s) => s.id === serverId) ?? sources?.[0];
  useEffect(() => { setReport(undefined); setFailed(undefined); }, [source?.id]);

  const go = async (what: 'check' | 'run') => {
    if (!source || busy) return;
    setBusy(what);
    setFailed(undefined);
    try {
      const parts = report?.parts.filter((p) => !off.has(p.key)).map((p) => p.key);
      const next = what === 'check' ? await api<Report>(`/migration/${source.id}/plan`) : await api<Report>(`/migration/${source.id}/run`, { json: { parts } });
      setReport(next);
      if (what === 'check') setOff(new Set());
      else {
        const failed = next.parts.filter((p) => p.error).length;
        toast(failed === next.parts.length ? `Nothing was brought in from ${source.name}. The report says why.` : failed ? `Brought in from ${source.name}, apart from ${failed === 1 ? 'one part' : `${failed} parts`} that could not be read.` : `Brought in from ${source.name}.`);
        reload();
      }
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const title = 'Move from Plex, Jellyfin or Emby';
  if (!sources) return error ? <Panel title={title}><LoadError what="your media servers" error={error} retry={reload} /></Panel> : null;
  const chosen = report?.parts.filter((p) => !off.has(p.key)) ?? [];
  return (
    <Panel title={title} lede="Brings a connected server’s libraries, people and what each may see, what they watched and rated, collections and playlists into Muse 360. Muse 360 only reads the other server: nothing on it is added, changed or removed, and it keeps working as before.">
      {!source ? <Empty action={<a className="pill pill-glass pill-sm" href="#/settings?s=servers">Plex and Jellyfin</a>}>Connect the server you are moving from first.</Empty> : (
        <div className="move-in">
          <div className="move-in-start">
            {sources.length > 1 ? (
              <label className="field">Server
                <select value={source.id} disabled={Boolean(busy)} onChange={(e) => setServerId(e.target.value)}>
                  {sources.map((s) => <option key={s.id} value={s.id}>{s.name} ({KIND[s.kind] ?? s.kind})</option>)}
                </select>
              </label>
            ) : <p className="move-in-server"><strong>{source.name}</strong> <span className="muted">{KIND[source.kind] ?? source.kind}</span></p>}
            <button type="button" className={report ? 'pill pill-glass' : 'pill pill-white'} disabled={Boolean(busy)} onClick={() => void go('check')}>
              {busy === 'check' ? 'Checking…' : report ? 'Check again' : 'Check what will change'}
            </button>
          </div>
          <p className="muted move-in-note">
            {source.lastRun ? `Last brought in on ${new Date(source.lastRun).toLocaleDateString(undefined, { dateStyle: 'long' })}. Bringing it in again only adds what is new since.` : 'Checking changes nothing. You see everything that would be brought in, and choose, before anything is.'}
          </p>
          {failed && <p className="settings-error" role="alert"><strong>That did not work.</strong> {failed}</p>}
          {/* Always here, so a screen reader hears each step as it finishes without the whole report being read out. */}
          <p className="sr-only" role="status">
            {busy === 'check' ? 'Checking.' : busy === 'run' ? 'Bringing it in.' : !report ? '' : report.ran ? 'Done. The report of what was brought in follows.' : 'Checked. What would change follows.'}
          </p>

          {report && (
            <div className="move-in-report" aria-busy={Boolean(busy)}>
              <h4>{report.ran ? `What was brought in from ${report.server.name}` : `What bringing in ${report.server.name} will do`}</h4>
              {report.parts.map((p) => (
                <section key={p.key} className={off.has(p.key) ? 'move-in-part is-off' : 'move-in-part'} aria-label={p.title}>
                  <div className="move-in-part-head">
                    {report.ran ? <h5>{p.title}</h5> : (
                      <h5>
                        <label className="check">
                          <input type="checkbox" checked={!off.has(p.key)} disabled={Boolean(busy)}
                            onChange={(e) => { const next = new Set(off); if (e.target.checked) next.delete(p.key); else next.add(p.key); setOff(next); }} />
                          {p.title}
                        </label>
                      </h5>
                    )}
                    <span className="muted">{p.error ? 'Could not be read' : count(p.changes, report.ran)}</span>
                  </div>
                  {p.error ? <p className="move-in-error">{p.error}</p> : (
                    <ul>
                      {p.lines.map((l, i) => (
                        <li key={i} className={l.action === 'note' ? 'move-in-note-line' : `move-in-${l.action}`}><span className="move-in-word">{WORD[l.action][report.ran ? 1 : 0]}</span><span>{l.text}</span></li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
              {!report.ran && (
                <div className="move-in-go">
                  <button type="button" className="pill pill-white" disabled={Boolean(busy) || !chosen.length} onClick={() => void go('run')}>
                    {busy === 'run' ? 'Bringing it in…' : 'Bring it in'}
                  </button>
                  <span className="muted">{chosen.length === report.parts.length ? 'Everything ticked above.' : chosen.length ? `Only ${chosen.map((p) => p.title.toLowerCase()).join(', ')}.` : 'Tick at least one part.'}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
