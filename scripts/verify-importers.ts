// Checks the importers against the real apps, not stubs: starts Sonarr, Radarr and Lidarr in Docker, adds a title,
// a tag, an indexer and an exclusion to each through their own APIs, then reads them with MUSE's importer and checks
// the plan. Run with `pnpm verify:importers` (needs Docker and internet: the apps look titles up on their own servers).
// Containers and their config folders are removed afterwards; the images stay for the next run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSeerrConfig } from '../apps/server/src/routes-import.ts';
import { fillMaskedSecrets, readLidarr, readRadarr, readSonarr, type ConfigRow, type ImportPlan } from '../packages/importers/src/index.ts';

const SECRET = 'muse-check-not-a-real-key';
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uid = process.getuid?.() ?? 1000;
const gid = process.getgid?.() ?? 1000;

/** Removes a bind-mounted temp dir even if a container left root- or other-UID-owned files inside it. */
const removeDir = async (dir: string) => {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    try {
      docker('run', '--rm', '-v', `${dir}:/c`, 'alpine', 'sh', '-c', `rm -rf /c/* /c/.[!.]* /c/..?* && chown ${uid}:${gid} /c`);
    } catch { /* best effort */ }
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

type App = {
  name: 'sonarr' | 'radarr' | 'lidarr';
  port: number;
  api: 'v1' | 'v3';
  folder: string;
  category: number;
  /** Adds one title and returns what the importer should report for it. */
  add: (call: Call, ids: { profile: number; metadataProfile?: number; tag: number }) => Promise<{ title: string; monitored: boolean; alias: [string, string, string] }>;
  exclude: (call: Call) => Promise<void>;
  read: (o: { url: string; apiKey: string }) => Promise<ImportPlan>;
};
type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

const apps: App[] = [
  {
    name: 'sonarr', port: 8989, api: 'v3', folder: '/tv', category: 5000,
    add: async (call, { profile, tag }) => {
      const [s] = await call<Record<string, unknown>[]>('GET', 'series/lookup?term=tvdb:81189');
      const added = await call<{ id: number; title: string }>('POST', 'series', { ...s, qualityProfileId: profile, rootFolderPath: '/tv', monitored: true, seasonFolder: true, tags: [tag], addOptions: { monitor: 'all', searchForMissingEpisodes: false } });
      for (let i = 0; i < 60 && !(await call<unknown[]>('GET', `episode?seriesId=${added.id}`)).length; i++) await sleep(1000);
      return { title: added.title, monitored: true, alias: ['tvdb', 'series', '81189'] };
    },
    exclude: (call) => call('POST', 'importlistexclusion', { tvdbId: 79168, title: 'Excluded Show' }),
    read: (o) => readSonarr({ ...o, includeEpisodes: true }),
  },
  {
    name: 'radarr', port: 7878, api: 'v3', folder: '/movies', category: 2000,
    add: async (call, { profile, tag }) => {
      const m = await call<Record<string, unknown>>('GET', 'movie/lookup/tmdb?tmdbId=603');
      const added = await call<{ title: string }>('POST', 'movie', { ...m, qualityProfileId: profile, rootFolderPath: '/movies', monitored: false, minimumAvailability: 'released', tags: [tag], addOptions: { searchForMovie: false } });
      return { title: added.title, monitored: false, alias: ['tmdb', 'movie', '603'] };
    },
    exclude: (call) => call('POST', 'exclusions', { tmdbId: 604, movieTitle: 'Excluded Movie', movieYear: 2003 }),
    read: readRadarr,
  },
  {
    name: 'lidarr', port: 8686, api: 'v1', folder: '/music', category: 3000,
    add: async (call, { profile, metadataProfile, tag }) => {
      const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'; // Radiohead
      const [a] = await call<Record<string, unknown>[]>('GET', `artist/lookup?term=lidarr:${mbid}`);
      const added = await call<{ id: number; artistName: string }>('POST', 'artist', { ...a, qualityProfileId: profile, metadataProfileId: metadataProfile, rootFolderPath: '/music', monitored: true, tags: [tag], addOptions: { monitor: 'all', searchForMissingAlbums: false } });
      for (let i = 0; i < 90 && !(await call<unknown[]>('GET', `album?artistId=${added.id}`)).length; i++) await sleep(1000);
      return { title: added.artistName, monitored: true, alias: ['musicbrainz', 'artist', mbid] };
    },
    exclude: (call) => call('POST', 'importlistexclusion', { foreignId: '8bfac288-ccc5-448d-9573-c33ea2aa5c30', artistName: 'Excluded Artist' }),
    read: readLidarr,
  },
];

// The apps test an indexer before saving it, so serve a minimal Torznab feed they can reach from their containers.
const indexer = createServer((req, res) => {
  res.setHeader('content-type', 'application/xml');
  const q = new URL(req.url!, 'http://x').searchParams;
  if (q.get('t') === 'caps') {
    const search = ['search', 'tv-search', 'movie-search', 'music-search'].map((t) => `<${t} available="yes" supportedParams="q"/>`).join('');
    return res.end(`<caps><searching>${search}</searching><categories>${[2000, 3000, 5000].map((c) => `<category id="${c}" name="c${c}"/>`).join('')}</categories></caps>`);
  }
  const at = new Date().toUTCString();
  const cat = (q.get('cat') ?? '2000').split(',')[0]!;
  const title = { 5000: 'Some.Show.S01E01.1080p.WEB-DL-GRP', 3000: 'Some Artist - Some Album (2001) [FLAC]' }[cat] ?? 'Some.Movie.2001.1080p.WEB-DL-GRP';
  res.end(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>${title}</title><guid>check-1</guid><pubDate>${at}</pubDate><size>1000000000</size>
    <link>http://127.0.0.1/check.torrent</link><enclosure url="http://127.0.0.1/check.torrent" length="1000000000" type="application/x-bittorrent"/>
    <torznab:attr name="infohash" value="0123456789abcdef0123456789abcdef01234567"/><torznab:attr name="seeders" value="10"/><torznab:attr name="category" value="${cat}"/></item></channel></rss>`);
}).listen(0);
const indexerUrl = `http://host.docker.internal:${(indexer.address() as AddressInfo).port}`;

const only = process.argv.slice(2);
let failed = 0;
for (const app of apps.filter((a) => !only.length || only.includes(a.name))) {
  const config = await mkdtemp(join(tmpdir(), `muse-${app.name}-`));
  const container = `muse-verify-${app.name}`;
  try {
    await chmod(config, 0o755);
    docker('run', '-d', '--rm', '--name', container, '--add-host=host.docker.internal:host-gateway', '-e', `PUID=${uid}`, '-e', `PGID=${gid}`, '-v', `${config}:/config`, '-p', `127.0.0.1::${app.port}`, `lscr.io/linuxserver/${app.name}:latest`);
    const url = `http://${docker('port', container, String(app.port)).split('\n')[0]}`;
    let apiKey = '';
    for (let i = 0; i < 120 && !apiKey; i++) {
      await sleep(1000);
      apiKey = /<ApiKey>(\w+)<\/ApiKey>/.exec(await readFile(join(config, 'config.xml'), 'utf8').catch(() => ''))?.[1] ?? '';
      if (apiKey && !(await fetch(`${url}/api/${app.api}/system/status`, { headers: { 'X-Api-Key': apiKey } }).then((r) => r.ok, () => false))) apiKey = '';
    }
    assert.ok(apiKey, `${app.name} did not start: ${docker('logs', '--tail', '20', container)}`);
    const call: Call = async (method, path, body) => {
      const res = await fetch(`${url}/api/${app.api}/${path}`, { method, headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      if (!res.ok) throw new Error(`${app.name} ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return res.json();
    };

    docker('exec', container, 'mkdir', '-p', app.folder);
    docker('exec', container, 'chown', 'abc:abc', app.folder);
    await call('POST', 'rootfolder', app.name === 'lidarr'
      ? { name: 'Music', path: app.folder, defaultQualityProfileId: 1, defaultMetadataProfileId: 1, defaultMonitorOption: 'all', defaultNewItemMonitorOption: 'all' }
      : { path: app.folder });
    const tag = (await call<{ id: number }>('POST', 'tag', { label: 'kids' })).id;
    const [profile] = await call<{ id: number; name: string }[]>('GET', 'qualityprofile');
    const metadataProfile = app.name === 'lidarr' ? (await call<{ id: number }[]>('GET', 'metadataprofile'))[0]!.id : undefined;
    await call('POST', 'indexer?forceSave=true', {
      name: 'Check indexer', implementation: 'Torznab', configContract: 'TorznabSettings', protocol: 'torrent', priority: 25, tags: [tag],
      enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true,
      fields: [{ name: 'baseUrl', value: indexerUrl }, { name: 'apiPath', value: '/api' }, { name: 'apiKey', value: SECRET }, { name: 'categories', value: [app.category] }],
    });
    const want = await app.add(call, { profile: profile!.id, metadataProfile, tag });
    await app.exclude(call);

    const plan = await app.read({ url, apiKey });
    assert.equal(plan.source.app, app.name);
    assert.equal(plan.works.filter((w) => w.kind !== 'album').length, 1, 'one title');
    const work = plan.works.find((w) => w.kind !== 'album')!;
    assert.equal(work.title, want.title);
    assert.equal(work.monitored, want.monitored, 'monitored state');
    assert.ok(work.aliases.some((a) => a.provider === want.alias[0] && a.namespace === want.alias[1] && a.value === want.alias[2]), `alias ${want.alias.join(':')} in ${JSON.stringify(work.aliases)}`);
    assert.deepEqual(work.tags, ['kids']);
    assert.equal(work.rootFolder?.replace(/\/$/, ''), app.folder);
    assert.equal(work.qualityProfileSourceId, profile!.id);
    assert.ok(plan.qualityProfiles.some((p) => p.sourceId === profile!.id && p.name === profile!.name), 'quality profile listed');
    if (app.name === 'sonarr') assert.ok(work.units!.some((u) => u.episode === 1 && u.season === 1), 'episodes read');
    if (app.name === 'lidarr') {
      assert.ok(plan.metadataProfiles?.length, 'metadata profiles read');
      const albums = plan.works.filter((w) => w.kind === 'album');
      assert.ok(albums.length && albums.every((al) => al.parent?.value === want.alias[2] && al.aliases[0]?.namespace === 'release_group'), 'albums under the artist');
    }
    assert.equal(plan.exclusions.length, 1, 'exclusion');
    assert.deepEqual(plan.rootFolders.map((r) => r.path.replace(/\/$/, '')), [app.folder]);

    // The API hides the indexer key; the app's own database fills it back in.
    const [indexer] = plan.indexers;
    assert.deepEqual(indexer?.settings.apiKey, { masked: true }, 'API masks the key');
    assert.ok(plan.warnings.some((w) => w.includes('Check indexer')), 'masked key is called out');
    const db = new DatabaseSync(join(config, `${app.name}.db`), { readOnly: true });
    const rows = db.prepare('select Id as id, Name as name, Implementation as implementation, Settings as settings from Indexers').all() as ConfigRow[];
    db.close();
    const filled = fillMaskedSecrets(plan, { indexers: rows });
    assert.equal(filled.indexers[0]!.settings.apiKey, SECRET, 'key filled from the database');
    assert.ok(!filled.warnings.some((w) => w.includes('Check indexer')));
    console.log(`ok   ${app.name} ${plan.source.version}: ${work.title}, ${work.units?.length ?? 0} units, ${plan.works.length} works, key filled from ${app.name}.db`);
  } catch (e) {
    failed++;
    console.error(`FAIL ${app.name}: ${e instanceof Error ? e.message : e}`);
  } finally {
    try { docker('rm', '-f', container); } catch { /* already gone */ }
    await removeDir(config);
  }
}
indexer.close();

// Seerr can't be filled through its API without a real Plex or Jellyfin sign-in, so let the real app create its
// database, then add rows to its actual tables and read the folder the way MUSE does. This checks our column names,
// and that Overseerr and Seerr are told apart.
const requestApps = [
  { name: 'overseerr', image: 'sctx/overseerr:latest' },
  { name: 'seerr', image: 'ghcr.io/seerr-team/seerr:latest' },
] as const;
for (const app of requestApps.filter((a) => !only.length || only.includes(a.name))) {
  const config = await mkdtemp(join(tmpdir(), `muse-${app.name}-`));
  const container = `muse-verify-${app.name}`;
  try {
    await chmod(config, 0o755);
    docker('run', '-d', '--name', container, '--user', `${uid}:${gid}`, '-v', `${config}:/app/config`, app.image);
    const file = join(config, 'db', 'db.sqlite3');
    let ready = false;
    for (let i = 0; i < 180 && !ready; i++) {
      await sleep(1000);
      ready = await readFile(join(config, 'settings.json'), 'utf8').then(() => true, () => false)
        && docker('logs', container).includes('Server ready');
    }
    assert.ok(ready, `${app.name} did not start: ${docker('logs', '--tail', '5', container)}`);
    docker('stop', container);

    const db = new DatabaseSync(file);
    // Inserts the given columns; any other NOT NULL column without a default gets a neutral value.
    const insert = (table: string, values: Record<string, unknown>) => {
      const cols = db.prepare(`pragma table_info("${table}")`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[];
      assert.ok(cols.length, `${app.name} has no ${table} table`);
      for (const k of Object.keys(values)) assert.ok(cols.some((c) => c.name === k), `${app.name} ${table} has no ${k} column`);
      const row = { ...values };
      for (const c of cols) if (c.notnull && c.dflt_value === null && !c.pk && !(c.name in row)) row[c.name] = /int|bool/i.test(c.type) ? 0 : /date/i.test(c.type) ? '2026-12-01 00:00:00' : '';
      const keys = Object.keys(row);
      db.prepare(`insert into "${table}" (${keys.map((k) => `"${k}"`).join(', ')}) values (${keys.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
    };
    insert('user', { id: 1, email: 'owner@example.com', plexId: 1234, plexUsername: 'owner', permissions: 2 });
    insert('media', { id: 1, tmdbId: 603, mediaType: 'movie', status: 5 });
    insert('media', { id: 2, tmdbId: 1396, tvdbId: 81189, mediaType: 'tv', status: 3 });
    insert('media_request', { id: 1, mediaId: 1, requestedById: 1, status: 2, type: 'movie', is4k: 0 });
    insert('media_request', { id: 2, mediaId: 2, requestedById: 1, status: 1, type: 'tv', is4k: 0 });
    insert('season_request', { requestId: 2, seasonNumber: 1, status: 1 });
    insert('issue', { id: 1, issueType: 2, status: 1, mediaId: 1, createdById: 1, problemSeason: 0, problemEpisode: 0 });
    insert('issue_comment', { issueId: 1, userId: 1, message: 'Audio is out of sync' });
    db.close();

    const plan = await readSeerrConfig(config);
    assert.equal(plan.source.app, app.name, 'Overseerr and Seerr told apart');
    assert.deepEqual(plan.users.map((u) => [u.sourceId, u.plexId, u.roles]), [[1, 1234, ['admin']]]);
    assert.deepEqual(plan.requests.map((r) => [r.kind, r.status, r.seasons ?? null, r.aliases.map((a) => `${a.provider}:${a.value}`)]),
      [['movie', 'available', null, ['tmdb:603']], ['series', 'pending', [1], ['tmdb:1396', 'tvdb:81189']]]);
    assert.deepEqual(plan.issues.map((i) => [i.kind, i.type, i.status, i.comments.map((c) => c.message)]), [['movie', 'audio', 'open', ['Audio is out of sync']]]);
    console.log(`ok   ${app.name}: ${plan.users.length} user, ${plan.requests.length} requests, ${plan.issues.length} issue read from its real database`);
  } catch (e) {
    failed++;
    console.error(`FAIL ${app.name}: ${e instanceof Error ? e.message : e}`);
  } finally {
    try { docker('rm', '-f', container); } catch { /* already gone */ }
    await removeDir(config);
  }
}
if (failed) process.exit(1);
