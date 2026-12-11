// Daily Mixes shelf + OpenSubsonic Mobile Streaming & Two-Way Scrobbling (ListenBrainz / Last.fm) panel.
import { useState } from 'react';
import { api, useApi } from './api.ts';
import { useMe } from './auth.tsx';
import { img } from './data.ts';
import { toast } from './library.ts';
import { playMusicQueue, type PlayableTrack } from './music-extras.tsx';
import { Shelf } from './ui.tsx';

type DailyMix = {
  id: string;
  title: string;
  subtitle: string;
  reason: string;
  accent: string;
  covers: string[];
  tracks: (PlayableTrack & { workId: string; year: number | null })[];
};

export function MusicDailyMixesShelf() {
  const me = useMe();
  const { data } = useApi<{ mixes: DailyMix[] }>('/music/daily-mixes', ['activity']);
  const [savingId, setSavingId] = useState<string | null>(null);
  if (!data?.mixes.length) return null;

  const saveMix = async (mix: DailyMix) => {
    setSavingId(mix.id);
    try {
      const res = await api<{ title: string; trackCount: number }>(`/music/daily-mixes/${encodeURIComponent(mix.id)}/save`, { method: 'POST' });
      toast(`Saved “${res.title}” (${res.trackCount} tracks) to Playlists.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingId(null);
    }
  };

  return (
    <Shelf title="Daily Mixes">
      {data.mixes.map((mix) => (
        <article
          key={mix.id}
          className="card"
          style={{
            minWidth: 230,
            maxWidth: 260,
            padding: '0.9rem',
            borderRadius: 14,
            background: `linear-gradient(155deg, ${mix.accent}33 0%, var(--surface-2, rgba(255,255,255,0.04)) 70%)`,
            border: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.55rem',
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, borderRadius: 10, overflow: 'hidden', aspectRatio: '2 / 1', background: 'rgba(0,0,0,0.25)' }}>
            {(mix.covers.length ? mix.covers.slice(0, 4) : [null, null]).map((c, idx) => (
              c
                ? <img key={idx} src={img(c)} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : <div key={idx} style={{ background: `${mix.accent}44` }} />
            ))}
          </div>
          <div>
            <strong style={{ display: 'block', fontSize: 15 }}>{mix.title}</strong>
            <small className="muted" style={{ display: 'block', marginTop: 2 }}>{mix.subtitle}</small>
            <small className="muted" style={{ display: 'block', opacity: 0.8 }}>{mix.tracks.length} tracks · {mix.reason}</small>
          </div>
          <div className="toolbar" style={{ marginTop: 'auto', gap: '0.4rem' }}>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              onClick={() => void playMusicQueue(mix.tracks, 0)}
            >
              Play mix
            </button>
            {me && (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                disabled={savingId === mix.id}
                onClick={() => void saveMix(mix)}
              >
                {savingId === mix.id ? 'Saving…' : 'Save playlist'}
              </button>
            )}
          </div>
        </article>
      ))}
    </Shelf>
  );
}

type SubsonicCredRes = { configured: boolean; username: string; endpoint: string; createdAt: string | null };
type ScrobbleServicesRes = {
  listenbrainz: { configured: boolean; username: string; scrobble: boolean; nowPlaying: boolean };
  lastfm: {
    configured: boolean;
    username: string;
    hasApiKey: boolean;
    hasApiSecret: boolean;
    hasSessionKey: boolean;
    scrobble: boolean;
    nowPlaying: boolean;
    lovedSyncedAt: string | null;
  };
};

export function MusicMobileAndScrobblePanel() {
  const me = useMe();
  const { data: subCred, reload: reloadSub } = useApi<SubsonicCredRes>(me ? '/me/subsonic-credentials' : null);
  const { data: scrobble, reload: reloadScrobble } = useApi<ScrobbleServicesRes>(me ? '/me/scrobble-services' : null);
  const [freshPass, setFreshPass] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [lfmUser, setLfmUser] = useState('');
  const [lfmKey, setLfmKey] = useState('');
  const [lfmSecret, setLfmSecret] = useState('');
  const [lfmSession, setLfmSession] = useState('');
  const [lfmScrobble, setLfmScrobble] = useState(true);
  const [lfmNowPlaying, setLfmNowPlaying] = useState(true);

  if (!me) return null;
  const serverOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  const generateSubsonic = async () => {
    setBusy('subsonic');
    try {
      const res = await api<{ password: string; username: string }>('/me/subsonic-credentials', { method: 'POST', json: {} });
      setFreshPass(res.password);
      toast('Generated OpenSubsonic app password. Copy it into Amperfy, Symfonium, or Substreamer.');
      reloadSub();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const revokeSubsonic = async () => {
    setBusy('subsonic-del');
    try {
      await api('/me/subsonic-credentials', { method: 'DELETE' });
      setFreshPass(null);
      toast('Revoked OpenSubsonic app password.');
      reloadSub();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveLastFm = async () => {
    setBusy('lastfm');
    try {
      await api('/me/scrobble-services', {
        method: 'PUT',
        json: {
          lastfm: {
            ...(lfmUser.trim() ? { username: lfmUser.trim() } : {}),
            ...(lfmKey.trim() ? { apiKey: lfmKey.trim() } : {}),
            ...(lfmSecret.trim() ? { apiSecret: lfmSecret.trim() } : {}),
            ...(lfmSession.trim() ? { sessionKey: lfmSession.trim() } : {}),
            scrobble: lfmScrobble,
            nowPlaying: lfmNowPlaying,
          },
        },
      });
      setLfmKey('');
      setLfmSecret('');
      setLfmSession('');
      toast('Saved Last.fm scrobbling settings.');
      reloadScrobble();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const syncLoved = async () => {
    setBusy('loved');
    try {
      const r = await api<{ importedFromLastFm: number; importedFromListenBrainz: number; pushedToListenBrainz: number }>('/me/scrobble-services/sync-loved', { method: 'POST' });
      toast(`Loved sync complete: ${r.importedFromLastFm} from Last.fm, ${r.importedFromListenBrainz} from ListenBrainz, ${r.pushedToListenBrainz} pushed.`);
      reloadScrobble();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: '1rem', marginTop: '1.25rem' }}>
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Mobile Music Apps (OpenSubsonic / CarPlay)</h2>
            <p className="muted">Stream your MUSE library, playlists, and synced lyrics natively in Amperfy, Symfonium, Substreamer, or Play:Sub.</p>
          </div>
          <div className="toolbar">
            <button type="button" className="pill pill-brand pill-sm" disabled={busy === 'subsonic'} onClick={() => void generateSubsonic()}>
              {busy === 'subsonic' ? 'Generating…' : subCred?.configured ? 'Rotate app password' : 'Generate app password'}
            </button>
            {subCred?.configured && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'subsonic-del'} onClick={() => void revokeSubsonic()}>
                Revoke
              </button>
            )}
          </div>
        </div>
        <div className="panel-body" style={{ display: 'grid', gap: '0.5rem' }}>
          <div><strong>Server URL:</strong> <code>{serverOrigin}</code> <span className="muted">(OpenSubsonic API at <code>/rest</code>)</span></div>
          <div><strong>Username:</strong> <code>{subCred?.username || me.username}</code></div>
          {freshPass && (
            <div className="callout callout-warn" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              <span><strong>App password (shown once):</strong> <code>{freshPass}</code></span>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void navigator.clipboard?.writeText(freshPass).then(() => toast('Copied app password.'))}>
                Copy password
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Two-Way Scrobbling (ListenBrainz &amp; Last.fm)</h2>
            <p className="muted">Real-time Now Playing, automatic scrobbles from web &amp; mobile Subsonic apps, and bidirectional loved-track sync.</p>
          </div>
          <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'loved'} onClick={() => void syncLoved()}>
            {busy === 'loved' ? 'Syncing…' : 'Sync loved tracks'}
          </button>
        </div>
        <div className="panel-body" style={{ display: 'grid', gap: '0.75rem' }}>
          <div className="muted" style={{ fontSize: 13 }}>
            ListenBrainz: {scrobble?.listenbrainz.configured ? `Connected (${scrobble.listenbrainz.username})` : 'Not connected'} ·
            Last.fm: {scrobble?.lastfm.configured ? `Connected (${scrobble.lastfm.username || 'configured'})` : 'Not configured'}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.5rem' }}>
            <input placeholder={scrobble?.lastfm.username || 'Last.fm username'} value={lfmUser} onChange={(e) => setLfmUser(e.target.value)} />
            <input placeholder={scrobble?.lastfm.hasApiKey ? 'API Key (saved)' : 'Last.fm API Key'} value={lfmKey} onChange={(e) => setLfmKey(e.target.value)} />
            <input type="password" placeholder={scrobble?.lastfm.hasApiSecret ? 'API Secret (saved)' : 'Last.fm API Secret'} value={lfmSecret} onChange={(e) => setLfmSecret(e.target.value)} />
            <input type="password" placeholder={scrobble?.lastfm.hasSessionKey ? 'Session Key (saved)' : 'Last.fm Session Key'} value={lfmSession} onChange={(e) => setLfmSession(e.target.value)} />
          </div>
          <div className="toolbar" style={{ gap: '1rem', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
              <input type="checkbox" checked={lfmScrobble} onChange={(e) => setLfmScrobble(e.target.checked)} /> Submit scrobbles
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
              <input type="checkbox" checked={lfmNowPlaying} onChange={(e) => setLfmNowPlaying(e.target.checked)} /> Send Now Playing
            </label>
            <button type="button" className="pill pill-brand pill-sm" disabled={busy === 'lastfm'} onClick={() => void saveLastFm()}>
              {busy === 'lastfm' ? 'Saving…' : 'Save Last.fm'}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
