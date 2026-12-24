// Movies & TV Power Upgrades UI: Household Activity Feed, Request Rules Engine & Completed TV Season-Pack Upgrades.
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { absolute, ago, api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';
import { LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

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
/** What someone did, as the rest of a sentence that starts with their name. The server's `detail` carries the figures. */
function did(item: HouseholdItem) {
  if (item.kind === 'rated') return `rated it ${item.detail.replace(/^Rated\s*/, '').replace('★', ' out of 5')}`;
  if (item.kind === 'watchlisted') return 'added it to their watchlist';
  if (item.kind === 'watched') return 'watched it';
  const [what, status] = item.detail.split(' · ');
  return `requested it${what?.includes('4K') ? ' in 4K' : ''}${status ? ` (${status})` : ''}`;
}

export function HouseholdActivityPanel() {
  const { data } = useApi<{ items: HouseholdItem[] }>('/household/activity?limit=20', ['activity', 'request']);
  const items = data?.items ?? [];
  if (!items.length) return null;

  return (
    <section className="household" aria-labelledby="household-activity">
      <div className="household-head">
        <h2 id="household-activity">What the household has been doing</h2>
        <small className="muted">Ratings, watchlists and requests, newest first</small>
      </div>
      <ul className="rows">
        {items.slice(0, 12).map((item) => {
          const target = item.workId
            ? { to: '/work/$id' as const, params: { id: item.workId } }
            : item.tmdbId && (item.mediaType === 'movie' || item.mediaType === 'tv')
              ? { to: '/title/$id' as const, params: { id: `${item.mediaType}-${item.tmdbId}` } }
              : null;
          return (
            <li key={item.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {target ? (
                    <Link to={target.to} params={target.params}>{item.title}{item.year ? ` (${item.year})` : ''}</Link>
                  ) : (
                    <span>{item.title}{item.year ? ` (${item.year})` : ''}</span>
                  )}
                </span>
                <small className="muted">{item.username} {did(item)}, {ago(item.at)}</small>
              </div>
              <span className="tag">{{ movie: 'Film', tv: 'Show', music: 'Music' }[item.mediaType]}</span>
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

/** Admin panel for automatic request approval (rating, age, genres, monthly limit) and season-pack replacement of finished TV seasons. */
export function RequestRulesAndSeasonPackPanel() {
  const { data: cfg, error: cfgError, reload: reloadCfg } = useApi<RequestRulesCfg>('/settings/request-rules');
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
      toast('Saved automatic approval settings.');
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
      toast(`Looking for a season pack for ${c.title} Season ${c.season}.`);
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
      title="Automatic approval"
      lede="Approve requests that meet these rules without asking you, and replace single episodes with a season pack once a season has finished."
      badge={cfg ? <StatusPill tone={cfg.enabled ? 'ok' : 'muted'}>{cfg.enabled ? 'On' : 'Off'}</StatusPill> : undefined}
    >
      {cfgError && !cfg && <LoadError what="the approval rules" error={cfgError} retry={reloadCfg} />}
      <form className="settings-stack" onSubmit={(e) => void saveRules(e)}>
        <div className="settings-list">
          <SettingSwitch
            label="Approve requests automatically"
            hint="A request that meets every rule below is approved straight away."
            checked={enabled}
            onChange={setEnabled}
          />
          <SettingRow
            label="Lowest rating"
            hint="Out of 10. Leave empty to allow any rating."
            control={(ids) => <input {...ids} type="number" step="0.1" min="0" max="10" placeholder="6.5" value={minRating} onChange={(e) => setMinRating(e.target.value)} />}
          />
          <SettingRow
            label="Oldest release"
            hint="Leave empty to allow any age."
            control={(ids) => (
              <span className="with-unit">
                <input {...ids} type="number" min="0" max="150" placeholder="Any" value={maxAge} onChange={(e) => setMaxAge(e.target.value)} />
                <span>years</span>
              </span>
            )}
          />
          <SettingRow
            label="Monthly limit for each person"
            hint="0 means no limit."
            control={(ids) => (
              <span className="with-unit">
                <input {...ids} type="number" min="0" max="500" value={monthlyBudget} onChange={(e) => setMonthlyBudget(e.target.value)} />
                <span>requests</span>
              </span>
            )}
          />
          <SettingRow
            label="Genres you always approve yourself"
            hint="Separate genres with commas."
            control={(ids) => <input {...ids} placeholder="Horror, Documentary" value={blockedGenres} onChange={(e) => setBlockedGenres(e.target.value)} />}
          />
          <SettingSwitch
            label="Approve 4K requests automatically"
            checked={allow4k}
            onChange={setAllow4k}
          />
          <SettingSwitch
            label="Replace finished seasons with season packs"
            hint="Checks once a week for seasons made up of single episodes."
            checked={autoSeasonPack}
            onChange={setAutoSeasonPack}
          />
        </div>
        <div className="settings-actions">
          <button type="submit" className="pill pill-white" disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>

      {candidates.length > 0 && (
        <>
          <h4 className="settings-subhead">Finished seasons that could use a season pack ({candidates.length})</h4>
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
                      {c.ownedEpisodes} single episodes · {bytes(c.totalBytes)}
                      {c.lastAirDate ? ` · last episode aired ${c.lastAirDate}` : ''}
                    </small>
                  </div>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={upgradingKey === k}
                      onClick={() => void upgradeSeasonPack(c)}
                    >
                      {upgradingKey === k ? 'Starting…' : 'Get season pack'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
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

/** Weekly clean-up of old unwatched titles and large 4K files, with a preview run. */
export function StorageReclaimPanel() {
  const { data: ap, error: apError, reload: reloadAp } = useApi<AutopilotCfg>('/storage/autopilot');
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ reclaimableBytes: number; candidateCount: number; downgradedCount: number; dryRun: boolean } | null>(null);

  const [apEnabled, setApEnabled] = useState(false);
  const [apDryRun, setApDryRun] = useState(true);
  const [apDays, setApDays] = useState('180');
  const [apTargetGb, setApTargetGb] = useState('50');
  const [apDowngrade, setApDowngrade] = useState(true);

  useEffect(() => {
    if (!ap) return;
    setApEnabled(ap.enabled);
    setApDryRun(ap.dryRunOnly);
    setApDays(String(ap.minAgeDays));
    setApTargetGb(String(ap.targetGb));
    setApDowngrade(ap.downgrade4kTo1080p);
  }, [ap]);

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
      toast('Saved automatic clean-up settings.');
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
      toast(`${dryRun ? 'Preview' : 'Clean-up'}: ${r.candidateCount} titles found (${bytes(r.reclaimableBytes)} could be freed).`);
      reloadAp();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const summary = preview ?? ap?.lastSummary;

  return (
    <Panel
      title="Free up space automatically"
      lede="Once a week, find old unwatched titles and large 4K files, then remove them or swap them for 1080p copies."
      badge={ap?.enabled ? <StatusPill tone={ap.dryRunOnly ? 'warn' : 'ok'}>{ap.dryRunOnly ? 'Preview only' : 'On'}</StatusPill> : <StatusPill tone="muted">Off</StatusPill>}
    >
      {apError && !ap && <LoadError what="the clean-up settings" error={apError} retry={reloadAp} />}
      <div className="settings-list">
        <SettingSwitch
          label="Run every week"
          checked={apEnabled}
          onChange={setApEnabled}
        />
        <SettingSwitch
          label="Preview only"
          hint="Lists what would be removed and sends an alert, without changing any files."
          checked={apDryRun}
          onChange={setApDryRun}
        />
        <SettingSwitch
          label="Swap unwatched 4K for 1080p"
          hint="Gets a 1080p copy instead of deleting the title."
          checked={apDowngrade}
          onChange={setApDowngrade}
        />
        <SettingRow
          label="Only include titles unwatched for"
          control={(ids) => (
            <span className="with-unit">
              <input {...ids} type="number" value={apDays} onChange={(e) => setApDays(e.target.value)} />
              <span>days</span>
            </span>
          )}
        />
        <SettingRow
          label="Space to free each run"
          control={(ids) => (
            <span className="with-unit">
              <input {...ids} type="number" value={apTargetGb} onChange={(e) => setApTargetGb(e.target.value)} />
              <span>GB</span>
            </span>
          )}
        />
      </div>
      {summary && (
        <p className="settings-note">
          <strong>{summary.candidateCount} titles found</strong> · <strong>{bytes(summary.reclaimableBytes)}</strong> could be freed
          {summary.downgradedCount > 0 ? ` · ${summary.downgradedCount} to be swapped for 1080p` : ''}
          {ap?.lastRunAt ? ` · last run ${ago(ap.lastRunAt)}` : ''}
        </p>
      )}
      <div className="settings-actions">
        <button type="button" className="pill pill-white" disabled={Boolean(busy)} onClick={() => void saveAutopilot()}>
          {busy === 'ap' ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void runAutopilot(true)}>
          {busy === 'ap-dry' ? 'Checking…' : 'Preview what would be removed'}
        </button>
      </div>
    </Panel>
  );
}

/** Household alert channels (Discord, Telegram, ntfy) and personal .ics calendar links. */
export function HouseholdAlertsPanel() {
  const { data: notify, error: notifyError, reload: reloadNotify } = useApi<NotifyCfgView>('/settings/household-notifications');
  const [busy, setBusy] = useState<string | null>(null);
  const [feeds, setFeeds] = useState<CalendarFeedsRes['feeds'] | null>(null);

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
    if (!notify) return;
    setNEnabled(notify.enabled);
    setDiscordOn(notify.discord.enabled);
    setTgOn(notify.telegram.enabled);
    setTgChat(notify.telegram.chatId);
    setNtfyOn(notify.ntfy.enabled);
    setNtfyUrl(notify.ntfy.url || 'https://ntfy.sh');
    setNtfyTopic(notify.ntfy.topic || '');
  }, [notify]);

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
      toast('Saved household alerts.');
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
      toast(r.sent.length ? `Sent a test alert via ${r.sent.join(', ')}.` : r.errors.length ? `Alert failed: ${r.errors.join(', ')}` : 'Turn on at least one alert channel first.');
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
      if (r.skippedEmpty || r.total === 0) toast(`Nothing is due out on ${r.date}.`);
      else if (r.sent.length) toast(`Sent today’s releases (${r.total}) via ${r.sent.join(', ')}.`);
      else toast(r.errors.length ? `Alert failed: ${r.errors.join(', ')}` : 'Turn on at least one alert channel first.');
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
      toast('Created your calendar links.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel
      title="Household alerts and calendar feeds"
      lede="Send alerts to Discord, Telegram or ntfy when requests reach the library, and follow upcoming releases in your calendar app."
    >
      {notifyError && !notify && <LoadError what="the alert settings" error={notifyError} retry={reloadNotify} />}
      <div className="settings-list">
        <SettingSwitch label="Send household alerts" checked={nEnabled} onChange={setNEnabled} />
        <SettingSwitch label="Discord" checked={discordOn} onChange={setDiscordOn} />
        <SettingRow
          label="Discord webhook URL"
          state={notify?.discord.configured ? 'Saved' : undefined}
          hint={notify?.discord.configured ? 'Enter a new URL to replace the saved one.' : undefined}
          control={(ids) => <input {...ids} type="password" placeholder="https://discord.com/api/webhooks/…" value={discordUrl} onChange={(e) => setDiscordUrl(e.target.value)} />}
        />
        <SettingSwitch label="Telegram" checked={tgOn} onChange={setTgOn} />
        <SettingRow
          label="Telegram bot token"
          state={notify?.telegram.configured ? 'Saved' : undefined}
          hint={notify?.telegram.configured ? 'Enter a new token to replace the saved one.' : undefined}
          control={(ids) => <input {...ids} type="password" value={tgToken} onChange={(e) => setTgToken(e.target.value)} />}
        />
        <SettingRow
          label="Telegram chat ID"
          control={(ids) => <input {...ids} value={tgChat} onChange={(e) => setTgChat(e.target.value)} />}
        />
        <SettingSwitch label="ntfy" checked={ntfyOn} onChange={setNtfyOn} />
        <SettingRow
          label="ntfy server"
          control={(ids) => <input {...ids} placeholder="https://ntfy.sh" value={ntfyUrl} onChange={(e) => setNtfyUrl(e.target.value)} />}
        />
        <SettingRow
          label="ntfy topic"
          control={(ids) => <input {...ids} placeholder="muse-household" value={ntfyTopic} onChange={(e) => setNtfyTopic(e.target.value)} />}
        />
      </div>
      <div className="settings-actions">
        <button type="button" className="pill pill-white" disabled={Boolean(busy)} onClick={() => void saveNotifications()}>
          {busy === 'notify' ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void testNotifications()}>
          {busy === 'notify-test' ? 'Sending…' : 'Send test alert'}
        </button>
        <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void sendDroppingToday()}>
          {busy === 'dropping-today' ? 'Checking…' : 'Send today’s releases'}
        </button>
      </div>

      <h4 className="settings-subhead">Calendar feeds</h4>
      {feeds ? (
        <ul className="rows">
          {([
            ['All releases', feeds.all],
            ['My watchlist and shows', feeds.mine],
            ['Movies', feeds.movies],
            ['TV episodes', feeds.tv],
            ['Albums', feeds.music],
          ] as const).map(([label, path]) => {
            const full = absolute(path);
            const webcal = full.replace(/^https?:/, 'webcal:');
            return (
              <li key={label} className="row">
                <div className="row-main">
                  <span className="row-title">{label}</span>
                  <small className="muted"><code>{full}</code></small>
                </div>
                <div className="row-actions">
                  <a className="pill pill-glass pill-sm" href={webcal}>Subscribe</a>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void navigator.clipboard?.writeText(full).then(() => toast(`Copied the ${label} link.`))}>Copy</button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="settings-note">
          Create personal <code>.ics</code> links to see upcoming movies, episodes and albums in Apple Calendar, Google Calendar or any other calendar app.
        </p>
      )}
      <div className="settings-actions">
        <button type="button" className="pill pill-glass" disabled={busy === 'cal'} onClick={() => void createCalendarFeeds()}>
          {busy === 'cal' ? 'Creating…' : feeds ? 'Replace calendar links' : 'Create calendar links'}
        </button>
      </div>
    </Panel>
  );
}
