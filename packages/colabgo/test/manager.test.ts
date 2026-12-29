import assert from 'node:assert/strict';
import test from 'node:test';
import { ColabGoError } from '../src/errors.ts';
import { parseOllamaErrorBody } from '../src/session.ts';

test('parseOllamaErrorBody detects missing models for helpful auto-pull hints', () => {
  const missing = parseOllamaErrorBody(404, JSON.stringify({ error: 'model "qwen3:4b" not found, try pulling it first' }));
  assert.equal(missing.code, 'MODEL_NOT_FOUND');

  const oom = parseOllamaErrorBody(500, JSON.stringify({ error: 'CUDA out of memory' }));
  assert.equal(oom.code, 'INFERENCE_ERROR');
  assert.equal(oom.message, 'CUDA out of memory');
});

test('ColabGoError carries code, hint, and status', () => {
  const err = new ColabGoError('QUEUE_FULL', 'Too many requests', { status: 429, hint: 'retry later' });
  assert.equal(err.code, 'QUEUE_FULL');
  assert.equal(err.status, 429);
  assert.equal(err.hint, 'retry later');
});
