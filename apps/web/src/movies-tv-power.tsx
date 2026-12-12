// Movies & TV Power Upgrades UI: Household Activity Feed, Request Rules Engine & Completed TV Season-Pack Upgrades.
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings.tsx';

type HouseholdItem = {
  id: string;
  kind: 'rated' | 'watchlisted' | 'requested' | 'watched';
  username: string;
  avatar: string | null;
  workId: string | null;
  mediaType: 'movie' | 'tv' | 'music';
  tmdbId: number | null;
  title: string;
  year: number | null;
  poster: string | null;
  detail: string;
  at: string;
};

/** Unified household activity feed (ratings, watchlist adds, requests) mounted in Requests/Household views. */
export function HouseholdActivityPanel() {
  const { data } = useApi<{ items: HouseholdItem[] }>('/household/activity?limit=20', ['activity', 'request']);
  const items = data?.items ?? [];
  if (!items.length) return null;

  return (
    <section className="panel" style={{ padding: '1.1rem 1.25rem', marginTop: '1.25rem' }} aria-label="Household activity">
      <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.6rem' }}>
        <h3 style={{ margin: 0 }}>Household activity</h3>
        <small className="muted">Recent ratings, watchlists &amp; requests</small>
      </div>
      <ul className="rows">
        {items.slice(0, 12).map((item) => {
          const target = item.workId
            ? { to: '/work/$id' as const, params: { id: item.workId } }
            : item.tmdbId && (item.mediaType === 'movie' || item.mediaType === 'tv')
              ? { to: '/title/$type/$id' as const, params: { type: item.mediaType, id: String(item.tmdbId) } }
              : null;
          return (
            <li key={item.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  <strong>{item.username}</strong>{' '}
                  <span className="muted">· {item.detail} ·</span>{' '}
                  {target ? (
                    <Link to={target.to} params={target.params as never}>{item.title}{item.year ? ` (${item.year})` : ''}</Link>
                  ) : (
                    <span>{item.title}{item.year ? ` (${item.year})` : ''}</span>
                  )}
                </span>
                <small className="muted">{ago(item.at)}</small>
              </div>
              <span className="tag">{item.mediaType.toUpperCase()}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type RequestRulesCfg = {
  enabled: boolean;
  minRating: number | null;
  maxReleaseAgeYears: number | null;
  allowedGenres: string[];
  blockedGenres: string[];
  allow4kAutoApprove: boolean;
  monthlyBudget: number;
  exemptRoles: string[];
  autoSeasonPackUpgrades: boolean;
};

type SeasonPackCandidate = {
  workId: string;
  title: string;
  year: number | null;
  season: number;
  episodeCount: number;
  ownedEpisodes: number;
  totalBytes: number;
  lastAirDate: string | null;
};

/** Admin panel for automated request rules (rating/age/genres/monthly budget) & completed TV season-pack upgrades. */
export function RequestRulesAndSeasonPackPanel() {
  const { data: cfg, reload: reloadCfg } = useApi<RequestRulesCfg>('/settings/request-rules');
  const { data: packs, reload: reloadPacks } = useApi<{ candidates: SeasonPackCandidate[] }>('/tv/season-pack-candidates', ['activity']);
  const [enabled, setEnabled] = useState(false);
  const [minRating, setMinRating] = useState('6.5');
  const [maxAge, setMaxAge] = useState('');
  const [blockedGenres, setBlockedGenres] = useState('');
  const [allow4k, setAllow4k] = useState(false);
  const [monthlyBudget, setMonthlyBudget] = useState('0');
  const [autoSeasonPack, setAutoSeasonPack] = useState(false);
  const [saving, setSaving] = useState(false);
  const [upgradingKey, setUpgradingKey] = useState<string>();

  useEffect(() => {
    if (!cfg) return;
    setEnabled(cfg.enabled);
    setMinRating(cfg.minRating != null ? String(cfg.minRating) : '');
    setMaxAge(cfg.maxReleaseAgeYears != null ? String(cfg.maxReleaseAgeYears) : '');
    setBlockedGenres(cfg.blockedGenres.join(', '));
    setAllow4k(cfg.allow4kAutoApprove);
    setMonthlyBudget(String(cfg.monthlyBudget));
    setAutoSeasonPack(cfg.autoSeasonPackUpgrades);
  }, [cfg]);

  const saveRules = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api('/settings/request-rules', {
        method: 'PUT',
        json: {
          enabled,
          minRating: minRating.trim() ? Number(minRating) : null,
          maxReleaseAgeYears: maxAge.trim() ? Number(maxAge) : null,
          blockedGenres: blockedGenres.split(',').map((s) => s.trim()).filter(Boolean),
          allow4kAutoApprove: allow4k,
          monthlyBudget: Math.max(0, Number(monthlyBudget) || 0),
          autoSeasonPackUpgrades: autoSeasonPack,
        },
      });
      toast('Saved request rules & season-pack settings.');
      reloadCfg();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const upgradeSeasonPack = async (c: SeasonPackCandidate) => {
    const key = `${c.workId}-${c.season}`;
    setUpgradingKey(key);
    try {
      await api(`/tv/season-pack-upgrade/${c.workId}/${c.season}`, { method: 'POST' });
      toast(`Queued season-pack upgrade for ${c.title} Season ${c.season}.`);
      reloadPacks();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setUpgradingKey(undefined);
    }
  };

  const candidates = packs?.candidates ?? [];

  return (
    <Panel
      title="Automated request rules & season-pack upgrades"
      lede="Auto-approve household requests by rating, release age, genre, and monthly budget — and automatically upgrade completed TV seasons from loose episode grabs to clean season packs."
      badge={cfg ? <StatusPill tone={cfg.enabled ? 'ok' : 'muted'}>{cfg.enabled ? 'Rules active' : 'Rules off'}</StatusPill> : undefined}
    >
      <form onSubmit={(e) => void saveRules(e)} style={{ display: 'grid', gap: '0.75rem' }}>
        <div className="inline-form" style={{ flexWrap: 'wrap', gap: '0.75rem' }}>
          <label className="stacked-field">
            Min rating (0–10)
            <input type="number" step="0.1" min="0" max="10" placeholder="6.5" value={minRating} onChange={(e) => setMinRating(e.target.value)} />
          </label>
          <label className="stacked-field">
            Max release age (years)
            <input type="number" min="0" max="150" placeholder="Any" value={maxAge} onChange={(e) => setMaxAge(e.target.value)} />
          </label>
          <label className="stacked-field">
            Monthly user budget (0 = unlimited)
            <input type="number" min="0" max="500" value={monthlyBudget} onChange={(e) => setMonthlyBudget(e.target.value)} />
          </label>
          <label className="stacked-field grow">
            Genres requiring manual approval (comma-separated)
            <input placeholder="e.g. Horror, Documentary" value={blockedGenres} onChange={(e) => setBlockedGenres(e.target.value)} />
          </label>
        </div>
        <div className="toolbar" style={{ flexWrap: 'wrap', gap: 14 }}>
          <label className="playlist-check">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Enable automated request approval rules
          </label>
          <label className="playlist-check">
            <input type="checkbox" checked={allow4k} onChange={(e) => setAllow4k(e.target.checked)} />
            Allow 4K auto-approval
          </label>
          <label className="playlist-check">
            <input type="checkbox" checked={autoSeasonPack} onChange={(e) => setAutoSeasonPack(e.target.checked)} />
            Auto-upgrade completed TV seasons to season packs weekly
          </label>
          <button type="submit" className="pill pill-white pill-sm" disabled={saving}>
            {saving ? 'Saving…' : 'Save rules'}
          </button>
        </div>
      </form>

      {candidates.length > 0 && (
        <div className="panel-sub" style={{ marginTop: '1rem' }}>
          <h3 className="sub-label">Completed TV seasons eligible for season-pack upgrade ({candidates.length})</h3>
          <ul className="rows">
            {candidates.slice(0, 12).map((c) => {
              const k = `${c.workId}-${c.season}`;
              return (
                <li key={k} className="row">
                  <div className="row-main">
                    <span className="row-title">
                      <Link to="/work/$id" params={{ id: c.workId }}>{c.title}</Link> · Season {c.season}
                    </span>
                    <small className="muted">
                      {c.ownedEpisodes} loose episodes · {bytes(c.totalBytes)}
                      {c.lastAirDate ? ` · finale aired ${c.lastAirDate}` : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={upgradingKey === k}
                    onClick={() => void upgradeSeasonPack(c)}
                  >
                    {upgradingKey === k ? 'Queuing…' : 'Upgrade season pack'}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Panel>
  );
}

type AutopilotCfg = {
  enabled: boolean;
  dryRunOnly: boolean;
  minAgeDays: number;
  targetGb: number;
  downgrade4kTo1080p: boolean;
  notifyWebhook: boolean;
  lastRunAt: string | null;
  lastSummary: { reclaimableBytes: number; candidateCount: number; downgradedCount: number; dryRun: boolean } | null;
};

type NotifyCfgView = {
  enabled: boolean;
  discord: { enabled: boolean; configured: boolean };
  telegram: { enabled: boolean; chatId: string; configured: boolean };
  ntfy: { enabled: boolean; url: string; topic: string; hasToken: boolean; configured: boolean };
  webhook: { enabled: boolean; url: string; hasSecret: boolean; configured: boolean };
  events: {
    onRequestImported: boolean;
    onSeasonPackUpgrade: boolean;
    onNewAlbumRelease: boolean;
    onStorageAutopilot: boolean;
    onFranchiseRequested: boolean;
  };
};

type CalendarFeedsRes = {
  ok: boolean;
  feeds: { all: string; mine: string; movies: string; tv: string; music: string };
};

/** Admin panel for Storage Reclaim Autopilot (4K->1080p downgrade), Household Webhook Alerts, and Subscribable .ics Calendars. */
export function StorageAutopilotAndAlertsPanel() {
  const { data: ap, reload: reloadAp } = useApi<AutopilotCfg>('/storage/autopilot');
  const { data: notify, reload: reloadNotify } = useApi<NotifyCfgView>('/settings/household-notifications');
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ reclaimableBytes: number; candidateCount: number; downgradedCount: number; dryRun: boolean } | null>(null);
  const [feeds, setFeeds] = useState<CalendarFeedsRes['feeds'] | null>(null);

  const [apEnabled, setApEnabled] = useState(false);
  const [apDryRun, setApDryRun] = useState(true);
  const [apDays, setApDays] = useState('180');
  const [apTargetGb, setApTargetGb] = useState('50');
  const [apDowngrade, setApDowngrade] = useState(true);

  const [nEnabled, setNEnabled] = useState(false);
  const [discordOn, setDiscordOn] = useState(false);
  const [discordUrl, setDiscordUrl] = useState('');
  const [tgOn, setTgOn] = useState(false);
  const [tgToken, setTgToken] = useState('');
  const [tgChat, setTgChat] = useState('');
  const [ntfyOn, setNtfyOn] = useState(false);
  const [ntfyUrl, setNtfyUrl] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');

  useEffect(() => {
    if (!ap) return;
    setApEnabled(ap.enabled);
    setApDryRun(ap.dryRunOnly);
    setApDays(String(ap.minAgeDays));
    setApTargetGb(String(ap.targetGb));
    setApDowngrade(ap.downgrade4kTo1080p);
  }, [ap]);

  useEffect(() => {
    if (!notify) return;
    setNEnabled(notify.enabled);
    setDiscordOn(notify.discord.enabled);
    setTgOn(notify.telegram.enabled);
    setTgChat(notify.telegram.chatId);
    setNtfyOn(notify.ntfy.enabled);
    setNtfyUrl(notify.ntfy.url || 'https://ntfy.sh');
    setNtfyTopic(notify.ntfy.topic || '');
  }, [notify]);

  const saveAutopilot = async () => {
    setBusy('ap');
    try {
      await api('/storage/autopilot', {
        method: 'PUT',
        json: {
          enabled: apEnabled,
          dryRunOnly: apDryRun,
          minAgeDays: Number(apDays) || 180,
          targetGb: Number(apTargetGb) || 50,
          downgrade4kTo1080p: apDowngrade,
        },
      });
      toast('Saved storage reclaim autopilot settings.');
      reloadAp();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runAutopilot = async (dryRun: boolean) => {
    setBusy(dryRun ? 'ap-dry' : 'ap-live');
    try {
      const r = await api<{ reclaimableBytes: number; candidateCount: number; downgradedCount: number; dryRun: boolean }>('/storage/autopilot/run', {
        method: 'POST',
        json: { dryRun },
      });
      setPreview(r);
      toast(`${dryRun ? 'Dry-run' : 'Autopilot'}: ${r.candidateCount} candidates (${bytes(r.reclaimableBytes)} reclaimable).`);
      reloadAp();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveNotifications = async () => {
    setBusy('notify');
    try {
      await api('/settings/household-notifications', {
        method: 'PUT',
        json: {
          enabled: nEnabled,
          discord: { enabled: discordOn, ...(discordUrl.trim() ? { webhookUrl: discordUrl.trim() } : {}) },
          telegram: { enabled: tgOn, chatId: tgChat.trim(), ...(tgToken.trim() ? { botToken: tgToken.trim() } : {}) },
          ntfy: { enabled: ntfyOn, url: ntfyUrl.trim(), topic: ntfyTopic.trim() },
        },
      });
      setDiscordUrl('');
      setTgToken('');
      toast('Saved household notification channels.');
      reloadNotify();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const testNotifications = async () => {
    setBusy('notify-test');
    try {
      const r = await api<{ sent: string[]; errors: string[] }>('/settings/household-notifications/test', { method: 'POST' });
      toast(r.sent.length ? `Sent test alert via ${r.sent.join(', ')}.` : r.errors.length ? `Alert failed: ${r.errors.join(', ')}` : 'Enable at least one notification channel first.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const sendDroppingToday = async () => {
    setBusy('dropping-today');
    try {
      const r = await api<{ date: string; total: number; sent: string[]; errors: string[]; skippedEmpty?: boolean }>('/household/dropping-today/notify', {
        method: 'POST',
        json: { force: true },
      });
      if (r.skippedEmpty || r.total === 0) toast(`Nothing scheduled to drop on ${r.date}.`);
      else if (r.sent.length) toast(`Sent Dropping Today alert (${r.total} releases) via ${r.sent.join(', ')}.`);
      else toast(r.errors.length ? `Alert failed: ${r.errors.join(', ')}` : 'Enable at least one notification channel first.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createCalendarFeeds = async () => {
    setBusy('cal');
    try {
      const r = await api<CalendarFeedsRes>('/calendar/subscribe-key', { method: 'POST' });
      setFeeds(r.feeds);
      toast('Generated personal .ics calendar subscription links.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <>
      <Panel
        title="Storage reclaim autopilot & 4K→1080p downgrade"
        lede="Automatically spot large unwatched 4K remuxes and stale media, preview reclaimable GB, and safely downgrade to 1080p."
        badge={ap?.enabled ? <StatusPill tone={ap.dryRunOnly ? 'warn' : 'ok'}>{ap.dryRunOnly ? 'Dry-run weekly' : 'Active weekly'}</StatusPill> : <StatusPill tone="muted">Manual</StatusPill>}
        actions={
          <div className="toolbar">
            <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void runAutopilot(true)}>
              {busy === 'ap-dry' ? 'Scanning…' : 'Dry-run preview'}
            </button>
            <button type="button" className="pill pill-brand pill-sm" disabled={Boolean(busy)} onClick={() => void saveAutopilot()}>
              {busy === 'ap' ? 'Saving…' : 'Save autopilot'}
            </button>
          </div>
        }
      >
        <div style={{ display: 'grid', gap: '0.65rem' }}>
          <div className="toolbar" style={{ gap: '1rem', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
              <input type="checkbox" checked={apEnabled} onChange={(e) => setApEnabled(e.target.checked)} /> Weekly autopilot schedule
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
              <input type="checkbox" checked={apDryRun} onChange={(e) => setApDryRun(e.target.checked)} /> Dry-run only (preview &amp; notify without modifying)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
              <input type="checkbox" checked={apDowngrade} onChange={(e) => setApDowngrade(e.target.checked)} /> Downgrade unwatched 4K to 1080p instead of deleting
            </label>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.5rem' }}>
            <label style={{ fontSize: 12 }}>
              <span className="muted">Unwatched min age (days)</span>
              <input type="number" value={apDays} onChange={(e) => setApDays(e.target.value)} />
            </label>
            <label style={{ fontSize: 12 }}>
              <span className="muted">Target reclaim per run (GB)</span>
              <input type="number" value={apTargetGb} onChange={(e) => setApTargetGb(e.target.value)} />
            </label>
          </div>
          {(preview || ap?.lastSummary) && (
            <div className="callout" style={{ fontSize: 13 }}>
              <strong>{(preview ?? ap!.lastSummary)!.candidateCount} candidates</strong> ·{' '}
              <strong>{bytes((preview ?? ap!.lastSummary)!.reclaimableBytes)}</strong> reclaimable
              {(preview ?? ap!.lastSummary)!.downgradedCount > 0 ? ` · ${(preview ?? ap!.lastSummary)!.downgradedCount} queued for 1080p downgrade` : ''}
              {ap?.lastRunAt ? <span className="muted"> · last run {ago(ap.lastRunAt)}</span> : null}
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title="Household notifications & .ics release calendars"
        lede="Push Discord, Telegram, or ntfy alerts when requests import or franchises complete, and subscribe to release calendars in Apple or Google Calendar."
        actions={
          <div className="toolbar">
            <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void sendDroppingToday()}>
              {busy === 'dropping-today' ? 'Checking…' : 'Send Dropping Today alert'}
            </button>
            <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void testNotifications()}>
              {busy === 'notify-test' ? 'Testing…' : 'Send test alert'}
            </button>
            <button type="button" className="pill pill-brand pill-sm" disabled={Boolean(busy)} onClick={() => void saveNotifications()}>
              {busy === 'notify' ? 'Saving…' : 'Save channels'}
            </button>
          </div>
        }
      >
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
            <input type="checkbox" checked={nEnabled} onChange={(e) => setNEnabled(e.target.checked)} /> Enable household webhook notifications
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.6rem' }}>
            <div style={{ display: 'grid', gap: '0.3rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
                <input type="checkbox" checked={discordOn} onChange={(e) => setDiscordOn(e.target.checked)} /> Discord webhook
              </label>
              <input type="password" placeholder={notify?.discord.configured ? 'Discord webhook (saved)' : 'https://discord.com/api/webhooks/…'} value={discordUrl} onChange={(e) => setDiscordUrl(e.target.value)} />
            </div>
            <div style={{ display: 'grid', gap: '0.3rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
                <input type="checkbox" checked={tgOn} onChange={(e) => setTgOn(e.target.checked)} /> Telegram bot
              </label>
              <input type="password" placeholder={notify?.telegram.configured ? 'Bot token (saved)' : 'Telegram Bot Token'} value={tgToken} onChange={(e) => setTgToken(e.target.value)} />
              <input placeholder="Telegram Chat ID" value={tgChat} onChange={(e) => setTgChat(e.target.value)} />
            </div>
            <div style={{ display: 'grid', gap: '0.3rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: 13 }}>
                <input type="checkbox" checked={ntfyOn} onChange={(e) => setNtfyOn(e.target.checked)} /> ntfy push topic
              </label>
              <input placeholder="https://ntfy.sh" value={ntfyUrl} onChange={(e) => setNtfyUrl(e.target.value)} />
              <input placeholder="Topic name (e.g. muse-household)" value={ntfyTopic} onChange={(e) => setNtfyTopic(e.target.value)} />
            </div>
          </div>

          <div className="panel-sub" style={{ marginTop: '0.5rem' }}>
            <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.45rem' }}>
              <h3 className="sub-label" style={{ margin: 0 }}>Subscribable .ics release calendars (Apple &amp; Google Calendar)</h3>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'cal'} onClick={() => void createCalendarFeeds()}>
                {busy === 'cal' ? 'Generating…' : feeds ? 'Rotate calendar links' : 'Generate .ics feed links'}
              </button>
            </div>
            {feeds ? (
              <ul className="rows">
                {([
                  ['All releases', feeds.all],
                  ['My watchlist & shows', feeds.mine],
                  ['Movies only', feeds.movies],
                  ['TV episodes only', feeds.tv],
                  ['Music album drops', feeds.music],
                ] as const).map(([label, path]) => {
                  const full = `${origin}${path}`;
                  const webcal = full.replace(/^https?:/, 'webcal:');
                  return (
                    <li key={label} className="row">
                      <div className="row-main">
                        <span className="row-title">{label}</span>
                        <small className="muted"><code>{full}</code></small>
                      </div>
                      <div className="row-actions">
                        <a className="pill pill-glass pill-sm" href={webcal}>Subscribe</a>
                        <button type="button" className="pill pill-glass pill-sm" onClick={() => void navigator.clipboard?.writeText(full).then(() => toast(`Copied ${label} .ics URL.`))}>Copy</button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                Generate a personal tokenized <code>.ics</code> subscription link to see upcoming Movies, TV episodes, and Music releases right inside Apple Calendar or Google Calendar.
              </p>
            )}
          </div>
        </div>
      </Panel>
    </>
  );
}
