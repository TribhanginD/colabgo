'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountInfo,
  ModelCatalogEntry,
  ModelPullProgress,
  RunningModelInfo,
  RuntimeStatus,
} from 'colabgo';
import AccessGate from './AccessGate';
import Markdown, { copyText } from './Markdown';
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  ExternalIcon,
  GpuIcon,
  LockIcon,
  LogoIcon,
  MenuIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  ShieldIcon,
  StopIcon,
  XIcon,
  ZapIcon,
} from './Icons';

type ModelItem = ModelCatalogEntry & { installed: boolean };

interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  error?: string;
  hint?: string;
  stats?: { tps?: number; tokens?: number; ms?: number };
  doneReason?: string;
}

interface StatusPayload {
  authRequired: boolean;
  authenticated: boolean;
  runtime?: RuntimeStatus;
  account?: AccountInfo | null;
  accountError?: string;
}

const PROMPTS = [
  { t: 'Explain simply', d: 'Explain how transformers attention works with a simple analogy.', text: 'Explain how attention in transformer models works using a simple everyday analogy, then give one concrete example.' },
  { t: 'Write code', d: 'Draft a clean TypeScript utility with tests.', text: 'Write a small TypeScript function that parses cron expressions into human-readable text, and include 3 unit test cases.' },
  { t: 'Reason through a problem', d: 'Compare options with tradeoffs.', text: 'I want to host a small side project API cheaply. Compare serverless, a VPS, and Cloudflare Workers in a short table with tradeoffs.' },
  { t: 'Brainstorm ideas', d: 'Creative ideas in seconds.', text: 'Give me 5 creative weekend project ideas that combine local open-source LLMs with everyday productivity.' },
];

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function modelShortLabel(m: ModelItem | undefined, id: string): string {
  return m ? `${m.name} (${m.parameters})` : id;
}

export default function ChatApp() {
  const [gate, setGate] = useState<'loading' | 'locked' | 'open'>('loading');
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accountError, setAccountError] = useState<string | undefined>();
  const [catalog, setCatalog] = useState<ModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState('qwen3:4b');
  const [customInput, setCustomInput] = useState('');
  const [showCustom, setShowCustom] = useState(false);

  const [gpuChoice, setGpuChoice] = useState('auto');
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [statusLine, setStatusLine] = useState('');
  const [statusProgress, setStatusProgress] = useState<number | undefined>();
  const [pullingUi, setPullingUi] = useState(false);
  const [startingUi, setStartingUi] = useState(false);
  const [errorBanner, setErrorBanner] = useState<{ message: string; hint?: string } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [warnDismissed, setWarnDismissed] = useState(false);

  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState(2048);
  const [thinkMode, setThinkMode] = useState<'auto' | 'off' | 'low' | 'on'>('auto');
  const [systemPrompt, setSystemPrompt] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const activeReq = useRef<{ id: string; controller: AbortController } | null>(null);
  const pullAbort = useRef<AbortController | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      const data = (await res.json()) as StatusPayload;
      if (data.authRequired && !data.authenticated) {
        setGate('locked');
        return;
      }
      setGate('open');
      if (data.runtime) setRuntime(data.runtime);
      if (data.account) setAccount(data.account);
      setAccountError(data.accountError);
    } catch {
      // keep last known state on transient network hiccup
    }
  }, []);

  const refreshModels = useCallback(async () => {
    try {
      const res = await fetch('/api/models', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.catalog)) setCatalog(data.catalog);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshStatus();
    refreshModels();
  }, [refreshStatus, refreshModels]);

  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible' && gate === 'open') refreshStatus();
    }, 4000);
    return () => clearInterval(id);
  }, [gate, refreshStatus]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, statusLine]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(200, ta.scrollHeight)}px`;
    }
  }, [input]);

  const selectedEntry = useMemo(
    () => catalog.find((m) => m.id === selectedModel),
    [catalog, selectedModel],
  );

  const cu = account?.computeUnits;
  const balance = cu?.balance;
  const isRuntimeReady = runtime?.state === 'ready' && runtime.ollamaReady;
  const isRuntimeBusy =
    runtime?.state === 'provisioning' ||
    runtime?.state === 'connecting' ||
    runtime?.state === 'installing-ollama' ||
    runtime?.state === 'stopping';

  const selectedInstalled = useMemo(() => {
    if (!isRuntimeReady || !runtime) return false;
    const norm = (s: string) => (s.includes(':') ? s : `${s}:latest`);
    return runtime.installedModels.some((m) => norm(m) === norm(selectedModel));
  }, [isRuntimeReady, runtime, selectedModel]);

  const readSse = async (
    res: Response,
    onEvent: (obj: Record<string, any>) => void,
  ) => {
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.error) msg = typeof j.error === 'string' ? j.error : JSON.stringify(j.error);
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data: ')) {
            const payload = line.slice(6).trim();
            if (payload && payload !== '[DONE]') {
              try {
                onEvent(JSON.parse(payload));
              } catch {
                // ignore malformed line
              }
            }
          }
        }
      }
    }
  };

  const handleStartRuntime = async () => {
    if (startingUi || isRuntimeBusy) return;
    setErrorBanner(null);
    setStartingUi(true);
    setStatusLine('Allocating Colab runtime…');
    setStatusProgress(undefined);
    try {
      const res = await fetch('/api/runtime/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accelerator: gpuChoice === 'auto' ? undefined : gpuChoice }),
      });
      await readSse(res, (ev) => {
        if (ev.type === 'progress') {
          setStatusLine(ev.message || ev.stage);
          setStatusProgress(typeof ev.pull?.percent === 'number' ? ev.pull.percent : undefined);
        } else if (ev.type === 'done') {
          setRuntime(ev.runtime);
        } else if (ev.type === 'error') {
          setErrorBanner({ message: ev.message || 'Start failed', hint: ev.hint });
        }
      });
      await refreshStatus();
      await refreshModels();
    } catch (err) {
      setErrorBanner({ message: err instanceof Error ? err.message : String(err) });
    } finally {
      setStartingUi(false);
      setStatusLine('');
      setStatusProgress(undefined);
    }
  };

  const handleStopRuntime = async () => {
    if (streaming) stopGeneration();
    setErrorBanner(null);
    try {
      setRuntime((r) => (r ? { ...r, state: 'stopping' } : r));
      const res = await fetch('/api/runtime/stop', { method: 'POST' });
      const data = await res.json();
      if (data.runtime) setRuntime(data.runtime);
      if (!res.ok || data.ok === false) {
        setErrorBanner({
          message: data.error || 'Could not confirm VM release — it may still be running.',
          hint: data.hint || 'Try Stop again, or run `npx colabgo stop` in a terminal.',
        });
      }
      await refreshStatus();
    } catch (err) {
      setErrorBanner({ message: err instanceof Error ? err.message : String(err) });
      await refreshStatus();
    }
  };

  const handlePullModel = async () => {
    if (pullingUi) return;
    setErrorBanner(null);
    setPullingUi(true);
    setStatusLine(`Preparing ${selectedModel}…`);
    setStatusProgress(undefined);
    const ac = new AbortController();
    pullAbort.current = ac;
    try {
      const res = await fetch('/api/models/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          accelerator: gpuChoice === 'auto' ? undefined : gpuChoice,
        }),
        signal: ac.signal,
      });
      await readSse(res, (ev) => {
        if (ev.type === 'progress') {
          const p = ev.pull as ModelPullProgress | undefined;
          setStatusLine(ev.message || (p?.status ?? 'Working…'));
          setStatusProgress(typeof p?.percent === 'number' ? p.percent : undefined);
        } else if (ev.type === 'error') {
          setErrorBanner({ message: ev.message || 'Pull failed', hint: ev.hint });
        }
      });
      await refreshStatus();
      await refreshModels();
    } catch (err) {
      if (!ac.signal.aborted) {
        setErrorBanner({ message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      setPullingUi(false);
      setStatusProgress(undefined);
      setStatusLine('');
      pullAbort.current = null;
    }
  };

  const stopGeneration = () => {
    const cur = activeReq.current;
    if (cur) {
      void fetch('/api/chat/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: cur.id }),
      }).catch(() => {});
      cur.controller.abort();
    }
  };

  const sendMessage = async (overrideText?: string, baseMessages?: ChatItem[]) => {
    const text = (overrideText ?? input).trim();
    if (!text || streaming) return;
    setInput('');
    setErrorBanner(null);

    const historySource = baseMessages ?? messages;
    const nextUser: ChatItem = { id: crypto.randomUUID(), role: 'user', content: text };
    const assistantId = crypto.randomUUID();
    const placeholder: ChatItem = { id: assistantId, role: 'assistant', content: '' };
    const nextAll = [...historySource, nextUser];
    setMessages([...nextAll, placeholder]);
    setStreaming(true);
    setStatusLine(isRuntimeReady ? 'Generating…' : 'Starting Colab runtime if needed…');
    setStatusProgress(undefined);

    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    activeReq.current = { id: requestId, controller };

    const apiMessages = nextAll.map((m) => ({ role: m.role, content: m.content }));
    const wireMessages = systemPrompt.trim()
      ? [{ role: 'system' as const, content: systemPrompt.trim() }, ...apiMessages]
      : apiMessages;

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          messages: wireMessages,
          temperature,
          maxTokens,
          think:
            thinkMode === 'off'
              ? false
              : thinkMode === 'on'
                ? true
                : thinkMode === 'low'
                  ? 'low'
                  : undefined,
          requestId,
        }),
        signal: controller.signal,
      });

      await readSse(res, (ev) => {
        if (ev.type === 'status') {
          setStatusLine(String(ev.message || ev.stage || 'Working…'));
          setStatusProgress(typeof ev.progress?.percent === 'number' ? ev.progress.percent : undefined);
        } else if (ev.type === 'token') {
          setStatusProgress(undefined);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: m.content + (ev.content || ''),
                    thinking: (m.thinking || '') + (ev.thinking || ''),
                  }
                : m,
            ),
          );
        } else if (ev.type === 'done') {
          setStatusLine('');
          const r = ev.result || {};
          const tps =
            r.evalCount && r.evalDurationMs
              ? Math.round((r.evalCount / (r.evalDurationMs / 1000)) * 10) / 10
              : undefined;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, stats: { tps, tokens: r.evalCount, ms: r.totalDurationMs }, doneReason: r.doneReason }
                : m,
            ),
          );
        } else if (ev.type === 'error') {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, error: ev.message || 'Generation failed', hint: ev.hint }
                : m,
            ),
          );
        }
      });
      await refreshStatus();
    } catch (err) {
      if (controller.signal.aborted) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId && !m.content && !m.error
              ? { ...m, error: 'Stopped.' }
              : m,
          ),
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, error: msg } : m)),
        );
      }
    } finally {
      setStreaming(false);
      setStatusLine('');
      setStatusProgress(undefined);
      activeReq.current = null;
      void refreshStatus();
      void refreshModels();
    }
  };

  const handleRegenerate = (idx: number) => {
    if (streaming) return;
    // Find the preceding user message and truncate history before its response.
    let userIdx = idx - 1;
    while (userIdx >= 0 && messages[userIdx]!.role !== 'user') userIdx--;
    if (userIdx < 0) return;
    const base = messages.slice(0, userIdx + 1);
    const lastUserText = messages[userIdx]!.content;
    void sendMessage(lastUserText, base.slice(0, -1));
  };

  const copyMessage = async (text: string) => {
    await copyText(text);
  };

  if (gate === 'loading') {
    return (
      <div className="gate-screen">
        <div className="status-line">
          <span className="spinner" /> Loading ColabGo…
        </div>
      </div>
    );
  }
  if (gate === 'locked') {
    return <AccessGate onSuccess={() => { setGate('open'); void refreshStatus(); void refreshModels(); }} />;
  }

  const stateLabel = runtime?.state ?? 'idle';
  const statusPillClass =
    stateLabel === 'ready' ? 'ready' : stateLabel === 'error' ? 'error' : stateLabel === 'idle' ? '' : 'busy';

  const stateLabelText = (() => {
    switch (stateLabel) {
      case 'ready': return 'Ready';
      case 'provisioning': return 'Allocating VM';
      case 'connecting': return 'Connecting';
      case 'installing-ollama': return 'Starting Ollama';
      case 'stopping': return 'Stopping';
      case 'error': return 'Error';
      default: return 'Idle';
    }
  })();

  const gpuList = Array.from(new Set([...(cu?.eligibleGpus || []), ...(cu?.ineligibleGpus || [])]));

  const sidebarContent = (
    <>
      <div className="brand">
        <div className="brand-mark">
          <LogoIcon size={24} />
        </div>
        <div>
          <div className="brand-title">
            ColabGo <span className="pill-tag">npm</span>
          </div>
          <div className="brand-sub">Open-source models on the go</div>
        </div>
        <button className="btn btn-ghost btn-sm sidebar-close-btn" style={{ marginLeft: 'auto' }} onClick={() => setDrawerOpen(false)} aria-label="Close sidebar">
          <XIcon size={16} />
        </button>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-label"><ZapIcon size={13} /> Compute credits</span>
          {account?.tier && <span className="pill-tag">{account.tier.replace('SUBSCRIPTION_TIER_', '')}</span>}
        </div>
        {cu ? (
          <>
            <div className="big-balance" style={{ color: cu.balance <= 0 ? 'var(--amber)' : 'var(--text)' }}>
              {cu.balance.toFixed(2)}
              <span className="unit">CU</span>
            </div>
            <div className="sub-line">
              Burn rate {cu.consumptionRateHourly.toFixed(2)}/hr · {cu.assignmentsCount} active assignment(s)
            </div>
            <div className="chips">
              {gpuList.map((g) => (
                <span key={g} className={`chip ${cu.eligibleGpus.includes(g) ? 'ok' : 'off'}`} title={cu.eligibleGpus.includes(g) ? 'Eligible on your account' : 'Not eligible right now'}>
                  {g}
                </span>
              ))}
            </div>
            <div className="sub-line" style={{ marginTop: 10 }}>
              {account?.email ? `Signed in: ${account.email}` : 'Colab account connected'}
            </div>
            <a href="https://colab.research.google.com/signup" target="_blank" rel="noreferrer" className="btn btn-sm" style={{ width: '100%', marginTop: 10 }}>
              Buy compute units <ExternalIcon size={12} />
            </a>
          </>
        ) : (
          <div className="sub-line">{accountError ? `Account check failed: ${accountError}` : 'Checking Colab account…'}</div>
        )}
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-label"><GpuIcon size={13} /> Colab runtime</span>
          <span className={`status-pill ${statusPillClass}`}>
            <span className="dot" /> {stateLabelText}
          </span>
        </div>

        <label className="field-label" htmlFor="gpu-select">Accelerator</label>
        <select id="gpu-select" className="select" value={gpuChoice} onChange={(e) => setGpuChoice(e.target.value)} disabled={isRuntimeReady || isRuntimeBusy}>
          <option value="auto">Auto (cheapest eligible GPU that fits)</option>
          {gpuList.map((g) => {
            const ok = cu?.eligibleGpus.includes(g) ?? true;
            return <option key={g} value={g}>{g}{ok ? '' : ' (needs CU credits / ineligible)'}</option>;
          })}
        </select>

        {runtime?.gpu && (
          <div style={{ marginTop: 10 }}>
            <div className="sub-line" style={{ color: 'var(--text-soft)', fontWeight: 600 }}>
              {runtime.gpu.name}
            </div>
            <div className="meter-row">
              <span>VRAM free</span>
              <span>
                {(runtime.gpu.memoryFreeMiB / 1024).toFixed(1)} / {(runtime.gpu.memoryTotalMiB / 1024).toFixed(1)} GB
              </span>
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, (runtime.gpu.memoryFreeMiB / Math.max(1, runtime.gpu.memoryTotalMiB)) * 100))}%` }}
              />
            </div>
          </div>
        )}

        <div className="kv-grid">
          <div className="kv">
            <div className="k">Auto-stop idle</div>
            <div className="v">
              {runtime?.remainingIdleMs !== undefined ? formatDuration(runtime.remainingIdleMs) : `${Math.round((runtime?.idleTimeoutMs ?? 600000) / 60000)}m`}
            </div>
          </div>
          <div className="kv">
            <div className="k">Session cap</div>
            <div className="v">
              {runtime?.remainingLifetimeMs !== undefined ? formatDuration(runtime.remainingLifetimeMs) : `${Math.round((runtime?.maxRuntimeMs ?? 3600000) / 60000)}m`}
            </div>
          </div>
          <div className="kv">
            <div className="k">Active / queued</div>
            <div className="v">{runtime?.activeRequests ?? 0} / {runtime?.queuedRequests ?? 0}</div>
          </div>
          <div className="kv">
            <div className="k">Backend</div>
            <div className="v">{runtime?.backend ?? account?.backend ?? 'auto'}</div>
          </div>
        </div>

        {(statusLine && (startingUi || pullingUi)) && (
          <div style={{ marginTop: 10 }}>
            <div className="status-line" style={{ fontSize: 11.5 }}>
              <span className="spinner" /> <span>{statusLine}</span>
            </div>
            <div className="progress-track">
              <div className={`progress-fill ${statusProgress === undefined ? 'indeterminate' : ''}`} style={{ width: `${statusProgress ?? 30}%` }} />
            </div>
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleStartRuntime}
            disabled={isRuntimeReady || isRuntimeBusy || startingUi}
          >
            <ZapIcon size={14} /> {isRuntimeReady ? 'Running' : startingUi ? 'Starting…' : 'Start VM'}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={handleStopRuntime}
            disabled={stateLabel === 'idle'}
          >
            <StopIcon size={13} /> Stop &amp; release
          </button>
        </div>
        <div className="sub-line" style={{ fontSize: 11 }}>
          Idle auto-stop releases the VM so it stops spending credits. Only VMs created by ColabGo are ever touched.
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-label"><ShieldIcon size={13} /> Credit guardrails</span>
        </div>
        <div className="sub-line" style={{ marginTop: 0, fontSize: 11.5 }}>
          • Passcode-protected, owner/invited access
          <br />• Concurrency cap &amp; max-token limit per reply
          <br />• Auto-pull on chat with interruption support
          <br />• Single owner’s Colab account — check Google Colab’s Terms of Service before sharing with others.
        </div>
      </div>

      <div className="sidebar-footer">
        <div className="links">
          <a href="https://www.npmjs.com/package/colabgo" target="_blank" rel="noreferrer">npm: colabgo</a>
          <a href="https://ollama.com/search" target="_blank" rel="noreferrer">Model registry</a>
          <a href="https://research.google.com/colaboratory/tos.html" target="_blank" rel="noreferrer">Colab ToS</a>
        </div>
      </div>
    </>
  );

  return (
    <div className="shell">
      <aside className={`sidebar ${drawerOpen ? 'open' : ''}`}>{sidebarContent}</aside>
      {drawerOpen && <button className="backdrop" aria-label="Close menu" onClick={() => setDrawerOpen(false)} />}

      <main className="main">
        <div className="mobile-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setDrawerOpen(true)} aria-label="Open sidebar">
              <MenuIcon size={20} />
            </button>
            <strong style={{ fontSize: 15 }}>ColabGo</strong>
          </div>
          <span className={`status-pill ${statusPillClass}`}><span className="dot" /> {stateLabelText}</span>
        </div>

        <div className="topbar">
          <div className="topbar-row">
            <div className="model-select-wrap">
              <select
                className="select"
                value={catalog.some((m) => m.id === selectedModel) ? selectedModel : '__custom__'}
                onChange={(e) => {
                  if (e.target.value === '__custom__') {
                    setShowCustom(true);
                  } else {
                    setShowCustom(false);
                    setSelectedModel(e.target.value);
                  }
                }}
                style={{ maxWidth: 320, fontWeight: 600 }}
                aria-label="Select model"
              >
                {catalog.length === 0 && <option value="qwen3:4b">Qwen3 4B</option>}
                {catalog.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.parameters}{m.installed ? ' ✓' : ''}
                  </option>
                ))}
                <option value="__custom__">Custom Ollama / HF GGUF model…</option>
              </select>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {isRuntimeReady ? (
                selectedInstalled ? (
                  <span className="chip ok"><CheckIcon size={11} style={{ verticalAlign: 'middle' }} /> On runtime</span>
                ) : (
                  <button type="button" className="btn btn-sm" onClick={handlePullModel} disabled={pullingUi}>
                    <DownloadIcon size={13} /> {pullingUi ? 'Pulling…' : `Download (~${selectedEntry?.approxDownloadGb ?? '?'} GB)`}
                  </button>
                )
              ) : (
                <button type="button" className="btn btn-sm" onClick={handlePullModel} disabled={pullingUi || startingUi}>
                  <DownloadIcon size={13} /> Start &amp; pull model
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setMessages([]); setErrorBanner(null); }} title="Clear chat (keeps VM warm)" disabled={streaming}>
                <PlusIcon size={15} /> New chat
              </button>
            </div>
          </div>

          {showCustom && (
            <div className="custom-model-row">
              <input
                className="text-input"
                placeholder='Ollama tag (e.g. llama3.1:8b) or HF GGUF (e.g. hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M)'
                value={customInput}
                onChange={(e) => setCustomInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customInput.trim()) {
                    setSelectedModel(customInput.trim());
                    setShowCustom(false);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  if (customInput.trim()) {
                    setSelectedModel(customInput.trim());
                    setShowCustom(false);
                  }
                }}
              >
                Use model
              </button>
            </div>
          )}

          <div className="topbar-meta">
            <span className="chip accent">{selectedEntry?.parameters || 'custom'}</span>
            {selectedEntry?.license && <span className="chip">{selectedEntry.license}</span>}
            {selectedEntry?.thinking ? <span className="chip">reasoning</span> : null}
            {selectedEntry && <span className="chip">min {selectedEntry.minVramGb} GB VRAM</span>}
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>{selectedEntry?.description || `Custom model ref: ${selectedModel}`}</span>
          </div>
        </div>

        <div className="banner-strip">
          {balance !== undefined && balance <= 0 && !warnDismissed && (
            <div className="alert alert-warn" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 0 }}>
              <div>
                <strong>Compute-unit balance is 0.</strong> Your account currently gets free <strong>{cu?.eligibleGpus.join(', ') || 'no GPU'}</strong> eligibility. Per Colab’s FAQ, runtimes with 0 CU can be reclaimed without warning when used outside the notebook UI. For stable paid-credit inference, <a href="https://colab.research.google.com/signup" target="_blank" rel="noreferrer">add compute units</a>.
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => setWarnDismissed(true)} aria-label="Dismiss warning"><XIcon size={14} /></button>
            </div>
          )}
          {accountError && (
            <div className="alert alert-error" style={{ marginBottom: 0 }}>
              Could not verify Colab credentials: {accountError}. Run <code>npx colabgo auth</code> on the server to sign in again.
            </div>
          )}
        </div>

        <div className="chat-scroll" ref={scrollRef}>
          <div className="chat-inner">
            {errorBanner && (
              <div className="alert alert-error" style={{ marginBottom: 0 }}>
                <strong>Error:</strong> {errorBanner.message}
                {errorBanner.hint && <div style={{ marginTop: 4, opacity: 0.85 }}>{errorBanner.hint}</div>}
              </div>
            )}

            {messages.length === 0 ? (
              <div className="hero">
                <div className="hero-badge"><ZapIcon size={13} /> Powered by colabgo + Colab GPUs + Ollama</div>
                <h1>Open-source models, on the go.</h1>
                <p>
                  Pick an open-weight model, start a Colab GPU runtime, and chat with streaming tokens in seconds. Your runtime shuts down automatically when idle to protect your compute credits.
                </p>
                <div className="quick-models">
                  {catalog.slice(0, 6).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`quick-model ${selectedModel === m.id ? 'active' : ''}`}
                      onClick={() => setSelectedModel(m.id)}
                    >
                      {m.name} · {m.parameters}
                    </button>
                  ))}
                </div>
                <div className="prompt-grid">
                  {PROMPTS.map((p) => (
                    <button key={p.t} type="button" className="prompt-card" onClick={() => { void sendMessage(p.text); }} disabled={streaming}>
                      <div className="t">{p.t}</div>
                      <div className="d">{p.d}</div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, idx) =>
                m.role === 'user' ? (
                  <div key={m.id} className="msg user">
                    <div className="avatar user">You</div>
                    <div className="msg-body">{m.content}</div>
                  </div>
                ) : (
                  <div key={m.id} className="msg assistant">
                    <div className="avatar assistant"><LogoIcon size={18} /></div>
                    <div className="msg-body">
                      {m.thinking && (
                        <details className="thinking-box" open={streaming && m.id === messages[messages.length - 1]?.id && !m.content}>
                          <summary>Thinking…</summary>
                          <div className="think-content">{m.thinking}</div>
                        </details>
                      )}
                      {m.content && <Markdown>{m.content}</Markdown>}
                      {streaming && idx === messages.length - 1 && !m.error && (
                        m.content ? <span className="stream-cursor" /> : (
                          <div className="status-line">
                            <span className="spinner" />
                            <span>{statusLine || 'Thinking…'}</span>
                            {statusProgress !== undefined && <span>({statusProgress.toFixed(1)}%)</span>}
                          </div>
                        )
                      )}
                      {m.error && (
                        <div className="alert alert-error" style={{ marginTop: m.content ? 10 : 0, marginBottom: 0 }}>
                          {m.error}
                          {m.hint && <div style={{ marginTop: 4 }}>{m.hint}</div>}
                        </div>
                      )}
                      {m.doneReason === 'length' && (
                        <div className="alert alert-warn" style={{ marginTop: 10, marginBottom: 0 }}>
                          Reached max token limit ({m.stats?.tokens ?? maxTokens} tokens).
                          {!m.content && m.thinking
                            ? ' The model spent all tokens thinking — raise Max tokens or set Thinking to Off in settings, then click Retry.'
                            : ''}
                        </div>
                      )}
                      <div className="msg-meta">
                        <button className="btn btn-ghost btn-sm" onClick={() => copyMessage(m.content)} disabled={!m.content} style={{ fontSize: 11 }}>
                          <CopyIcon size={12} /> Copy
                        </button>
                        <button className="btn btn-ghost btn-sm" onClick={() => handleRegenerate(idx)} disabled={streaming} style={{ fontSize: 11 }}>
                          <RefreshIcon size={12} /> Retry
                        </button>
                        {m.stats?.tps !== undefined && (
                          <span>{m.stats.tps} tok/s</span>
                        )}
                        {m.stats?.tokens !== undefined && <span>· {m.stats.tokens} tokens</span>}
                        <span>· {modelShortLabel(selectedEntry, selectedModel)}</span>
                      </div>
                    </div>
                  </div>
                ),
              )
            )}
          </div>
        </div>

        <div className="composer-wrap">
          <div className="composer-inner">
            <div className="composer">
              <textarea
                ref={textareaRef}
                placeholder={streaming ? 'Generating…' : `Message ${selectedModel}… (Enter to send, Shift+Enter for newline)`}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                disabled={streaming}
                rows={1}
              />
              {settingsOpen && (
                <div className="settings-panel">
                  <div>
                    <label className="field-label" style={{ marginTop: 0 }}>Temperature ({temperature})</label>
                    <input type="range" min={0} max={2} step={0.1} value={temperature} onChange={(e) => setTemperature(Number(e.target.value))} />
                  </div>
                  <div>
                    <label className="field-label" style={{ marginTop: 0 }}>Max tokens</label>
                    <input type="number" min={16} max={8192} value={maxTokens} onChange={(e) => setMaxTokens(Math.max(16, Number(e.target.value) || 1024))} />
                  </div>
                  <div>
                    <label className="field-label" style={{ marginTop: 0 }}>Thinking (reasoning models)</label>
                    <select className="select" style={{ padding: '5px 8px', fontSize: 12 }} value={thinkMode} onChange={(e) => setThinkMode(e.target.value as 'auto' | 'off' | 'low' | 'on')}>
                      <option value="auto">Auto (model default)</option>
                      <option value="low">Low (short reasoning)</option>
                      <option value="off">Off</option>
                      <option value="on">On</option>
                    </select>
                  </div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <label className="field-label" style={{ marginTop: 0 }}>System prompt</label>
                    <input type="text" placeholder="Optional persona…" value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} />
                  </div>
                </div>
              )}
              <div className="composer-bar">
                <div className="composer-left">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSettingsOpen((s) => !s)}>
                    <SettingsIcon size={13} /> {temperature} · {maxTokens} tok
                  </button>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <ClockIcon size={12} />
                    {isRuntimeReady ? `Idle stop in ${formatDuration(runtime?.remainingIdleMs ?? 0)}` : 'Auto-starts VM on send'}
                  </span>
                </div>
                {streaming ? (
                  <button type="button" className="send-btn stop" onClick={stopGeneration} title="Stop generating" aria-label="Stop generating">
                    <StopIcon size={18} />
                  </button>
                ) : (
                  <button type="button" className="send-btn" onClick={() => void sendMessage()} disabled={!input.trim()} title="Send" aria-label="Send">
                    <SendIcon size={19} />
                  </button>
                )}
              </div>
            </div>
            <div className="composer-foot">
              Models run on Google Colab GPUs using Ollama. Responses are generated by open-weight models and may contain mistakes.
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
