import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ColabAuth, type ColabAuthOptions } from './auth.js';
import { PublicColabApi } from './api/public.js';
import { TunnelColabApi } from './api/tunnel.js';
import { AsyncQueue } from './async-queue.js';
import { ColabGoError, toErrorMessage } from './errors.js';
import { GPU_VRAM_GB, MODEL_CATALOG, assertValidModelRef, getCatalogEntry, isValidModelRef } from './models.js';
import { RuntimeInstance } from './session.js';
import type {
  AccountInfo,
  ApiMode,
  AssignedRuntime,
  BackendKind,
  ChatOptions,
  ChatResult,
  ChatStreamEvent,
  ComputeUnitInfo,
  ConnectionInfo,
  GpuInfo,
  ModelCatalogEntry,
  ModelPullProgress,
  ProgressEvent,
  RunningModelInfo,
  RuntimeSpecInfo,
  RuntimeSpecKey,
  RuntimeStatus,
} from './types.js';

export interface ColabGoOptions {
  auth?: ColabAuth;
  authOptions?: ColabAuthOptions;
  /** 'auto' probes the official Public API and falls back to Colab's session backend. */
  backend?: ApiMode;
  /** Preferred GPU accelerator ("T4", "L4", "A100", "H100", "G4", "NONE") or "auto". */
  accelerator?: string;
  highMemory?: boolean;
  /** Shut down VM after this much inactivity. Default 10 minutes. */
  idleTimeoutMs?: number;
  /** Hard lifetime cap per Colab VM so abandoned runtimes stop spending credits. Default 60 minutes. */
  maxRuntimeMs?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  kernelPoolSize?: number;
  /** Refuse to start runtimes when paid compute-unit balance is 0. Default false. */
  requirePositiveBalance?: boolean;
  /** Automatically pull a requested model when missing during chat. Default true. */
  autoPull?: boolean;
  /** Path to JSON file tracking Colab VMs owned by this package so cleanup never touches foreign VMs. */
  statePath?: string;
  /** Enable Ollama FlashAttention. Default false (avoids llama.cpp FA warmup hangs on T4 / Gemma SWA). */
  flashAttention?: boolean;
  /** Override Ollama LLM library (e.g. 'cuda_v12'). Default '' auto-prefers cuda_v12 when installed. */
  ollamaLibrary?: string;
}

export interface StartOptions {
  model?: string;
  accelerator?: string;
  highMemory?: boolean;
  signal?: AbortSignal;
  onProgress?: (e: ProgressEvent) => void;
}

interface OwnedRecord {
  key: string;
  backend: BackendKind;
  runtimeId: string;
  endpoint: string;
  accelerator: string;
  createdAt: number;
}

interface OwnedStateFile {
  runtimes: OwnedRecord[];
}

function defaultStatePath(): string {
  return (
    process.env.COLABGO_STATE_PATH ||
    path.join(os.homedir(), '.config', 'colabgo', 'managed-runtimes.json')
  );
}

export class ColabGo {
  readonly auth: ColabAuth;
  readonly publicApi: PublicColabApi;
  readonly tunnelApi: TunnelColabApi;

  private mode: ApiMode;
  private resolvedBackend: BackendKind | null = null;
  private opts: Required<
    Pick<
      ColabGoOptions,
      | 'accelerator'
      | 'highMemory'
      | 'idleTimeoutMs'
      | 'maxRuntimeMs'
      | 'maxConcurrent'
      | 'maxQueue'
      | 'kernelPoolSize'
      | 'requirePositiveBalance'
      | 'autoPull'
    >
  >;
  private statePath: string;
  private ollamaEnv: Record<string, string>;

  private state: RuntimeStatus['state'] = 'idle';
  private lastError?: string;
  private instance: RuntimeInstance | null = null;
  private record: OwnedRecord | null = null;
  private startedAt?: number;
  private lastActiveAt?: number;
  private gpu?: GpuInfo;
  private installedModels: string[] = [];
  private runningModels: RunningModelInfo[] = [];
  private activePull?: ModelPullProgress & { model: string };
  private activePulls = 0;
  private activeChats = 0;
  private slotWaiters: Array<{
    resolve: () => void;
    reject: (e: unknown) => void;
    signal?: AbortSignal;
  }> = [];
  private activeControllers = new Set<AbortController>();
  private watchdog?: NodeJS.Timeout;

  private startPromise: Promise<RuntimeStatus> | null = null;
  private stopPromise: Promise<void> | null = null;
  private progressListeners = new Set<(e: ProgressEvent) => void>();
  private cachedEmail?: string;
  private ccuCache?: { value: ComputeUnitInfo; at: number };

  constructor(options: ColabGoOptions = {}) {
    this.auth = options.auth ?? new ColabAuth(options.authOptions);
    const getToken = (force?: boolean) => this.auth.getAccessToken({ forceRefresh: force });
    this.publicApi = new PublicColabApi({ getToken });
    this.tunnelApi = new TunnelColabApi({ getToken });

    this.mode = options.backend ?? 'auto';
    this.opts = {
      accelerator: options.accelerator ?? 'auto',
      highMemory: options.highMemory ?? false,
      idleTimeoutMs: options.idleTimeoutMs ?? 10 * 60_000,
      maxRuntimeMs: options.maxRuntimeMs ?? 60 * 60_000,
      maxConcurrent: Math.max(1, options.maxConcurrent ?? 2),
      maxQueue: Math.max(0, options.maxQueue ?? 20),
      kernelPoolSize: Math.max(1, options.kernelPoolSize ?? 4),
      requirePositiveBalance: options.requirePositiveBalance ?? false,
      autoPull: options.autoPull ?? true,
    };
    this.statePath = options.statePath ?? defaultStatePath();
    const fa =
      options.flashAttention !== undefined
        ? options.flashAttention ? '1' : '0'
        : process.env.OLLAMA_FLASH_ATTENTION ?? '0';
    this.ollamaEnv = {
      OLLAMA_FLASH_ATTENTION: fa,
      OLLAMA_LLM_LIBRARY: options.ollamaLibrary ?? process.env.OLLAMA_LLM_LIBRARY ?? '',
    };
  }

  private emitProgress(e: ProgressEvent): void {
    for (const cb of this.progressListeners) {
      try {
        cb(e);
      } catch {
        // ignore listener errors
      }
    }
  }

  private touch(): void {
    this.lastActiveAt = Date.now();
  }

  private async resolveBackend(): Promise<BackendKind> {
    if (this.resolvedBackend) return this.resolvedBackend;
    if (this.mode === 'public') {
      this.resolvedBackend = 'public';
      return 'public';
    }
    if (this.mode === 'tunnel') {
      this.resolvedBackend = 'tunnel';
      return 'tunnel';
    }
    // 'auto': prefer official Public API when enabled/allowed for this OAuth client.
    if (await this.publicApi.probe()) {
      this.resolvedBackend = 'public';
      return 'public';
    }
    // Verify session backend works so misconfigured tokens fail clearly.
    await this.tunnelApi.listAssignments();
    this.resolvedBackend = 'tunnel';
    return 'tunnel';
  }

  async getComputeUnits(forceRefresh = false): Promise<ComputeUnitInfo> {
    if (!forceRefresh && this.ccuCache && Date.now() - this.ccuCache.at < 15_000) {
      return this.ccuCache.value;
    }
    const value = await this.tunnelApi.ccuInfo();
    this.ccuCache = { value, at: Date.now() };
    return value;
  }

  async getAccountInfo(): Promise<AccountInfo> {
    const backend = await this.resolveBackend();
    const warnings: string[] = [];
    const [ccu, tier, email] = await Promise.all([
      this.getComputeUnits().catch(() => undefined),
      this.publicApi.getSubscription().catch(() => undefined),
      this.cachedEmail
        ? Promise.resolve(this.cachedEmail)
        : this.auth.getEmail().then((e) => {
            if (e) this.cachedEmail = e;
            return e;
          }),
    ]);

    // Colab's /tun/m/ccu-info assignmentsCount lags ~1 minute after unassignment.
    // Prefer the live authoritative assignments list count when reachable.
    if (ccu) {
      try {
        const live = await this.tunnelApi.listAssignments();
        ccu.assignmentsCount = live.length;
      } catch {
        // keep ccu-info's reported count
      }
    }

    if (ccu && ccu.balance <= 0) {
      warnings.push(
        `Colab compute-unit balance is 0. Currently eligible GPUs: ${ccu.eligibleGpus.join(', ') || 'none (CPU only)'}. ` +
          'Per Colab’s FAQ, non-notebook web/remote use on free runtimes without a positive compute-unit balance may be terminated without warning.',
      );
    }
    return {
      email,
      tier,
      backend,
      computeUnits: ccu,
      warnings,
    };
  }

  async listRuntimeSpecs(): Promise<RuntimeSpecInfo[]> {
    const backend = await this.resolveBackend();
    if (backend === 'public') {
      return this.publicApi.listSpecs();
    }
    const ccu = await this.getComputeUnits().catch(() => undefined);
    const gpus = ['T4', 'L4', 'A100', 'H100', 'G4'];
    const specs: RuntimeSpecInfo[] = gpus.map((g) => ({
      key: { variant: 'VARIANT_GPU', accelerator: g, shape: 'SHAPE_STANDARD' },
      eligible: ccu ? ccu.eligibleGpus.includes(g) : g === 'T4',
    }));
    specs.push({
      key: { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' },
      eligible: true,
    });
    return specs;
  }

  async listRemoteRuntimes(): Promise<AssignedRuntime[]> {
    const backend = await this.resolveBackend();
    return backend === 'public'
      ? this.publicApi.listRuntimes()
      : this.tunnelApi.listAssignments();
  }

  private readOwnedFile(): OwnedStateFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as OwnedStateFile;
      if (Array.isArray(raw.runtimes)) return raw;
    } catch {
      // missing or corrupt
    }
    return { runtimes: [] };
  }

  private writeOwnedFile(data: OwnedStateFile): void {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      // best-effort persistence
    }
  }

  private rememberOwned(rec: OwnedRecord): void {
    const data = this.readOwnedFile();
    data.runtimes = data.runtimes.filter((r) => r.key !== rec.key);
    data.runtimes.push(rec);
    this.writeOwnedFile(data);
  }

  private forgetOwned(key: string): void {
    const data = this.readOwnedFile();
    data.runtimes = data.runtimes.filter((r) => r.key !== key);
    this.writeOwnedFile(data);
  }

  private isOwnedBackendAndId(backend: BackendKind, id: string, endpoint?: string): boolean {
    const data = this.readOwnedFile();
    return data.runtimes.some(
      (r) =>
        r.backend === backend &&
        (r.key === `${backend}:${id}` || r.runtimeId === id || (endpoint && r.endpoint === endpoint)),
    );
  }

  private async unassignRecord(rec: { backend: BackendKind; runtimeId: string; endpoint: string }): Promise<void> {
    if (rec.backend === 'public') {
      try {
        await this.publicApi.deleteRuntime(rec.runtimeId);
      } catch (err) {
        if (!(err instanceof ColabGoError && err.status === 404)) {
          // Try tunnel fallback before giving up (public API may not be accessible for this client).
          try {
            await this.tunnelApi.unassign(rec.endpoint);
          } catch {
            throw err;
          }
        }
      }
    } else {
      await this.tunnelApi.unassign(rec.endpoint);
    }
    // Only forget ownership after release succeeded (or confirmed 404/already gone).
    this.forgetOwned(`${rec.backend}:${rec.runtimeId}`);
  }

  private pickAccelerator(requested: string, model: string | undefined, ccu?: ComputeUnitInfo): string {
    const eligible = ccu?.eligibleGpus?.length ? ccu.eligibleGpus : ['T4'];
    if (requested && requested !== 'auto') {
      if (requested !== 'NONE' && ccu && !eligible.includes(requested)) {
        throw new ColabGoError(
          'NO_ELIGIBLE_RUNTIME',
          `GPU "${requested}" is not currently eligible on your Colab account. Eligible GPUs: ${eligible.join(', ') || 'none'}.`,
          {
            hint:
              ccu.balance <= 0
                ? 'Your compute-unit balance is 0. Choose an eligible GPU (e.g. T4) or buy Colab compute units at https://colab.research.google.com/signup.'
                : 'Try "auto" GPU selection or another accelerator.',
          },
        );
      }
      return requested;
    }

    const order = ['T4', 'L4', 'A100', 'G4', 'H100'];
    const candidates = order.filter((g) => eligible.includes(g));
    for (const extra of eligible) if (!candidates.includes(extra)) candidates.push(extra);
    if (candidates.length === 0) {
      throw new ColabGoError('NO_ELIGIBLE_RUNTIME', 'No GPU accelerators are eligible on this account.', {
        hint: 'A CPU runtime can be requested with accelerator: "NONE".',
      });
    }
    const minVram = model ? (getCatalogEntry(model)?.minVramGb ?? 8) : 8;
    for (const g of candidates) {
      if ((GPU_VRAM_GB[g] ?? 16) >= minVram) return g;
    }
    return candidates[candidates.length - 1]!;
  }

  status(): RuntimeStatus {
    const now = Date.now();
    const ready = this.state === 'ready' && this.instance !== null;
    const idleRemaining = this.lastActiveAt !== undefined ? this.opts.idleTimeoutMs - (now - this.lastActiveAt) : undefined;
    const lifeRemaining = this.startedAt !== undefined ? this.opts.maxRuntimeMs - (now - this.startedAt) : undefined;
    return {
      state: this.state,
      backend: this.instance?.runtime.backend ?? this.resolvedBackend ?? undefined,
      runtimeId: this.instance?.runtime.id,
      endpoint: this.instance?.runtime.endpoint,
      accelerator: this.instance?.runtime.spec.accelerator,
      gpu: this.gpu,
      ollamaReady: Boolean(this.instance?.ollamaReady && ready),
      installedModels: [...this.installedModels],
      runningModels: [...this.runningModels],
      startedAt: this.startedAt,
      lastActiveAt: this.lastActiveAt,
      idleTimeoutMs: this.opts.idleTimeoutMs,
      maxRuntimeMs: this.opts.maxRuntimeMs,
      remainingIdleMs: idleRemaining !== undefined ? Math.max(0, idleRemaining) : undefined,
      remainingLifetimeMs: lifeRemaining !== undefined ? Math.max(0, lifeRemaining) : undefined,
      activeRequests: this.activeChats,
      queuedRequests: this.slotWaiters.length,
      activePull: this.activePull,
      error: this.lastError,
    };
  }

  async refreshStatus(): Promise<RuntimeStatus> {
    if (this.instance && this.state === 'ready') {
      try {
        await this.instance.refreshModels();
      } catch {
        // kernel may be busy or temporarily unreachable; keep cached lists
      }
    }
    return this.status();
  }

  private ensureWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      void this.checkBudgets();
    }, 15_000);
    this.watchdog.unref?.();
  }

  private async checkBudgets(): Promise<void> {
    if (!this.instance || this.state === 'idle' || this.state === 'stopping') return;
    const now = Date.now();
    if (this.startedAt && now - this.startedAt >= this.opts.maxRuntimeMs) {
      await this.stop().catch(() => {});
      this.lastError = `Runtime stopped automatically after reaching the ${Math.round(this.opts.maxRuntimeMs / 60000)} minute session limit.`;
      this.state = 'idle';
      return;
    }
    if (
      this.activeChats === 0 &&
      this.activePulls === 0 &&
      this.lastActiveAt &&
      now - this.lastActiveAt >= this.opts.idleTimeoutMs
    ) {
      await this.stop().catch(() => {});
      this.state = 'idle';
    }
  }

  async start(opts: StartOptions = {}): Promise<RuntimeStatus> {
    if (opts.onProgress) this.progressListeners.add(opts.onProgress);
    try {
      if (this.stopPromise) await this.stopPromise.catch(() => {});
      if (this.startPromise) {
        if (opts.signal?.aborted) throw new ColabGoError('CANCELLED', 'Start cancelled.');
        return await this.startPromise;
      }
      this.startPromise = this.doStart(opts).finally(() => {
        this.startPromise = null;
      });
      return await this.startPromise;
    } finally {
      if (opts.onProgress) this.progressListeners.delete(opts.onProgress);
    }
  }

  private async doStart(opts: StartOptions): Promise<RuntimeStatus> {
    this.lastError = undefined;
    this.touch();

    const ccu = await this.getComputeUnits().catch(() => undefined);
    if (this.opts.requirePositiveBalance && ccu && ccu.balance <= 0) {
      throw new ColabGoError(
        'INSUFFICIENT_CREDITS',
        `Colab compute-unit balance is ${ccu.balance}. A positive paid compute-unit balance is required.`,
        { hint: 'Buy compute units at https://colab.research.google.com/signup.' },
      );
    }

    const accelerator = this.pickAccelerator(opts.accelerator ?? this.opts.accelerator, opts.model, ccu);

    // Reuse current healthy instance when already running.
    if (this.instance && this.state === 'ready' && this.instance.ollamaReady) {
      const expired = this.startedAt && Date.now() - this.startedAt >= this.opts.maxRuntimeMs;
      const sameGpu =
        opts.accelerator === undefined ||
        opts.accelerator === 'auto' ||
        opts.accelerator === this.instance.runtime.spec.accelerator;
      if (!expired && sameGpu) {
        if (opts.model) await this.ensureModelInstalled(opts.model, opts.signal);
        this.state = 'ready';
        return this.status();
      }
      await this.stop();
    }

    this.state = 'provisioning';
    this.emitProgress({
      stage: 'provisioning',
      message: `Allocating Colab ${accelerator === 'NONE' ? 'CPU' : `${accelerator} GPU`} runtime…`,
    });

    let ownedRec: OwnedRecord | null = null;
    let instance: RuntimeInstance | null = null;
    const highMem = opts.highMemory ?? this.opts.highMemory;

    try {
      const backend = await this.resolveBackend();

      // Adopt a still-live runtime previously created by colabgo (e.g. after a server restart)
      // so we never spin up duplicate VMs. Only records in our owned-state file qualify.
      const ownedFile = this.readOwnedFile().runtimes.filter((r) => r.backend === backend);
      const liveRuntimes = await this.listRemoteRuntimes().catch(() => [] as AssignedRuntime[]);
      const adoptable = ownedFile.find((r) => {
        const live = liveRuntimes.find((rt) =>
          backend === 'public' ? rt.id === r.runtimeId || rt.name === r.runtimeId : rt.endpoint === r.endpoint,
        );
        return live && Date.now() - r.createdAt < this.opts.maxRuntimeMs && (r.accelerator === accelerator || opts.accelerator === undefined || opts.accelerator === 'auto');
      });

      let runtime: AssignedRuntime | undefined;
      if (adoptable) {
        runtime = liveRuntimes.find((rt) =>
          backend === 'public' ? rt.id === adoptable.runtimeId || rt.name === adoptable.runtimeId : rt.endpoint === adoptable.endpoint,
        );
        ownedRec = adoptable;
        this.emitProgress({ stage: 'provisioning', message: 'Reusing an existing ColabGo runtime.' });
      }

      if (!runtime) {
        const specKey: RuntimeSpecKey = {
          variant: accelerator === 'NONE' ? 'VARIANT_CPU' : 'VARIANT_GPU',
          accelerator,
          shape:
            highMem && ['NONE', 'T4', 'A100'].includes(accelerator)
              ? 'SHAPE_HIGHMEM'
              : 'SHAPE_STANDARD',
        };
        try {
          if (backend === 'public') {
            runtime = await this.publicApi.createRuntime(specKey, { signal: opts.signal });
          } else {
            runtime = await this.tunnelApi.assign({
              accelerator,
              variant: accelerator === 'NONE' ? 'CPU' : 'GPU',
              highMemory: highMem,
              signal: opts.signal,
            });
          }
        } catch (err) {
          if (err instanceof ColabGoError) {
            const msg = err.message.toLowerCase();
            if (msg.includes('credit') || msg.includes('compute unit') || msg.includes('balance')) {
              throw new ColabGoError('INSUFFICIENT_CREDITS', err.message, {
                hint: 'Check your compute-unit balance at https://colab.research.google.com/.',
                cause: err,
              });
            }
            throw err;
          }
          throw new ColabGoError('API_ERROR', toErrorMessage(err));
        }
        ownedRec = {
          key: `${backend}:${runtime.id}`,
          backend,
          runtimeId: runtime.id,
          endpoint: runtime.endpoint,
          accelerator: runtime.spec.accelerator || accelerator,
          createdAt: Date.now(),
        };
        this.rememberOwned(ownedRec);
      }

      runtime = await this.waitForConnectionInfo(runtime, backend, opts.signal);

      this.state = 'connecting';
      this.emitProgress({ stage: 'connecting', message: 'Connecting to Jupyter kernel gateway…' });

      instance = new RuntimeInstance(
        runtime,
        async (): Promise<ConnectionInfo> => {
          if (backend === 'public') {
            const rt = await this.publicApi.getRuntime(runtime!.id);
            runtime = rt;
            if (!rt.connection.url || !rt.connection.token) {
              throw new ColabGoError('RUNTIME_TIMEOUT', 'Runtime connection info missing.');
            }
            return rt.connection;
          }
          const list = await this.tunnelApi.listAssignments();
          const found = list.find((r) => r.endpoint === runtime!.endpoint);
          if (!found) {
            throw new ColabGoError('RUNTIME_TIMEOUT', 'Colab runtime assignment is no longer active.');
          }
          runtime = found;
          return found.connection;
        },
        {
          kernelPoolSize: this.opts.kernelPoolSize,
          ollamaEnv: this.ollamaEnv,
          onActivity: () => this.touch(),
          onModelsChanged: (installed, running) => {
            this.installedModels = installed;
            if (running.length) this.runningModels = running;
          },
        },
      );

      await instance.init({
        onProgress: (message) => {
          this.touch();
          this.emitProgress({ stage: 'installing-ollama', message });
        },
      });

      this.instance = instance;
      this.record = ownedRec;
      this.startedAt = ownedRec?.createdAt ?? Date.now();
      this.touch();
      this.ensureWatchdog();
      this.state = 'ready';
      this.emitProgress({ stage: 'log', message: 'Ollama is running on the Colab VM.' });

      // Refresh installed model list from Ollama.
      await instance.refreshModels().catch(() => {});

      if (opts.model) {
        await this.ensureModelInstalled(opts.model, opts.signal);
      }

      this.state = 'ready';
      this.touch();
      this.emitProgress({ stage: 'ready', message: 'Runtime ready for inference.' });
      return this.status();
    } catch (err) {
      this.state = 'error';
      this.lastError = toErrorMessage(err);
      if (instance) await instance.dispose().catch(() => {});
      this.instance = null;
      this.record = null;
      this.startedAt = undefined;
      // Never leave a half-initialized VM burning compute units.
      if (ownedRec) {
        await this.unassignRecord(ownedRec).catch(() => {});
      }
      throw err;
    }
  }

  private async waitForConnectionInfo(
    runtime: AssignedRuntime,
    backend: BackendKind,
    signal?: AbortSignal,
  ): Promise<AssignedRuntime> {
    let current = runtime;
    const start = Date.now();
    while (!current.connection.url || !current.connection.token) {
      if (Date.now() - start > 60_000) {
        throw new ColabGoError('RUNTIME_TIMEOUT', 'Colab runtime did not report connectionInfo in time.');
      }
      if (signal?.aborted) throw new ColabGoError('CANCELLED', 'Start cancelled.');
      await new Promise((r) => setTimeout(r, 2000));
      if (backend === 'public') {
        current = await this.publicApi.getRuntime(current.id);
      } else {
        const list = await this.tunnelApi.listAssignments();
        const found = list.find((r) => r.endpoint === current.endpoint);
        if (found) current = found;
      }
    }
    return current;
  }

  private async ensureModelInstalled(model: string, signal?: AbortSignal): Promise<void> {
    assertValidModelRef(model);
    const inst = this.instance;
    if (!inst) throw new ColabGoError('OLLAMA_NOT_READY', 'Runtime is not running.');
    const installed = await inst.isModelInstalled(model).catch(() => false);
    if (installed) return;
    await this.pullModel(model, { signal });
  }

  async pullModel(
    model: string,
    opts: { signal?: AbortSignal; onProgress?: (p: ModelPullProgress) => void } = {},
  ): Promise<void> {
    assertValidModelRef(model);
    if (!this.instance || this.state !== 'ready') {
      await this.start({ signal: opts.signal });
    }
    const inst = this.instance!;
    this.activePulls++;
    this.activePull = { model, status: 'starting' };
    this.touch();
    try {
      await inst.pullModel(model, {
        signal: opts.signal,
        onProgress: (p) => {
          this.touch();
          this.activePull = { model, ...p };
          opts.onProgress?.(p);
        },
      });
      await inst.refreshModels().catch(() => {});
    } finally {
      this.activePulls = Math.max(0, this.activePulls - 1);
      this.activePull = undefined;
      this.touch();
    }
  }

  async listModels(): Promise<{
    catalog: Array<ModelCatalogEntry & { installed: boolean }>;
    installed: Array<{ name: string; size?: number; parameter_size?: string; quantization_level?: string }>;
    running: RunningModelInfo[];
  }> {
    if (this.instance && this.state === 'ready') {
      await this.instance.refreshModels().catch(() => {});
    }
    const norm = (s: string) => (s.includes(':') ? s : `${s}:latest`);
    const normInstalled = this.installedModels.map(norm);
    return {
      catalog: MODEL_CATALOG.map((m) => ({
        ...m,
        installed: normInstalled.includes(norm(m.id)),
      })),
      installed: this.installedModels.map((n) => ({ name: n })),
      running: this.runningModels,
    };
  }

  private async acquireSlot(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new ColabGoError('CANCELLED', 'Request cancelled.');

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeChats = Math.max(0, this.activeChats - 1);
      this.drainSlots();
    };

    if (this.activeChats < this.opts.maxConcurrent) {
      this.activeChats++;
      return release;
    }

    if (this.slotWaiters.length >= this.opts.maxQueue) {
      throw new ColabGoError(
        'QUEUE_FULL',
        'Too many requests are queued on the Colab runtime right now.',
        { status: 429, hint: 'Wait a moment or increase maxConcurrent.' },
      );
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup();
          resolve(release);
        },
        reject: (e: unknown) => {
          cleanup();
          reject(e);
        },
        signal,
      };
      const onAbort = () => {
        this.slotWaiters = this.slotWaiters.filter((w) => w !== entry);
        entry.reject(new ColabGoError('CANCELLED', 'Request cancelled while queued.'));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      this.slotWaiters.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private drainSlots(): void {
    while (this.activeChats < this.opts.maxConcurrent && this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift()!;
      if (next.signal?.aborted) {
        next.reject(new ColabGoError('CANCELLED', 'Request cancelled.'));
        continue;
      }
      this.activeChats++;
      next.resolve();
    }
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    let result: ChatResult | undefined;
    for await (const ev of this.chatStream(opts)) {
      if (ev.type === 'done') result = ev.result;
    }
    if (!result) throw new ColabGoError('INFERENCE_ERROR', 'No completion returned from model.');
    return result;
  }

  chatStream(opts: ChatOptions): AsyncGenerator<ChatStreamEvent, void, unknown> {
    assertValidModelRef(opts.model);
    if (!Array.isArray(opts.messages) || opts.messages.length === 0) {
      throw new ColabGoError('INVALID_ARGUMENT', 'chat requires at least one message.');
    }

    const controller = new AbortController();
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, controller.signal])
      : controller.signal;
    const queue = new AsyncQueue<ChatStreamEvent>();

    const run = async () => {
      let release: (() => void) | null = null;
      let onProgress: ((e: ProgressEvent) => void) | undefined;
      try {
        this.activeControllers.add(controller);
        release = await this.acquireSlot(signal);

        onProgress = (e) => {
          queue.push({
            type: 'status',
            stage: e.stage,
            message: e.message,
            progress: e.pull,
          });
        };
        this.progressListeners.add(onProgress);

        if (!this.instance || this.state !== 'ready') {
          await this.start({ signal });
        }

        const autoPull = opts.autoPull ?? this.opts.autoPull;
        if (autoPull && !(await this.instance!.isModelInstalled(opts.model).catch(() => false))) {
          queue.push({
            type: 'status',
            stage: 'pulling-model',
            message: `Downloading open model ${opts.model} to Colab…`,
          });
          await this.pullModel(opts.model, {
            signal,
            onProgress: (p) => {
              queue.push({
                type: 'status',
                stage: 'pulling-model',
                message: p.status,
                progress: p,
              });
            },
          });
        }

        this.progressListeners.delete(onProgress);
        onProgress = undefined;

        const inst = this.instance!;
        for await (const ev of inst.streamChat({ ...opts, signal })) {
          queue.push(ev);
        }
        queue.close();
      } catch (err) {
        queue.close(err);
      } finally {
        if (onProgress) this.progressListeners.delete(onProgress);
        if (release) release();
        this.activeControllers.delete(controller);
      }
    };

    void run();

    return (async function* (this: void) {
      let accContent = '';
      let accThinking = '';
      try {
        for await (const ev of queue) {
          if (ev.type === 'token') {
            accContent += ev.content;
            if (ev.thinking) accThinking += ev.thinking;
            if (opts.onToken && (ev.content || ev.thinking)) {
              await opts.onToken({ content: ev.content, thinking: ev.thinking });
            }
            yield ev;
          } else if (ev.type === 'done') {
            const merged: ChatResult = {
              ...ev.result,
              content: accContent,
              thinking: accThinking || undefined,
            };
            yield { type: 'done', result: merged };
          } else {
            yield ev;
          }
        }
      } finally {
        if (!controller.signal.aborted) controller.abort();
        queue.close();
      }
    })();
  }

  /** Interrupt all active chat generations without stopping the VM. */
  cancelActiveGenerations(): void {
    for (const c of this.activeControllers) c.abort();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.doStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    this.cancelActiveGenerations();
    if (!this.instance && !this.record) {
      this.state = 'idle';
      return;
    }
    this.state = 'stopping';
    const inst = this.instance;
    const rec = this.record;
    this.instance = null;
    if (inst) await inst.dispose().catch(() => {});
    try {
      if (rec) {
        // rec comes exclusively from our own managed-runtimes ownership records.
        await this.unassignRecord(rec);
      }
    } catch (err) {
      // Keep rec recorded in this.record so retry / stopAllOwned can still release it.
      this.record = rec;
      this.state = 'error';
      this.lastError = `VM could not be confirmed released (it may still be running): ${toErrorMessage(err)}`;
      throw new ColabGoError('API_ERROR', this.lastError, {
        hint: `Run \`npx colabgo stop\` or retry Stop. Runtime ID: ${rec?.runtimeId ?? 'unknown'}`,
        cause: err,
      });
    }

    this.record = null;
    this.installedModels = [];
    this.runningModels = [];
    this.gpu = undefined;
    this.startedAt = undefined;
    this.lastActiveAt = undefined;
    this.activePull = undefined;
    this.lastError = undefined;
    this.state = 'idle';
    this.emitProgress({ stage: 'log', message: 'Colab runtime stopped and VM unassigned.' });
  }

  /** Stop any Colab VMs recorded as owned by colabgo (useful after a crash or from the CLI). */
  async stopAllOwned(): Promise<number> {
    const data = this.readOwnedFile();
    if (this.instance) await this.instance.dispose().catch(() => {});
    this.instance = null;
    this.record = null;
    let stopped = 0;
    for (const rec of data.runtimes) {
      try {
        await this.unassignRecord(rec);
        stopped++;
      } catch {
        // leave record if still failing
      }
    }
    this.state = 'idle';
    this.startedAt = undefined;
    this.lastActiveAt = undefined;
    return stopped;
  }

  get modelCatalog(): ModelCatalogEntry[] {
    return MODEL_CATALOG;
  }

  isModelValid(model: string): boolean {
    return isValidModelRef(model);
  }
}
