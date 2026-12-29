export type BackendKind = 'public' | 'tunnel';
export type ApiMode = 'auto' | 'public' | 'tunnel';

export type RuntimeVariant = 'VARIANT_CPU' | 'VARIANT_GPU' | 'VARIANT_TPU';
export type RuntimeShape = 'SHAPE_STANDARD' | 'SHAPE_HIGHMEM';

export interface RuntimeSpecKey {
  variant: RuntimeVariant;
  /** Accelerator model name, e.g. "T4", "L4", "A100", "H100", "G4", or "NONE" for CPU. */
  accelerator: string;
  shape: RuntimeShape;
}

export interface RuntimeSpecInfo {
  key: RuntimeSpecKey;
  eligible: boolean;
}

export interface ConnectionInfo {
  url: string;
  token: string;
  expireTime?: string;
}

/** Normalized runtime assignment across the public Colab API and session/tunnel API. */
export interface AssignedRuntime {
  /** Resource identifier: `runtimes/{id}` on public API, endpoint id on tunnel API. */
  id: string;
  name?: string;
  endpoint: string;
  spec: RuntimeSpecKey;
  connection: ConnectionInfo;
  backend: BackendKind;
}

export interface ComputeUnitInfo {
  balance: number;
  consumptionRateHourly: number;
  assignmentsCount: number;
  eligibleGpus: string[];
  ineligibleGpus: string[];
  eligibleTpus: string[];
  ineligibleTpus: string[];
}

export interface AccountInfo {
  email?: string;
  tier?: string;
  backend: BackendKind;
  computeUnits?: ComputeUnitInfo;
  warnings: string[];
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Base64-encoded images for vision-capable models (e.g. gemma3). */
  images?: string[];
}

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** Pull the model automatically if it is not installed on the runtime. Default true on ColabGo. */
  autoPull?: boolean;
  /** Control thinking/reasoning for supported models (e.g. Qwen3, DeepSeek). Omit for model default. */
  think?: boolean | 'low' | 'medium' | 'high';
  stop?: string[];
  contextLength?: number;
  keepAlive?: string | number;
  signal?: AbortSignal;
  onToken?: (delta: ChatDelta) => void | Promise<void>;
}

export interface ChatDelta {
  content: string;
  thinking?: string;
}

export interface ChatResult {
  model: string;
  content: string;
  thinking?: string;
  done: boolean;
  promptEvalCount?: number;
  evalCount?: number;
  evalDurationMs?: number;
  totalDurationMs?: number;
  loadDurationMs?: number;
  doneReason?: string;
}

export type ChatStreamEvent =
  | { type: 'start'; model: string }
  | { type: 'status'; stage: string; message: string; progress?: ModelPullProgress }
  | { type: 'token'; content: string; thinking?: string }
  | { type: 'done'; result: ChatResult };

export interface ModelPullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
  percent?: number;
}

export interface GpuInfo {
  name: string;
  memoryTotalMiB: number;
  memoryFreeMiB: number;
}

export interface InstalledModelInfo {
  name: string;
  model: string;
  modifiedAt?: string;
  size: number;
  digest?: string;
  details?: {
    format?: string;
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
}

export interface RunningModelInfo {
  name: string;
  model: string;
  size: number;
  size_vram?: number;
  expires_at?: string;
}

export interface ModelCatalogEntry {
  /** Ollama tag or `hf.co/...` reference. */
  id: string;
  name: string;
  family: string;
  parameters: string;
  description: string;
  license: string;
  licenseUrl?: string;
  approxDownloadGb: number;
  minVramGb: number;
  recommendedGpu: string;
  tags: Array<'fast' | 'chat' | 'coding' | 'reasoning' | 'vision' | 'small'>;
  thinking?: boolean;
  homepage: string;
}

export type RuntimeLifecycleState =
  | 'idle'
  | 'provisioning'
  | 'connecting'
  | 'installing-ollama'
  | 'ready'
  | 'stopping'
  | 'error';

export interface RuntimeStatus {
  state: RuntimeLifecycleState;
  backend?: BackendKind;
  runtimeId?: string;
  endpoint?: string;
  accelerator?: string;
  gpu?: GpuInfo;
  ollamaReady: boolean;
  installedModels: string[];
  runningModels: RunningModelInfo[];
  startedAt?: number;
  lastActiveAt?: number;
  idleTimeoutMs: number;
  maxRuntimeMs: number;
  remainingIdleMs?: number;
  remainingLifetimeMs?: number;
  activeRequests: number;
  queuedRequests: number;
  activePull?: ModelPullProgress & { model: string };
  error?: string;
}

export type ProgressStage =
  | 'provisioning'
  | 'connecting'
  | 'installing-ollama'
  | 'pulling-model'
  | 'ready'
  | 'log';

export interface ProgressEvent {
  stage: ProgressStage;
  message: string;
  percent?: number;
  pull?: ModelPullProgress;
}
