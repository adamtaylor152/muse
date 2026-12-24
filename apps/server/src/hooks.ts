// Custom Automation Hooks: admin-defined webhooks (templated JSON) and local scripts (execFile, shell: false)
// triggered by lifecycle events (grab, import, upgrade, rename, delete, request, health) with filters & run logs.
import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { healthHook, logActivity } from './jobs.ts';
import { isAbsoluteCrossPlatform } from './paths.ts';
import { openFields, redactUrlCredentials, sealFields } from './secrets.ts';

const SAFE_SCRIPT_ENV_KEYS = ['PATH', 'HOME', 'TZ', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'SHELL', 'SystemRoot', 'ComSpec', 'PATHEXT'];

function buildSafeScriptEnv(eventEnv: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SAFE_SCRIPT_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) base[key] = val;
  }
  return { ...base, ...eventEnv };
}

function redactHookConfig(raw: AutomationHook['config'] | null | undefined): AutomationHook['config'] {
  if (!raw || typeof raw !== 'object') return {};
  const opened = openFields(raw) as AutomationHook['config'];
  const out: AutomationHook['config'] = { ...opened };
  if (typeof out.url === 'string') out.url = redactUrlCredentials(out.url);
  if (out.headers && typeof out.headers === 'object') {
    out.headers = Object.fromEntries(
      Object.entries(out.headers).map(([k, v]) => [k, v ? '***' : '']),
    );
  }
  return out;
}

type Db = pg.Pool | pg.ClientBase;

export const HOOK_EVENTS = ['grab', 'import', 'upgrade', 'rename', 'delete', 'request', 'health'] as const;
export type HookEventType = (typeof HOOK_EVENTS)[number];

export type AutomationHook = {
  id: string;
  name: string;
  kind: 'webhook' | 'script';
  events: HookEventType[];
  enabled: boolean;
  filters: {
    mediaKinds?: ('movie' | 'series' | 'album' | 'track')[];
    tags?: string[];
    targetIds?: string[];
  };
  config: {
    url?: string;
    method?: 'POST' | 'PUT';
    headers?: Record<string, string>;
    bodyTemplate?: string;
    scriptPath?: string;
    args?: string[];
  };
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
};

export type HookEventPayload = {
  event: HookEventType;
  workId?: string | null;
  title?: string;
  year?: number | null;
  kind?: string;
  quality?: string;
  path?: string;
  tags?: string[];
  targetId?: string | null;
  message?: string;
};

export type ScriptRunner = (
  scriptPath: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

function quoteCmdToken(token: string): string {
  const safe = token.replace(/[\r\n\0]/g, ' ');
  return `"${safe.replace(/"/g, '""').replace(/%/g, '%%')}"`;
}

/**
 * Resolves how a local hook script should be executed on the current OS without enabling `shell: true`.
 * On Windows, `.cmd`/`.bat` files are dispatched via `cmd.exe /d /s /c` with quoted arguments and
 * `.ps1` scripts via `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`.
 */
export function buildScriptInvocation(
  scriptPath: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32') {
    if (/\.(cmd|bat)$/i.test(scriptPath)) {
      const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
      const cmdLine = [quoteCmdToken(scriptPath), ...args.map(quoteCmdToken)].join(' ');
      return { file: comspec, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
    }
    if (/\.ps1$/i.test(scriptPath)) {
      return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args] };
    }
  }
  return { file: scriptPath, args };
}

const defaultScriptRunner: ScriptRunner = (scriptPath, args, env, timeoutMs) =>
  new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const mergedEnv = buildSafeScriptEnv(env);
    const inv = buildScriptInvocation(scriptPath, args, process.platform, mergedEnv);
    const child = execFile(
      inv.file,
      inv.args,
      {
        env: mergedEnv,
        maxBuffer: 512 * 1024,
        shell: false,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => {
        clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        if (settled) return;
        settled = true;
        if (timedOut) {
          reject(Object.assign(new Error(`Hook script timed out after ${timeoutMs}ms`), { name: 'TimeoutError', killed: true }));
        } else if (err) {
          reject(err);
        } else {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        }
      },
    );
    const killWindowsTree = () => {
      if (process.platform === 'win32' && child.pid) {
        try {
          execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => undefined);
        } catch { /* ignore */ }
      }
    };
    const termTimer = setTimeout(() => {
      timedOut = true;
      killWindowsTree();
      try { child.kill(process.platform === 'win32' ? undefined : 'SIGTERM'); } catch { /* already exited */ }
      killTimer = setTimeout(() => {
        killWindowsTree();
        try { child.kill(process.platform === 'win32' ? undefined : 'SIGKILL'); } catch { /* already exited */ }
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error(`Hook script timed out after ${timeoutMs}ms (SIGKILL)`), { name: 'TimeoutError', killed: true }));
        }
      }, 2000);
      killTimer.unref();
    }, timeoutMs);
    termTimer.unref();
  });

function isAllowedWebhookUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Interpolates `{{key}}` tokens inside a JSON or text template cleanly. */
export function renderHookTemplate(template: string, payload: HookEventPayload): string {
  const vars: Record<string, string> = {
    event: payload.event,
    workId: payload.workId ?? '',
    title: payload.title ?? '',
    year: payload.year != null ? String(payload.year) : '',
    kind: payload.kind ?? '',
    quality: payload.quality ?? '',
    path: payload.path ?? '',
    message: payload.message ?? '',
    tags: (payload.tags ?? []).join(','),
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const val = vars[key] ?? '';
    return JSON.stringify(val).slice(1, -1); // JSON-string-safe escaping
  });
}

function matchesFilters(hook: AutomationHook, payload: HookEventPayload): boolean {
  const f = hook.filters ?? {};
  if (f.mediaKinds?.length && (!payload.kind || !f.mediaKinds.includes(payload.kind as 'movie' | 'series' | 'album' | 'track'))) {
    return false;
  }
  if (f.tags?.length) {
    const have = new Set((payload.tags ?? []).map((t) => t.toLowerCase()));
    if (!f.tags.some((t) => have.has(t.toLowerCase()))) return false;
  }
  if (f.targetIds?.length && (!payload.targetId || !f.targetIds.includes(payload.targetId))) {
    return false;
  }
  return true;
}

/** Executes one automation hook and records its result in `automation_hook_run`. */
export async function executeHook(
  db: Db,
  hook: AutomationHook,
  payload: HookEventPayload,
  opts: { fetch?: typeof fetch; scriptRunner?: ScriptRunner } = {},
): Promise<{ status: 'ok' | 'error' | 'timeout'; statusCode?: number; durationMs: number; output: string }> {
  const fetchImpl = opts.fetch ?? fetch;
  const runScript = opts.scriptRunner ?? defaultScriptRunner;
  const started = Date.now();
  let status: 'ok' | 'error' | 'timeout' = 'ok';
  let statusCode: number | undefined;
  let output = '';
  let signal: AbortSignal | undefined;

  try {
    if (hook.kind === 'webhook') {
      const url = hook.config.url ?? '';
      if (!isAllowedWebhookUrl(url)) throw new Error('Invalid webhook URL');
      const method = hook.config.method === 'PUT' ? 'PUT' : 'POST';
      const body = hook.config.bodyTemplate?.trim()
        ? renderHookTemplate(hook.config.bodyTemplate, payload)
        : JSON.stringify({ ...payload, timestamp: new Date().toISOString() });
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'user-agent': 'Muse360-Hook/1.0',
        ...(hook.config.headers ?? {}),
      };
      signal = AbortSignal.timeout(hook.timeoutMs);
      const res = await fetchImpl(url, { method, headers, body, signal });
      statusCode = res.status;
      output = (await res.text()).slice(0, 1000);
      if (!res.ok) status = 'error';
    } else {
      const scriptPath = (hook.config.scriptPath ?? '').trim();
      if (!scriptPath || !isAbsoluteCrossPlatform(scriptPath)) throw new Error('Script path must be an absolute path');
      if (runScript === defaultScriptRunner) {
        const mode = process.platform === 'win32' ? constants.F_OK : constants.X_OK;
        await access(scriptPath, mode).catch(() => { throw new Error(`Script is not executable or not found: ${scriptPath}`); });
      }
      const env: Record<string, string> = {
        MUSE_EVENT: payload.event,
        MUSE_WORK_ID: payload.workId ?? '',
        MUSE_TITLE: payload.title ?? '',
        MUSE_YEAR: payload.year != null ? String(payload.year) : '',
        MUSE_KIND: payload.kind ?? '',
        MUSE_QUALITY: payload.quality ?? '',
        MUSE_PATH: payload.path ?? '',
        MUSE_TAGS: (payload.tags ?? []).join(','),
        MUSE_MESSAGE: payload.message ?? '',
      };
      const res = await runScript(scriptPath, hook.config.args ?? [], env, hook.timeoutMs);
      output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n').slice(0, 1000);
    }
  } catch (err) {
    const e = err as { name?: string; code?: string; killed?: boolean; message?: string };
    status = signal?.aborted || e.name === 'TimeoutError' || e.killed ? 'timeout' : 'error';
    output = (e.message || 'Hook execution failed').slice(0, 1000);
  }

  const durationMs = Math.max(1, Date.now() - started);
  await db.query(
    `insert into automation_hook_run (hook_id, event_type, work_id, status, status_code, duration_ms, output)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [hook.id, payload.event, payload.workId ?? null, status, statusCode ?? null, durationMs, output],
  ).catch(() => undefined);

  return { status, statusCode, durationMs, output };
}

/** Dispatches all enabled hooks subscribed to `payload.event` (best-effort, enriches missing work metadata from DB). */
export async function dispatchAutomationHooks(
  db: Db,
  payload: HookEventPayload,
  opts: { fetch?: typeof fetch; scriptRunner?: ScriptRunner } = {},
): Promise<number> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    kind: 'webhook' | 'script';
    events: HookEventType[];
    enabled: boolean;
    filters: AutomationHook['filters'];
    config: AutomationHook['config'];
    timeout_ms: number;
    created_at: Date;
    updated_at: Date;
  }>(`select * from automation_hook where enabled and $1 = any (events)`, [payload.event]);
  if (!rows.length) return 0;

  let enriched = { ...payload };
  if (payload.workId && (!payload.title || !payload.kind || !payload.tags || payload.targetId === undefined)) {
    const { rows: [w] } = await db.query<{ title: string; year: number | null; kind: string; path: string | null; target_id: string | null; tags: string[] | null }>(
      `select title, year, kind, path, target_id, coalesce(tags, '{}'::text[]) as tags
       from work where id = $1`,
      [payload.workId],
    );
    if (w) {
      enriched = {
        ...enriched,
        title: enriched.title ?? w.title,
        year: enriched.year ?? w.year,
        kind: enriched.kind ?? w.kind,
        path: enriched.path ?? (w.path ?? undefined),
        targetId: enriched.targetId ?? w.target_id,
        tags: enriched.tags ?? (w.tags ?? []),
      };
    }
  }

  let ran = 0;
  for (const r of rows) {
    const hook: AutomationHook = {
      id: r.id,
      name: r.name,
      kind: r.kind,
      events: r.events,
      enabled: r.enabled,
      filters: r.filters ?? {},
      config: r.config ?? {},
      timeoutMs: r.timeout_ms,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
    if (!matchesFilters(hook, enriched)) continue;
    await executeHook(db, hook, enriched, opts);
    ran++;
  }
  return ran;
}

healthHook.onRaise = (db, a) => {
  void dispatchAutomationHooks(db, {
    event: 'health',
    workId: a.workId ?? null,
    title: a.title,
    message: a.detail ? `${a.title}: ${a.detail}` : a.title,
  }).catch(() => undefined);
};

const HOOK_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120 },
    kind: { enum: ['webhook', 'script'] },
    events: { type: 'array', minItems: 1, maxItems: 10, items: { enum: [...HOOK_EVENTS] } },
    enabled: { type: 'boolean' },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 60_000 },
    filters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaKinds: { type: 'array', maxItems: 4, items: { enum: ['movie', 'series', 'album', 'track'] } },
        tags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
        targetIds: { type: 'array', maxItems: 20, items: { type: 'string', format: 'uuid' } },
      },
    },
    config: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', maxLength: 1000 },
        method: { enum: ['POST', 'PUT'] },
        headers: { type: 'object', additionalProperties: { type: 'string', maxLength: 500 } },
        bodyTemplate: { type: 'string', maxLength: 8000 },
        scriptPath: { type: 'string', maxLength: 500 },
        args: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 300 } },
      },
    },
  },
} as const;

export function hookRoutes(
  app: FastifyInstance,
  { db, fetch: f, scriptRunner }: { db: pg.Pool; fetch?: typeof fetch; scriptRunner?: ScriptRunner },
) {
  const mapRow = (r: {
    id: string; name: string; kind: 'webhook' | 'script'; events: HookEventType[]; enabled: boolean;
    filters: AutomationHook['filters']; config: AutomationHook['config']; timeout_ms: number; created_at: Date; updated_at: Date;
    last_status?: string | null; last_run_at?: Date | null;
  }) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    events: r.events,
    enabled: r.enabled,
    filters: r.filters ?? {},
    config: redactHookConfig(r.config),
    timeoutMs: r.timeout_ms,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lastStatus: r.last_status ?? null,
    lastRunAt: r.last_run_at ? r.last_run_at.toISOString() : null,
  });

  app.get('/api/hooks', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view automation hooks' });
    const { rows } = await db.query(
      `select h.*,
              (select r.status from automation_hook_run r where r.hook_id = h.id order by r.created_at desc limit 1) as last_status,
              (select r.created_at from automation_hook_run r where r.hook_id = h.id order by r.created_at desc limit 1) as last_run_at
       from automation_hook h order by h.created_at desc`,
    );
    return { events: HOOK_EVENTS, hooks: rows.map(mapRow) };
  });

  app.post<{ Body: Omit<AutomationHook, 'id' | 'createdAt' | 'updatedAt'> }>('/api/hooks', {
    schema: { body: { ...HOOK_BODY_SCHEMA, required: ['name', 'kind', 'events', 'config'] } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can create automation hooks' });
    const b = req.body;
    if (b.kind === 'webhook' && (!b.config.url || !isAllowedWebhookUrl(b.config.url))) {
      return reply.code(400).send({ error: 'Webhook hook requires a valid http(s) URL' });
    }
    if (b.kind === 'script' && (!b.config.scriptPath || !isAbsoluteCrossPlatform(b.config.scriptPath))) {
      return reply.code(400).send({ error: 'Script hook requires an absolute script path' });
    }
    const { rows: [created] } = await db.query(
      `insert into automation_hook (name, kind, events, enabled, filters, config, timeout_ms)
       values ($1, $2, $3, $4, $5, $6, $7) returning *`,
      [b.name.trim(), b.kind, [...new Set(b.events)], b.enabled ?? true, JSON.stringify(b.filters ?? {}), JSON.stringify(sealFields(b.config ?? {})), b.timeoutMs ?? 15_000],
    );
    await logActivity(db, { kind: 'hook', message: `Created automation hook “${b.name.trim()}” (${b.kind})` });
    return reply.code(201).send(mapRow(created));
  });

  app.put<{ Params: { id: string }; Body: Partial<Omit<AutomationHook, 'id' | 'createdAt' | 'updatedAt'>> }>('/api/hooks/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body: HOOK_BODY_SCHEMA },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update automation hooks' });
    const { rows: [cur] } = await db.query(`select * from automation_hook where id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Hook not found' });
    const kind = req.body.kind ?? cur.kind;
    const curConfig = openFields(cur.config ?? {}) as AutomationHook['config'];
    let config = req.body.config ? { ...req.body.config } : curConfig;
    if (req.body.config) {
      if (typeof config.url === 'string' && typeof curConfig.url === 'string' && config.url === redactUrlCredentials(curConfig.url)) {
        config.url = curConfig.url;
      }
      if (config.headers && curConfig.headers) {
        const mergedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(config.headers)) {
          mergedHeaders[k] = v === '***' && curConfig.headers[k] ? curConfig.headers[k]! : v;
        }
        config.headers = mergedHeaders;
      }
    }
    if (kind === 'webhook' && (!config?.url || !isAllowedWebhookUrl(config.url))) {
      return reply.code(400).send({ error: 'Webhook hook requires a valid http(s) URL' });
    }
    if (kind === 'script' && (!config?.scriptPath || !isAbsoluteCrossPlatform(config.scriptPath))) {
      return reply.code(400).send({ error: 'Script hook requires an absolute script path' });
    }
    const { rows: [updated] } = await db.query(
      `update automation_hook set name = $2, kind = $3, events = $4, enabled = $5, filters = $6, config = $7, timeout_ms = $8, updated_at = now()
       where id = $1 returning *`,
      [
        req.params.id,
        (req.body.name ?? cur.name).trim(),
        kind,
        [...new Set(req.body.events ?? cur.events)],
        req.body.enabled ?? cur.enabled,
        JSON.stringify(req.body.filters ?? cur.filters ?? {}),
        JSON.stringify(sealFields(config ?? {})),
        req.body.timeoutMs ?? cur.timeout_ms,
      ],
    );
    return mapRow(updated);
  });

  app.delete<{ Params: { id: string } }>('/api/hooks/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can delete automation hooks' });
    const { rowCount } = await db.query(`delete from automation_hook where id = $1`, [req.params.id]);
    return rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Hook not found' });
  });

  app.post<{ Params: { id: string }; Body?: { event?: HookEventType } }>('/api/hooks/:id/test', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', additionalProperties: false, properties: { event: { enum: [...HOOK_EVENTS] } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can test automation hooks' });
    const { rows: [cur] } = await db.query(`select * from automation_hook where id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Hook not found' });
    const hook: AutomationHook = {
      ...mapRow(cur),
      config: openFields((cur.config ?? {}) as Record<string, unknown>) as AutomationHook['config'],
    };
    const sampleEvent: HookEventPayload = {
      event: req.body?.event ?? hook.events[0] ?? 'import',
      title: 'Tears of Steel',
      year: 2012,
      kind: 'movie',
      quality: '2160p WEB-DL',
      path: '/media/movies/Tears of Steel (2012)/Tears of Steel (2012).mkv',
      tags: ['4k', 'sample'],
      message: 'Sample test event from Muse 360',
    };
    return executeHook(db, hook, sampleEvent, { fetch: f, scriptRunner });
  });

  app.get<{ Params: { id: string } }>('/api/hooks/:id/runs', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view hook runs' });
    const { rows } = await db.query(
      `select id, event_type as "eventType", work_id as "workId", status, status_code as "statusCode", duration_ms as "durationMs", output, created_at as "createdAt"
       from automation_hook_run where hook_id = $1 order by created_at desc limit 30`,
      [req.params.id],
    );
    return { runs: rows };
  });
}
