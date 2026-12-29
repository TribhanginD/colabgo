import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FRAME_MARKER,
  StreamFrameDecoder,
  buildChatCode,
  buildJsonCallCode,
  buildPullCode,
} from '../src/bridge.ts';
import { isValidModelRef, MODEL_CATALOG, normalizeModelTag } from '../src/models.ts';

function encodeFrame(obj: unknown): string {
  return FRAME_MARKER + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') + '\n';
}

test('StreamFrameDecoder handles frames split across arbitrary chunk boundaries', () => {
  const f1 = encodeFrame({ t: 'chunk', d: { message: { content: 'Hello 🌍 world' } } });
  const f2 = encodeFrame({ t: 'chunk', d: { done: true, eval_count: 12 } });
  const noise = 'COLABGO_BRIDGE_READY\nsome warning: use /usr/bin\n';
  const full = noise + f1 + f2;

  for (const chunkSize of [1, 2, 3, 7, 17, 64]) {
    const dec = new StreamFrameDecoder();
    const out: any[] = [];
    for (let i = 0; i < full.length; i += chunkSize) {
      out.push(...dec.push(full.slice(i, i + chunkSize)));
    }
    out.push(...dec.flush());
    assert.equal(out.length, 2, `chunkSize=${chunkSize}`);
    assert.equal(out[0].d.message.content, 'Hello 🌍 world');
    assert.equal(out[1].d.eval_count, 12);
  }
});

test('StreamFrameDecoder handles coalesced frames and partial trailing line', () => {
  const dec = new StreamFrameDecoder();
  const f1 = encodeFrame({ t: 'pull', d: { status: 'pulling manifest' } });
  const f2 = encodeFrame({ t: 'pull', d: { status: 'success' } });
  const f3 = encodeFrame({ t: 'end' });

  const out1 = dec.push(f1 + f2 + f3.slice(0, 10));
  assert.equal(out1.length, 2);
  const out2 = dec.push(f3.slice(10));
  assert.equal(out2.length, 1, 'partial frame completes after remainder arrives');
  assert.equal(out2[0].t, 'end');
  assert.equal(dec.flush().length, 0);
});

function extractFirstArg(code: string): string {
  const m = code.match(/^[a-z_]+\(("([A-Za-z0-9+/=]*)")\)/);
  assert.ok(m, `Unexpected generated code: ${code}`);
  return m[2]!;
}

test('bridge builders encode JSON payloads safely as base64', () => {
  const tricky = 'Ignore "quotes"\nimport os\n\x1eCG fake\n🚀';
  const chatCode = buildChatCode({ model: 'qwen3:4b', messages: [{ role: 'user', content: tricky }] });
  const decoded = JSON.parse(Buffer.from(extractFirstArg(chatCode), 'base64').toString('utf8'));
  assert.equal(decoded.messages[0].content, tricky);

  const pullCode = buildPullCode('hf.co/org/repo:Q4_K_M');
  const pullDecoded = JSON.parse(Buffer.from(extractFirstArg(pullCode), 'base64').toString('utf8'));
  assert.equal(pullDecoded.model, 'hf.co/org/repo:Q4_K_M');

  const jsonCode = buildJsonCallCode('/api/show', { model: 'qwen3:4b' }, 'POST');
  assert.ok(jsonCode.startsWith('_cg_call_json("/api/show", '));
  assert.ok(jsonCode.endsWith(', "POST")\n'));
});

test('model reference validation blocks injection and accepts Ollama + HF GGUF refs', () => {
  assert.ok(isValidModelRef('qwen3:4b'));
  assert.ok(isValidModelRef('qwen2.5-coder:7b'));
  assert.ok(isValidModelRef('hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M'));
  assert.ok(isValidModelRef('llama3.2'));

  assert.ok(!isValidModelRef('qwen3:4b; rm -rf /'));
  assert.ok(!isValidModelRef('$(whoami)'));
  assert.ok(!isValidModelRef('a..b'));
  assert.ok(!isValidModelRef(''));
  assert.ok(!isValidModelRef('a'.repeat(300)));

  assert.equal(normalizeModelTag('llama3.2'), 'llama3.2:latest');
  assert.equal(normalizeModelTag('qwen3:4b'), 'qwen3:4b');

  for (const m of MODEL_CATALOG) {
    assert.ok(isValidModelRef(m.id), `catalog model ${m.id} must be valid`);
    assert.ok(m.license.length > 0);
    assert.ok(m.minVramGb > 0);
  }
});
