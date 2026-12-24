// Remote access by direct connection: Muse asks the home router for a port and keeps it, works out whether the home
// can be reached from outside at all, and says so in plain words on Settings, Network. Nothing is relayed: when a
// home has no public address the answer is to say so and point at Tailscale or a reverse proxy.
//
// Two things here need Muse's cloud, and both are only the asking half (the service that answers is not in this
// repository): a reachability test, because only something outside the home can tell whether the door is open, and
// address registration, so an app away from home can find the server. Registration is off until the owner turns it on.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { can } from './auth.ts';
import { addressKind, localAddresses, openPort, type AddressKind, type Mapping } from './port-mapping.ts';
import { getSetting, setSetting } from './jobs.ts';

type Settings = { portMapping: boolean; externalPort: number | null; register: boolean };
type Counts = { tests: number; failed: number; lastFailure: { at: string; reason: string } | null };
type Test = { at: string; reachable: boolean | null; address: string | null; reason: string | null };
type State = 'off' | 'reachable' | 'open' | 'no-public-address' | 'no-router' | 'local-only';

const LIFETIME_SEC = 2 * 60 * 60;
const RENEW_MS = 30 * 60_000; // well inside the lifetime, and soon enough to notice a router that restarted
const REGISTER_MS = 6 * 60 * 60_000;

const HELP_NO_ADDRESS = 'Use Tailscale on this computer and on your devices, or a reverse proxy on a server that has a public address.';
const SAY: Record<State, (s: { port: number; address: string | null; kind: AddressKind }) => { message: string; help: string | null }> = {
  off: () => ({ message: 'Muse is not asking your router for a port.', help: null }),
  'local-only': () => ({ message: 'Muse only accepts connections from this computer, so nothing outside can reach it.', help: 'Set HOST to 0.0.0.0 (the Docker image already does) and restart Muse.' }),
  'no-router': () => ({
    message: 'Your router did not answer. Automatic port opening (UPnP, NAT-PMP or PCP) may be turned off on it, or Muse is running in Docker without host networking.',
    help: 'Turn UPnP on in your router, or forward a port to this computer by hand and enter it below. In Docker, use host networking or publish the port and forward it by hand.',
  }),
  'no-public-address': ({ kind }) => ({
    message: kind === 'carrier'
      ? 'Your router opened the port, but your home has no public address: your internet provider shares one address between several customers. Connections from outside cannot reach Muse directly.'
      : 'Your router opened the port, but it sits behind another router and has no public address of its own. Connections from outside cannot reach Muse directly.',
    help: HELP_NO_ADDRESS,
  }),
  open: ({ port, address }) => ({ message: `Your router is passing port ${port} to Muse${address ? ` at ${address}` : ''}. It has not been tested from outside yet.`, help: null }),
  reachable: ({ port, address }) => ({ message: `Muse can be reached directly from outside${address ? ` at ${address}` : ''}, port ${port}.`, help: null }),
};

export type RemoteAccess = ReturnType<typeof remoteAccess>;

/**
 * Keeps the router's port open and knows what the outside can reach. `port` and `host` are what Muse listens on.
 * With `background`, the port is renewed and the address registered on a timer; without it (tests) nothing runs
 * until asked.
 */
export function remoteAccess(db: pg.Pool, { agg, port = Number(process.env.PORT ?? 4000), host = process.env.HOST ?? '127.0.0.1', background = false, open = openPort, addresses = localAddresses, serverId, log = console.error }: {
  agg?: Aggregator; port?: number; host?: string; background?: boolean; open?: typeof openPort; addresses?: typeof localAddresses;
  serverId?: () => Promise<string>; log?: (msg: string) => void;
} = {}) {
  let mapping: Mapping | null = null;
  let ipv6Opened = false;
  let checkedAt: string | null = null;
  let lastTest: Test | null = null;
  let registered: { at: string; ok: boolean; error: string | null } | null = null;
  let pending: { nonce: string; until: number } | null = null;
  let busy: Promise<void> | undefined;

  const settings = async (): Promise<Settings> => ({ portMapping: false, externalPort: null, register: false, ...((await getSetting<Partial<Settings>>(db, 'remoteAccess')) ?? {}) });
  const counts = async (): Promise<Counts> => ({ tests: 0, failed: 0, lastFailure: null, ...((await getSetting<Partial<Counts>>(db, 'remoteAccess.tests')) ?? {}) });
  const localOnly = () => ['127.0.0.1', 'localhost', '::1'].includes(host);

  /** Ask the router for the port (or give it back when the setting is off). One at a time. */
  const refresh = () => (busy ??= (async () => {
    const s = await settings();
    const { lan, ipv6 } = addresses();
    checkedAt = new Date().toISOString();
    if (!lan || localOnly()) { mapping = null; ipv6Opened = false; return; }
    if (!s.portMapping) {
      if (mapping) await open({ lan, internalPort: port, externalPort: mapping.externalPort, lifetimeSec: 0 }).catch(() => undefined);
      mapping = null;
      ipv6Opened = false;
      return;
    }
    const got = await open({ lan, internalPort: port, externalPort: mapping?.externalPort ?? s.externalPort ?? port, lifetimeSec: LIFETIME_SEC, ipv6: ipv6[0] });
    if (got.mapping?.externalPort !== mapping?.externalPort || got.mapping?.externalAddress !== mapping?.externalAddress) lastTest = null; // a new door has not been tried
    ({ mapping, ipv6Opened } = got);
  })().catch((err) => log(`Remote access: the router could not be asked (${(err as Error).message})`)).finally(() => { busy = undefined; }));

  const status = async () => {
    const [s, c] = await Promise.all([settings(), counts()]);
    const { lan, ipv6 } = addresses();
    const kind = addressKind(mapping?.externalAddress);
    // A port forwarded by hand counts as open: only a test from outside can say more.
    const externalPort = mapping?.externalPort ?? s.externalPort;
    const state: State = localOnly() ? 'local-only'
      : lastTest?.reachable ? 'reachable'
      : mapping ? (kind === 'private' || kind === 'carrier' ? 'no-public-address' : 'open')
      : s.portMapping ? 'no-router'
      : s.externalPort ? 'open' : 'off';
    const address = lastTest?.reachable ? lastTest.address : kind === 'public' ? mapping!.externalAddress : null;
    return {
      settings: s, cloud: Boolean(agg), state, ...SAY[state]({ port: externalPort ?? port, address, kind }),
      port, lan, checkedAt,
      mapping: mapping && { protocol: mapping.protocol, externalPort: mapping.externalPort, externalAddress: mapping.externalAddress },
      ipv6: { addresses: ipv6, firewallOpened: ipv6Opened },
      test: lastTest, tests: c, registered,
    };
  };

  /** Ask Muse's cloud to connect back to this server, and remember the answer. Failures are counted here, on this server only. */
  const test = async (): Promise<Test> => {
    await refresh();
    const s = await settings();
    const externalPort = mapping?.externalPort ?? s.externalPort ?? port;
    const at = new Date().toISOString();
    if (!agg) return (lastTest = { at, reachable: null, address: null, reason: 'Muse’s cloud is turned off on this server, so nothing outside can test the connection.' });
    const nonce = randomBytes(18).toString('base64url');
    pending = { nonce, until: Date.now() + 60_000 };
    let answer: { reachable?: boolean; address?: string; reason?: string };
    try {
      // The cloud connects to the address this request came from (and to the IPv6 addresses listed, if they share its
      // network), asks for /api/auth/reachability/<nonce>, and reports whether Muse answered.
      answer = await agg.json('/v1/remote/reachability', { port: externalPort, nonce, ipv6: addresses().ipv6.slice(0, 4) }, { timeoutMs: 20_000 });
    } catch (err) {
      pending = null;
      // Not a verdict on the home's connection: the test itself could not be run.
      return (lastTest = { at, reachable: null, address: null, reason: /\b404\b/.test((err as Error).message) ? 'Muse’s cloud cannot run this test yet.' : 'Muse’s cloud could not be reached to run the test. Try again in a minute.' });
    }
    pending = null;
    const reachable = answer.reachable === true;
    const why = String(answer.reason ?? 'Nothing answered on that port.').slice(0, 300);
    const reason = reachable ? null : why;
    const c = await counts();
    await setSetting(db, 'remoteAccess.tests', { tests: c.tests + 1, failed: c.failed + (reachable ? 0 : 1), lastFailure: reachable ? c.lastFailure : { at, reason: why } } satisfies Counts);
    return (lastTest = { at, reachable, address: reachable && typeof answer.address === 'string' ? answer.address.slice(0, 64) : null, reason });
  };

  /** Tell Muse's cloud where this server is, so a paired app away from home can find it. Only when the owner turned it on. */
  const register = async () => {
    const s = await settings();
    if (!agg || !serverId || !s.register) return;
    const externalPort = mapping?.externalPort ?? s.externalPort;
    const at = new Date().toISOString();
    try {
      // The IPv4 address is not sent: the cloud uses the one the request arrives from, so a server cannot register someone else's.
      await agg.json('/v1/remote/address', { serverId: await serverId(), port: externalPort ?? null, ipv6: addresses().ipv6.slice(0, 4), reachable: lastTest?.reachable ?? null });
      registered = { at, ok: true, error: null };
    } catch (err) {
      registered = { at, ok: false, error: /\b404\b/.test((err as Error).message) ? 'Muse’s cloud does not keep addresses yet.' : 'Muse’s cloud could not be reached.' };
    }
  };
  /** Take this server's address out of Muse's cloud. */
  const unregister = async () => {
    registered = null;
    if (agg && serverId) await agg.json('/v1/remote/address', { serverId: await serverId(), remove: true }).catch(() => undefined);
  };

  if (background) {
    void refresh().then(register);
    setInterval(() => void refresh(), RENEW_MS).unref();
    setInterval(() => void register(), REGISTER_MS).unref();
  }

  return {
    status, refresh, test, register,
    async save(next: Partial<Settings>) {
      const before = await settings();
      const s = { ...before, ...next };
      await setSetting(db, 'remoteAccess', s);
      if (s.externalPort !== before.externalPort) lastTest = null;
      await refresh();
      if (s.register) await register();
      else if (before.register) await unregister();
    },
    /** Whether `nonce` is the one a test in progress is waiting to be asked for. */
    expects(nonce: string) {
      if (!pending || pending.until < Date.now()) return false;
      const [a, b] = [Buffer.from(nonce), Buffer.from(pending.nonce)];
      return a.length === b.length && timingSafeEqual(a, b);
    },
  };
}

export function remoteAccessRoutes(app: FastifyInstance, { remote }: { remote: RemoteAccess }) {
  const admin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (req.user && !can(req.user, 'admin')) { reply.code(403).send({ error: 'Only an admin can see or change how Muse is reached from outside' }); return false; }
    return true;
  };

  /** How Muse can be reached from outside right now, in words and in detail. */
  app.get('/api/network/remote-access', async (req, reply) => (admin(req, reply) ? remote.status() : reply));

  app.put<{ Body: { portMapping?: boolean; externalPort?: number | null; register?: boolean } }>('/api/network/remote-access', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      portMapping: { type: 'boolean' }, externalPort: { type: ['integer', 'null'], minimum: 1, maximum: 65535 }, register: { type: 'boolean' },
    } } },
  }, async (req, reply) => {
    if (!admin(req, reply)) return reply;
    await remote.save(req.body);
    return remote.status();
  });

  /** Test from outside now. Takes up to twenty seconds. */
  app.post('/api/network/remote-access/test', async (req, reply) => {
    if (!admin(req, reply)) return reply;
    await remote.test();
    return remote.status();
  });

  /**
   * What the outside test asks for. Public, and says nothing but "this is the Muse that asked": it answers only while a
   * test is waiting, and only to the value that test made up.
   */
  app.get<{ Params: { nonce: string } }>('/api/auth/reachability/:nonce', { schema: { params: { type: 'object', properties: { nonce: { type: 'string', minLength: 16, maxLength: 64 } } } } },
    async (req, reply) => (remote.expects(req.params.nonce) ? reply.header('cache-control', 'no-store').send({ muse: true }) : reply.code(404).send({ error: 'Not found' })));
}
