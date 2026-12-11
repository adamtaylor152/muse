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
