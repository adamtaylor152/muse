// Tier 1 & Tier 2 Self-Hosted Remote Access Wizard (Custom Proxy, Tailscale / Funnel, Cloudflare Tunnel)
// + Music-Only Remote Security Guard. Never proxies media through third-party Muse servers.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { toast } from './library.ts';

type RemoteMode = 'none' | 'custom' | 'tailscale' | 'cloudflare';

type RemoteStatusResponse = {
  config: {
    mode: RemoteMode;
    publicUrl: string;
    musicOnly: boolean;
    updatedAt: string | null;
  };
  tailscale: {
    installed: boolean;
    running: boolean;
    dnsName: string | null;
    httpsUrl: string | null;
    tailnetIp: string | null;
    funnelCommand: string;
  };
  cloudflared: {
    installed: boolean;
    version: string | null;
    dockerComposeSnippet: string;
    cliCommand: string;
  };
  serverPort: number;
};

type RemoteTestResult = {
  testedUrl?: string;
  reachable: boolean;
  https: boolean;
  verifiedSelf: boolean;
  protocolCompatible?: boolean;
  latencyMs: number;
  serverName?: string | null;
  version?: string | null;
  error?: string;
};

export function RemoteAccessCard({ onUpdated }: { onUpdated?: () => void }) {
  const [status, setStatus] = useState<RemoteStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<RemoteMode>('none');
  const [publicUrl, setPublicUrl] = useState('');
  const [musicOnly, setMusicOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<RemoteTestResult | null>(null);
  const latestUrlRef = useRef('');
  latestUrlRef.current = publicUrl;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<RemoteStatusResponse>('/music/remote/status');
      setStatus(res);
      setMode(res.config.mode);
      setPublicUrl(res.config.publicUrl);
      setMusicOnly(res.config.musicOnly);
    } catch {
      /* non-admin or unavailable */
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saveConfig = async (overrides?: Partial<{ mode: RemoteMode; publicUrl: string; musicOnly: boolean }>, onlyOverrides = false) => {
    setSaving(true);
    try {
      const payload = onlyOverrides && overrides
        ? overrides
        : {
            mode: overrides?.mode ?? mode,
            publicUrl: overrides?.publicUrl ?? publicUrl,
            musicOnly: overrides?.musicOnly ?? musicOnly,
          };
      const res = await api<{ ok: boolean; config: RemoteStatusResponse['config'] }>('/music/remote/config', {
        method: 'PUT',
        json: payload,
      });
      setMode(res.config.mode);
      setPublicUrl(res.config.publicUrl);
      setMusicOnly(res.config.musicOnly);
      setTestResult(null);
      toast(
        res.config.publicUrl
          ? 'Remote access saved — paired mobile apps will auto-update on their next LAN sync.'
          : 'Remote URL cleared (LAN-only mode).',
      );
      onUpdated?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const testUrl = async () => {
    const candidate = publicUrl;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api<RemoteTestResult>('/music/remote/test', {
        method: 'POST',
        json: { url: candidate },
      });
      if (latestUrlRef.current !== candidate) return;
      setTestResult({ ...res, testedUrl: candidate });
    } catch (e) {
      if (latestUrlRef.current !== candidate) return;
      setTestResult({ testedUrl: candidate, reachable: false, https: false, verifiedSelf: false, latencyMs: 0, error: (e as Error).message });
    } finally {
      if (latestUrlRef.current === candidate) setTesting(false);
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

  if (loading || !status) return null;

  return (
    <section className="card" style={{ padding: '1.15rem 1.25rem', marginBottom: '1.25rem', display: 'grid', gap: '1rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <span className="page-kicker kicker-music">Away From Home · Direct Self-Hosted</span>
          <h2 style={{ margin: '2px 0 0', fontSize: 19 }}>Remote Access (WAN / Cellular)</h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Stream your lossless library anywhere using your own reverse proxy, Tailscale, or Cloudflare Tunnel.
            Muse streams directly from your server and never relays media through third-party servers.
          </p>
        </div>
        <span className="tag" style={{ fontSize: 11.5 }}>
          {publicUrl ? (musicOnly ? 'Remote: Music-Only' : 'Remote: Full Server') : 'LAN Only'}
        </span>
      </div>

      {/* Mode Tabs */}
      <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
        {([
          ['custom', 'Custom Domain / Reverse Proxy'],
          ['tailscale', 'Tailscale / Funnel (Zero Port-Forward)'],
          ['cloudflare', 'Cloudflare Tunnel (Zero Port-Forward)'],
          ['none', 'LAN Only'],
        ] as [RemoteMode, string][]).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`pill pill-sm ${mode === key ? 'pill-brand' : 'pill-glass'}`}
            onClick={() => setMode(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Tier 2A: Tailscale Auto-Detect & Funnel Guide */}
      {mode === 'tailscale' && (
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', display: 'grid', gap: 8 }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>
              {status.tailscale.running && status.tailscale.httpsUrl
                ? `Tailscale Detected: ${status.tailscale.httpsUrl}`
                : status.tailscale.installed
                  ? 'Tailscale Installed (Not Connected)'
                  : 'Tailscale Not Detected on This Host'}
            </strong>
            {status.tailscale.httpsUrl && (
              <button
                type="button"
                className="pill pill-brand pill-sm"
                onClick={() => {
                  const url = status.tailscale.httpsUrl!;
                  setPublicUrl(url);
                  void saveConfig({ mode: 'tailscale', publicUrl: url });
                }}
              >
                Use Tailscale HTTPS URL
              </button>
            )}
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            For private VPN access (Tailscale app installed on your phone), use your MagicDNS URL directly.
            For zero-VPN-app public HTTPS access behind CGNAT, expose port {status.serverPort} with Tailscale Funnel:
          </p>
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <code style={{ padding: '5px 10px', borderRadius: 8, background: 'rgba(0,0,0,0.35)', fontSize: 12 }}>
              {status.tailscale.funnelCommand}
            </code>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyText(status.tailscale.funnelCommand, 'Tailscale Funnel command')}>
              Copy Command
            </button>
          </div>
        </div>
      )}

      {/* Tier 2B: Cloudflare Tunnel Guide */}
      {mode === 'cloudflare' && (
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', display: 'grid', gap: 8 }}>
          <strong style={{ fontSize: 13.5 }}>
            Cloudflare Tunnel {status.cloudflared.installed ? `(${status.cloudflared.version ?? 'cloudflared installed'})` : '(Docker Sidecar Recommended)'}
          </strong>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            1. In Cloudflare Zero Trust → Networks → Tunnels, create a tunnel and map a public hostname (e.g. <code>https://music.yourdomain.com</code>) to <code>http://app:{status.serverPort}</code>.<br />
            2. Add this sidecar to your <code>compose.yaml</code> (zero open router ports, automatic TLS, works behind CGNAT):
          </p>
          <pre style={{ margin: 0, padding: '10px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.4)', fontSize: 11.5, overflowX: 'auto' }}>
            {status.cloudflared.dockerComposeSnippet}
          </pre>
          <div className="toolbar" style={{ gap: 8 }}>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyText(status.cloudflared.dockerComposeSnippet, 'Cloudflare Tunnel compose snippet')}>
              Copy Compose Snippet
            </button>
          </div>
        </div>
      )}

      {/* Tier 1 / Shared Public URL Field */}
      {mode !== 'none' && (
        <div style={{ display: 'grid', gap: 8 }}>
          <label style={{ fontSize: 12.5, fontWeight: 600 }}>
            Remote Server URL (HTTPS recommended)
          </label>
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input
              type="url"
              value={publicUrl}
              onChange={(e) => {
                setPublicUrl(e.target.value);
                setTestResult(null);
              }}
              placeholder={mode === 'tailscale' ? 'https://muse.your-tailnet.ts.net' : 'https://music.yourdomain.com'}
              style={{ flex: '1 1 280px', minWidth: 220 }}
            />
            <button
              type="button"
              className="pill pill-glass pill-sm"
              disabled={testing || !publicUrl.trim()}
              onClick={() => void testUrl()}
            >
              {testing ? 'Testing…' : 'Test Reachability'}
            </button>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              disabled={saving}
              onClick={() => void saveConfig()}
            >
              {saving ? 'Saving…' : 'Save Remote URL'}
            </button>
          </div>
          {publicUrl.trim().startsWith('http://') && (
            <small style={{ color: '#fbbf24', fontSize: 12 }}>
              Heads up: iOS requires HTTPS for non-LAN connections. Use HTTPS via Caddy, Nginx, Tailscale, or Cloudflare Tunnel.
            </small>
          )}
          {testResult && testResult.testedUrl === publicUrl && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: 8,
                fontSize: 12.5,
                background: testResult.reachable ? 'rgba(29,185,84,0.14)' : 'rgba(248,113,113,0.14)',
                border: `1px solid ${testResult.reachable ? 'rgba(29,185,84,0.35)' : 'rgba(248,113,113,0.35)'}`,
              }}
            >
              {testResult.reachable ? (
                <span>
                  Reachable over {testResult.https ? 'HTTPS' : 'HTTP'} ({testResult.latencyMs} ms)
                  {testResult.verifiedSelf
                    ? ' · Verified this Muse 360 server'
                    : testResult.protocolCompatible
                      ? ' · Muse Protocol v1 endpoint (different server ID)'
                      : ''}
                  {testResult.version ? ` (v${testResult.version})` : ''}
                </span>
              ) : (
                <span>Not reachable: {testResult.error || 'Connection failed'}</span>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'none' && (
        <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <span className="muted" style={{ fontSize: 12.5 }}>
            Mobile apps will connect only on your home Wi-Fi and use Offline Downloads / Commute Cache while away.
          </span>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            disabled={saving}
            onClick={() => void saveConfig({ mode: 'none', publicUrl: '' })}
          >
            {saving ? 'Saving…' : 'Save LAN-Only Mode'}
          </button>
        </div>
      )}

      {/* Music-Only Remote Security Guard */}
      <label
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 10,
          padding: '0.85rem 1rem',
          borderRadius: 10,
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid rgba(255,255,255,0.08)',
          cursor: 'pointer',
        }}
      >
        <input
          type="checkbox"
          checked={musicOnly}
          disabled={saving}
          onChange={(e) => {
            const checked = e.target.checked;
            void saveConfig({ musicOnly: checked }, true);
          }}
          style={{ marginTop: 3 }}
        />
        <span style={{ display: 'grid', gap: 2 }}>
          <strong style={{ fontSize: 13.5 }}>Music-Only Remote Mode (Recommended Security Guard)</strong>
          <small className="muted" style={{ fontSize: 12 }}>
            When accessed via your remote URL, allow only Music streaming, Delta Sync, Lyrics, Radio, OpenSubsonic, and Mobile Auth — keeping Settings, Users, Indexers, Downloads, and library deletion strictly LAN-only.
          </small>
        </span>
      </label>
    </section>
  );
}
