/**
 * dsh-restart-button — Host half.
 *
 * Registers two same-origin routes on the DSH Web server:
 *   GET  /plugins/dsh-restart-button/status   -> this launch's control key (read only by our page)
 *   POST /plugins/dsh-restart-button/restart  -> validates the control key and asks the guard
 *                                                process to restart the whole Desktop client
 *
 * On first launch the Host also provisions the restart kit under
 * `<DSH_HOME>\\restart-kit` (guard + launcher + session checker, copied from ./kit) and asks
 * Windows to register two per-user scheduled tasks for the current account. No administrator
 * rights and no network access are needed.
 *
 * The Host never restarts anything itself: it only forwards an authenticated request to the
 * loopback guard, which owns shutdown, backup and relaunch. The page never talks to the guard.
 *
 * State files (all under <DSH_HOME>\\restart-kit, single writer as noted):
 *   ready.json        written here on every launch, read and removed by the guard (probe credential)
 *   page-click.log    appended here once per click (request id + peer + HTTP status)
 *   provision.log     written while the kit is copied and its scheduled tasks are registered
 *   guard\\guard.log   written by the guard process
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package name and routes; the package name is part of the public URL. */
const PACKAGE = 'dsh-restart-button';
const ROUTE_BASE = `/plugins/${PACKAGE}`;
const STATUS_PATH = `${ROUTE_BASE}/status`;
const RESTART_PATH = `${ROUTE_BASE}/restart`;

/** The restart kit shipped inside this package. */
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const KIT_SOURCE = join(PACKAGE_ROOT, 'kit');
/** Bump when the installed kit layout or protocol changes. */
const KIT_VERSION = 1;
const KIT_FILES = [
  'guard/guard.ps1',
  'guard/start-guard.vbs',
  'launch-client.ps1',
  'launch-client.vbs',
  'tools/session-check.mjs',
  'install.ps1',
  'uninstall.ps1',
];

/** Guard address and scheduled task names (overridable for isolated tests). */
const GUARD_HOST = '127.0.0.1';
const envInt = (name, fallback) => {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
};
const GUARD_PORT = envInt('DSH_RESTART_PORT', 3917);
const GUARD_TASK = process.env.DSH_RESTART_GUARD_TASK || 'DSH Restart Guard';
const CLIENT_TASK = process.env.DSH_RESTART_CLIENT_TASK || 'DSH Restart Client';
const READY_TIMEOUT_SECONDS = 20;
const GRACEFUL_TIMEOUT_MS = 2000;

const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh');
const STATE_DIR = process.env.DSH_RESTART_STATE_DIR || join(DSH_HOME, 'restart-kit');
const PROFILE_DIR = process.env.DSH_PROFILE_DIR || join(DSH_HOME, 'profiles', process.env.DSH_PROFILE || 'desktop');
const CONFIG_PATH = join(STATE_DIR, 'config.json');
const INSTALL_SCRIPT = join(STATE_DIR, 'install.ps1');
const PROVISION_LOG = join(STATE_DIR, 'provision.log');
const GUARD_TOKEN_PATH = join(STATE_DIR, 'guard', 'token.txt');
const READY_PATH = join(STATE_DIR, 'ready.json');
const CLICK_LOG = join(STATE_DIR, 'page-click.log');
const CLIENT_LOG = join(DSH_HOME, 'logs', 'desktop.log');

const MAX_BODY_BYTES = 8 * 1024;
const IS_WINDOWS = process.platform === 'win32';

/**
 * The Desktop executable. DSH Desktop exposes its own path as DSH_NODE_EXECUTABLE; when the
 * Host runs as plain Node (tests, alternate launchers) process.execPath is the best fallback.
 */
function resolveClientExe() {
  const candidates = [process.env.DSH_RESTART_CLIENT_EXE, process.env.DSH_NODE_EXECUTABLE, process.execPath];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue;
    if (/.exe$/iu.test(candidate) && existsSync(candidate)) return candidate;
  }
  return process.env.DSH_NODE_EXECUTABLE || process.env.DSH_RESTART_CLIENT_EXE || process.execPath;
}
const CLIENT_EXE = resolveClientExe();

/** Settings the guard and launcher read from <STATE_DIR>\\config.json. */
function desiredConfig() {
  return {
    kitVersion: KIT_VERSION,
    dshHome: DSH_HOME,
    profileDir: PROFILE_DIR,
    clientExe: CLIENT_EXE,
    listenAddress: GUARD_HOST,
    port: GUARD_PORT,
    guardTask: GUARD_TASK,
    clientTask: CLIENT_TASK,
    readyTimeoutSeconds: READY_TIMEOUT_SECONDS,
    gracefulTimeoutMilliseconds: GRACEFUL_TIMEOUT_MS,
  };
}

/**
 * Minimal bounded text append. Every state file has exactly one writer; concurrent appends from
 * the same process are ordered by Node's synchronous appendFileSync.
 */
function appendLine(path, line) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${line}\n`, 'utf8');
  } catch {
    /* diagnostics must never break the action */
  }
}

/** Request a JSON response with an explicit Content-Length so the client never waits. */
function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/** The peer address is the part a client cannot forge; loopback only. */
function isLoopbackPeer(req) {
  const address = String(req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '');
  if (address === '') return true;
  return (
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(address) ||
    address === '::1' ||
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(address)
  );
}

/** The Host header a local page uses, with an explicit port. */
function isLoopbackHost(req) {
  const host = String(req.headers.host ?? '').toLowerCase();
  return /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]):\d{1,5}$/u.test(host);
}

/**
 * Same-origin gate. A browser page of this app sends `Origin` on POST and `Sec-Fetch-Site:
 * same-origin` on both. A page from another local port is same-site but a different origin and is
 * refused. Requests without a browser (`Origin` absent) still need the control key.
 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      const parsed = new URL(origin);
      const host = String(req.headers.host ?? '');
      if (`${parsed.protocol}//${parsed.host}` !== `${parsed.protocol}//${host}`) return false;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

/** Constant-time control-key comparison. */
function keyMatches(given, expected) {
  if (typeof given !== 'string' || given === '') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read the smallest JSON body we accept, refusing anything odd or oversized. */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      resolve({ ok: false, error: 'body too large' });
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        resolve({ ok: false, error: 'body too large' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          resolve({ ok: false, error: 'body must be an object' });
          return;
        }
        resolve({ ok: true, value });
      } catch {
        resolve({ ok: false, error: 'body is not JSON' });
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: 'body stream failed' });
    });
  });
}

/** Locate the session's storage file by scanning <DSH_HOME>\\sessions (works without any service). */
function scanSessionFile(sessionId) {
  const root = join(DSH_HOME, 'sessions');
  let workspaces;
  try {
    workspaces = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const wanted = [sessionId, `session-${sessionId}`];
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(root, workspace.name);
    let entries;
    try {
      entries = readdirSync(workspaceDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !wanted.includes(entry.name)) continue;
      const candidate = join(workspaceDir, entry.name, 'session.v4.jsonl.zstd');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve one Session id to its storage file. The persistence service is authoritative when it is
 * mounted; the directory scan is the independent fallback for the same mapping.
 */
async function resolveSessionFile(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{6,120}$/u.test(sessionId)) {
    return { ok: false, reason: `invalid session id: ${String(sessionId)}` };
  }
  const persistence = ctx.get('sessionPersistence');
  if (persistence && typeof persistence.stat === 'function') {
    try {
      const snapshot = await persistence.stat(sessionId);
      const location = snapshot?.location;
      if (location && typeof location.path === 'string' && location.path !== '') {
        return { ok: true, path: location.path, via: 'sessionPersistence.stat' };
      }
    } catch {
      /* fall through to the scan */
    }
  }
  const scanned = scanSessionFile(sessionId);
  if (scanned !== undefined) return { ok: true, path: scanned, via: 'directory-scan' };
  return { ok: false, reason: 'session storage file not found' };
}

/** Read the guard token written by the guard process on its first start. */
function readGuardToken() {
  try {
    const token = readFileSync(GUARD_TOKEN_PATH, 'utf8').trim();
    return /^[a-f0-9]{64}$/u.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Ask the guard for one action; the guard never accepts a request without the token. */
function callGuard(pathname, token, payload, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(payload));
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = request(
      {
        host: GUARD_HOST,
        port: GUARD_PORT,
        path: pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          'x-restart-token': token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* keep raw */
          }
          finish({ status: res.statusCode ?? 0, json, raw: raw.slice(0, 4000) });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('guard timeout'));
    });
    req.on('error', (error) => finish({ status: 0, json: null, raw: String(error?.message ?? error) }));
    req.write(body);
    req.end();
  });
}

/** Start the guard through its own scheduled task so it is never a child of the Host. */
function ensureGuard() {
  if (!IS_WINDOWS) return;
  try {
    const child = spawn('schtasks.exe', ['/Run', '/TN', GUARD_TASK], {
      windowsHide: true,
      detached: false,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* the guard may already be running; the request path reports a real failure */
  }
}

/** Write the per-launch readiness document the guard uses for its authenticated probe. */
function writeReady(port, url) {
  const document = {
    schema: 1,
    pid: process.pid,
    ppid: process.ppid,
    port,
    url,
    at: new Date().toISOString(),
  };
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(READY_PATH, `${JSON.stringify(document)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** One `[dsh-restart] ready ...` line per launch. This log must never contain a secret. */
function writeReadyLog(port) {
  const line = `[dsh-restart] ready pid=${process.pid} ppid=${process.ppid} port=${port} at=${new Date().toISOString()}`;
  try {
    mkdirSync(dirname(CLIENT_LOG), { recursive: true });
    appendFileSync(CLIENT_LOG, `${line}\n`, 'utf8');
  } catch {
    /* the guard's probe does not depend on this log */
  }
}

/** Both scheduled tasks must exist for the guard to accept a restart. */
function scheduledTasksExist() {
  for (const name of [GUARD_TASK, CLIENT_TASK]) {
    const result = spawnSync('schtasks.exe', ['/Query', '/TN', name], { windowsHide: true, stdio: 'ignore' });
    if (result.error || result.status !== 0) return false;
  }
  return true;
}

/**
 * Copy the bundled kit into <DSH_HOME>\\restart-kit and write config.json. Returns true when the
 * installer should be run (anything changed, or a scheduled task is missing).
 */
function prepareKit() {
  const desired = `${JSON.stringify(desiredConfig(), null, 2)}\n`;
  let changed = false;
  try {
    if (readFileSync(CONFIG_PATH, 'utf8') !== desired) changed = true;
  } catch {
    changed = true;
  }
  for (const relative of KIT_FILES) {
    const source = join(KIT_SOURCE, relative);
    const destination = join(STATE_DIR, relative);
    let same = false;
    try {
      same = readFileSync(source).equals(readFileSync(destination));
    } catch {
      same = false;
    }
    if (!same) {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
      changed = true;
    }
  }
  if (changed) {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, desired, 'utf8');
  }
  return changed || !scheduledTasksExist();
}

export const inject = ['webServer'];

export function apply(ctx) {
  /** Fresh per Host process; the page learns it from the status route only. */
  const controlKey = randomUUID().replace(/-/gu, '');
  const provisionState = { running: false, ready: false, error: null };

  if (!IS_WINDOWS) {
    provisionState.error = 'dsh-restart-button supports DSH Desktop on Windows only';
  }

  /**
   * Provision or repair the restart kit. Runs once per launch when files, config or scheduled
   * tasks are missing or out of date; otherwise it is a cheap no-op.
   */
  function kickProvision() {
    if (!IS_WINDOWS || provisionState.running) return;
    let needed;
    try {
      needed = prepareKit();
    } catch (error) {
      provisionState.error = `cannot prepare restart kit: ${String(error?.message ?? error)}`;
      return;
    }
    if (!needed) {
      provisionState.ready = true;
      return;
    }
    provisionState.running = true;
    provisionState.error = null;
    const stamp = new Date().toISOString();
    let fd;
    try {
      mkdirSync(STATE_DIR, { recursive: true });
      writeFileSync(PROVISION_LOG, `[${stamp}] registering restart kit in ${STATE_DIR}\n`, 'utf8');
      fd = openSync(PROVISION_LOG, 'a');
    } catch (error) {
      provisionState.running = false;
      provisionState.error = `cannot write provision.log: ${String(error?.message ?? error)}`;
      return;
    }
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let child;
    try {
      child = spawn(
        existsSync(powershell) ? powershell : 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_SCRIPT, '-StateDir', STATE_DIR],
        { windowsHide: true, stdio: ['ignore', fd, fd] },
      );
    } catch (error) {
      provisionState.running = false;
      provisionState.error = `cannot start restart kit installer: ${String(error?.message ?? error)}`;
      return;
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    let settled = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      provisionState.running = false;
      if (code === 0) {
        provisionState.ready = true;
        provisionState.error = null;
        appendLine(PROVISION_LOG, `[${new Date().toISOString()}] kit ready`);
        ensureGuard();
      } else {
        provisionState.error = error
          ? `restart kit setup failed: ${String(error.message ?? error)}`
          : `restart kit setup failed (exit ${String(code)}); details in ${PROVISION_LOG}`;
        appendLine(PROVISION_LOG, `[${new Date().toISOString()}] ${provisionState.error}`);
      }
    };
    child.on('error', (error) => finish(-1, error));
    child.on('close', (code) => finish(code));
  }

  /**
   * GET status: hands the key to our same-origin page. Read-only, no control key required (a
   * caller without the page's origin cannot read the answer anyway), every other defence applies.
   */
  const statusHandler = (req, res) => {
    if (!isLoopbackPeer(req) || !isLoopbackHost(req) || !sameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    const method = String(req.method ?? '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD' });
      return;
    }
    if (method === 'HEAD') {
      res.writeHead(200, { 'cache-control': 'no-store', 'content-length': 0 });
      res.end();
      return;
    }
    sendJson(res, 200, {
      ok: true,
      package: PACKAGE,
      pid: process.pid,
      key: controlKey,
      at: new Date().toISOString(),
      guardTokenPresent: readGuardToken() !== undefined,
      provisioning: provisionState.running,
      error: provisionState.error,
    });
  };

  /**
   * POST restart: the only write entry. Requires the control key minted for this launch, a JSON
   * body, the same-origin browser signals, and a loopback peer. Forwards to the guard; the guard
   * owns every destructive step.
   */
  const restartHandler = async (req, res) => {
    const clickedAt = new Date();
    if (!isLoopbackPeer(req) || !isLoopbackHost(req) || !sameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    const method = String(req.method ?? '').toUpperCase();
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
      return;
    }
    if (!keyMatches(req.headers['x-restart-key'], controlKey)) {
      sendJson(res, 403, { ok: false, error: 'control key mismatch' });
      return;
    }
    const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: 'content type must be application/json' });
      return;
    }
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: parsed.error });
      return;
    }
    const { requestId, sessionId, triggerAt } = parsed.value;
    if (typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/u.test(requestId)) {
      sendJson(res, 400, { ok: false, error: 'requestId must be a UUID' });
      return;
    }

    const remoteAddress = String(req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '');
    const token = readGuardToken();
    if (token === undefined) {
      kickProvision();
      const reason = provisionState.error
        || (provisionState.running ? 'restart service is still starting; try again in a few seconds' : 'restart guard is not ready (no token)');
      appendClick({ requestId, clickedAt, remoteAddress, status: 503, guardStatus: 0, error: reason });
      sendJson(res, 503, { ok: false, error: reason });
      return;
    }

    const session = await resolveSessionFile(ctx, sessionId);
    if (!session.ok) {
      appendClick({ requestId, clickedAt, remoteAddress, status: 409, guardStatus: 0, error: session.reason });
      sendJson(res, 409, { ok: false, error: `cannot preserve session safely: ${session.reason}` });
      return;
    }

    const payload = {
      requestId,
      hostPid: process.pid,
      mainPid: process.ppid,
      sessionId,
      sessionPath: session.path,
      sessionPathVia: session.via,
      triggerAt: typeof triggerAt === 'string' ? triggerAt : clickedAt.toISOString(),
      clickedAtMs: Date.now(),
      source: 'button',
    };
    const result = await callGuard('/restart', token, payload);
    const status = result.status === 202 ? 202 : result.status === 409 ? 409 : result.status === 429 ? 429 : result.status === 500 ? 500 : 503;
    appendClick({
      requestId,
      clickedAt,
      remoteAddress,
      status,
      guardStatus: result.status,
      error: result.json?.error ?? (result.status === 0 ? result.raw : undefined),
    });
    if (status === 202) {
      sendJson(res, 202, { ok: true, requestId, acceptedAt: new Date().toISOString(), sessionVia: session.via });
      return;
    }
    let error = result.json?.error ?? result.json?.message;
    if (!error && result.status === 0) {
      error = 'restart guard is not reachable yet; wait a few seconds and try again';
    }
    sendJson(res, status, {
      ok: false,
      error: error ?? `restart guard rejected the request (${result.status})`,
    });
  };

  /** Append one click record; the page-click log has exactly this writer. */
  function appendClick({ requestId, clickedAt, remoteAddress, status, guardStatus, error }) {
    const record = {
      time: new Date().toISOString(),
      clickedAt: clickedAt.toISOString(),
      requestId,
      remoteAddress,
      statusLine: `HTTP/1.1 ${status}`,
      guardStatus,
      error,
    };
    appendLine(CLICK_LOG, JSON.stringify(record));
  }

  ctx.effect(() => {
    const disposers = [];
    try {
      disposers.push(ctx.webServer.register({ kind: 'exact', path: STATUS_PATH, handler: statusHandler }));
      disposers.push(ctx.webServer.register({ kind: 'exact', path: RESTART_PATH, handler: restartHandler }));
    } catch (error) {
      ctx.logger?.('dsh-restart-button')?.warn?.(`route registration failed: ${String(error)}`);
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    };
  }, 'dsh-restart-button: routes');

  /**
   * Readiness: wait for both the Web carrier's origin and the Connection service (the only owner
   * of this launch's authenticated URL), then publish ready.json + the log line. The URL is the
   * guard's only way to run the fixed `GET /` probe, so a boot where Connection is late must not
   * be published as ready with a null URL.
   */
  ctx.effect(() => {
    let disposed = false;
    let attempts = 0;
    let timer;
    let published = false;
    const publish = () => {
      if (disposed || published) return;
      attempts += 1;
      let origin;
      try {
        origin = ctx.webServer.getOrigin();
      } catch {
        origin = undefined;
      }
      let port = 0;
      if (origin !== undefined) {
        try {
          port = Number(new URL(origin).port);
        } catch {
          port = 0;
        }
      }
      if (port > 0) {
        let url = null;
        try {
          const connection = ctx.get('connection');
          if (connection && typeof connection.authenticatedUrl === 'function') {
            url = connection.authenticatedUrl(`http://127.0.0.1:${port}/`);
          }
        } catch {
          url = null;
        }
        if (typeof url === 'string' && url !== '') {
          writeReady(port, url);
          writeReadyLog(port);
          ensureGuard();
          published = true;
          return;
        }
      }
      if (attempts >= 240) return; // 60s at 250ms — give up quietly; the guard times out anyway
      timer = setTimeout(publish, 250);
    };
    publish();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, 'dsh-restart-button: readiness');

  /** Provision the kit at launch; retries happen on the next launch or on a click without a guard. */
  kickProvision();
}
