import { createHash, randomBytes } from 'node:crypto';
import type { Fetch } from './http.ts';

// OpenSubsonic / Subsonic / Navidrome REST API client (API v1.16.1, token + salt auth per Subsonic spec).

export type SubsonicOptions = {
  url: string;
  username: string;
  password: string;
  fetch?: Fetch;
};

export type SubsonicFolder = { id: string; name: string };
export type SubsonicSong = {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  albumId?: string;
  artistId?: string;
  year?: number;
  track?: number;
  discNumber?: number;
  duration?: number;
  path?: string;
  musicBrainzId?: string;
  suffix?: string;
  bitRate?: number;
};
export type SubsonicPlaylist = { id: string; name: string; songCount: number; duration: number };
export type SubsonicNowPlaying = {
  id: string;
  username: string;
  playerName?: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  minutesAgo?: number;
};

type SubsonicEnvelope<T> = {
  'subsonic-response': {
    status: 'ok' | 'failed';
    version?: string;
    type?: string;
    serverVersion?: string;
    error?: { code: number; message: string };
  } & T;
};

export class SubsonicServer {
  readonly #base: string;
  readonly #username: string;
  readonly #password: string;
  readonly #fetch: Fetch;

  constructor(opts: SubsonicOptions) {
    this.#base = opts.url.replace(/\/+$/, '');
    this.#username = opts.username;
    this.#password = opts.password;
    this.#fetch = opts.fetch ?? fetch;
  }

  async #call<T>(endpoint: string, params: Record<string, string | string[] | undefined> = {}): Promise<SubsonicEnvelope<T>['subsonic-response']> {
    const salt = randomBytes(6).toString('hex');
    const token = createHash('md5').update(this.#password + salt).digest('hex');
    const qs = new URLSearchParams({ u: this.#username, t: token, s: salt, v: '1.16.1', c: 'MUSE', f: 'json' });
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) qs.append(k, item);
      else qs.set(k, v);
    }
    const res = await this.#fetch(`${this.#base}/rest/${endpoint}?${qs}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Subsonic ${endpoint} failed (${res.status})`);
    const body = (await res.json()) as SubsonicEnvelope<T>;
    const r = body['subsonic-response'];
    if (!r || r.status !== 'ok') throw new Error(r?.error?.message ?? `Subsonic ${endpoint} failed`);
    return r;
  }

  async ping(): Promise<{ version: string; serverName: string }> {
    const r = await this.#call<Record<string, never>>('ping.view');
    return {
      version: r.serverVersion ?? r.version ?? '1.16.1',
      serverName: r.type ?? 'Subsonic / Navidrome',
    };
  }

  async musicFolders(): Promise<SubsonicFolder[]> {
    const r = await this.#call<{ musicFolders?: { musicFolder?: { id: number | string; name: string }[] } }>('getMusicFolders.view');
    return (r.musicFolders?.musicFolder ?? []).map((f) => ({ id: String(f.id), name: f.name }));
  }

  async startScan(): Promise<void> {
    await this.#call('startScan.view');
  }

  async nowPlaying(): Promise<SubsonicNowPlaying[]> {
    const r = await this.#call<{ nowPlaying?: { entry?: SubsonicNowPlaying[] } }>('getNowPlaying.view');
    return r.nowPlaying?.entry ?? [];
  }

  /** Lists all artists (ID3 view) with their albums and tracks. */
  async librarySongs(limitAlbums = 200): Promise<SubsonicSong[]> {
    const r = await this.#call<{ albumList2?: { album?: { id: string }[] } }>('getAlbumList2.view', {
      type: 'alphabeticalByName',
      size: String(Math.min(500, limitAlbums)),
    });
    const out: SubsonicSong[] = [];
    for (const alb of r.albumList2?.album ?? []) {
      const d = await this.#call<{ album?: { song?: SubsonicSong[] } }>('getAlbum.view', { id: alb.id }).catch(() => null);
      if (d?.album?.song) out.push(...d.album.song);
    }
    return out;
  }

  async playlists(): Promise<SubsonicPlaylist[]> {
    const r = await this.#call<{ playlists?: { playlist?: SubsonicPlaylist[] } }>('getPlaylists.view');
    return r.playlists?.playlist ?? [];
  }

  /** Creates or replaces a playlist with the given song IDs. */
  async savePlaylist(opts: { playlistId?: string | null; name: string; songIds: string[] }): Promise<string> {
    if (opts.playlistId) {
      const r = await this.#call<{ playlist?: { id: string } }>('createPlaylist.view', {
        playlistId: opts.playlistId,
        songId: opts.songIds,
      });
      return r.playlist?.id ?? opts.playlistId;
    }
    const r = await this.#call<{ playlist?: { id: string } }>('createPlaylist.view', {
      name: opts.name,
      songId: opts.songIds,
    });
    return r.playlist?.id ?? '';
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.#call('deletePlaylist.view', { id: playlistId });
  }
}
