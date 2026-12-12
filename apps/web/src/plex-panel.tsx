// Plex title inspector (real streams, SRT subtitles, artwork & metadata curation) + guided Direct Play onboarding.
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';

type TrackStream = {
  id: string; streamType: 'video' | 'audio' | 'subtitle'; codec?: string; language?: string; languageCode?: string;
  title?: string; displayTitle?: string; default?: boolean; forced?: boolean; channels?: number; hdr?: string; burnRisk?: boolean;
};
type MediaPart = {
  id: string; file?: string; size?: number; container?: string; duration?: number; videoResolution?: string;
  videoCodec?: string; audioCodec?: string; audioChannels?: number; bitrate?: number; accessible: boolean; exists: boolean; streams: TrackStream[];
};
type MediaInfo = {
  ratingKey: string; type: string; title: string; titleSort?: string; editionTitle?: string; summary?: string;
  unavailable: boolean; analyzed: boolean; media: MediaPart[];
};
type Warning = { code: string; severity: 'warn' | 'bad'; message: string };
type ServerMedia = { serverId: string; serverName: string; serverKind?: 'plex' | 'jellyfin' | 'emby'; key: string; sectionKey: string; itemType: string; info?: MediaInfo; error?: string; warnings: Warning[] };
type SubCandidate = { id?: string; provider?: string; fileId?: number; format?: 'srt' | 'ass' | 'vtt'; release: string; language: string; hearingImpaired: boolean; downloadCount: number; ratings: number; fromTrusted: boolean };
type ArtworkRes = {
  tmdb: { posters: { url: string; preview: string; source: 'tmdb' }[]; arts: { url: string; preview: string; source: 'tmdb' }[] };
  servers: { serverId: string; serverName: string; serverKind?: 'plex' | 'jellyfin' | 'emby'; key: string; sectionKey: string; itemType: string; titleSort: string; editionTitle: string; summary: string }[];
};

export function PlexWorkTab({ workId, files }: { workId: string; files: { id: string; path: string }[] }) {
  const { data, error, reload } = useApi<{ servers: ServerMedia[]; subtitlesConfigured: boolean }>(`/works/${workId}/media-info`);
  const { data: art, reload: reloadArt } = useApi<ArtworkRes>(`/works/${workId}/plex-artwork`);
  const [subTab, setSubTab] = useState<'streams' | 'art'>('streams');
  const [busy, setBusy] = useState<string>();
  const [pendingSubs, setPendingSubs] = useState<ReadonlySet<string>>(() => new Set());
  const pendingSubsRef = useRef<Set<string>>(new Set());
  const [subLang, setSubLang] = useState('en');
  const [targetFileId, setTargetFileId] = useState<string>(() => files[0]?.id ?? '');
  const [subs, setSubs] = useState<SubCandidate[]>();
  const [titleSort, setTitleSort] = useState<string>();
  const [editionTitle, setEditionTitle] = useState<string>();

  const resolvedTargetFileId = files.some((f) => f.id === targetFileId) ? targetFileId : (files[0]?.id ?? '');

  if (error && !data) {
    return (
      <div className="hub-empty">
        <p className="s-problem">Couldn’t load live stream info from Plex: {error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={() => void reload()}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="hub-empty muted">Reading live stream info from Plex…</p>;
  if (!data.servers.length) return <p className="hub-empty muted">This title isn’t matched on a Plex server yet. Sync Plex in Settings → Plex and Jellyfin.</p>;

  const primary = data.servers[0]!;
  const artSrv = art?.servers[0];
  const sortVal = titleSort ?? artSrv?.titleSort ?? primary.info?.titleSort ?? '';
  const edVal = editionTitle ?? artSrv?.editionTitle ?? primary.info?.editionTitle ?? '';

  const runAction = async (srv: ServerMedia, action: 'analyze' | 'refresh') => {
    setBusy(`${srv.serverId}:${action}`);
    try {
      await api(`/works/${workId}/plex-action`, { json: { serverId: srv.serverId, key: srv.key, action } });
      toast(action === 'analyze' ? `Asked ${srv.serverName} to analyze media tracks.` : `Asked ${srv.serverName} to refresh metadata.`);
      setTimeout(reload, 1000);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const searchSubs = async () => {
    setBusy('sub-search');
    try {
      const r = await api<{ results: SubCandidate[] }>(`/works/${workId}/subtitles/search`, { json: { language: subLang } });
      setSubs(r.results);
      if (!r.results.length) toast(`No ${subLang.toUpperCase()} subtitles found on OpenSubtitles.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const subKey = (c: SubCandidate) => c.id ?? String(c.fileId ?? c.release);

  const downloadSub = async (c: SubCandidate) => {
    if (!resolvedTargetFileId) { toast('No local library file to save subtitles next to.'); return; }
    const key = subKey(c);
    if (pendingSubsRef.current.has(key)) return;
    pendingSubsRef.current.add(key);
    setPendingSubs(new Set(pendingSubsRef.current));

    const send = (force: boolean) => api<{ path: string }>(`/works/${workId}/subtitles/download`, {
      json: {
        ...(c.id ? { candidateId: c.id } : {}),
        ...(c.fileId ? { fileId: c.fileId } : {}),
        ...(c.format ? { format: c.format } : {}),
        targetFileId: resolvedTargetFileId,
        language: c.language || 'en',
        ...(force ? { force: true } : {}),
      },
    });

    try {
      let r: { path: string };
      try {
        r = await send(false);
      } catch (e) {
        const msg = (e as Error).message;
        const isConflict = (e instanceof ApiError && e.status === 409) || /already exists/i.test(msg);
        if (!isConflict) throw e;
        if (!window.confirm(`${msg}\n\nReplace the existing subtitle file?`)) return;
        r = await send(true);
      }
      toast(`Saved ${r.path.split('/').pop()} and queued Plex scan.`);
      if (pendingSubsRef.current.size <= 1) setSubs(undefined);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      pendingSubsRef.current.delete(key);
      setPendingSubs(new Set(pendingSubsRef.current));
    }
  };

  const pushArt = async (kind: 'poster' | 'art', url: string) => {
    if (!artSrv) return;
    setBusy(`art:${url}`);
    try {
      await api(`/works/${workId}/plex-artwork`, { json: { serverId: artSrv.serverId, key: artSrv.key, kind, url } });
      toast(`Pushed ${kind === 'poster' ? 'poster' : 'backdrop'} to ${artSrv.serverName}.`);
      reloadArt();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const saveMeta = async () => {
    if (!artSrv) return;
    setBusy('save-meta');
    try {
      const payload: Record<string, string> = { serverId: artSrv.serverId, key: artSrv.key, titleSort: sortVal };
      if (!artSrv.serverKind || artSrv.serverKind === 'plex') payload.editionTitle = edVal;
      await api(`/works/${workId}/plex-metadata`, { method: 'PATCH', json: payload });
      toast(`Updated metadata on ${artSrv.serverName}.`);
      reloadArt();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="plex-tab">
      <div className="chips" role="tablist" aria-label="Media server tools">
        <button role="tab" aria-selected={subTab === 'streams'} aria-pressed={subTab === 'streams'} onClick={() => setSubTab('streams')}>Stream inspector & subtitles</button>
        <button role="tab" aria-selected={subTab === 'art'} aria-pressed={subTab === 'art'} onClick={() => setSubTab('art')}>Artwork & metadata</button>
      </div>

      {subTab === 'streams' && (
        <div className="plex-streams-wrap">
          {data.servers.map((srv) => (
            <div key={srv.serverId} className="plex-srv-block">
              <div className="toolbar">
                <strong>{srv.serverName}</strong>
                {srv.info?.editionTitle && <span className="now-tag">{srv.info.editionTitle}</span>}
                <button className="pill pill-glass pill-sm" disabled={busy === `${srv.serverId}:analyze`} onClick={() => void runAction(srv, 'analyze')}>
                  {busy === `${srv.serverId}:analyze` ? 'Analyzing…' : srv.serverKind && srv.serverKind !== 'plex' ? 'Probe streams' : 'Analyze on Plex'}
                </button>
                <button className="pill pill-glass pill-sm" disabled={busy === `${srv.serverId}:refresh`} onClick={() => void runAction(srv, 'refresh')}>
                  {busy === `${srv.serverId}:refresh` ? 'Refreshing…' : 'Refresh metadata'}
                </button>
              </div>
              {srv.error && <p className="s-problem">{srv.error}</p>}
              {srv.warnings.map((w) => (
                <p key={w.code} className={`callout${w.severity === 'bad' ? ' callout-bad' : ''}`}>
                  <span>{w.message}</span>
                </p>
              ))}
              {srv.info?.media.map((part) => (
                <div key={part.id} className="plex-part">
                  <small className="muted">
                    {[part.file?.split('/').pop(), part.size && bytes(part.size), part.bitrate && `${(part.bitrate / 1000).toFixed(1)} Mbps`, part.container?.toUpperCase()].filter(Boolean).join(' · ')}
                  </small>
                  {part.streams.length > 0 && (
                    <ul className="plex-tracks">
                      {part.streams.map((st) => (
                        <li key={st.id}>
                          <span className="now-tag">{st.streamType}</span>
                          <span>{st.displayTitle || [st.codec?.toUpperCase(), st.hdr, st.channels && `${st.channels}ch`, st.language].filter(Boolean).join(' · ')}</span>
                          {st.hdr && <span className="now-tag now-tag-ok">{st.hdr}</span>}
                          {st.forced && <span className="now-tag">Forced</span>}
                          {st.burnRisk && <span className="now-tag now-tag-warn">Burn-in risk</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          ))}

          {files.length > 0 && (
            <div className="plex-sub-search">
              <div className="inline-form">
                {files.length > 1 && (
                  <label className="select-label">
                    Target file
                    <select value={resolvedTargetFileId} onChange={(e) => setTargetFileId(e.target.value)}>
                      {files.map((f) => (
                        <option key={f.id} value={f.id}>{f.path.split('/').pop()}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="select-label">
                  SRT subtitle language
                  <select value={subLang} onChange={(e) => setSubLang(e.target.value)}>
                    <option value="en">English (en)</option>
                    <option value="es">Spanish (es)</option>
                    <option value="fr">French (fr)</option>
                    <option value="de">German (de)</option>
                    <option value="ja">Japanese (ja)</option>
                  </select>
                </label>
                <button className="pill pill-brand pill-sm" disabled={busy === 'sub-search'} onClick={() => void searchSubs()}>
                  {busy === 'sub-search' ? 'Searching…' : 'Find SRT subtitles'}
                </button>
                {!data.subtitlesConfigured && <small className="muted">Requires OpenSubtitles API key in Settings → Metadata keys.</small>}
              </div>
              {subs && subs.length > 0 && (
                <ul className="rows">
                  {subs.map((c) => {
                    const key = subKey(c);
                    const isSaving = pendingSubs.has(key);
                    return (
                      <li key={key} className="row">
                        <div className="row-main">
                          <span className="row-title">{c.release}</span>
                          <small className="muted">
                            {[c.provider, c.language.toUpperCase(), c.hearingImpaired && 'SDH', c.fromTrusted && 'Trusted', `${c.downloadCount.toLocaleString()} downloads`].filter(Boolean).join(' · ')}
                          </small>
                        </div>
                        <button className="pill pill-white pill-sm" disabled={isSaving} onClick={() => void downloadSub(c)}>
                          {isSaving ? 'Saving…' : `Save .${c.format ?? 'srt'}`}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {subTab === 'art' && (
        <div className="plex-art-wrap">
          {artSrv && (
            <div className="plex-meta-form">
              <div className="inline-form">
                <label className="select-label grow">
                  Sort title ({artSrv.serverName})
                  <input value={sortVal} onChange={(e) => setTitleSort(e.target.value)} placeholder={primary.info?.title} />
                </label>
                {(!artSrv.serverKind || artSrv.serverKind === 'plex') && (
                  <label className="select-label grow">
                    Edition ({artSrv.serverName})
                    <input value={edVal} onChange={(e) => setEditionTitle(e.target.value)} placeholder="e.g. Director’s Cut, IMAX Enhanced" />
                  </label>
                )}
                <button className="pill pill-brand pill-sm" disabled={busy === 'save-meta'} onClick={() => void saveMeta()}>
                  {busy === 'save-meta' ? 'Saving…' : `Push to ${artSrv.serverName}`}
                </button>
              </div>
            </div>
          )}

          {art && art.tmdb.posters.length > 0 && (
            <div>
              <p className="muted">Click any poster to push and lock it on {artSrv?.serverName ?? 'Plex'}:</p>
              <div className="art-grid">
                {art.tmdb.posters.map((p) => (
                  <button key={p.url} type="button" className="art-pick" disabled={busy === `art:${p.url}`} onClick={() => void pushArt('poster', p.url)}>
                    <img src={p.preview} alt="" loading="lazy" />
                    <span>{busy === `art:${p.url}` ? 'Pushing…' : 'Use poster'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {art && art.tmdb.arts.length > 0 && (
            <div>
              <p className="muted">Backdrops:</p>
              <div className="art-grid art-grid-wide">
                {art.tmdb.arts.map((a) => (
                  <button key={a.url} type="button" className="art-pick art-pick-wide" disabled={busy === `art:${a.url}`} onClick={() => void pushArt('art', a.url)}>
                    <img src={a.preview} alt="" loading="lazy" />
                    <span>{busy === `art:${a.url}` ? 'Pushing…' : 'Use backdrop'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- 5. Guided Plex Direct Play Onboarding Wizard ----------

const CLIENTS: { id: string; label: string; steps: string[] }[] = [
  {
    id: 'appletv',
    label: 'Apple TV',
    steps: [
      'Open Plex on Apple TV and go to Settings → Video Quality.',
      'Turn off “Auto Adjust Quality” and set Internet Streaming to Maximum.',
      'In Settings → Advanced, enable “Allow Direct Play” and “Match Dynamic Range & Frame Rate”.',
    ],
  },
  {
    id: 'roku',
    label: 'Roku',
    steps: [
      'Open Plex on Roku and select your profile → Settings → Video.',
      'Set Remote Quality to Original and Direct Play to Force or Auto.',
      'Turn off “Allow Direct Stream” only if audio is out of sync; otherwise leave it enabled.',
    ],
  },
  {
    id: 'androidtv',
    label: 'Fire TV / Shield',
    steps: [
      'Open Plex and go to Settings → Video Quality.',
      'Set Remote Streaming Quality to Maximum (Original) and disable Auto Adjust Quality.',
      'Under Advanced, ensure “Allow Direct Play” is on and set Burn Subtitles to “Only Image Formats”.',
    ],
  },
  {
    id: 'mobile',
    label: 'iPhone / Android',
    steps: [
      'Open the Plex app, tap your profile icon → Settings → Quality.',
      'Set Remote Streaming to Maximum (Wi-Fi) and turn off Auto Adjust Quality.',
      'For music libraries, install Plexamp and sign in with your same Plex account.',
    ],
  },
  {
    id: 'web',
    label: 'Web browser',
    steps: [
      'In app.plex.tv, click the wrench icon (Settings) → Plex Web → Quality.',
      'Set Video Quality to Maximum and uncheck “Automatically adjust quality”.',
      'For 4K HDR movies, prefer the Plex Desktop app over a browser so HEVC/TrueHD direct-play smoothly.',
    ],
  },
];

export function OnboardingGuide({ open, serverName, onClose }: { open: boolean; serverName?: string | null; onClose: () => void }) {
  const [client, setClient] = useState(CLIENTS[0]!.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!open) {
      if (el?.open) el.close();
      return;
    }
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el && !el.open) {
      el.showModal();
    }
    return () => {
      if (el?.open) el.close();
      prevFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  const active = CLIENTS.find((c) => c.id === client) ?? CLIENTS[0]!;

  const finish = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api('/me/onboarding/complete', { method: 'POST' });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="onboard-dialog"
      aria-labelledby="onboard-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onClose();
      }}
    >
      <div className="onboard-card">
        <div className="onboard-head">
          <LogoMark size={30} />
          <div>
            <span className="page-kicker">Welcome · Direct Play</span>
            <h2 id="onboard-title">Get the best picture on {serverName || 'Plex'}</h2>
          </div>
        </div>
        <p className="muted">Plex defaults to 720p on new devices, which lowers video quality and makes the server work overtime. Set your player to Original once and everything plays crisply.</p>
        <div className="chips" role="tablist" aria-label="Your device">
          {CLIENTS.map((c) => <button key={c.id} type="button" role="tab" aria-selected={client === c.id} aria-pressed={client === c.id} onClick={() => setClient(c.id)}>{c.label}</button>)}
        </div>
        <ol className="onboard-steps">
          {active.steps.map((s, i) => <li key={i}>{s}</li>)}
        </ol>
        <p className="muted">Need a movie or show that isn’t on Plex yet? Search for it here and click <strong>Request</strong> — you’ll get a <strong>Play on Plex</strong> link as soon as it’s ready.</p>
        {error && <p className="form-error" role="alert">Couldn’t save onboarding status: {error}</p>}
        <div className="toolbar">
          <button type="button" className="pill pill-brand" disabled={busy} onClick={() => void finish()}>{busy ? 'Saving…' : error ? 'Retry' : 'Got it, start watching'}</button>
          <button type="button" className="pill pill-glass" disabled={busy} onClick={onClose}>Remind me later</button>
        </div>
      </div>
    </dialog>
  );
}

export function AutoOnboarding() {
  const { data, error, reload } = useApi<{ needed: boolean; serverName: string | null }>('/me/onboarding');
  const [dismissed, setDismissed] = useState(false);
  const retriesRef = useRef(0);

  // Recover from a failed initial GET without requiring a full app reload: bounded backoff + retry on navigation/reconnect.
  useEffect(() => {
    if (data || dismissed || !error) return;
    const retry = () => { void reload(); };
    const delayMs = Math.min(30_000, 5_000 * Math.pow(2, retriesRef.current));
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (retriesRef.current < 3) {
      retriesRef.current += 1;
      timer = setTimeout(retry, delayMs);
    }
    window.addEventListener('hashchange', retry);
    window.addEventListener('online', retry);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('hashchange', retry);
      window.removeEventListener('online', retry);
    };
  }, [data, error, dismissed, reload]);

  if (!data?.needed || dismissed) return null;
  return <OnboardingGuide open serverName={data.serverName} onClose={() => setDismissed(true)} />;
}
