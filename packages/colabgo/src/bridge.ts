export const FRAME_MARKER = '\x1eCG';
export const BRIDGE_PORT = 11434;

/**
 * Python helpers injected once into each Jupyter kernel.
 * Communicates with Ollama strictly over localhost inside the Colab VM and emits
 * newline-delimited, base64-encoded JSON frames over Jupyter's iopub `stream` channel.
 * No public tunnel or open port is exposed on the Colab runtime.
 */
export function buildBootstrapCode(
  port = BRIDGE_PORT,
  ollamaEnv: Record<string, string> = {},
): string {
  const envB64 = Buffer.from(JSON.stringify(ollamaEnv), 'utf8').toString('base64');
  return String.raw`
import sys, os, re, json, time, base64, shutil, subprocess, threading, contextlib, urllib.request, urllib.error

_CG_ANSI = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_CG_LOCK = threading.Lock()
_CG_EXTRA_ENV = json.loads(base64.b64decode("${envB64}").decode("utf-8"))

_CG_BASE = "http://127.0.0.1:${port}"

def _cg_emit(obj):
    data = base64.b64encode(json.dumps(obj).encode("utf-8")).decode("ascii")
    with _CG_LOCK:
        sys.stdout.write("\x1eCG" + data + "\n")
        sys.stdout.flush()

@contextlib.contextmanager
def _cg_heartbeat(msg, interval=10.0):
    stop = threading.Event()
    def _run():
        while not stop.wait(interval):
            _cg_emit({"t": "log", "message": msg})
    t = threading.Thread(target=_run, daemon=True)
    t.start()
    try:
        yield
    finally:
        stop.set()

def _cg_req(path, payload=None, method=None, timeout=600):
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        _CG_BASE + path,
        data=body,
        headers={"Content-Type": "application/json"},
        method=method or ("POST" if body is not None else "GET"),
    )
    return urllib.request.urlopen(req, timeout=timeout)

def _cg_call_json(path, payload_b64=None, method="GET"):
    try:
        payload = json.loads(base64.b64decode(payload_b64).decode("utf-8")) if payload_b64 else None
        with _cg_req(path, payload=payload, method=method, timeout=60) as r:
            raw = r.read().decode("utf-8")
            _cg_emit({"t": "result", "d": json.loads(raw) if raw.strip() else {}})
    except urllib.error.HTTPError as e:
        try:
            b = e.read().decode("utf-8", "replace")
        except Exception:
            b = ""
        _cg_emit({"t": "http_error", "status": e.code, "body": b})
    except BaseException as e:
        _cg_emit({"t": "error", "kind": type(e).__name__, "message": str(e)})

def _cg_chat(payload_b64):
    try:
        p = json.loads(base64.b64decode(payload_b64).decode("utf-8"))
        timeout = p.pop("_http_timeout", 600)
        p["stream"] = True
        with _cg_heartbeat("Model loading or waiting for next token…", 10.0):
            with _cg_req("/api/chat", payload=p, timeout=timeout) as r:
                for raw in r:
                    line = raw.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line.decode("utf-8"))
                        _cg_emit({"t": "chunk", "d": obj})
                    except Exception:
                        pass
        _cg_emit({"t": "end"})
    except KeyboardInterrupt:
        _cg_emit({"t": "cancelled"})
    except urllib.error.HTTPError as e:
        try:
            b = e.read().decode("utf-8", "replace")
        except Exception:
            b = ""
        _cg_emit({"t": "http_error", "status": e.code, "body": b})
    except BaseException as e:
        _cg_emit({"t": "error", "kind": type(e).__name__, "message": str(e)})

def _cg_pull(payload_b64):
    try:
        p = json.loads(base64.b64decode(payload_b64).decode("utf-8"))
        model = p.get("model")
        body = {"model": model, "stream": True}
        last = 0.0
        with _cg_req("/api/pull", payload=body, timeout=3600) as r:
            for raw in r:
                line = raw.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                now = time.time()
                st = str(obj.get("status", ""))
                if now - last >= 0.35 or st == "success" or "error" in obj:
                    last = now
                    _cg_emit({"t": "pull", "d": obj})
        _cg_emit({"t": "end"})
    except KeyboardInterrupt:
        _cg_emit({"t": "cancelled"})
    except urllib.error.HTTPError as e:
        try:
            b = e.read().decode("utf-8", "replace")
        except Exception:
            b = ""
        _cg_emit({"t": "http_error", "status": e.code, "body": b})
    except BaseException as e:
        _cg_emit({"t": "error", "kind": type(e).__name__, "message": str(e)})

def _cg_gpu_info():
    gpu = None
    try:
        p = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15
        )
        if p.returncode == 0 and p.stdout.strip():
            line = p.stdout.strip().splitlines()[0]
            parts = [x.strip() for x in line.split(",")]
            gpu = {
                "name": parts[0],
                "memoryTotalMiB": int(float(parts[1])) if len(parts) > 1 else 0,
                "memoryFreeMiB": int(float(parts[2])) if len(parts) > 2 else 0,
            }
    except Exception:
        pass
    return gpu

def _cg_ollama_ensure():
    try:
        ollama_bin = shutil.which("ollama") or ("/usr/local/bin/ollama" if os.path.exists("/usr/local/bin/ollama") else None)
        if not ollama_bin:
            if not shutil.which("zstd"):
                _cg_emit({"t": "log", "message": "Installing zstd (required by Ollama)…"})
                zp = subprocess.Popen(
                    ["bash", "-lc", "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq zstd"],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1
                )
                zlast = 0.0
                for zline in zp.stdout:
                    zline = _CG_ANSI.sub("", zline).strip()
                    now = time.time()
                    if zline and now - zlast >= 0.5:
                        zlast = now
                        _cg_emit({"t": "log", "message": zline[:300]})
                zrc = zp.wait()
                if zrc != 0 and not shutil.which("zstd"):
                    _cg_emit({"t": "error", "kind": "ZstdInstallFailed", "message": "Failed to install zstd (exit " + str(zrc) + ")"})
                    return
            _cg_emit({"t": "log", "message": "Downloading and installing Ollama…"})
            proc = subprocess.Popen(
                ["bash", "-lc", "curl -fsSL https://ollama.com/install.sh -o /tmp/ollama-install.sh && sh /tmp/ollama-install.sh"],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1
            )
            last_log = 0.0
            for line in proc.stdout:
                line = _CG_ANSI.sub("", line).strip()
                now = time.time()
                if line and now - last_log >= 0.5:
                    last_log = now
                    _cg_emit({"t": "log", "message": line[:300]})
            rc = proc.wait()
            ollama_bin = shutil.which("ollama") or "/usr/local/bin/ollama"
            if rc != 0 or not os.path.exists(ollama_bin):
                _cg_emit({"t": "error", "kind": "InstallFailed", "message": "Ollama installer exited with code " + str(rc)})
                return
        else:
            _cg_emit({"t": "log", "message": "Ollama binary already present."})

        running = False
        try:
            with _cg_req("/api/version", timeout=2) as r:
                ver = json.loads(r.read().decode("utf-8"))
                running = True
        except Exception:
            running = False

        if not running:
            _cg_emit({"t": "log", "message": "Starting ollama serve on 127.0.0.1:${port}…"})
            os.makedirs("/content/.ollama/models", exist_ok=True)
            env = os.environ.copy()
            env["OLLAMA_HOST"] = "127.0.0.1:${port}"
            env["OLLAMA_MODELS"] = "/content/.ollama/models"
            env["OLLAMA_KEEP_ALIVE"] = "15m"
            env["OLLAMA_NUM_PARALLEL"] = "2"
            # Default FlashAttention off: avoids llama.cpp FA warmup hangs on T4 / SWA models.
            # Prefer cuda_v12 when present (mature on Turing T4 and avoids cuda_v13 regressions).
            env["OLLAMA_FLASH_ATTENTION"] = str(_CG_EXTRA_ENV.get("OLLAMA_FLASH_ATTENTION", "0"))
            lib_choice = _CG_EXTRA_ENV.get("OLLAMA_LLM_LIBRARY", "")
            if not lib_choice and os.path.isdir("/usr/local/lib/ollama/cuda_v12"):
                lib_choice = "cuda_v12"
            if lib_choice:
                env["OLLAMA_LLM_LIBRARY"] = lib_choice
            logf = open("/tmp/ollama-serve.log", "a")
            subprocess.Popen([ollama_bin, "serve"], env=env, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
            start = time.time()
            ok = False
            while time.time() - start < 120:
                try:
                    with _cg_req("/api/version", timeout=2) as r:
                        ver = json.loads(r.read().decode("utf-8"))
                        ok = True
                        break
                except Exception:
                    time.sleep(1.5)
                    if int(time.time() - start) % 12 == 0:
                        _cg_emit({"t": "log", "message": "Waiting for Ollama server…"})
            if not ok:
                try:
                    tail = open("/tmp/ollama-serve.log").read()[-3000:]
                except Exception:
                    tail = ""
                _cg_emit({"t": "error", "kind": "OllamaStartFailed", "message": "Ollama did not start. Log tail: " + tail})
                return
        else:
            ver = {}

        _cg_emit({"t": "ready", "gpu": _cg_gpu_info(), "version": ver, "ollamaBin": ollama_bin})
    except BaseException as e:
        _cg_emit({"t": "error", "kind": type(e).__name__, "message": str(e)})

print("COLABGO_BRIDGE_READY")
`;
}

export function buildEnsureOllamaCode(port = BRIDGE_PORT): string {
  return `_cg_ollama_ensure()\n`;
}

export function buildChatCode(payload: unknown): string {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return `_cg_chat(${JSON.stringify(b64)})\n`;
}

export function buildPullCode(model: string): string {
  const b64 = Buffer.from(JSON.stringify({ model }), 'utf8').toString('base64');
  return `_cg_pull(${JSON.stringify(b64)})\n`;
}

export function buildJsonCallCode(path: string, payload?: unknown, method = 'GET'): string {
  const b64 = payload === undefined
    ? 'None'
    : JSON.stringify(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'));
  return `_cg_call_json(${JSON.stringify(path)}, ${b64}, ${JSON.stringify(method)})\n`;
}

export interface BridgeFrame {
  t: string;
  d?: Record<string, unknown>;
  message?: string;
  kind?: string;
  status?: number;
  body?: string;
  gpu?: { name: string; memoryTotalMiB: number; memoryFreeMiB: number } | null;
  version?: Record<string, unknown>;
  [key: string]: unknown;
}

function decodeLine(line: string): BridgeFrame | null {
  const idx = line.lastIndexOf(FRAME_MARKER);
  if (idx < 0) return null;
  const b64 = line.slice(idx + FRAME_MARKER.length).trim().split(/\s+/)[0];
  if (!b64) return null;
  try {
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as BridgeFrame;
  } catch {
    return null;
  }
}

/**
 * Incremental line assembler for Jupyter stream chunks, which may split or coalesce
 * writes arbitrarily. Only complete newline-terminated frames are emitted until flush().
 */
export class StreamFrameDecoder {
  private buf = '';

  push(text: string): BridgeFrame[] {
    this.buf += text;
    const lastNl = this.buf.lastIndexOf('\n');
    if (lastNl < 0) return [];
    const complete = this.buf.slice(0, lastNl + 1);
    this.buf = this.buf.slice(lastNl + 1);
    return this.parseChunk(complete);
  }

  flush(): BridgeFrame[] {
    const rest = this.buf;
    this.buf = '';
    if (!rest.trim()) return [];
    return this.parseChunk(rest + '\n');
  }

  private parseChunk(chunk: string): BridgeFrame[] {
    const frames: BridgeFrame[] = [];
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.replace(/\r/g, '');
      if (!line.trim()) continue;
      const f = decodeLine(line);
      if (f) frames.push(f);
    }
    return frames;
  }
}
