import { api, useApi } from '../api.ts';
import { useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { KindTag, Panel, StatusPill } from '../settings-primitives.tsx';
import { MODES, type Subscription } from '../lists.tsx';

// ---------- Lists ----------
export function ListSettings() {
  const me = useMe();
  const admin = !me || me.roles.includes('admin');
  const { data: subs, error: subsError, reload } = useApi<Subscription[]>(me ? '/lists/subscriptions' : null);
  const { data: musicSubs, error: musicSubsError, reload: reloadMusicSubs } = useApi<{ id: string; listId: string; title: string; mode: 'shelf' | 'watchlist' | 'add'; syncedAt: string | null; result: Record<string, number | string> | null }[]>(me ? '/music/lists/subscriptions' : null);
  const { data: excluded, error: excludedError, reload: reloadEx } = useApi<{ type: 'movie' | 'tv'; tmdbId: number; title: string; reason: string | null; createdAt: string }[]>('/lists/exclusions');
  const { data: musicExcluded, error: musicExcludedError, reload: reloadMusicEx } = useApi<{ kind: 'artist' | 'album'; mbid: string; title: string; artistName: string | null; reason: string | null; createdAt: string }[]>('/music/lists/exclusions');
  const run = (fn: () => Promise<unknown>, then: () => void) => fn().then(then, (e: Error) => toast(e.message));
  const result = (r: Subscription['result']) => !r ? 'Not checked yet' : r.error ? `Couldn’t check: ${r.error}`
    : (['added', 'requested', 'watchlisted', 'refused', 'left'] as const).filter((k) => Number(r[k])).map((k) => `${r[k]} ${{ added: 'added', requested: 'asked for', watchlisted: 'saved', refused: 'not allowed', left: 'left the list' }[k]}`).join(', ') || 'Nothing new';
  const totalSubs = (subs?.length ?? 0) + (musicSubs?.length ?? 0);
  const totalExcluded = (excluded?.length ?? 0) + (musicExcluded?.length ?? 0);
  const subsPending = (subs === undefined && !subsError) || (musicSubs === undefined && !musicSubsError);
  const bothSubsReady = subs !== undefined && !subsError && musicSubs !== undefined && !musicSubsError;
  const excludedPending = (excluded === undefined && !excludedError) || (musicExcluded === undefined && !musicExcludedError);
  const bothExcludedReady = excluded !== undefined && !excludedError && musicExcluded !== undefined && !musicExcludedError;
  return (
    <>
      <Panel
        title="Your subscriptions"
        lede="Movie, TV and music lists you follow. Muse 360 checks each one every few hours. Subscribe from any list’s page."
        actions={<a className="pill pill-glass" href="#/lists">Browse lists</a>}
      >
        {!me ? <div className="settings-empty"><p>Create an account to subscribe to lists.</p></div>
          : bothSubsReady && totalSubs === 0 ? <div className="settings-empty"><p>No subscriptions yet. Open any list under <a href="#/lists" className="link-btn">Lists</a> and choose Subscribe.</p></div>
          : (
            <div className="settings-stack">
              {subsError && (
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <p className="s-problem" style={{ margin: 0 }}>Couldn’t load movie and TV subscriptions: {subsError}</p>
                  <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
                </div>
              )}
              {musicSubsError && (
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <p className="s-problem" style={{ margin: 0 }}>Couldn’t load music subscriptions: {musicSubsError}</p>
                  <button type="button" className="pill pill-glass pill-sm" onClick={reloadMusicSubs}>Retry</button>
                </div>
              )}
              {totalSubs > 0 && (
                <ul className="rows">
                  {(subs ?? []).map((s) => (
                    <li key={s.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          <a href={`#/lists/${s.listId}`}>{s.title}</a>
                          <StatusPill tone="info">{MODES[s.mode]}</StatusPill>
                        </span>
                        <small className="muted">{s.syncedAt ? `Last checked ${new Date(s.syncedAt).toLocaleString()} · ${result(s.result)}` : 'Not checked yet'}</small>
                      </div>
                      <div className="row-actions">
                        {s.mode !== 'shelf' && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}/sync`, { method: 'POST' }), reload)}>Check now</button>}
                        <button className="pill pill-glass pill-danger" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}`, { method: 'DELETE' }), reload)}>Unsubscribe</button>
                      </div>
                    </li>
                  ))}
                  {(musicSubs ?? []).map((s) => (
                    <li key={s.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          <KindTag kind="music" />
                          <a href={`#/lists/music/${s.listId}`}>{s.title}</a>
                          <StatusPill tone="info">{MODES[s.mode]}</StatusPill>
                        </span>
                        <small className="muted">{s.syncedAt ? `Last checked ${new Date(s.syncedAt).toLocaleString()} · ${result(s.result)}` : 'Not checked yet'}</small>
                      </div>
                      <div className="row-actions">
                        {s.mode !== 'shelf' && <button className="pill pill-glass" onClick={() => void run(() => api(`/music/lists/subscriptions/${s.id}/sync`, { method: 'POST' }), reloadMusicSubs)}>Check now</button>}
                        <button className="pill pill-glass pill-danger" onClick={() => void run(() => api(`/music/lists/subscriptions/${s.id}`, { method: 'DELETE' }), reloadMusicSubs)}>Unsubscribe</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {subsPending && <p className="muted">Loading…</p>}
            </div>
          )}
      </Panel>
      <Panel title="Excluded titles" lede="Titles removed from the library after a list added them. No list adds them again.">
        {bothExcludedReady && totalExcluded === 0 ? <div className="settings-empty"><p>Nothing excluded.</p></div> : (
          <div className="settings-stack">
            {excludedError && (
              <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                <p className="s-problem" style={{ margin: 0 }}>Couldn’t load movie and TV exclusions: {excludedError}</p>
                <button type="button" className="pill pill-glass pill-sm" onClick={reloadEx}>Retry</button>
              </div>
            )}
            {musicExcludedError && (
              <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                <p className="s-problem" style={{ margin: 0 }}>Couldn’t load music exclusions: {musicExcludedError}</p>
                <button type="button" className="pill pill-glass pill-sm" onClick={reloadMusicEx}>Retry</button>
              </div>
            )}
            {totalExcluded > 0 && (
              <ul className="rows">
                {(excluded ?? []).map((x) => (
                  <li key={`${x.type}-${x.tmdbId}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <KindTag kind={x.type} />
                        {x.title}
                      </span>
                      <small className="muted">{x.type === 'tv' ? 'Show' : 'Film'}{x.reason ? ` · ${x.reason}` : ''}</small>
                    </div>
                    {admin && (
                      <div className="row-actions">
                        <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/exclusions/${x.type}/${x.tmdbId}`, { method: 'DELETE' }), reloadEx)}>Allow again</button>
                      </div>
                    )}
                  </li>
                ))}
                {(musicExcluded ?? []).map((x) => (
                  <li key={`${x.kind}-${x.mbid}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <KindTag kind="music" />
                        {x.title}{x.artistName ? ` · ${x.artistName}` : ''}
                      </span>
                      <small className="muted">{x.kind === 'artist' ? 'Artist' : 'Album'}{x.reason ? ` · ${x.reason}` : ''}</small>
                    </div>
                    {admin && (
                      <div className="row-actions">
                        <button className="pill pill-glass" onClick={() => void run(() => api(`/music/lists/exclusions/${x.kind}/${x.mbid}`, { method: 'DELETE' }), reloadMusicEx)}>Allow again</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {excludedPending && <p className="muted">Loading…</p>}
          </div>
        )}
      </Panel>
    </>
  );
}
