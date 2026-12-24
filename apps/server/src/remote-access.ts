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
type Router = { nonce: string; held: { externalPort: number; wanted: number; pinhole: number | null } | null };
type State = 'off' | 'reachable' | 'open' | 'no-public-address' | 'no-router' | 'local-only';

const LIFETIME_SEC = 2 * 60 * 60;
const RENEW_MS = 30 * 60_000; // well inside the lifetime, and soon enough to notice a router that restarted
const REGISTER_MS = 6 * 60 * 60_000;

const HELP_NO_ADDRESS = 'Use Tailscale on this computer and on your devices, or a reverse proxy on a server that has a public address.';
const SAY: Record<State, (s: { port: number; address: string | null; kind: AddressKind; mapped: boolean }) => { message: string; help: string | null }> = {
  off: () => ({ message: 'Muse is not asking your router for a port.', help: null }),
  'local-only': () => ({ message: 'Muse only accepts connections from this computer, so nothing outside can reach it.', help: 'Set HOST to 0.0.0.0 (the Docker image already does) and restart Muse. If a reverse proxy on this computer passes connections on, enter its outside port below instead.' }),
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
  open: ({ port, address, mapped }) => ({ message: `${mapped ? `Your router is passing port ${port} to Muse${address ? ` at ${address}` : ''}.` : `You told Muse that port ${port} is forwarded to it.`} It has not been tested from outside yet.`, help: null }),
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
  let busy: Promise<boolean> | undefined;
  let testing: Promise<Test> | undefined;

  const settings = async (): Promise<Settings> => ({ portMapping: false, externalPort: null, register: false, ...((await getSetting<Partial<Settings>>(db, 'remoteAccess')) ?? {}) });
  const counts = async (): Promise<Counts> => ({ tests: 0, failed: 0, lastFailure: null, ...((await getSetting<Partial<Counts>>(db, 'remoteAccess.tests')) ?? {}) });
  // What Muse holds at the router, kept in the database so a port opened before a restart can still be given back, and
  // the value PCP wants repeated on every renewal and removal of a mapping (RFC 6887 section 11.3).
  const router = async (): Promise<Router> => (await getSetting<Router>(db, 'remoteAccess.router')) ?? { nonce: randomBytes(12).toString('hex'), held: null };
  const localOnly = () => ['127.0.0.1', 'localhost', '::1'].includes(host);
  const door = () => `${mapping?.externalPort}/${mapping?.externalAddress}`;
  const giveBack = (lan: string, r: Router) => open({ lan, internalPort: port, externalPort: r.held!.externalPort, lifetimeSec: 0, nonce: Buffer.from(r.nonce, 'hex'), pinhole: r.held!.pinhole }).catch(() => undefined);

  /**
   * Ask the router for the port, or give it back when it is no longer wanted. One at a time. Answers whether the way
   * in changed (another port or outside address, or none any more). Never rejects.
   */
  const refresh = (): Promise<boolean> => (busy ??= (async () => {
    const s = await settings();
    const { lan, ipv6 } = await addresses();
    const [r, before] = [await router(), door()];
    checkedAt = new Date().toISOString();
    const wanted = s.externalPort ?? port;
    const on = Boolean(s.portMapping && lan && !localOnly());
    // The switch is off, or another port is asked for now: what was opened before goes back first.
    // ponytail: asked once. A router that misses it drops the port itself when the two hours run out; one that keeps
    // ports until told (UPnP error 725) would keep it, so retry here if that shows up.
    if (r.held && lan && (!on || r.held.wanted !== wanted)) {
      await giveBack(lan, r);
      r.held = null;
    }
    if (!on) {
      mapping = null;
      ipv6Opened = false;
    } else {
      const got = await open({ lan: lan!, internalPort: port, externalPort: r.held?.externalPort ?? wanted, lifetimeSec: LIFETIME_SEC, ipv6: ipv6[0], nonce: Buffer.from(r.nonce, 'hex'), pinhole: r.held?.pinhole ?? null });
      ({ mapping, ipv6Opened } = got);
      // A router that did not answer this time may still hold the port: keep the note, to give it back later.
      if (got.mapping) r.held = { externalPort: got.mapping.externalPort, wanted, pinhole: got.pinhole };
    }
    await setSetting(db, 'remoteAccess.router', r);
    const changed = door() !== before;
    if (changed) lastTest = null; // a new door has not been tried, and a closed one is not reachable
    return changed;
  })().catch((err) => { log(`Remote access: the router could not be asked (${(err as Error).message})`); return false; }).finally(() => { busy = undefined; }));
  /** A refresh that has certainly seen the settings as they are now: one in flight may have read them before a change. */
  const refreshNow = async () => { await busy; return refresh(); };

  const status = async () => {
    const [s, c] = await Promise.all([settings(), counts()]);
    const { lan, ipv6 } = await addresses();
    const kind = addressKind(mapping?.externalAddress);
    // A port forwarded by hand counts as open: only a test from outside can say more.
    const externalPort = mapping?.externalPort ?? s.externalPort;
    const state: State = lastTest?.reachable ? 'reachable' // a test from outside outranks every guess made from inside
      : localOnly() && !s.externalPort ? 'local-only'
      : mapping ? (kind === 'private' || kind === 'carrier' ? 'no-public-address' : 'open')
      : s.portMapping && !localOnly() ? 'no-router'
      : s.externalPort ? 'open' : 'off';
    const address = lastTest?.reachable ? lastTest.address : kind === 'public' ? mapping!.externalAddress : null;
    return {
      settings: s, cloud: Boolean(agg), state, ...SAY[state]({ port: externalPort ?? port, address, kind, mapped: Boolean(mapping) }),
      port, lan, localOnly: localOnly(), checkedAt,
      mapping: mapping && { protocol: mapping.protocol, externalPort: mapping.externalPort, externalAddress: mapping.externalAddress },
      ipv6: { addresses: ipv6, firewallOpened: ipv6Opened },
      test: lastTest, tests: c, registered,
    };
  };

  /**
   * Ask Muse's cloud to connect back to this server, and remember the answer. Failures are counted here, on this
   * server only. One test at a time: a second request waits for the first and gets its answer.
   */
  const test = (): Promise<Test> => (testing ??= (async (): Promise<Test> => {
    await refreshNow();
    const s = await settings();
    const externalPort = mapping?.externalPort ?? s.externalPort ?? port;
    const at = new Date().toISOString();
    if (!agg) return (lastTest = { at, reachable: null, address: null, reason: 'Muse’s cloud is turned off on this server, so nothing outside can test the connection.' });
    const nonce = randomBytes(18).toString('base64url');
    pending = { nonce, until: Date.now() + 60_000 };
    let answer: { reachable?: boolean; address?: string; reason?: string } | null;
    try {
      // The cloud connects to the address this request came from (and to the IPv6 addresses listed, if they share its
      // network), asks for /api/auth/reachability/<nonce>, and reports whether Muse answered. A failure of this one
      // call must not make Muse stop asking the cloud for everything else.
      answer = await agg.json('/v1/remote/reachability', { port: externalPort, nonce, ipv6: (await addresses()).ipv6.slice(0, 4) }, { timeoutMs: 20_000, tripBreaker: false });
    } catch (err) {
      // Not a verdict on the home's connection: the test itself could not be run.
      return (lastTest = { at, reachable: null, address: null, reason: (err as { statusCode?: number }).statusCode === 404 ? 'Muse’s cloud cannot run this test yet.' : 'Muse’s cloud could not be reached to run the test. Try again in a minute.' });
    } finally {
      pending = null;
    }
    const reachable = answer?.reachable === true;
    const why = String(answer?.reason ?? 'Nothing answered on that port.').slice(0, 300);
    const c = await counts();
    await setSetting(db, 'remoteAccess.tests', { tests: c.tests + 1, failed: c.failed + (reachable ? 0 : 1), lastFailure: reachable ? c.lastFailure : { at, reason: why } } satisfies Counts);
    const was = lastTest?.reachable;
    lastTest = { at, reachable, address: reachable && typeof answer?.address === 'string' ? answer.address.slice(0, 64) : null, reason: reachable ? null : why };
    if (was !== reachable) void register(); // what the cloud tells apps should match what was just found
    return lastTest;
  })().finally(() => { testing = undefined; }));

  /** Take this server's address out of Muse's cloud. If the cloud is away, that is remembered and tried again. */
  const unregister = async () => {
    if (!agg || !serverId) return;
    try {
      await agg.json('/v1/remote/address', { serverId: await serverId(), remove: true });
      registered = null;
      await setSetting(db, 'remoteAccess.remove', false);
    } catch {
      registered = { at: new Date().toISOString(), ok: false, error: 'Muse’s cloud could not be reached to take this server’s address out. Muse will try again.' };
      await setSetting(db, 'remoteAccess.remove', true);
    }
  };
  /** Tell Muse's cloud where this server is, so a paired app away from home can find it. Only when the owner turned it on. Never rejects. */
  const register = async () => {
    try {
      const s = await settings();
      if (!agg || !serverId) return;
      if (!s.register) { if (await getSetting<boolean>(db, 'remoteAccess.remove')) await unregister(); return; }
      const at = new Date().toISOString();
      try {
        // The IPv4 address is not sent: the cloud uses the one the request arrives from, so a server cannot register someone else's.
        await agg.json('/v1/remote/address', { serverId: await serverId(), port: mapping?.externalPort ?? s.externalPort ?? null, ipv6: (await addresses()).ipv6.slice(0, 4), reachable: lastTest?.reachable ?? null });
        registered = { at, ok: true, error: null };
      } catch (err) {
        registered = { at, ok: false, error: (err as { statusCode?: number }).statusCode === 404 ? 'The address was not sent: Muse’s cloud does not keep addresses yet.' : 'The address was not sent: Muse’s cloud could not be reached. Muse will try again.' };
      }
    } catch (err) {
      log(`Remote access: the address could not be sent (${(err as Error).message})`);
    }
  };

  if (background) {
    void refresh().then(register);
    setInterval(() => void refresh().then((changed) => { if (changed) void register(); }), RENEW_MS).unref();
    setInterval(() => void register(), REGISTER_MS).unref();
  }

  return {
    status, refresh, test, register,
    async save(next: Partial<Settings>) {
      const before = await settings();
      const s = { ...before, ...next };
      await setSetting(db, 'remoteAccess', s);
      if (s.externalPort !== before.externalPort || s.portMapping !== before.portMapping) lastTest = null;
      await refreshNow();
      if (s.register) await register();
      else if (before.register) await unregister();
    },
    /** Muse is stopping: give the port back. It is asked for again on the next start. */
    async stop() {
      await busy;
      const [r, { lan }] = [await router(), await addresses()];
      if (!r.held || !lan) return;
      await giveBack(lan, r);
      await setSetting(db, 'remoteAccess.router', { ...r, held: null });
      mapping = null;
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

  /** Test from outside now. Takes up to half a minute: the router is asked first, then the cloud gets twenty seconds. */
  app.post('/api/network/remote-access/test', async (req, reply) => {
    if (!admin(req, reply)) return reply;
    await remote.test();
    return remote.status();
  });

  /**
   * What the outside test asks for. Public, and says nothing but "this is the Muse that asked": it answers only while a
   * test is waiting, and only to the value that test made up.
   */
  app.get<{ Params: { nonce: string } }>('/api/auth/reachability/:nonce',
    async (req, reply) => (remote.expects(req.params.nonce) ? reply.header('cache-control', 'no-store').send({ muse: true }) : reply.code(404).send({ error: 'Not found' })));
}
