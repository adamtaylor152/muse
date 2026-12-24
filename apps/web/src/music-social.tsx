// Collaborative / shared music playlists & live household "Listening now" presence UI.
import { useEffect, useState, type FormEvent } from 'react';
import { api, useApi } from './api.ts';
import { img, useImageFailed } from './data.ts';
import { toast } from './library.ts';
import { playMusicQueue, toggleMusicPreview, type PlayableTrack } from './music-extras.tsx';
import { Icon, Shelf } from './ui.tsx';

export type SharedPlaylistSummary = {
  id: string;
  ownerId: string | null;
  ownerName: string;
  title: string;
  description: string | null;
  collaborative: boolean;
  isShared: boolean;
  shareToken: string | null;
  coverUrl: string | null;
  pinned?: boolean;
  folderName?: string | null;
  externalSource?: string | null;
  externalId?: string | null;
  spotifyUrl?: string | null;
  artwork: string[];
  trackCount: number;
  collaboratorCount: number;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
  canManage: boolean;
};

type PlaylistTrackRow = {
  id: string;
  position: number;
  workId: string | null;
  fileId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: string;
};

type PlaylistDetail = SharedPlaylistSummary & {
  collaborators: { userId: string; username: string; avatar: string | null; role: 'editor' | 'viewer'; addedAt: string }[];
  tracks: PlaylistTrackRow[];
};

type LiveListener = {
  userId: string;
  username: string;
  avatar: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  fileId: string | null;
  mbid: string | null;
  progressSec: number;
  durationSec: number | null;
  isPlaying: boolean;
  updatedAt: string;
};

const toPlayable = (t: PlaylistTrackRow): PlayableTrack => ({
  key: t.fileId ? `file:${t.fileId}` : t.mbid ? `track:${t.mbid}` : `pl:${t.id}`,
  title: t.title,
  artist: t.artistName,
  album: t.albumTitle,
  coverUrl: t.coverUrl,
  fileId: t.fileId,
  workId: t.workId,
  mbid: t.mbid,
  albumMbid: t.albumMbid,
  durationMs: t.durationMs,
});

function shareUrlFor(token: string) {
  if (typeof window === 'undefined') return `#/music?playlist=${token}`;
  const base = window.location.href.split('#')[0];
  return `${base}#/music?playlist=${encodeURIComponent(token)}`;
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast(text);
  }
}

function ListeningArt({ coverUrl }: { coverUrl: string | null }) {
  const src = coverUrl ? img(coverUrl, { w: 120 }) : null;
  const [failed, onError] = useImageFailed(src);
  if (src && !failed) {
    return <img className="listening-art" src={src} alt="" onError={onError} />;
  }
  return <div className="listening-art listening-art-ph" aria-hidden="true">♪</div>;
}

/** Live household "Listening now" strip with 1-click Listen Along. */
export function ListeningNowStrip() {
  const { data, reload } = useApi<{ listeners: LiveListener[] }>('/music/listening', ['activity']);
  useEffect(() => {
    const t = setInterval(reload, 20_000);
    return () => clearInterval(t);
  }, [reload]);

  const listeners = data?.listeners ?? [];
  if (!listeners.length) return null;

  return (
    <section className="listening-strip" aria-label="Household listening now">
      <div className="listening-strip-head">
        <span className="listening-dot" aria-hidden="true" />
        <strong>Listening now</strong>
        <small className="muted">· {listeners.length} {listeners.length === 1 ? 'person' : 'people'} in your household</small>
      </div>
      <div className="listening-cards">
        {listeners.map((l) => (
          <div key={l.userId} className="listening-card">
            <ListeningArt coverUrl={l.coverUrl} />
            <div className="listening-meta">
              <div className="listening-user">
                <strong>{l.username}</strong>
                <span className="muted">{l.isPlaying ? 'playing' : 'paused'}</span>
              </div>
              <div className="listening-track" title={`${l.title} — ${l.artistName}`}>
                {l.title} <span className="muted">— {l.artistName}</span>
              </div>
            </div>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              onClick={() => void toggleMusicPreview({
                key: l.fileId ? `file:${l.fileId}` : l.mbid ? `track:${l.mbid}` : `listen:${l.userId}:${l.title}`,
                title: l.title,
                artist: l.artistName,
                album: l.albumTitle,
                coverUrl: l.coverUrl,
                fileId: l.fileId,
                durationMs: l.durationSec ? Math.round(l.durationSec * 1000) : null,
              })}
            >
              <Icon.play /> Listen along
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

const PLAYLISTS_CACHE_KEY = 'muse.music.playlists.cache';

/** Shared & collaborative music playlists shelf + inline creator and detail modal. */
export function MusicPlaylistsShelf() {
  const { data: liveData, error: liveErr, reload } = useApi<{ playlists: SharedPlaylistSummary[] }>('/music/playlists', ['activity']);
  const [cached, setCached] = useState<SharedPlaylistSummary[]>(() => {
    if (typeof window === 'undefined') return [];
    try { return JSON.parse(window.localStorage.getItem(PLAYLISTS_CACHE_KEY) || '[]'); } catch { return []; }
  });
  useEffect(() => {
    if (!liveData || typeof window === 'undefined') return;
    setCached(liveData.playlists);
    try { window.localStorage.setItem(PLAYLISTS_CACHE_KEY, JSON.stringify(liveData.playlists)); } catch { /* quota */ }
  }, [liveData]);
  const offlineMode = Boolean(!liveData && liveErr && cached.length > 0);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newCollab, setNewCollab] = useState(true);
  const [newShared, setNewShared] = useState(true);
  const [busy, setBusy] = useState(false);
  const [lbBusy, setLbBusy] = useState(false);
  const { data: lbCfg, setData: setLbCfg } = useApi<{ enabled: boolean; lastSummary: string | null }>('/settings/music-lb-auto');
  const [openId, setOpenId] = useState<string | null>(null);
  const [sharedToken, setSharedToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const hash = window.location.hash;
    const q = hash.includes('?') ? new URLSearchParams(hash.slice(hash.indexOf('?') + 1)) : null;
    return q?.get('playlist') || null;
  });

  const playlists = liveData?.playlists ?? (offlineMode ? cached : []);

  const createPlaylist = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setBusy(true);
    try {
      const created = await api<PlaylistDetail>('/music/playlists', {
        json: {
          title: newTitle.trim(),
          description: newDesc.trim() || null,
          collaborative: newCollab,
          isShared: newShared,
        },
      });
      setNewTitle('');
      setNewDesc('');
      setCreating(false);
      setOpenId(created.id);
      toast(`Created playlist “${created.title}”.`);
      reload();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const playPlaylist = async (id: string) => {
    try {
      const detail = await api<PlaylistDetail>(`/music/playlists/${id}`);
      if (!detail.tracks.length) {
        toast('This playlist has no tracks yet.');
        return;
      }
      await playMusicQueue(detail.tracks.map(toPlayable), 0);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const syncListenBrainzWeekly = async () => {
    setLbBusy(true);
    try {
      const r = await api<{ playlistsSynced: number; tracksImported: number; summary: string }>('/music/listenbrainz/sync-playlists', { method: 'POST' });
      toast(r.summary);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setLbBusy(false);
    }
  };

  const toggleLbAuto = async () => {
    if (!lbCfg) return;
    setLbBusy(true);
    try {
      const next = await api<{ enabled: boolean; lastSummary: string | null }>('/settings/music-lb-auto', {
        method: 'PUT',
        json: { enabled: !lbCfg.enabled },
      });
      setLbCfg(next);
      toast(next.enabled ? 'ListenBrainz Weekly auto-import enabled.' : 'ListenBrainz Weekly auto-import paused.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setLbBusy(false);
    }
  };

  return (
    <section className="music-playlists-section" aria-label="Shared and collaborative playlists">
      <div className="band-head" style={{ paddingInline: 'var(--gutter, 24px)', marginBottom: '0.5rem' }}>
        <div className="toolbar" style={{ gap: 8 }}>
          <h2 style={{ margin: 0 }}>Shared &amp; collaborative playlists</h2>
          {offlineMode && <span className="tag">Offline snapshot</span>}
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          {lbCfg && !offlineMode && (
            <>
              <button type="button" className={`pill ${lbCfg.enabled ? 'pill-white' : 'pill-glass'} pill-sm`} disabled={lbBusy} onClick={() => void toggleLbAuto()}>
                {lbCfg.enabled ? 'LB Weekly: Auto' : 'LB Weekly: Off'}
              </button>
              <button type="button" className="pill pill-glass pill-sm" disabled={lbBusy} onClick={() => void syncListenBrainzWeekly()}>
                {lbBusy ? 'Syncing…' : 'Sync LB Weekly'}
              </button>
            </>
          )}
          <button type="button" className="pill pill-glass pill-sm" disabled={offlineMode} onClick={() => setCreating((v) => !v)}>
            {creating ? 'Cancel' : '+ New playlist'}
          </button>
        </div>
      </div>

      {creating && (
        <form className="playlist-create-bar" onSubmit={(e) => void createPlaylist(e)}>
          <input
            placeholder="Playlist name (e.g. Friday Roadtrip)"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            required
          />
          <input
            placeholder="Description (optional)"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
          />
          <label className="playlist-check">
            <input type="checkbox" checked={newCollab} onChange={(e) => setNewCollab(e.target.checked)} />
            Collaborative (household can add &amp; reorder)
          </label>
          <label className="playlist-check">
            <input type="checkbox" checked={newShared} onChange={(e) => setNewShared(e.target.checked)} />
            Visible to household
          </label>
          <button type="submit" className="pill pill-white pill-sm" disabled={busy || !newTitle.trim()}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </form>
      )}

      {playlists.length > 0 ? (
        <Shelf title="">
          {playlists.map((p) => (
            <div key={p.id} className="mix-card playlist-card">
              <button type="button" className="playlist-card-hit" onClick={() => setOpenId(p.id)}>
                <div className="mix-art">
                  {p.artwork.length > 0 ? (
                    p.artwork.slice(0, 4).map((u, idx) => (
                      <img key={`${u}-${idx}`} src={img(u, { w: 250 })} alt="" loading="lazy" />
                    ))
                  ) : (
                    <div className="mix-art-empty">♪</div>
                  )}
                </div>
                <div className="mix-body">
                  <div className="mix-title-row">
                    <strong>{p.title}</strong>
                    {p.collaborative && <span className="tag tag-res" style={{ fontSize: 10 }}>Collaborative</span>}
                  </div>
                  <small className="muted">
                    {p.trackCount} {p.trackCount === 1 ? 'track' : 'tracks'} · by {p.ownerName}
                    {p.collaboratorCount > 0 ? ` +${p.collaboratorCount}` : ''}
                  </small>
                </div>
              </button>
              <div className="mix-actions">
                <button type="button" className="pill pill-white pill-sm" onClick={() => void playPlaylist(p.id)} disabled={p.trackCount === 0}>
                  <Icon.play /> Play
                </button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpenId(p.id)}>
                  Open
                </button>
                {p.shareToken && (
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    onClick={() => void copyText(shareUrlFor(p.shareToken!), 'Copied playlist share link.')}
                  >
                    Share
                  </button>
                )}
              </div>
            </div>
          ))}
        </Shelf>
      ) : !creating && (
        <p className="muted" style={{ paddingInline: 'var(--gutter, 24px)', margin: '0.25rem 0 0.75rem', fontSize: 13 }}>
          Create a collaborative playlist for your household, or save your current Play Queue as a playlist.
        </p>
      )}

      {openId && (
        <PlaylistDetailModal
          playlistId={openId}
          onClose={() => { setOpenId(null); reload(); }}
          onDeleted={() => { setOpenId(null); reload(); }}
        />
      )}

      {sharedToken && !openId && (
        <PlaylistDetailModal
          sharedToken={sharedToken}
          onClose={() => setSharedToken(null)}
          onDeleted={() => setSharedToken(null)}
        />
      )}
    </section>
  );
}

function PlaylistDetailModal({
  playlistId,
  sharedToken,
  onClose,
  onDeleted,
}: {
  playlistId?: string;
  sharedToken?: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const endpoint = playlistId
    ? `/music/playlists/${playlistId}`
    : `/music/playlists/shared/${encodeURIComponent(sharedToken ?? '')}`;
  const { data: pl, error, reload } = useApi<PlaylistDetail>(endpoint, ['activity']);
  const { data: household } = useApi<{ users: { id: string; username: string; avatar: string | null }[] }>('/music/household');
  const [busy, setBusy] = useState(false);
  const [inviteUserId, setInviteUserId] = useState('');

  const toggleFlag = async (patch: { collaborative?: boolean; isShared?: boolean }) => {
    if (!pl) return;
    setBusy(true);
    try {
      await api(`/music/playlists/${pl.id}`, { method: 'PATCH', json: patch });
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeTrack = async (trackId: string) => {
    if (!pl) return;
    try {
      await api(`/music/playlists/${pl.id}/tracks/${trackId}`, { method: 'DELETE' });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const moveTrack = async (from: number, to: number) => {
    if (!pl || to < 0 || to >= pl.tracks.length) return;
    const ids = pl.tracks.map((t) => t.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved!);
    try {
      await api(`/music/playlists/${pl.id}/reorder`, { method: 'PUT', json: { trackIds: ids } });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const inviteCollaborator = async () => {
    if (!pl || !inviteUserId) return;
    setBusy(true);
    try {
      await api(`/music/playlists/${pl.id}/collaborators`, { json: { userId: inviteUserId, role: 'editor' } });
      setInviteUserId('');
      toast('Added collaborator.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeCollaborator = async (userId: string) => {
    if (!pl) return;
    try {
      await api(`/music/playlists/${pl.id}/collaborators/${userId}`, { method: 'DELETE' });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const forkShared = async () => {
    if (!pl?.shareToken) return;
    setBusy(true);
    try {
      const copy = await api<PlaylistDetail>(`/music/playlists/shared/${encodeURIComponent(pl.shareToken)}/copy`, { json: {} });
      toast(`Saved a copy as “${copy.title}”.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deletePlaylist = async () => {
    if (!pl || !confirm(`Delete playlist “${pl.title}”?`)) return;
    setBusy(true);
    try {
      await api(`/music/playlists/${pl.id}`, { method: 'DELETE' });
      toast(`Deleted “${pl.title}”.`);
      onDeleted();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const availableInvitees = (household?.users ?? []).filter(
    (u) => pl && u.id !== pl.ownerId && !pl.collaborators.some((c) => c.userId === u.id),
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={pl?.title ?? 'Playlist'} onClick={onClose}>
      <div className="modal-card playlist-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2 style={{ margin: 0 }}>{pl?.title ?? 'Playlist'}</h2>
            {pl && (
              <small className="muted">
                by {pl.ownerName} · {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
                {pl.collaborative ? ' · Collaborative' : ''}
              </small>
            )}
          </div>
          <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
        </div>

        {error ? (
          <p className="s-problem">{error}</p>
        ) : !pl ? (
          <p className="muted">Loading playlist…</p>
        ) : (
          <>
            {pl.description && <p className="muted" style={{ marginTop: 0 }}>{pl.description}</p>}
            <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8, marginBottom: '0.85rem' }}>
              <button
                type="button"
                className="pill pill-white pill-sm"
                disabled={pl.tracks.length === 0}
                onClick={() => void playMusicQueue(pl.tracks.map(toPlayable), 0)}
              >
                <Icon.play /> Play all
              </button>
              {pl.shareToken && (
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  onClick={() => void copyText(shareUrlFor(pl.shareToken!), 'Copied share link.')}
                >
                  Copy share link
                </button>
              )}
              {pl.shareToken && !pl.canManage && (
                <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void forkShared()}>
                  Copy to my playlists
                </button>
              )}
              {pl.canManage && (
                <>
                  <button
                    type="button"
                    className={`pill ${pl.collaborative ? 'pill-white' : 'pill-glass'} pill-sm`}
                    disabled={busy}
                    onClick={() => void toggleFlag({ collaborative: !pl.collaborative })}
                  >
                    {pl.collaborative ? 'Collaborative: On' : 'Collaborative: Off'}
                  </button>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={busy}
                    onClick={() => void toggleFlag({ isShared: !pl.isShared })}
                  >
                    {pl.isShared ? 'Shared with household' : 'Private'}
                  </button>
                  <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void deletePlaylist()}>
                    Delete
                  </button>
                </>
              )}
            </div>

            {pl.canManage && (availableInvitees.length > 0 || pl.collaborators.length > 0) && (
              <div className="playlist-collabs">
                <small className="muted">Collaborators:</small>
                <div className="toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {pl.collaborators.map((c) => (
                    <span key={c.userId} className="tag">
                      {c.username} ({c.role}){' '}
                      <button type="button" className="link-btn" onClick={() => void removeCollaborator(c.userId)} aria-label={`Remove ${c.username}`}>×</button>
                    </span>
                  ))}
                  {availableInvitees.length > 0 && (
                    <>
                      <select value={inviteUserId} onChange={(e) => setInviteUserId(e.target.value)} aria-label="Invite collaborator">
                        <option value="">Invite household member…</option>
                        {availableInvitees.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
                      </select>
                      <button type="button" className="pill pill-glass pill-sm" disabled={!inviteUserId || busy} onClick={() => void inviteCollaborator()}>
                        Add
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            {pl.tracks.length === 0 ? (
              <p className="muted">No tracks yet — use “+ Playlist” on any song or save your Play Queue.</p>
            ) : (
              <ol className="queue-list" style={{ maxHeight: 360 }}>
                {pl.tracks.map((t, i) => (
                  <li key={t.id} className="queue-item">
                    <button
                      type="button"
                      className="queue-item-main"
                      onClick={() => void playMusicQueue(pl.tracks.map(toPlayable), i)}
                    >
                      <span className="queue-idx">{i + 1}</span>
                      <span className="queue-text">
                        <strong>{t.title}</strong>
                        <small className="muted">
                          {t.artistName}
                          {t.albumTitle ? ` · ${t.albumTitle}` : ''}
                          {t.addedByName ? ` · added by ${t.addedByName}` : ''}
                        </small>
                      </span>
                    </button>
                    {pl.canEdit && (
                      <span className="queue-item-actions">
                        <button type="button" className="queue-icon-btn" disabled={i === 0} onClick={() => void moveTrack(i, i - 1)} aria-label="Move up">↑</button>
                        <button type="button" className="queue-icon-btn" disabled={i === pl.tracks.length - 1} onClick={() => void moveTrack(i, i + 1)} aria-label="Move down">↓</button>
                        <button type="button" className="queue-icon-btn" onClick={() => void removeTrack(t.id)} aria-label="Remove track">×</button>
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Compact "+ Playlist" popover button for Album tracks, Top Songs, and Song pages. */
export function AddToPlaylistButton({
  track,
  compact = true,
}: {
  track: {
    workId?: string | null;
    fileId?: string | null;
    mbid?: string | null;
    albumMbid?: string | null;
    title: string;
    artistName: string;
    albumTitle?: string | null;
    coverUrl?: string | null;
    durationMs?: number | null;
  };
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [playlists, setPlaylists] = useState<SharedPlaylistSummary[] | null>(null);
  const [busy, setBusy] = useState(false);

  const toggleOpen = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    try {
      const res = await api<{ playlists: SharedPlaylistSummary[] }>('/music/playlists');
      setPlaylists(res.playlists.filter((p) => p.canEdit));
    } catch {
      setPlaylists([]);
    }
  };

  const addTo = async (pl: SharedPlaylistSummary) => {
    setBusy(true);
    try {
      await api(`/music/playlists/${pl.id}/tracks`, { json: track });
      toast(`Added “${track.title}” to ${pl.title}.`);
      setOpen(false);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const createWithTrack = async () => {
    const title = window.prompt('New playlist name:', `${track.artistName} Mix`);
    if (!title?.trim()) return;
    setBusy(true);
    try {
      await api('/music/playlists', {
        json: { title: title.trim(), collaborative: true, isShared: true, tracks: [track] },
      });
      toast(`Created “${title.trim()}” with “${track.title}”.`);
      setOpen(false);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="playlist-add-wrap">
      <button
        type="button"
        className={compact ? 'queue-icon-btn' : 'pill pill-glass pill-lg'}
        title="Add to playlist"
        aria-label={`Add ${track.title} to playlist`}
        onClick={() => void toggleOpen()}
      >
        {compact ? '♫+' : '+ Add to playlist'}
      </button>
      {open && (
        <div className="playlist-popover" role="menu">
          {playlists === null ? (
            <span className="muted" style={{ padding: '4px 8px', fontSize: 12 }}>Loading…</span>
          ) : (
            <>
              {playlists.map((p) => (
                <button key={p.id} type="button" className="playlist-pop-item" disabled={busy} onClick={() => void addTo(p)}>
                  <span>{p.title}</span>
                  {p.collaborative && <small className="muted">Collab</small>}
                </button>
              ))}
              <button type="button" className="playlist-pop-item playlist-pop-new" disabled={busy} onClick={() => void createWithTrack()}>
                + New playlist with song
              </button>
            </>
          )}
        </div>
      )}
    </span>
  );
}
