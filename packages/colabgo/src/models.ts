import { ColabGoError } from './errors.js';
import type { ModelCatalogEntry } from './types.js';

/**
 * Approximate VRAM (in GB, matching GPU marketing GB) by accelerator on Colab.
 * T4 = 16GB (15GiB usable), L4 = 24GB, G4 = 96GB, A100 = 40GB or 80GB, H100 = 80GB.
 */
export const GPU_VRAM_GB: Record<string, number> = {
  NONE: 0,
  T4: 16,
  L4: 24,
  A100: 40,
  H100: 80,
  G4: 96,
};

export const MODEL_CATALOG: ModelCatalogEntry[] = [
  {
    id: 'qwen3:4b',
    name: 'Qwen3 4B',
    family: 'Qwen',
    parameters: '4B',
    description: 'Strong all-rounder with optional thinking mode. Fast on a free T4.',
    license: 'Apache-2.0',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    approxDownloadGb: 2.6,
    minVramGb: 8,
    recommendedGpu: 'T4',
    tags: ['chat', 'reasoning', 'coding'],
    thinking: true,
    homepage: 'https://ollama.com/library/qwen3:4b',
  },
  {
    id: 'gemma3:1b',
    name: 'Gemma 3 1B',
    family: 'Gemma',
    parameters: '1B',
    description: 'Tiny and extremely fast. Ideal for quick tests and low-latency replies.',
    license: 'Gemma Terms of Use',
    licenseUrl: 'https://ai.google.dev/gemma/terms',
    approxDownloadGb: 0.8,
    minVramGb: 4,
    recommendedGpu: 'T4',
    tags: ['fast', 'small', 'chat'],
    homepage: 'https://ollama.com/library/gemma3:1b',
  },
  {
    id: 'gemma3:4b',
    name: 'Gemma 3 4B',
    family: 'Gemma',
    parameters: '4B',
    description: 'Google open-weight model with vision support and crisp instruction following.',
    license: 'Gemma Terms of Use',
    licenseUrl: 'https://ai.google.dev/gemma/terms',
    approxDownloadGb: 3.3,
    minVramGb: 8,
    recommendedGpu: 'T4',
    tags: ['chat', 'vision'],
    homepage: 'https://ollama.com/library/gemma3:4b',
  },
  {
    id: 'llama3.2:3b',
    name: 'Llama 3.2 3B',
    family: 'Llama',
    parameters: '3B',
    description: 'Meta’s compact Llama 3.2 — quick, friendly, and reliable for everyday chat.',
    license: 'Llama 3.2 Community License',
    licenseUrl: 'https://www.llama.com/llama3_2/license/',
    approxDownloadGb: 2.0,
    minVramGb: 8,
    recommendedGpu: 'T4',
    tags: ['chat', 'fast'],
    homepage: 'https://ollama.com/library/llama3.2:3b',
  },
  {
    id: 'gpt-oss:20b',
    name: 'gpt-oss 20B',
    family: 'OpenAI open-weight',
    parameters: '20B',
    description: 'OpenAI’s open-weight MoE model with chain-of-thought reasoning (MXFP4).',
    license: 'Apache-2.0',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    approxDownloadGb: 13,
    minVramGb: 16,
    recommendedGpu: 'L4',
    tags: ['reasoning', 'chat', 'coding'],
    thinking: true,
    homepage: 'https://ollama.com/library/gpt-oss:20b',
  },
  {
    id: 'deepseek-r1:8b',
    name: 'DeepSeek R1 Distill 8B',
    family: 'DeepSeek',
    parameters: '8B',
    description: 'MIT-licensed reasoning distill of DeepSeek-R1 into Llama 8B.',
    license: 'MIT',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    approxDownloadGb: 4.9,
    minVramGb: 12,
    recommendedGpu: 'T4',
    tags: ['reasoning', 'coding'],
    thinking: true,
    homepage: 'https://ollama.com/library/deepseek-r1:8b',
  },
  {
    id: 'deepseek-r1:1.5b',
    name: 'DeepSeek R1 Distill 1.5B',
    family: 'DeepSeek',
    parameters: '1.5B',
    description: 'Ultra-light reasoning model that runs comfortably on small GPUs.',
    license: 'MIT',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    approxDownloadGb: 1.1,
    minVramGb: 4,
    recommendedGpu: 'T4',
    tags: ['reasoning', 'small', 'fast'],
    thinking: true,
    homepage: 'https://ollama.com/library/deepseek-r1:1.5b',
  },
  {
    id: 'qwen2.5-coder:7b',
    name: 'Qwen2.5 Coder 7B',
    family: 'Qwen',
    parameters: '7B',
    description: 'Dedicated coding model for code generation, refactoring, and explanation.',
    license: 'Apache-2.0',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    approxDownloadGb: 4.7,
    minVramGb: 12,
    recommendedGpu: 'T4',
    tags: ['coding'],
    homepage: 'https://ollama.com/library/qwen2.5-coder:7b',
  },
  {
    id: 'mistral:7b',
    name: 'Mistral 7B Instruct',
    family: 'Mistral',
    parameters: '7B',
    description: 'Classic Apache-2.0 Mistral instruct model — dependable general chat.',
    license: 'Apache-2.0',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    approxDownloadGb: 4.4,
    minVramGb: 12,
    recommendedGpu: 'T4',
    tags: ['chat'],
    homepage: 'https://ollama.com/library/mistral:7b',
  },
  {
    id: 'phi4-mini',
    name: 'Phi-4-mini 3.8B',
    family: 'Phi',
    parameters: '3.8B',
    description: 'Microsoft’s compact MIT-licensed model, great at logic and structured tasks.',
    license: 'MIT',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    approxDownloadGb: 2.5,
    minVramGb: 8,
    recommendedGpu: 'T4',
    tags: ['chat', 'reasoning'],
    homepage: 'https://ollama.com/library/phi4-mini',
  },
  {
    id: 'llama3.2:1b',
    name: 'Llama 3.2 1B',
    family: 'Llama',
    parameters: '1B',
    description: 'Smallest Llama 3.2 model — near-instant first token on any GPU.',
    license: 'Llama 3.2 Community License',
    licenseUrl: 'https://www.llama.com/llama3_2/license/',
    approxDownloadGb: 1.3,
    minVramGb: 4,
    recommendedGpu: 'T4',
    tags: ['small', 'fast'],
    homepage: 'https://ollama.com/library/llama3.2:1b',
  },
];

export const DEFAULT_MODEL = 'qwen3:4b';

const CUSTOM_MODEL_RE = /^(hf\.co\/)?[a-zA-Z0-9][a-zA-Z0-9._/-]{0,180}(:[a-zA-Z0-9._-]{1,64})?$/;

export function isValidModelRef(model: string): boolean {
  if (!model || model.length > 220) return false;
  if (model.includes('..') || model.includes('//') || model.startsWith('-')) return false;
  return CUSTOM_MODEL_RE.test(model);
}

export function assertValidModelRef(model: string): void {
  if (!isValidModelRef(model)) {
    throw new ColabGoError(
      'INVALID_MODEL',
      `Invalid model reference "${model}". Use an Ollama tag like "qwen3:4b" or a Hugging Face GGUF ref like "hf.co/org/repo:Q4_K_M".`,
    );
  }
}

export function getCatalogEntry(model: string): ModelCatalogEntry | undefined {
  const exact = MODEL_CATALOG.find((m) => m.id === model);
  if (exact) return exact;
  // Match family:tag where custom tag differs (e.g. user typed "qwen3" -> default latest tag).
  return undefined;
}

export function normalizeModelTag(model: string): string {
  assertValidModelRef(model);
  // Ollama treats a bare library name like "qwen3" as ":latest"; keep explicit tags untouched.
  if (!model.includes(':')) {
    if (model.startsWith('hf.co/')) {
      // HF GGUF default quant tag is optional for Ollama; leave as-is.
      return model;
    }
    return `${model}:latest`;
  }
  return model;
}
