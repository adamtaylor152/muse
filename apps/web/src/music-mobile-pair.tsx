// Milestone M6 — Native Mobile App QR Pairing & Connected Mobile Devices Manager.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  encodeQrMatrix,
  type MobileDeviceSummary,
  type MobilePairingCreateResponse,
  type MobilePlatform,
} from '@muse/music-protocol';
import { api } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';
import { AlexaSkillCard } from './music-alexa.tsx';
import { RemoteAccessCard } from './music-remote-access.tsx';

const PLATFORM_LABELS: Record<MobilePlatform, string> = {
  ios: 'iPhone',
  ipados: 'iPad',
  watchos: 'Apple Watch',
  android: 'Android',
  wearos: 'Wear OS',
};

function QrCodeSvg({ value, size = 188 }: { value: string; size?: number }) {
  const matrix = useMemo(() => {
    try {
      return encodeQrMatrix(value);
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) return null;
  const quiet = 4;
  const dim = matrix.length + quiet * 2;
  const rects: string[] = [];
  for (let r = 0; r < matrix.length; r++) {
    for (let c = 0; c < matrix[r]!.length; c++) {
      if (matrix[r]![c]) rects.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${dim} ${dim}`}
      role="img"
      aria-label="Muse Music mobile pairing QR code"
      style={{
        display: 'block',
        background: '#ffffff',
        borderRadius: 12,
        boxShadow: '0 6px 24px rgba(0,0,0,0.35)',
        shapeRendering: 'crispEdges',
      }}
    >
      <rect width={dim} height={dim} fill="#ffffff" />
      <path d={rects.join('')} fill="#0b0d12" />
    </svg>
  );
}

function formatRemaining(expiresAtIso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000));
  if (diffSec === 0) return 'Expired';
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function MobilePairingCard() {
  const admin = canDo(useMe(), 'admin');
  const [pairing, setPairing] = useState<MobilePairingCreateResponse | null>(null);
  const [creating, setCreating] = useState(false);
  const [devices, setDevices] = useState<MobileDeviceSummary[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [remoteVersion, setRemoteVersion] = useState(0);
  const pairGenRef = useRef(0);

  const loadDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const res = await api<{ devices: MobileDeviceSummary[] }>('/music/mobile/devices');
      setDevices(res.devices);
    } catch {
      /* ignore when unauthenticated or loading */
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pairing]);

  const generatePairCode = async () => {
    const gen = ++pairGenRef.current;
    setCreating(true);
    try {
      const res = await api<MobilePairingCreateResponse>('/music/mobile/pair', {
        method: 'POST',
        json: {},
      });
      if (gen !== pairGenRef.current) return;
      setPairing(res);
      setNowMs(Date.now());
      toast('Generated 5-minute pairing QR code.');
    } catch (e) {
      if (gen !== pairGenRef.current) return;
      toast((e as Error).message);
    } finally {
      if (gen === pairGenRef.current) setCreating(false);
    }
  };

  const revokeDevice = async (dev: MobileDeviceSummary) => {
    setRevokingId(dev.id);
    try {
      await api(`/music/mobile/devices/${encodeURIComponent(dev.id)}`, { method: 'DELETE' });
      setDevices((prev) => prev.filter((d) => d.id !== dev.id));
      toast(`Revoked access for ${dev.deviceName}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setRevokingId(null);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${label}.`);
    } catch {
      toast(text);
    }
  };

  const remaining = pairing ? formatRemaining(pairing.expiresAt, nowMs) : '';
  const expired = pairing ? remaining === 'Expired' : false;

  return (
    <>
      {admin && <RemoteAccessCard onUpdated={() => { pairGenRef.current += 1; setPairing(null); setCreating(false); setRemoteVersion((v) => v + 1); }} />}
      {admin && <AlexaSkillCard refreshKey={remoteVersion} />}
      <section className="card" style={{ padding: '1.15rem 1.25rem', marginBottom: '1.25rem', display: 'grid', gap: '1rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <span className="page-kicker kicker-music">Phase 2 Native Mobile Launchpad</span>
          <h2 style={{ margin: '2px 0 0', fontSize: 19 }}>Pair Muse Music Mobile App</h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Connect the native iOS, iPadOS, CarPlay, Apple Watch, Android, Android Auto, or Wear OS app with one QR scan and automatic LAN/WAN failover.
          </p>
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          <button
            type="button"
            className="pill pill-brand pill-sm"
            disabled={creating}
            onClick={() => void generatePairCode()}
          >
            {creating ? 'Generating…' : pairing ? '↻ New Pairing QR' : 'Pair Mobile Device'}
          </button>
          <button type="button" className="pill pill-glass pill-sm" onClick={() => void loadDevices()}>
            Refresh
          </button>
        </div>
      </div>

      {pairing && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '1.25rem',
            alignItems: 'center',
            padding: '1rem',
            borderRadius: 12,
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <div style={{ opacity: expired ? 0.35 : 1 }}>
            <QrCodeSvg value={pairing.qrUri} />
          </div>
          <div style={{ display: 'grid', gap: 8, flex: '1 1 240px', minWidth: 0 }}>
            <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
              <code
                style={{
                  fontSize: 22,
                  fontWeight: 700,
                  letterSpacing: '0.12em',
                  padding: '4px 10px',
                  borderRadius: 8,
                  background: 'rgba(255,255,255,0.08)',
                }}
              >
                {pairing.code}
              </code>
              <span className="tag" style={{ fontSize: 11.5 }}>
                {expired ? 'Expired — generate a new code' : `Expires in ${remaining}`}
              </span>
            </div>
            <div className="muted" style={{ fontSize: 12.5, display: 'grid', gap: 3 }}>
              <span>Server: <strong style={{ color: 'var(--fg)' }}>{pairing.serverName}</strong></span>
              <span>LAN URL: <code>{pairing.lanUrl}</code></span>
              {pairing.publicUrl && <span>Remote URL: <code>{pairing.publicUrl}</code></span>}
            </div>
            <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyText(pairing.code, 'pairing code')}>
                Copy Code
              </button>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyText(pairing.qrUri, 'pairing link')}>
                Copy Pairing URI
              </button>
              <button type="button" className="link-btn" onClick={() => setPairing(null)}>
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      <div>
        <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong style={{ fontSize: 14 }}>Connected Mobile Devices</strong>
          <small className="muted">{devices.length} {devices.length === 1 ? 'device' : 'devices'}</small>
        </div>
        {loadingDevices ? (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>Loading paired mobile devices…</p>
        ) : devices.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            No native mobile devices paired yet. Click <strong>Pair Mobile Device</strong> to generate a single-use QR code.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {devices.map((d) => (
              <div key={d.id} className="connect-device-card">
                <div className="connect-device-top">
                  <div className="connect-device-meta">
                    <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <strong>{d.deviceName}</strong>
                      <span className="tag" style={{ fontSize: 10.5 }}>{PLATFORM_LABELS[d.platform] ?? d.platform}</span>
                      {d.appVersion && <span className="muted" style={{ fontSize: 11 }}>v{d.appVersion}</span>}
                    </div>
                    <small className="muted">
                      Last active {new Date(d.lastSeenAt).toLocaleString()} · Paired {new Date(d.createdAt).toLocaleDateString()}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={revokingId === d.id}
                    onClick={() => void revokeDevice(d)}
                  >
                    {revokingId === d.id ? 'Revoking…' : 'Revoke'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
    </>
  );
}
