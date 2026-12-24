import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import {
  classifyDockerContainer,
  commonHostParent,
  computeMountMappings,
  discoverDockerStack,
  extractSingleTarFile,
  parseArrConfigXml,
  parseJackettConfigJson,
  parseNzbgetConf,
  parsePlexPreferencesXml,
  parseQbittorrentConf,
  parseSabnzbdIni,
  parseTransmissionSettings,
  resolvePeerUrl,
  type DockerContainerInspect,
  type DockerContainerSummary,
  type DockerTransport,
} from '../src/docker-discovery.ts';
import { migrate } from '../src/migrate.ts';
import { isSealed } from '../src/secrets.ts';

/** Build a valid POSIX ustar single-file tar archive buffer for testing Docker /archive extraction. */
function makeTar(filename: string, content: string, opts: { pax?: boolean } = {}): Buffer {
  const data = Buffer.from(content, 'utf8');
  const blocks: Buffer[] = [];

  const makeHeader = (name: string, size: number, typeflag: string): Buffer => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name.slice(0, 100), 0, 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
    hdr.write('00000000000\0', 136, 'ascii');
    hdr.write('        ', 148, 'ascii');
    hdr.write(typeflag, 156, 'ascii');
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    return hdr;
  };

  if (opts.pax) {
    const paxLine = `20 path=${filename}\n`;
    const paxData = Buffer.from(paxLine, 'utf8');
    blocks.push(makeHeader('PaxHeader/' + filename, paxData.length, 'x'));
    blocks.push(paxData);
    const pad = (512 - (paxData.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }

  blocks.push(makeHeader(filename, data.length, '0'));
  blocks.push(data);
  const pad = (512 - (data.length % 512)) % 512;
  if (pad) blocks.push(Buffer.alloc(pad, 0));
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('docker-discovery unit parsers & mount math', () => {
  it('extracts files from plain POSIX tar and PAX extended-header tar archives', () => {
    const xml = '<Config><ApiKey>radarr-secret-123</ApiKey><Port>7878</Port></Config>';
    const plain = extractSingleTarFile(makeTar('config.xml', xml));
    assert.equal(plain?.toString('utf8'), xml);

    const pax = extractSingleTarFile(makeTar('config.xml', xml, { pax: true }));
    assert.equal(pax?.toString('utf8'), xml);

    assert.equal(extractSingleTarFile(Buffer.alloc(10)), null);
  });

  it('parses *arr, Jackett, SABnzbd, NZBGet, qBittorrent, Transmission, and Plex configs', () => {
    const arr = parseArrConfigXml(
      `<Config><ApiKey>arrkey999</ApiKey><Port>8989</Port><UrlBase>/sonarr</UrlBase><InstanceName>My &amp; Sonarr</InstanceName></Config>`,
    );
    assert.deepEqual(arr, { apiKey: 'arrkey999', port: 8989, urlBase: '/sonarr', instanceName: 'My & Sonarr' });

    const jackett = parseJackettConfigJson(JSON.stringify({ APIKey: 'jack123', Port: 9117, BasePathOverride: '/jackett' }));
    assert.deepEqual(jackett, { apiKey: 'jack123', port: 9117, urlBase: '/jackett' });

    const sab = parseSabnzbdIni(`[misc]\napi_key = sabkey456\nport = 8085\nurl_base = /usenet\ncomplete_dir = /downloads/complete\n`);
    assert.deepEqual(sab, { apiKey: 'sabkey456', port: 8085, urlBase: '/usenet', completeDir: '/downloads/complete' });

    const nzb = parseNzbgetConf(`# comment\nControlUsername=nzbuser\nControlPassword=nzbpass\nControlPort=6789\nDestDir=/downloads\n`);
    assert.deepEqual(nzb, { username: 'nzbuser', password: 'nzbpass', port: 6789, destDir: '/downloads' });

    const qbt = parseQbittorrentConf(`[Preferences]\nWebUI\\Username=admin\nWebUI\\Port=8080\nWebUI\\LocalHostAuth=false\nWebUI\\AuthSubnetWhitelistEnabled=true\n`);
    assert.deepEqual(qbt, { username: 'admin', port: 8080, localHostAuth: false, whitelistEnabled: true, savePath: undefined });

    const tr = parseTransmissionSettings(JSON.stringify({
      'rpc-authentication-required': false,
      'rpc-username': 'truser',
      'rpc-port': 9091,
      'download-dir': '/downloads/complete',
    }));
    assert.deepEqual(tr, { authRequired: false, username: 'truser', port: 9091, downloadDir: '/downloads/complete' });

    const plex = parsePlexPreferencesXml(`<Preferences FriendlyName="Living &amp; Room Plex" ProcessedMachineIdentifier="mid-1" PlexOnlineToken="plex-tok-789"/>`);
    assert.deepEqual(plex, { token: 'plex-tok-789', friendlyName: 'Living & Room Plex', machineId: 'mid-1' });
  });

  it('mathematically computes exact mount mappings and real host-path missing mounts', () => {
    const museMounts = [
      { Type: 'bind', Source: '/mnt/user/data', Destination: '/media', RW: true },
      { Type: 'bind', Source: '/mnt/user/appdata/muse', Destination: '/config', RW: true },
    ];
    const radarrMounts = [
      { Type: 'bind', Source: '/mnt/user/data/movies', Destination: '/movies', RW: true },
      { Type: 'bind', Source: '/mnt/user/appdata/radarr', Destination: '/config', RW: true },
    ];
    const r = computeMountMappings(museMounts, radarrMounts);
    assert.equal(r.missingMounts.length, 0);
    assert.equal(r.mounts.length, 1);
    assert.deepEqual(r.mounts[0], {
      peerPath: '/movies',
      musePath: '/media/movies',
      hostSource: '/mnt/user/data/movies',
      mappingNeeded: true,
      sameHostVolume: true,
    });

    // Unmounted host path on SABnzbd generates exact real host path fix
    const sabMounts = [
      { Type: 'bind', Source: '/mnt/cache/usenet', Destination: '/downloads', RW: true },
    ];
    const s = computeMountMappings(museMounts, sabMounts);
    assert.equal(s.mounts.filter((m) => m.musePath).length, 0);
    assert.equal(s.mounts[0]?.musePath, null);
    assert.equal(s.missingMounts.length, 1);
    assert.equal(s.missingMounts[0]?.hostSource, '/mnt/cache/usenet');
    assert.equal(s.missingMounts[0]?.peerPath, '/downloads');
  });

  it('docker-entrypoint.sh passes POSIX sh syntax check and applies valid/invalid UMASK cleanly', async () => {
    if (process.platform === 'win32') return;
    const execFileAsync = promisify(execFile);
    const entrypoint = resolve(import.meta.dirname, '../../../docker-entrypoint.sh');
    await execFileAsync('sh', ['-n', entrypoint]);

    // Non-root execution applies UMASK and execs command directly.
    const { stdout: out027 } = await execFileAsync('sh', [entrypoint, 'sh', '-c', 'umask'], {
      env: { ...process.env, UMASK: '027' },
    });
    assert.equal(out027.trim().replace(/^0+/, ''), '27');

    // Invalid UMASK falls back cleanly to 002 with a warning on stderr.
    const { stdout: outBad, stderr: errBad } = await execFileAsync('sh', [entrypoint, 'sh', '-c', 'umask'], {
      env: { ...process.env, UMASK: 'bad' },
    });
    assert.equal(outBad.trim().replace(/^0+/, ''), '2');
    assert.match(errBad, /ignoring invalid UMASK/i);
  });

  it('handles Unraid Binhex/Hotio images, br0 macvlan IPs, Gluetun VPN sidecars, and safe commonHostParent', () => {
    // Unraid CA image classification
    assert.equal(classifyDockerContainer('binhex/arch-plexpass:latest', 'binhex-plexpass')?.kind, 'plex');
    assert.equal(classifyDockerContainer('binhex/arch-qbittorrentvpn:latest', 'binhex-qbittorrentvpn')?.kind, 'qbittorrent');
    assert.equal(classifyDockerContainer('binhex/arch-sabnzbdvpn:latest', 'binhex-sabnzbdvpn')?.kind, 'sabnzbd');
    assert.equal(classifyDockerContainer('haugene/transmission-openvpn:latest', 'transmission-vpn')?.kind, 'transmission');
    assert.equal(classifyDockerContainer('ghcr.io/hotio/sonarr:release', 'sonarr')?.kind, 'sonarr');
    assert.equal(classifyDockerContainer('qmcgaw/gluetun:latest', 'gluetun'), null);

    // commonHostParent MUST NEVER recommend mounting all of Unraid /mnt/user or /mnt/cache or Synology /volume1
    assert.equal(commonHostParent(['/mnt/user/movies', '/mnt/user/downloads']), null);
    assert.equal(commonHostParent(['/mnt/cache/movies', '/mnt/cache/downloads']), null);
    assert.equal(commonHostParent(['/volume1/movies', '/volume1/downloads']), null);
    // Shared Unraid data share (/mnt/user/data) IS safe & ideal
    assert.equal(commonHostParent(['/mnt/user/data/movies', '/mnt/user/data/downloads']), '/mnt/user/data');

    // Unraid br0 macvlan shared network resolves by static LAN IP (no Docker DNS on macvlan!)
    const selfBr0: DockerContainerInspect = {
      Id: 'self1',
      Name: '/Muse360',
      NetworkSettings: { Networks: { br0: { IPAddress: '192.168.1.40' } } },
    };
    const plexBr0: DockerContainerInspect = {
      Id: 'plex1',
      Name: '/binhex-plexpass',
      NetworkSettings: { Networks: { br0: { IPAddress: '192.168.1.50' } } },
    };
    const br0Res = resolvePeerUrl(selfBr0, plexBr0, 32400);
    assert.equal(br0Res.url, 'http://192.168.1.50:32400');
    assert.equal(br0Res.networkStatus, 'shared-network');

    // VPN sidecar (--net=container:gluetun) resolves via the parent gluetun container's network stack!
    const selfBridge: DockerContainerInspect = {
      Id: 'self2',
      Name: '/Muse360',
      NetworkSettings: { Networks: { proxynet: { IPAddress: '172.18.0.2' } } },
    };
    const qbtVpn: DockerContainerInspect = {
      Id: 'qbt1',
      Name: '/qbittorrent',
      HostConfig: { NetworkMode: 'container:gluetun-id' },
      NetworkSettings: { Networks: {} },
    };
    const gluetun: DockerContainerInspect = {
      Id: 'gluetun-id',
      Name: '/gluetun',
      NetworkSettings: { Networks: { proxynet: { IPAddress: '172.18.0.9' } } },
    };
    const vpnRes = resolvePeerUrl(selfBridge, qbtVpn, 8080, undefined, gluetun);
    assert.equal(vpnRes.url, 'http://gluetun:8080');
    assert.equal(vpnRes.networkStatus, 'shared-network');
  });
});

describe('docker-discovery & 1-click auto-config routes', () => {
  const dbUrl = process.env.DATABASE_URL ?? 'postgres://muse:muse@127.0.0.1:54329/muse';
  let schema: string;
  let db: pg.Pool;
  let tmpRoot: string;
  let prevHost: string | undefined;

  before(async () => {
    prevHost = process.env.MUSE_DOCKER_HOST;
    delete process.env.MUSE_DOCKER_HOST;
    schema = `docker_disc_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const setup = new pg.Client({ connectionString: dbUrl });
    await setup.connect();
    await setup.query(`create schema ${schema}`);
    await setup.query(`set search_path to ${schema}, public`);
    await migrate(setup);
    await setup.end();
    db = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public` });
    tmpRoot = await mkdtemp(join(tmpdir(), 'muse-docker-disc-'));
    await mkdir(join(tmpRoot, 'movies'), { recursive: true });
    await mkdir(join(tmpRoot, 'downloads'), { recursive: true });
  });

  after(async () => {
    if (prevHost === undefined) delete process.env.MUSE_DOCKER_HOST;
    else process.env.MUSE_DOCKER_HOST = prevHost;
    await db.end();
    const drop = new pg.Client({ connectionString: dbUrl });
    await drop.connect();
    await drop.query(`drop schema if exists ${schema} cascade`);
    await drop.end();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.query(`truncate table root_folder, media_server, indexer, download_client, import_queue, setting, activity, app_user cascade`);
  });

  function buildFakeDockerTransport(): DockerTransport {
    const containers: DockerContainerSummary[] = [
      { Id: 'self-muse-id', Names: ['/muse'], Image: 'ghcr.io/adamtaylor152/muse:latest', State: 'running' },
      { Id: 'radarr-id', Names: ['/radarr'], Image: 'lscr.io/linuxserver/radarr:latest', State: 'running' },
      { Id: 'prowlarr-id', Names: ['/prowlarr'], Image: 'lscr.io/linuxserver/prowlarr:latest', State: 'running' },
      { Id: 'sabnzbd-id', Names: ['/sabnzbd'], Image: 'lscr.io/linuxserver/sabnzbd:latest', State: 'running' },
      { Id: 'qbt-id', Names: ['/qbittorrent'], Image: 'lscr.io/linuxserver/qbittorrent:latest', State: 'running' },
      { Id: 'plex-id', Names: ['/plex'], Image: 'lscr.io/linuxserver/plex:latest', State: 'running' },
      { Id: 'tr-id', Names: ['/transmission'], Image: 'lscr.io/linuxserver/transmission:latest', State: 'running' },
    ];

    const inspects: Record<string, DockerContainerInspect> = {
      'self-muse-id': {
        Id: 'self-muse-id',
        Name: '/muse',
        Config: { Hostname: 'self-muse-id', Image: 'ghcr.io/adamtaylor152/muse:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.2', Gateway: '172.20.0.1' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/user/data', Destination: tmpRoot, RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/muse', Destination: '/config', RW: true },
        ],
      },
      'radarr-id': {
        Id: 'radarr-id',
        Name: '/radarr',
        Config: { Image: 'lscr.io/linuxserver/radarr:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.3' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/user/data/movies', Destination: '/movies', RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/radarr', Destination: '/config', RW: true },
        ],
      },
      'prowlarr-id': {
        Id: 'prowlarr-id',
        Name: '/prowlarr',
        Config: { Image: 'lscr.io/linuxserver/prowlarr:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.4' } } },
        Mounts: [{ Type: 'bind', Source: '/mnt/user/appdata/prowlarr', Destination: '/config', RW: true }],
      },
      'sabnzbd-id': {
        Id: 'sabnzbd-id',
        Name: '/sabnzbd',
        Config: { Image: 'lscr.io/linuxserver/sabnzbd:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.5' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/user/data/downloads', Destination: '/downloads', RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/sabnzbd', Destination: '/config', RW: true },
        ],
      },
      'qbt-id': {
        Id: 'qbt-id',
        Name: '/qbittorrent',
        Config: { Image: 'lscr.io/linuxserver/qbittorrent:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.6' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/user/data/downloads', Destination: '/data/torrents', RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/qbt', Destination: '/config', RW: true },
        ],
      },
      'plex-id': {
        Id: 'plex-id',
        Name: '/plex',
        Config: { Image: 'lscr.io/linuxserver/plex:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.7' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/user/data/movies', Destination: '/data/movies', RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/plex', Destination: '/config', RW: true },
        ],
      },
      'tr-id': {
        Id: 'tr-id',
        Name: '/transmission',
        Config: { Image: 'lscr.io/linuxserver/transmission:latest' },
        NetworkSettings: { Networks: { media_net: { IPAddress: '172.20.0.8' } } },
        Mounts: [
          { Type: 'bind', Source: '/mnt/cache/unmounted-torrents', Destination: '/watch', RW: true },
          { Type: 'bind', Source: '/mnt/user/appdata/tr', Destination: '/config', RW: true },
        ],
      },
    };

    const archives: Record<string, Buffer> = {
      '/containers/radarr-id/archive?path=%2Fconfig%2Fconfig.xml': makeTar(
        'config.xml',
        '<Config><ApiKey>RADARR_TOP_SECRET_KEY</ApiKey><Port>7878</Port><InstanceName>Radarr 4K</InstanceName></Config>',
      ),
      '/containers/prowlarr-id/archive?path=%2Fconfig%2Fconfig.xml': makeTar(
        'config.xml',
        '<Config><ApiKey>PROWLARR_TOP_SECRET_KEY</ApiKey><Port>9696</Port></Config>',
      ),
      '/containers/sabnzbd-id/archive?path=%2Fconfig%2Fsabnzbd.ini': makeTar(
        'sabnzbd.ini',
        '[misc]\napi_key = SAB_TOP_SECRET_KEY\nport = 8080\n',
      ),
      '/containers/qbt-id/archive?path=%2Fconfig%2FqBittorrent%2FqBittorrent.conf': makeTar(
        'qBittorrent.conf',
        '[Preferences]\nWebUI\\Username=qbtadmin\nWebUI\\Port=8080\nWebUI\\LocalHostAuth=true\n',
      ),
      '/containers/plex-id/archive?path=%2Fconfig%2FLibrary%2FApplication%20Support%2FPlex%20Media%20Server%2FPreferences.xml': makeTar(
        'Preferences.xml',
        '<Preferences FriendlyName="Home Plex" PlexOnlineToken="PLEX_TOP_SECRET_TOKEN"/>',
      ),
      '/containers/tr-id/archive?path=%2Fconfig%2Fsettings.json': makeTar(
        'settings.json',
        JSON.stringify({ 'rpc-authentication-required': true, 'rpc-username': 'truser', 'rpc-port': 9091 }),
      ),
    };

    return {
      async getJson<T>(path: string): Promise<T> {
        if (path === '/containers/json') return containers as T;
        const m = /^\/containers\/([^/]+)\/json$/.exec(path);
        if (m && inspects[decodeURIComponent(m[1]!)]) return inspects[decodeURIComponent(m[1]!)] as T;
        throw new Error(`Unexpected Docker API GET ${path}`);
      },
      async getBuffer(path: string): Promise<Buffer | null> {
        return archives[path] ?? null;
      },
    };
  }

  function buildFakeAppFetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      // Prowlarr API
      if (url.startsWith('http://prowlarr:9696/api/v1/')) {
        assert.equal(headers.get('x-api-key'), 'PROWLARR_TOP_SECRET_KEY');
        if (url.endsWith('/system/status')) return Response.json({ version: '1.25.0' });
        if (url.endsWith('/indexer')) {
          return Response.json([
            { id: 1, name: 'NZBExample', protocol: 'usenet', enable: true, priority: 20, appProfileId: 1, fields: [] },
            { id: 2, name: 'trackerone', protocol: 'torrent', enable: true, priority: 25, appProfileId: 1, fields: [] },
          ]);
        }
        if (url.endsWith('/appprofile') || url.endsWith('/indexerstatus') || url.endsWith('/health')) return Response.json([]);
      }

      // SABnzbd API
      if (url.startsWith('http://sabnzbd:8080/api')) {
        assert.ok(url.includes('apikey=SAB_TOP_SECRET_KEY'), `Missing SAB API key in ${url}`);
        if (url.includes('mode=version')) return Response.json({ version: '4.3.2' });
        if (url.includes('mode=auth')) return Response.json({ auth: 'apikey' });
        if (url.includes('mode=get_config')) {
          return Response.json({
            config: {
              misc: { complete_dir: '/downloads', history_retention: '' },
              categories: [{ name: 'muse', dir: '/downloads' }],
              servers: [{ name: 'news', enable: 1 }],
            },
          });
        }
        if (url.includes('mode=queue')) return Response.json({ queue: { paused: false, diskspace1: '100', slots: [] } });
        if (url.includes('mode=warnings')) return Response.json({ warnings: [] });
      }

      // qBittorrent API
      if (url.startsWith('http://qbittorrent:8080/api/v2/')) {
        if (url.endsWith('/auth/login')) {
          const body = String(init?.body ?? '');
          assert.ok(body.includes('username=qbtadmin') && body.includes('password=qbt-pass-123'));
          return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=mock-sid; path=/' } });
        }
        if (url.endsWith('/app/version')) return new Response('v5.0.1');
        if (url.endsWith('/app/webapiVersion')) return new Response('2.11.2');
        if (url.endsWith('/app/preferences')) {
          return Response.json({ save_path: '/data/torrents', max_ratio_enabled: false, max_seeding_time_enabled: false });
        }
        if (url.endsWith('/torrents/categories')) return Response.json({ muse: { name: 'muse', savePath: '/data/torrents' } });
        if (url.endsWith('/sync/maindata')) return Response.json({ server_state: { free_space_on_disk: 50_000_000_000 } });
      }

      // Radarr API
      if (url.startsWith('http://radarr:7878/api/v3/')) {
        assert.equal(headers.get('x-api-key'), 'RADARR_TOP_SECRET_KEY');
        if (url.endsWith('/system/status')) return Response.json({ version: '5.14.0', instanceName: 'Radarr 4K' });
        if (url.endsWith('/rootfolder')) return Response.json([{ id: 1, path: '/movies' }]);
        if (url.endsWith('/movie')) return Response.json([{ id: 1, title: 'Dune', hasFile: true }]);
        if (url.endsWith('/qualityprofile')) return Response.json([{ id: 1, name: 'HD-1080p' }]);
        if (url.endsWith('/customformat') || url.endsWith('/tag') || url.endsWith('/indexer') || url.endsWith('/downloadclient') || url.endsWith('/remotepathmapping')) {
          return Response.json([]);
        }
        if (url.includes('/exclusions/paged')) return Response.json({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;
  }

  it('discovers sibling containers without leaking secrets and executes 1-click auto-config end-to-end', async () => {
    // Match osHostname fallback by using discoverDockerStack through buildApp with container hostname matching?
    // Since findSelfContainer matches hostname OR muse image name ('ghcr.io/adamtaylor152/muse:latest'), it finds self-muse-id automatically!
    const app = await buildApp({
      db,
      fetch: buildFakeAppFetch(),
      dockerTransport: buildFakeDockerTransport(),
    });
    try {
      // 1. Discover Docker stack
      const discRes = await app.inject({ method: 'GET', url: '/api/system/docker-discover' });
      assert.equal(discRes.statusCode, 200);
      const rawBody = discRes.body;
      // Secrets MUST NEVER leak to the browser!
      assert.ok(!rawBody.includes('RADARR_TOP_SECRET_KEY'), 'Radarr API key leaked!');
      assert.ok(!rawBody.includes('PROWLARR_TOP_SECRET_KEY'), 'Prowlarr API key leaked!');
      assert.ok(!rawBody.includes('SAB_TOP_SECRET_KEY'), 'SABnzbd API key leaked!');
      assert.ok(!rawBody.includes('PLEX_TOP_SECRET_TOKEN'), 'Plex token leaked!');

      const disc = discRes.json() as {
        available: boolean;
        selfContainer: { id: string } | null;
        apps: {
          containerId: string;
          kind: string;
          url: string | null;
          authStatus: string;
          extractedUsername?: string;
          mounts: { peerPath: string; musePath: string | null; mappingNeeded: boolean }[];
          missingMounts: { hostSource: string; peerPath: string }[];
          readyForAutoConfig: boolean;
        }[];
        dockerComposeFixes: { title: string; composeSnippet: string }[];
      };

      assert.equal(disc.available, true);
      assert.equal(disc.selfContainer?.id, 'self-muse-id');
      assert.equal(disc.apps.length, 6);

      const radarr = disc.apps.find((a) => a.kind === 'radarr')!;
      assert.equal(radarr.url, 'http://radarr:7878');
      assert.equal(radarr.authStatus, 'key-extracted');
      assert.equal(radarr.readyForAutoConfig, true);
      assert.equal(radarr.mounts[0]?.peerPath, '/movies');
      assert.equal(radarr.mounts[0]?.musePath, join(tmpRoot, 'movies'));

      const qbt = disc.apps.find((a) => a.kind === 'qbittorrent')!;
      assert.equal(qbt.authStatus, 'needs-password');
      assert.equal(qbt.extractedUsername, 'qbtadmin');
      assert.equal(qbt.mounts[0]?.peerPath, '/data/torrents');
      assert.equal(qbt.mounts[0]?.musePath, join(tmpRoot, 'downloads'));

      const tr = disc.apps.find((a) => a.kind === 'transmission')!;
      assert.equal(tr.missingMounts[0]?.hostSource, '/mnt/cache/unmounted-torrents');
      assert.ok(disc.dockerComposeFixes.some((f) => f.composeSnippet.includes('/mnt/cache/unmounted-torrents')));

      // 2. Run 1-click Auto-Config for Prowlarr, SABnzbd, qBittorrent (with password override), Plex, and Radarr
      const autoRes = await app.inject({
        method: 'POST',
        url: '/api/system/docker-autoconfig',
        payload: {
          containerIds: ['prowlarr-id', 'sabnzbd-id', 'qbt-id', 'plex-id', 'radarr-id'],
          overrides: {
            'qbt-id': { username: 'qbtadmin', password: 'qbt-pass-123' },
          },
          enqueueImports: false,
        },
      });
      assert.equal(autoRes.statusCode, 200, autoRes.body);
      const auto = autoRes.json() as {
        results: { containerId: string; status: string; pathMappingsAdded?: number; rootFoldersMapped?: number }[];
        summary: { configured: number; staged: number; pathMappingsAdded: number; indexersAdded: number; failed: number };
      };

      assert.equal(auto.summary.failed, 0, JSON.stringify(auto.results));
      assert.equal(auto.summary.configured, 4); // Prowlarr, SABnzbd, qBittorrent, Plex
      assert.equal(auto.summary.staged, 1); // Radarr
      assert.equal(auto.summary.indexersAdded, 2);
      assert.equal(auto.summary.pathMappingsAdded, 2); // SABnzbd + qBittorrent

      // Verify indexers were imported
      const idx = await db.query<{ name: string }>(`select name from indexer order by name`);
      assert.deepEqual(idx.rows.map((r) => r.name), ['NZBExample', 'trackerone']);

      // Verify download clients connected & path mappings auto-created
      const clients = await db.query<{ implementation: string; enabled: boolean }>(`select implementation, enabled from download_client order by implementation`);
      assert.deepEqual(clients.rows, [
        { implementation: 'qbittorrent', enabled: true },
        { implementation: 'sabnzbd', enabled: true },
      ]);
      const mappingsRes = await db.query<{ value: { remote: string; local: string }[] }>(`select value from setting where key = 'pathMappings'`);
      const maps = mappingsRes.rows[0]?.value ?? [];
      assert.equal(maps.length, 2);
      assert.ok(maps.some((m) => m.remote === '/downloads' && m.local === join(tmpRoot, 'downloads')));
      assert.ok(maps.some((m) => m.remote === '/data/torrents' && m.local === join(tmpRoot, 'downloads')));

      // Verify Plex connected with computed folder mapping
      const plexRow = await db.query<{ kind: string; settings: { url: string; folders?: { from: string; to: string }[] } }>(`select kind, settings from media_server`);
      assert.equal(plexRow.rows[0]?.kind, 'plex');
      assert.deepEqual(plexRow.rows[0]?.settings.folders, [{ from: join(tmpRoot, 'movies'), to: '/data/movies' }]);

      // Verify Radarr staged with mathematically computed rootFolderMap and sealed secret in raw DB text
      const stagedRes = await app.inject({ method: 'GET', url: '/api/import/staged' });
      assert.equal(stagedRes.statusCode, 200);
      const staged = stagedRes.json() as { items: { app: string; rootFolderMap?: Record<string, string> }[] };
      assert.equal(staged.items.length, 1);
      assert.equal(staged.items[0]?.app, 'radarr');
      assert.deepEqual(staged.items[0]?.rootFolderMap, { '/movies': join(tmpRoot, 'movies') });

      const rawStagedRow = await db.query<{ raw: string }>(`select value::text as raw from setting where key = 'importQueue.staged'`);
      assert.ok(!rawStagedRow.rows[0]!.raw.includes('RADARR_TOP_SECRET_KEY'), 'Staged API key must be sealed at rest!');
      const parsedRaw = JSON.parse(rawStagedRow.rows[0]!.raw) as { config: { apiKey: string } }[];
      assert.equal(isSealed(parsedRaw[0]!.config.apiKey), true);

      // Verify onboarding environment exposes dockerAvailable when transport is present
      const onbRes = await app.inject({ method: 'GET', url: '/api/system/onboarding' });
      assert.equal(onbRes.statusCode, 200);
      const onb = onbRes.json() as { environment: { dockerAvailable?: boolean } };
      assert.equal(onb.environment.dockerAvailable, true);
    } finally {
      await app.close();
    }
  });

  it('discovers Unraid Binhex PlexPass, Gluetun VPN sidecar, and flags /mnt/user vs /mnt/cache hardlink mismatch', async () => {
    const containers: DockerContainerSummary[] = [
      { Id: 'muse-unraid', Names: ['/Muse360'], Image: 'ghcr.io/adamtaylor152/muse:latest', State: 'running' },
      { Id: 'gluetun-1', Names: ['/gluetun'], Image: 'qmcgaw/gluetun:latest', State: 'running' },
      { Id: 'qbt-vpn', Names: ['/qbittorrent'], Image: 'lscr.io/linuxserver/qbittorrent:latest', State: 'running' },
      { Id: 'plex-binhex', Names: ['/binhex-plexpass'], Image: 'binhex/arch-plexpass:latest', State: 'running' },
      { Id: 'sab-cache', Names: ['/binhex-sabnzbdvpn'], Image: 'binhex/arch-sabnzbdvpn:latest', State: 'running' },
    ];
    const inspects: Record<string, DockerContainerInspect> = {
      'muse-unraid': {
        Id: 'muse-unraid',
        Name: '/Muse360',
        Config: { Image: 'ghcr.io/adamtaylor152/muse:latest' },
        NetworkSettings: { Networks: { proxynet: { IPAddress: '172.18.0.2', Gateway: '172.18.0.1' } } },
        Mounts: [{ Type: 'bind', Source: '/mnt/user/data', Destination: '/media', RW: true }],
      },
      'gluetun-1': {
        Id: 'gluetun-1',
        Name: '/gluetun',
        NetworkSettings: { Networks: { proxynet: { IPAddress: '172.18.0.3' } } },
      },
      'qbt-vpn': {
        Id: 'qbt-vpn',
        Name: '/qbittorrent',
        HostConfig: { NetworkMode: 'container:gluetun-1' },
        NetworkSettings: { Networks: {} },
        Mounts: [{ Type: 'bind', Source: '/mnt/user/data/torrents', Destination: '/downloads', RW: true }],
      },
      'plex-binhex': {
        Id: 'plex-binhex',
        Name: '/binhex-plexpass',
        NetworkSettings: { Networks: { br0: { IPAddress: '192.168.1.50' } } },
        Mounts: [{ Type: 'bind', Source: '/mnt/user/data/movies', Destination: '/media/movies', RW: true }],
      },
      'sab-cache': {
        Id: 'sab-cache',
        Name: '/binhex-sabnzbdvpn',
        NetworkSettings: { Networks: { proxynet: { IPAddress: '172.18.0.5' } } },
        Mounts: [{ Type: 'bind', Source: '/mnt/cache/data/usenet', Destination: '/data', RW: true }],
      },
    };
    const archives: Record<string, Buffer> = {
      '/containers/plex-binhex/archive?path=%2Fconfig%2FPlex%20Media%20Server%2FPreferences.xml': makeTar(
        'Preferences.xml',
        '<Preferences FriendlyName="Unraid Plex" PlexOnlineToken="UNRAID_PLEX_SECRET"/>',
      ),
      '/containers/sab-cache/archive?path=%2Fconfig%2Fsabnzbd.ini': makeTar(
        'sabnzbd.ini',
        '[misc]\napi_key = UNRAID_SAB_SECRET\nport = 8080\n',
      ),
    };
    const transport: DockerTransport = {
      async getJson<T>(path: string): Promise<T> {
        if (path === '/containers/json') return containers as T;
        const m = /^\/containers\/([^/]+)\/json$/.exec(path);
        if (m && inspects[decodeURIComponent(m[1]!)]) return inspects[decodeURIComponent(m[1]!)] as T;
        throw new Error(`Unexpected GET ${path}`);
      },
      async getBuffer(path: string): Promise<Buffer | null> {
        return archives[path] ?? null;
      },
    };

    const report = await discoverDockerStack(db, { transport, selfHostname: 'muse-unraid' });
    assert.equal(report.available, true);
    const qbt = report.apps.find((a) => a.kind === 'qbittorrent')!;
    assert.equal(qbt.url, 'http://gluetun:8080');
    assert.equal(qbt.networkStatus, 'shared-network');
    assert.equal(qbt.mounts[0]?.musePath, '/media/torrents');

    const plex = report.apps.find((a) => a.kind === 'plex')!;
    assert.equal(plex.name, 'Unraid Plex');
    assert.equal(plex.authStatus, 'key-extracted');
    assert.equal(plex.url, 'http://192.168.1.50:32400');

    // Flags /mnt/user vs /mnt/cache mismatch AND br0 custom network guidance
    assert.ok(report.dockerComposeFixes.some((f) => f.title.includes('/mnt/user vs /mnt/cache')));
    assert.ok(report.dockerComposeFixes.some((f) => f.title.includes('br0')));
  });
});
