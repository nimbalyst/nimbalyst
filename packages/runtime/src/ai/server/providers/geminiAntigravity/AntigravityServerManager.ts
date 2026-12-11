/**
 * AntigravityServerManager.
 *
 * Owns the lifecycle of the Antigravity language server that backs the
 * `antigravity-gemini-agent` provider, and the Connect-RPC calls made against
 * it. Configuration (the supported-build floor and the spawn port candidates)
 * is injected via configure() rather than baked in, so the floor can be raised
 * from settings when Antigravity ships a new required version.
 *
 * Two modes (auto-selected by ensureRunning):
 *   A. Attach to a running Antigravity "hub" language server (IDE open).
 *   B. Spawn and manage our own standalone hub server.
 *
 * Auth is owned by Antigravity; the language server consumes the IDE's current
 * login state. Nimbalyst stores no API key and triggers no browser flow (per
 * the project's no-env-key rule).
 *
 * Singleton-per-process: use AntigravityServerManager.shared().
 */
import { spawn, ChildProcess, execFile } from 'child_process';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { DEFAULT_GEMINI_MODEL_KEY, isDesktopFlashSelection, resolveDesktopFlashSelection } from './geminiAntigravityModels';
import { acquireSpawnLock, releaseSpawnLock } from './spawnLock';

const SERVICE = 'exa.language_server_pb.LanguageServerService';

// Defaults used when nothing calls configure() (tests, dev harness). The
// version floor is what the language server enforces against
// --override_ide_version; raise it here when Antigravity rejects the build.
const DEFAULT_OVERRIDE_IDE_VERSION = '2.1.4';
const DEFAULT_SPAWN_PORT_CANDIDATES: readonly number[] = [
  51717, 8765, 13456, 21345, 31987, 41234,
];

export interface AntigravityEndpoint {
  httpsPort: number;
  csrf: string;
  /** true when we spawned this server ourselves (mode B); false when attached (mode A). */
  owned: boolean;
}

export interface AntigravityModelInfo {
  /** Stable key, e.g. "gemini-3-flash-agent". */
  key: string;
  /** Server-assigned enum, e.g. "MODEL_PLACEHOLDER_M133". NOT stable across builds. */
  enum: string;
  /** Human label, e.g. "Gemini 3.5 Flash (High)". */
  displayName: string;
  apiProvider?: string;
  tieredFlash?: boolean;
  disabled?: boolean;
  /**
   * The model's context window, from the server's `ModelDetails.maxTokens`.
   *
   * Named apart from that field on purpose: `maxTokens` means the OUTPUT cap
   * everywhere else in Nimbalyst (see `ModelDefinition` in modelConstants.ts,
   * where it sits next to a separate `contextWindow`), so carrying the
   * server's name through would have quietly handed any future consumer a
   * 1,048,576-token "output limit". Confirmed live 2026-09-15: every current
   * Gemini agent model reports 1Mi here, read back from a live
   * `GetAvailableModels`.
   */
  contextWindowTokens?: number;
  /**
   * The model's declared output ceiling, from `ModelDetails.maxOutputTokens`.
   * 65,536 for gemini-3.8-flash-high and 25 of 26 Gemini agent models
   * (same probe). This is the field that bounds a response, and it was not
   * being read at all.
   */
  maxOutputTokens?: number;
}

export interface AntigravityServerConfig {
  overrideIdeVersion?: string;
  spawnPortCandidates?: readonly number[];
}

export interface AntigravityAuthStatusResponse {
  authResult?: {
    hasValidAuth?: boolean;
    uiMessage?: string;
  };
}

export interface AntigravityLoginSessionResponse {
  active?: boolean;
  authUrl?: string;
}

export class AntigravityVersionGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntigravityVersionGateError';
  }
}

export class AntigravityServerManager {
  private static instance: AntigravityServerManager | null = null;

  // Cross-process lock so concurrent Nimbalyst processes (a second dev
  // instance, a packaged build alongside dev, a restart overlapping the old
  // process) share ONE language server instead of each spawning their own and
  // contending on --app_data_dir + the ~/.gemini OAuth (which hangs
  // GetModelResponse). See spawnLock.ts.
  private static readonly SPAWN_LOCK_PATH =
    path.join(os.tmpdir(), 'nimbalyst-antigravity-spawn.lock');
  // How long a waiting process polls for a sibling's server before giving up.
  private static readonly SPAWN_WAIT_MS = 75_000;

  private endpoint: AntigravityEndpoint | null = null;
  private child: ChildProcess | null = null;
  private startPromise: Promise<AntigravityEndpoint> | null = null;
  /** Cache of key -> enum, valid for the current endpoint only. */
  private enumCache = new Map<string, string>();
  private endpointListeners = new Set<(ep: AntigravityEndpoint) => void>();
  private exitCleanupRegistered = false;

  // Injected configuration. Falls back to the hardcoded defaults when the
  // host hasn't called configure() (dev harness, unit tests).
  private overrideIdeVersion: string = DEFAULT_OVERRIDE_IDE_VERSION;
  private spawnPortCandidates: readonly number[] = DEFAULT_SPAWN_PORT_CANDIDATES;

  static shared(): AntigravityServerManager {
    if (!this.instance) this.instance = new AntigravityServerManager();
    return this.instance;
  }

  /**
   * Apply externally-supplied configuration. Idempotent. Safe to call before or
   * after the first ensureRunning(); applies to subsequent spawns/RPC error
   * messages. Existing running server is NOT restarted automatically -- the
   * caller can call stop() first if they want a clean cycle on a version
   * bump.
   */
  configure(cfg: AntigravityServerConfig): void {
    if (typeof cfg.overrideIdeVersion === 'string' && cfg.overrideIdeVersion.length > 0) {
      this.overrideIdeVersion = cfg.overrideIdeVersion;
    }
    if (Array.isArray(cfg.spawnPortCandidates) && cfg.spawnPortCandidates.length > 0) {
      // Defensive copy so the caller can't mutate our array after handoff.
      this.spawnPortCandidates = [...cfg.spawnPortCandidates];
    }
  }

  /** Resolve the language_server.exe path for the current platform. */
  static binaryPath(): string {
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA
        || path.join(os.homedir(), 'AppData', 'Local');
      return path.join(local, 'Programs', 'Antigravity', 'resources', 'bin',
        'language_server.exe');
    }
    if (process.platform === 'darwin') {
      return '/Applications/Antigravity.app/Contents/Resources/bin/language_server';
    }
    return path.join(os.homedir(), '.local', 'share', 'antigravity', 'bin',
      'language_server');
  }

  /** True if the Antigravity install (the language server binary) is present. */
  static isInstalled(): boolean {
    try {
      return fs.existsSync(this.binaryPath());
    } catch {
      return false;
    }
  }

  /**
   * Ensure a usable server endpoint exists. Attaches to a running hub if
   * present, otherwise spawns our own. Idempotent and concurrency-safe.
   */
  async ensureRunning(): Promise<AntigravityEndpoint> {
    if (this.endpoint && (await this.isHealthy(this.endpoint))) {
      return this.endpoint;
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      this.endpoint = null;
      this.enumCache.clear();

      const attached = await this.discoverRunningHub();
      // Registered before the spawn, not after it: the child exists for the
      // whole health wait (up to a minute), and a quit during that wait must
      // stop it too. Harmless when the spawn path ends up attaching to a
      // sibling's server, because stop() only kills a child of this process.
      if (!attached) this.registerExitCleanup();
      const established = attached ?? (await this.spawnStandaloneSerialized());
      this.endpoint = established;
      this.notifyEndpointEstablished(established);
      return established;
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  /**
   * Run `listener` each time ensureRunning() establishes a new endpoint, i.e.
   * when a session (or model discovery) attaches to or starts a server. The
   * model catalog uses this to drop a list it cached while no server was up
   * (#1895). Returns an unsubscribe function.
   */
  onEndpointEstablished(listener: (ep: AntigravityEndpoint) => void): () => void {
    this.endpointListeners.add(listener);
    return () => this.endpointListeners.delete(listener);
  }

  /**
   * Stop a server this process spawned when the process exits. Registered
   * in ensureRunning, where every start goes through, so a server started by a session,
   * by model discovery or by the sign-in flow has the same owner and the same
   * cleanup (#1895). Once per manager. stop() kills only a child this
   * process spawned, so it does not depend on the cached endpoint, which the
   * usage poller may have cleared while the child is still alive.
   */
  private registerExitCleanup(): void {
    if (this.exitCleanupRegistered) return;
    this.exitCleanupRegistered = true;
    process.once('exit', () => {
      try {
        this.stop();
      } catch {
        /* best effort */
      }
    });
  }

  private notifyEndpointEstablished(ep: AntigravityEndpoint): void {
    for (const listener of this.endpointListeners) {
      try {
        listener(ep);
      } catch {
        /* a listener must never fail the start */
      }
    }
  }

  /**
   * Return the live endpoint if the server is already running, else null.
   *
   * Read-only: this MUST NOT spawn the server or trigger discovery. It only
   * reflects whatever endpoint ensureRunning() or findRunningEndpoint()
   * previously established. Used by the host's usage poller so opening the
   * usage chip never fires up the language server.
   */
  currentEndpoint(): AntigravityEndpoint | null {
    return this.endpoint;
  }

  /**
   * Return the cached endpoint or attach to an already-running Antigravity hub
   * without spawning a standalone server. Returns null if Antigravity is not
   * currently running.
   */
  async findRunningEndpoint(): Promise<AntigravityEndpoint | null> {
    if (this.endpoint) return this.endpoint;
    const attached = await this.discoverRunningHub();
    if (attached) {
      this.endpoint = attached;
    }
    return attached;
  }

  /**
   * Drop the cached endpoint (and per-endpoint model enum cache) without
   * killing any owned child. Used by read-only consumers like usage polling
   * to recover when an attached hub restarts on a new port.
   */
  clearEndpoint(): void {
    this.endpoint = null;
    this.enumCache.clear();
  }

  /** Clear the cached model key -> enum mapping without dropping the active endpoint. */
  clearEnumCache(): void {
    this.enumCache.clear();
  }

  /** Stop the server if we own it. No-op when attached to the IDE's hub. */
  stop(): void {
    if (this.child && !this.child.killed) {
      try {
        this.child.kill();
      } catch {
        /* best effort */
      }
    }
    this.child = null;
    this.endpoint = null;
    this.enumCache.clear();
  }

  // ---- RPC ---------------------------------------------------------------

  /** Low-level Connect-RPC POST returning parsed JSON. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private rpc<T = any>(method: string, body: unknown, ep: AntigravityEndpoint,
    timeoutMs = 120_000, abortSignal?: AbortSignal): Promise<T> {
    const payload = Buffer.from(JSON.stringify(body));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      let detachAbort: (() => void) | undefined;
      // Self-diagnosing timeout: include elapsed wall-clock, the endpoint port,
      // and the prompt size so a timeout in main.log distinguishes a runaway
      // prompt (large KB) from a slow/wedged server (small KB, full elapsed).
      const startedAt = Date.now();
      const promptLen =
        body && typeof body === 'object' && typeof (body as { prompt?: unknown }).prompt === 'string'
          ? (body as { prompt: string }).prompt.length
          : payload.length;
      const timeoutMessage = (): string =>
        `Antigravity ${method} timed out after ${Math.round((Date.now() - startedAt) / 1000)}s ` +
        `(port ${ep.httpsPort}, prompt ${Math.round(promptLen / 1000)}KB, limit ${Math.round(timeoutMs / 1000)}s)`;
      const finish = (err: Error | null, value?: T): void => {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        detachAbort?.();
        if (err) reject(err);
        else resolve(value as T);
      };
      const req = https.request(
        {
          host: '127.0.0.1',
          port: ep.httpsPort,
          path: `/${SERVICE}/${method}`,
          method: 'POST',
          // The server uses a self-signed cert on localhost.
          rejectUnauthorized: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            'x-codeium-csrf-token': ep.csrf,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c as Buffer));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if ((res.statusCode ?? 0) >= 400) {
              finish(new Error(
                `Antigravity ${method} HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
              return;
            }
            try {
              finish(null, JSON.parse(text) as T);
            } catch {
              finish(new Error(`Antigravity ${method} bad JSON: ${text.slice(0, 200)}`));
            }
          });
          res.on('error', (e) =>
            finish(e instanceof Error ? e : new Error(String(e))));
        },
      );
      // Hard wall-clock cap. The `timeout` option / 'timeout' event below only
      // fire on socket INACTIVITY, which a server that accepts the POST and then
      // holds the connection open during a slow or wedged inference never trips.
      // Without this an in-flight GetModelResponse can hang indefinitely and the
      // agent turn stays on "Thinking..." forever. This timer fires on elapsed
      // wall-clock regardless of socket activity.
      hardTimer = setTimeout(() => {
        req.destroy(new Error(timeoutMessage()));
      }, timeoutMs);
      req.on('timeout', () => req.destroy(new Error(timeoutMessage())));
      req.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))));
      // Cancellation. GetModelResponse is buffered, so an abandoned turn would
      // otherwise keep generating for the full timeout and only then resolve
      // into a void. Destroying the request settles it immediately, and the
      // server survives it -- a Heartbeat straight after a mid-flight destroy
      // answers normally, so no respawn is needed.
      if (abortSignal) {
        if (abortSignal.aborted) {
          req.destroy(new Error('Operation cancelled'));
        } else {
          const onAbort = (): void => {
            req.destroy(new Error('Operation cancelled'));
          };
          abortSignal.addEventListener('abort', onAbort, { once: true });
          detachAbort = () => abortSignal.removeEventListener('abort', onAbort);
        }
      }
      req.write(payload);
      req.end();
    });
  }

  /**
   * Send a one-shot prompt to a model identified by its stable KEY (preferred)
   * or enum. Returns the model's text response.
   *
   * Retries the GetModelResponse RPC ONCE on a transport TIMEOUT only. The
   * observed timeout cause is an intermittent RUNAWAY generation: the model
   * emits its answer then keeps generating a hallucinated tail past the limit
   * (GetModelResponse is buffered, so a runaway is only visible as the whole
   * call exceeding the timeout - it cannot be stopped client-side). A fresh
   * generation usually does not run away, so we re-issue the call, dropping
   * this.endpoint first so a genuinely crashed server is respawned. We do NOT
   * retry an AntigravityVersionGateError (permanent: wrong --override_ide_version,
   * a respawn re-creates the same gate) or an HTTP 4xx (client/auth error). Worst
   * case latency is ~2x timeoutMs plus one backoff and one respawn cycle.
   */
  async getModelResponse(prompt: string, modelKeyOrEnum: string,
    timeoutMs = 120_000, abortSignal?: AbortSignal): Promise<string> {
    const MAX_ATTEMPTS = 2;
    const RETRY_BACKOFF_MS = 1_000;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (abortSignal?.aborted) throw new Error('Operation cancelled');
      if (attempt > 1) {
        // Re-discover before the retry: a crashed server is respawned, an alive
        // one re-found. We DO retry against the same alive endpoint -- the common
        // timeout cause is an intermittent runaway generation, and a fresh
        // generation usually does not run away. A truly wedged server is rare and
        // costs one extra timeout; recovering the common case is worth it.
        this.endpoint = null;
        await delay(RETRY_BACKOFF_MS);
      }
      const ep = await this.ensureRunning();
      const enumName = modelKeyOrEnum.startsWith('MODEL_')
        ? modelKeyOrEnum
        : await this.resolveModelEnum(modelKeyOrEnum, ep);
      try {
        const res = await this.rpc<{ response?: string }>(
          'GetModelResponse', { prompt, model: enumName }, ep, timeoutMs, abortSignal);
        const text = res.response ?? '';
        if (typeof text === 'string' && text.includes('no longer supported')) {
          throw new AntigravityVersionGateError(
            `Antigravity backend rejected the build (version gate). Server must run with ` +
            `--override_ide_version ${this.overrideIdeVersion}. Got: ${text}`);
        }
        return text;
      } catch (err) {
        lastErr = err;
        // Permanent failures: never retry.
        if (err instanceof AntigravityVersionGateError) throw err;
        // A cancelled turn is not a transport fault -- retrying it would run
        // the generation the user just stopped.
        if (abortSignal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = msg.includes('timed out');
        const isHttp4xx = /HTTP 4\d\d/.test(msg);
        if (!isTimeout || isHttp4xx || attempt >= MAX_ATTEMPTS) throw err;
        // Timeout (likely an intermittent runaway): fall through and retry.
      }
    }
    // Unreachable: the loop either returns or throws on every path.
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Full model catalog as {key -> info}. */
  async getAvailableModels(ep?: AntigravityEndpoint): Promise<Map<string, AntigravityModelInfo>> {
    const endpoint = ep ?? (await this.ensureRunning());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = await this.rpc<{ response?: { models?: Record<string, any>; tieredModelIds?: { flash?: string[] } } }>(
      'GetAvailableModels', {}, endpoint, 30_000);
    const models = data.response?.models ?? {};
    const flashSlots = new Set(data.response?.tieredModelIds?.flash ?? []);
    const out = new Map<string, AntigravityModelInfo>();
    for (const [key, v] of Object.entries(models)) {
      out.set(key, {
        key,
        enum: v.model,
        displayName: v.displayName ?? v.label ?? '',
        apiProvider: v.apiProvider,
        tieredFlash: flashSlots.has(key),
        disabled: v.disabled === true,
        contextWindowTokens: v.maxTokens,
        maxOutputTokens: v.maxOutputTokens,
      });
    }
    return out;
  }

  /**
   * Resolve a stable model KEY (or displayName) to the server's current enum.
   * Cached per endpoint. Throws if not found.
   */
  async resolveModelEnum(keyOrDisplayName: string, ep?: AntigravityEndpoint): Promise<string> {
    const cached = this.enumCache.get(keyOrDisplayName);
    if (cached) return cached;
    const endpoint = ep ?? (await this.ensureRunning());
    const catalog = await this.getAvailableModels(endpoint);

    const byKey = catalog.get(keyOrDisplayName);
    if (byKey?.enum) {
      this.enumCache.set(keyOrDisplayName, byKey.enum);
      return byKey.enum;
    }
    for (const info of catalog.values()) {
      if (info.displayName && info.displayName.toLowerCase() === keyOrDisplayName.toLowerCase() && info.enum) {
        this.enumCache.set(keyOrDisplayName, info.enum);
        return info.enum;
      }
    }
    if (isDesktopFlashSelection(keyOrDisplayName)) {
      const userStatus = await this.getUserStatus(endpoint).catch(() => null);
      const replacement = resolveDesktopFlashSelection(keyOrDisplayName, catalog, userStatus);
      if (replacement) {
        this.enumCache.set(keyOrDisplayName, replacement);
        return replacement;
      }
      const label = keyOrDisplayName === DEFAULT_GEMINI_MODEL_KEY ? 'Gemini' : 'Gemini Flash';
      throw new Error(`No compatible ${label} model is available through Antigravity Desktop. Refresh the model picker and select an available model.`);
    }
    throw new Error(
      `Antigravity model ${keyOrDisplayName} not found; available keys: ` +
      `${[...catalog.keys()].join(', ')}`);
  }

  /** Raw GetUserStatus (used by the usage meter). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getUserStatus(ep?: AntigravityEndpoint): Promise<any> {
    const endpoint = ep ?? (await this.ensureRunning());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = await this.rpc<{ userStatus?: any }>('GetUserStatus', {}, endpoint, 15_000);
    return data.userStatus ?? {};
  }

  /** Query Google OAuth authentication state from the language server. */
  async getAuthStatus(ep?: AntigravityEndpoint): Promise<AntigravityAuthStatusResponse> {
    const endpoint = ep ?? (await this.ensureRunning());
    return await this.rpc<AntigravityAuthStatusResponse>('GetAuthStatus', {}, endpoint, 15_000);
  }

  /**
   * Initiate the Antigravity language server's native Google OAuth login flow.
   * The server opens the system browser with PKCE + loopback callback and resolves
   * once login completes or is cancelled.
   */
  async startGoogleLogin(ep?: AntigravityEndpoint): Promise<AntigravityAuthStatusResponse> {
    const endpoint = ep ?? (await this.ensureRunning());
    return await this.rpc<AntigravityAuthStatusResponse>('Login', {}, endpoint, 5 * 60_000);
  }

  /** Inspect an in-flight Google login session (including its browser authUrl). */
  async getLoginSession(ep?: AntigravityEndpoint): Promise<AntigravityLoginSessionResponse> {
    const endpoint = ep ?? (await this.ensureRunning());
    return await this.rpc<AntigravityLoginSessionResponse>('GetLoginSession', {}, endpoint, 10_000);
  }

  /** Cancel an in-flight Google login session on the language server. */
  async cancelGoogleLogin(ep?: AntigravityEndpoint): Promise<void> {
    const endpoint = ep ?? (await this.ensureRunning());
    await this.rpc('CancelLogin', {}, endpoint, 10_000);
  }

  /** Sign out of the active Google account in the Antigravity language server. */
  async googleLogout(ep?: AntigravityEndpoint): Promise<void> {
    const endpoint = ep ?? (await this.ensureRunning());
    await this.rpc('AuthLogout', {}, endpoint, 15_000);
  }

  // ---- mode A: discover a running hub ------------------------------------

  private async discoverRunningHub(): Promise<AntigravityEndpoint | null> {
    const daemonHub = await this.discoverDaemonHub();
    if (daemonHub) return daemonHub;

    if (process.platform === 'darwin') {
      return this.discoverMacOSHub();
    }
    if (process.platform !== 'win32') return null;
    const ps =
      `$p = Get-CimInstance Win32_Process -Filter 'Name="language_server.exe"' | ` +
      `Where-Object { $_.CommandLine -match '--subclient_type hub' } | Select-Object -First 1; ` +
      `if (-not $p) { Write-Output 'NONE'; exit } ` +
      `$csrf = if ($p.CommandLine -match '--csrf_token (\\S+)') { $matches[1] } else { '' }; ` +
      `$ports = Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction SilentlyContinue | ` +
      `Select-Object -ExpandProperty LocalPort | Sort-Object; ` +
      `Write-Output ($csrf + '|' + ($ports -join ','))`;
    const out = await this.runPowerShell(ps).catch(() => '');
    const line = out.trim();
    if (!line || line === 'NONE') return null;
    const [csrf, ports] = line.split('|');
    const portList = (ports || '').split(',').map((x) => parseInt(x, 10)).filter(Boolean);
    if (!csrf || portList.length === 0) return null;
    // Probe each listener rather than assuming the lower port is the TLS one.
    // That ordering is incidental to the IDE build and was observed inverted
    // on 2026-09-15 (1792 spoke plain HTTP, 51717 spoke TLS); since `rpc` uses
    // https.request, picking the HTTP port fails the handshake, discovery
    // reports no hub, and Nimbalyst spawns a second language_server instead of
    // attaching to the user's running editor. The macOS path already does this.
    for (const httpsPort of portList) {
      const ep: AntigravityEndpoint = { httpsPort, csrf, owned: false };
      if (await this.isHealthy(ep)) return ep;
    }
    return null;
  }

  /**
   * Discover an already-running Antigravity hub from daemon metadata files
   * (`~/.gemini/antigravity/daemon/hub_*.json`).
   *
   * Antigravity 2.34+ no longer passes `--csrf_token` on the language_server
   * command line; instead it writes `{ pid, httpsPort, csrfToken }` to a daemon
   * JSON file. Checking these files first works cross-platform (macOS, Linux,
   * Windows) and avoids spawning `ps`/`lsof` when the metadata is present.
   */
  private async discoverDaemonHub(
    daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon'),
  ): Promise<AntigravityEndpoint | null> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(daemonDir);
    } catch {
      return null;
    }

    const candidates: Array<{ httpsPort: number; csrf: string; pid?: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!/^hub_.*\.json$/i.test(entry)) continue;
      const fullPath = path.join(daemonDir, entry);
      try {
        const [stat, raw] = await Promise.all([
          fs.promises.stat(fullPath),
          fs.promises.readFile(fullPath, 'utf8'),
        ]);
        const parsed = JSON.parse(raw) as {
          pid?: unknown;
          httpsPort?: unknown;
          csrfToken?: unknown;
        };
        const httpsPort = typeof parsed.httpsPort === 'number' ? parsed.httpsPort : NaN;
        const csrf = typeof parsed.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
        const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : undefined;
        if (!Number.isInteger(httpsPort) || httpsPort <= 0 || httpsPort > 65_535 || !csrf) {
          continue;
        }
        candidates.push({ httpsPort, csrf, pid, mtimeMs: stat.mtimeMs });
      } catch {
        /* ignore malformed or concurrently removed daemon files */
      }
    }

    // Prefer the most recently written daemon metadata file first.
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Skip our own owned standalone language_server so discovery never treats it
    // as an external IDE hub (which could otherwise trigger stop() on ourselves).
    const ownedPid = this.child && this.child.exitCode === null ? this.child.pid : undefined;
    const ownedPort = this.endpoint?.owned ? this.endpoint.httpsPort : undefined;

    for (const candidate of candidates) {
      if (ownedPid !== undefined && candidate.pid === ownedPid) {
        continue;
      }
      if (ownedPort !== undefined && candidate.httpsPort === ownedPort) {
        continue;
      }
      if (candidate.pid !== undefined && !this.isPidAlive(candidate.pid)) {
        continue;
      }
      const ep: AntigravityEndpoint = {
        httpsPort: candidate.httpsPort,
        csrf: candidate.csrf,
        owned: false,
      };
      if (await this.isHealthy(ep)) return ep;
    }
    return null;
  }

  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
  }

  /**
   * Find an Antigravity hub that is already running on macOS.
   *
   * Antigravity starts its HTTPS listener with port 0, so the resolved port is
   * not present in the process arguments. Read the CSRF token from the command
   * line and the listener ports from lsof, then let Heartbeat identify the HTTPS
   * endpoint. Trying each port also avoids relying on the incidental lower-port
   * ordering used by the current IDE build.
   */
  private async discoverMacOSHub(): Promise<AntigravityEndpoint | null> {
    const processList = await this.runCommand(
      '/bin/ps',
      ['-axww', '-o', 'pid=,command='],
    ).catch(() => '');

    for (const processInfo of parseMacOSHubProcesses(processList)) {
      const listeners = await this.runCommand(
        '/usr/sbin/lsof',
        [
          '-nP',
          '-a',
          '-p', String(processInfo.pid),
          '-iTCP',
          '-sTCP:LISTEN',
          '-F', 'n',
        ],
      ).catch(() => '');

      for (const httpsPort of parseLsofListenerPorts(listeners)) {
        const ep: AntigravityEndpoint = {
          httpsPort,
          csrf: processInfo.csrf,
          owned: false,
        };
        if (await this.isHealthy(ep)) return ep;
      }
    }
    return null;
  }

  // ---- mode B: spawn our own --------------------------------------------

  private async spawnStandalone(): Promise<AntigravityEndpoint> {
    const binary = AntigravityServerManager.binaryPath();
    if (!fs.existsSync(binary)) {
      throw new Error(
        `Antigravity language server not found at ${binary}. Install Antigravity or ` +
        `open the Antigravity IDE.`);
    }

    const csrf = `nimbalyst-${randomUUID()}`;

    const bindErrors: Array<{ port: number; reason: string }> = [];
    for (const port of this.spawnPortCandidates) {
      const args = [
        '--standalone',
        '--subclient_type', 'hub',
        '--override_ide_name', 'antigravity',
        '--override_ide_version', this.overrideIdeVersion,
        '--override_user_agent_name', 'antigravity',
        '--api_server_url', 'https://generativelanguage.googleapis.com',
        '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com',
        '--csrf_token', csrf,
        '--https_server_port', String(port),
        '--app_data_dir', 'antigravity',
        '--enable_sidecars',
      ];
      const child = spawn(binary, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
        windowsHide: true,
      });

      let stderrBuf = '';
      const STDERR_CAP = 16 * 1024;
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < STDERR_CAP) {
          stderrBuf += chunk.toString('utf8').slice(0, STDERR_CAP - stderrBuf.length);
        }
      });

      this.child = child;
      child.on('exit', () => {
        if (this.child === child) {
          this.child = null;
          this.endpoint = null;
          this.enumCache.clear();
        }
      });

      const ep: AntigravityEndpoint = { httpsPort: port, csrf, owned: true };
      const deadline = Date.now() + 60_000;
      let bindFailed = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          const reason = stderrBuf.trim() || `exit code ${child.exitCode}`;
          bindErrors.push({ port, reason: reason.slice(0, 500) });
          bindFailed = /bind|access permissions|address already in use|EADDRINUSE/i.test(stderrBuf);
          break;
        }
        if (await this.isHealthy(ep)) return ep;
        await delay(500);
      }

      if (!bindFailed && child.exitCode === null) {
        this.stop();
        throw new Error(
          `Antigravity language server did not become healthy on port ${port} within 60s`,
        );
      }
    }

    this.stop();
    const tried = bindErrors.map((e) => `${e.port}: ${e.reason.split('\n')[0]}`).join('; ');
    throw new Error(
      `Antigravity server exited early on all candidate ports. Tried: ${tried}`,
    );
  }


  /**
   * Spawn the standalone server under a cross-process lock so that, when
   * several backend module processes start together (the meta-agent spawns each
   * child session in its own worktree, and each workspace gets its own backend
   * module process), exactly ONE of them spawns the language server and the
   * rest discover and attach to it. Without this, two processes both miss
   * discovery during the spawn window and each launch a server; the pair share
   * --app_data_dir and the ~/.gemini OAuth and contend until GetModelResponse
   * times out.
   */
  private async spawnStandaloneSerialized(): Promise<AntigravityEndpoint> {
    const lockPath = AntigravityServerManager.SPAWN_LOCK_PATH;
    let holding = await acquireSpawnLock(lockPath);
    if (!holding) {
      // A live sibling is spawning. Wait for its server, then attach.
      const sibling = await this.waitForHub(AntigravityServerManager.SPAWN_WAIT_MS);
      if (sibling) return sibling;
      // Sibling stalled past the wait window: steal the lock and spawn
      // ourselves rather than deadlock this session.
      await releaseSpawnLock(lockPath);
      holding = await acquireSpawnLock(lockPath);
      if (!holding) {
        const late = await this.waitForHub(AntigravityServerManager.SPAWN_WAIT_MS);
        if (late) return late;
        // Last resort: spawn without the lock so the user is never stuck.
        return this.spawnStandalone();
      }
    }
    try {
      // A sibling may have finished spawning between our discovery miss and
      // taking the lock -- re-check before spawning a duplicate.
      const late = await this.discoverRunningHub();
      if (late) return late;
      return await this.spawnStandalone();
    } finally {
      await releaseSpawnLock(lockPath);
    }
  }

  /** Poll for a running hub (IDE or a sibling backend's server) until timeout. */
  private async waitForHub(timeoutMs: number): Promise<AntigravityEndpoint | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ep = await this.discoverRunningHub();
      if (ep) return ep;
      await delay(1_000);
    }
    return null;
  }

  // ---- helpers -----------------------------------------------------------

  private async isHealthy(ep: AntigravityEndpoint): Promise<boolean> {
    try {
      await this.rpc('Heartbeat', {}, ep, 4_000);
      return true;
    } catch {
      return false;
    }
  }

  private runPowerShell(script: string): Promise<string> {
    return this.runCommand('powershell', ['-NoProfile', '-Command', script]);
  }

  private runCommand(executable: string, args: readonly string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        executable,
        [...args],
        { timeout: 30_000, windowsHide: true },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
  }
}

interface MacOSHubProcess {
  pid: number;
  csrf: string;
}

function parseMacOSHubProcesses(output: string): MacOSHubProcess[] {
  const hubs: MacOSHubProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (
      !command.includes('language_server') ||
      !/(?:^|\s)--subclient_type(?:=|\s+)hub(?:\s|$)/.test(command) ||
      !/(?:^|\s)--app_data_dir(?:=|\s+)antigravity(?:\s|$)/.test(command)
    ) {
      continue;
    }
    const csrfMatch = command.match(/(?:^|\s)--csrf_token(?:=|\s+)(\S+)/);
    if (!csrfMatch?.[1]) continue;
    hubs.push({ pid, csrf: csrfMatch[1] });
  }
  return hubs;
}

function parseLsofListenerPorts(output: string): number[] {
  const ports = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^n.+:(\d+)$/);
    if (!match) continue;
    const port = Number(match[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65_535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
