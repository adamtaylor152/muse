// Milestone 4C — Live Internet Radio Studio View (Radio Browser directory search, genre tags,
// saved favorite stations, custom Icecast/SHOUTcast/HLS streams, and one-click browser + multi-room playback).
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api.ts';
import { img, useImageFailed } from './data.ts';
import { toast } from './library.ts';
import { playMusicQueue, stageTrackForCast, useMusicPreview, type PlayableTrack } from './music-extras.tsx';

export type RadioStationDto = {
  id?: string;
  stationUuid?: string | null;
  name: string;
  streamUrl: string;
  proxyUrl?: string;
  homepage?: string | null;
  favicon?: string | null;
  country?: string | null;
  language?: string | null;
  tags: string[];
  codec?: string | null;
  bitrate?: number | null;
  votes?: number;
  clickcount?: number;
};

const RADIO_GENRE_TAGS = [
  'lofi',
  'jazz',
  'ambient',
  'classical',
  'electronic',
  'indie',
  'rock',
  'hiphop',
  'chillout',
  'news',
];

function stationToTrack(st: RadioStationDto): PlayableTrack {
  // Use same-origin SSRF-safe proxy/relay for HTTP stations on HTTPS pages to prevent mixed-content
  // blocks, while always preserving the absolute upstream `streamUrl` for hardware speaker casting.
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const browserStreamUrl = isHttpsPage && st.streamUrl.startsWith('http://')
    ? (st.proxyUrl
      ? `api${st.proxyUrl.replace(/^\/api/, '')}`
      : `api/music/radio/relay?url=${encodeURIComponent(st.streamUrl)}`)
    : st.streamUrl;
  return {
    key: `radio:${st.id || st.stationUuid || st.streamUrl}`,
    title: st.name,
    artist: [st.country, st.codec && st.bitrate ? `${st.codec} ${st.bitrate}k` : st.codec].filter(Boolean).join(' · ') || 'Live Radio',
    album: 'Live Internet Radio',
    coverUrl: st.favicon ?? null,
    fileId: null,
    streamUrl: st.streamUrl,
    browserStreamUrl,
    audioFormat: st.codec ? `LIVE ${st.codec}` : 'LIVE',
    bitrateKbps: st.bitrate ?? null,
    isLiveRadio: true,
  };
}

function RadioStationArt({ favicon }: { favicon?: string | null }) {
  const src = favicon ? img(favicon) : null;
  const [failed, onError] = useImageFailed(src);
  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        width={38}
        height={38}
        loading="lazy"
        decoding="async"
        style={{ borderRadius: 8, objectFit: 'cover', flexShrink: 0, background: 'var(--surface-2)' }}
        onError={onError}
      />
    );
  }
  return (
    <div
      aria-hidden="true"
      style={{
        width: 38,
        height: 38,
        borderRadius: 8,
        display: 'grid',
        placeItems: 'center',
        background: 'var(--surface-2)',
        flexShrink: 0,
        fontSize: 18,
      }}
    >
      📻
    </div>
  );
}

export function LiveRadioView() {
  const cur = useMusicPreview();
  const [saved, setSaved] = useState<RadioStationDto[]>([]);
  const [directory, setDirectory] = useState<RadioStationDto[]>([]);
  const [loadingDir, setLoadingDir] = useState(true);
  const [dirError, setDirError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [showCustom, setShowCustom] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customTags, setCustomTags] = useState('');
  const [savingUrl, setSavingUrl] = useState<string | null>(null);
  const searchSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);

  const loadSaved = useCallback(async () => {
    try {
      const res = await api<{ stations: RadioStationDto[] }>('/music/radio/stations');
      setSaved(res.stations);
    } catch { /* ignore */ }
  }, []);

  const searchDirectory = useCallback(async (q: string, tag: string | null) => {
    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;
    const seq = ++searchSeqRef.current;
    setLoadingDir(true);
    setDirError(null);
    try {
      const path = q.trim() || tag
        ? `/music/radio/search?${new URLSearchParams({
            ...(q.trim() ? { q: q.trim() } : {}),
            ...(tag ? { tag } : {}),
            limit: '24',
          }).toString()}`
        : '/music/radio/top?limit=24';
      const res = await api<{ stations: RadioStationDto[] }>(path, { signal: ctrl.signal });
      if (seq !== searchSeqRef.current || ctrl.signal.aborted) return;
      setDirectory(res.stations);
    } catch (e) {
      if (seq !== searchSeqRef.current || ctrl.signal.aborted) return;
      setDirError((e as Error).message || 'Could not reach Radio Browser directory');
      setDirectory([]);
    } finally {
      if (seq === searchSeqRef.current) {
        setLoadingDir(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSaved();
    void searchDirectory('', null);
    return () => {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
    };
  }, [loadSaved, searchDirectory]);

  const savedByUrl = new Map(saved.map((s) => [s.streamUrl, s]));

  const toggleSaveStation = async (st: RadioStationDto) => {
    const existing = savedByUrl.get(st.streamUrl);
    setSavingUrl(st.streamUrl);
    try {
      if (existing?.id) {
        await api(`/music/radio/stations/${encodeURIComponent(existing.id)}`, { method: 'DELETE' });
        toast(`Removed “${st.name}” from Saved Radio.`);
      } else {
        await api('/music/radio/stations', {
          json: {
            stationUuid: st.stationUuid ?? null,
            name: st.name,
            streamUrl: st.streamUrl,
            homepage: st.homepage ?? null,
            favicon: st.favicon ?? null,
            country: st.country ?? null,
            language: st.language ?? null,
            tags: st.tags ?? [],
            codec: st.codec ?? null,
            bitrate: st.bitrate ?? null,
          },
        });
        toast(`Saved “${st.name}” to your radio stations.`);
      }
      await loadSaved();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingUrl(null);
    }
  };

  const addCustomStation = async (e: FormEvent) => {
    e.preventDefault();
    if (!customName.trim() || !customUrl.trim()) return;
    setSavingUrl('custom');
    try {
      const tags = customTags.split(',').map((t) => t.trim()).filter(Boolean);
      const created = await api<RadioStationDto>('/music/radio/stations', {
        json: {
          name: customName.trim(),
          streamUrl: customUrl.trim(),
          tags,
        },
      });
      setCustomName('');
      setCustomUrl('');
      setCustomTags('');
      setShowCustom(false);
      await loadSaved();
      toast(`Added custom radio station “${created.name}”.`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSavingUrl(null);
    }
  };

  const playStation = (st: RadioStationDto, castAfter = false) => {
    const track = stationToTrack(st);
    if (castAfter) {
      stageTrackForCast(track);
      return;
    }
    void playMusicQueue([track], 0);
  };

  const renderStationCard = (st: RadioStationDto, key: string) => {
    const isSaved = savedByUrl.has(st.streamUrl);
    const isCurrent = cur?.key === `radio:${st.id || st.stationUuid || st.streamUrl}`;
    return (
      <div key={key} className={`connect-device-card${isCurrent ? ' is-playing' : ''}`}>
        <div className="connect-device-top">
          <div className="toolbar" style={{ gap: 10, minWidth: 0 }}>
            <RadioStationArt favicon={st.favicon} />
            <div className="connect-device-meta">
              <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
                <strong>{st.name}</strong>
                {st.codec && (
                  <span className="tag" style={{ fontSize: 10 }}>
                    {st.codec}{st.bitrate ? ` ${st.bitrate}k` : ''}
                  </span>
                )}
              </div>
              <small className="muted">
                {[st.country, st.tags.slice(0, 3).join(', ')].filter(Boolean).join(' · ') || st.streamUrl}
              </small>
            </div>
          </div>
          <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              onClick={() => playStation(st, false)}
            >
              {isCurrent && cur?.playing ? '▶ Live' : '▶ Play'}
            </button>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              title="Play and cast to multi-room speakers"
              onClick={() => playStation(st, true)}
            >
              Cast
            </button>
            <button
              type="button"
              className={`pill ${isSaved ? 'pill-white' : 'pill-glass'} pill-sm`}
              disabled={savingUrl === st.streamUrl}
              onClick={() => void toggleSaveStation(st)}
            >
              {isSaved ? '★ Saved' : '☆ Save'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: 'grid', gap: '1.25rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 style={{ margin: 0 }}>Live Internet Radio</h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Stream 40,000+ worldwide Radio Browser stations or custom Icecast/SHOUTcast URLs in your browser or cast to any multi-room speaker.
          </p>
        </div>
        <button type="button" className="pill pill-glass pill-sm" onClick={() => setShowCustom((v) => !v)}>
          {showCustom ? 'Cancel' : '+ Custom Stream URL'}
        </button>
      </div>

      {showCustom && (
        <form className="panel" style={{ display: 'grid', gap: 10 }} onSubmit={(e) => void addCustomStation(e)}>
          <strong>Add Custom Radio Stream</strong>
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              required
              placeholder="Station name (e.g. SomaFM Groove Salad)"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              style={{ flex: '1 1 200px' }}
            />
            <input
              type="url"
              required
              placeholder="https://ice1.somafm.com/groovesalad-256-mp3"
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              style={{ flex: '2 1 280px' }}
            />
            <input
              type="text"
              placeholder="Tags (optional, comma-separated)"
              value={customTags}
              onChange={(e) => setCustomTags(e.target.value)}
              style={{ flex: '1 1 160px' }}
            />
            <button type="submit" className="pill pill-white pill-sm" disabled={savingUrl === 'custom'}>
              Save Station
            </button>
          </div>
        </form>
      )}

      {saved.length > 0 && (
        <section style={{ display: 'grid', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Saved Stations ({saved.length})</h3>
          <div className="connect-device-list">
            {saved.map((st) => renderStationCard(st, `saved-${st.id || st.streamUrl}`))}
          </div>
        </section>
      )}

      <section style={{ display: 'grid', gap: 10 }}>
        <form
          className="toolbar"
          style={{ gap: 8, flexWrap: 'wrap' }}
          onSubmit={(e) => {
            e.preventDefault();
            void searchDirectory(query, activeTag);
          }}
        >
          <input
            type="search"
            placeholder="Search global radio stations (e.g. KEXP, NTS, SomaFM, Jazz)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ flex: '1 1 260px' }}
          />
          <button type="submit" className="pill pill-white pill-sm" disabled={loadingDir}>
            {loadingDir ? 'Searching…' : 'Search Radio'}
          </button>
        </form>

        <div className="chips chips-scroll" role="group" aria-label="Radio genres">
          <button
            type="button"
            aria-pressed={activeTag === null}
            onClick={() => {
              setActiveTag(null);
              void searchDirectory(query, null);
            }}
          >
            Top Stations
          </button>
          {RADIO_GENRE_TAGS.map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={activeTag === tag}
              onClick={() => {
                const next = activeTag === tag ? null : tag;
                setActiveTag(next);
                void searchDirectory(query, next);
              }}
            >
              #{tag}
            </button>
          ))}
        </div>

        {dirError ? (
          <div className="toolbar" style={{ gap: 10, flexWrap: 'wrap' }}>
            <p className="muted" style={{ margin: 0 }}>{dirError}. You can still play any saved or custom stream URL above.</p>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              onClick={() => void searchDirectory(query, activeTag)}
            >
              Retry
            </button>
          </div>
        ) : loadingDir ? (
          <p className="muted">Loading live radio directory…</p>
        ) : directory.length === 0 ? (
          <p className="muted">No stations matched your search — try another keyword or genre tag.</p>
        ) : (
          <div className="connect-device-list">
            {directory.map((st, idx) => renderStationCard(st, `dir-${st.stationUuid || idx}`))}
          </div>
        )}
      </section>
    </div>
  );
}
