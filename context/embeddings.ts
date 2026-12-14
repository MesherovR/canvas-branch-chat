import { requestUrl } from 'obsidian';
import { ModelConfig } from '../types';
import { ContextTrace, traceError } from './trace';

const EMBEDDING_BATCH_SIZE = 32;
const EMBEDDING_CACHE_LIMIT = 512;
const embeddingCache = new Map<string, number[]>();

function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function embeddingsUrl(baseUrl: string): string {
  let url = (baseUrl || 'http://127.0.0.1:1234').trim().replace(/\/+$/, '');
  if (url.endsWith('/v1/embeddings')) return url;
  url = url.replace(/\/(?:v1\/)?chat\/completions$/, '');
  return url.endsWith('/v1') ? `${url}/embeddings` : `${url}/v1/embeddings`;
}

function resolveEmbeddingBaseUrl(model: ModelConfig): string {
  return model.embeddingBaseUrl?.trim() || model.baseUrl;
}

function cacheKey(model: ModelConfig, text: string): string {
  return JSON.stringify([
    resolveEmbeddingBaseUrl(model) || 'http://127.0.0.1:1234',
    model.embeddingModel,
    text.length,
    hashText(text),
  ]);
}

function readCache(key: string): number[] | undefined {
  const cached = embeddingCache.get(key);
  if (cached) {
    embeddingCache.delete(key);
    embeddingCache.set(key, cached);
  }
  return cached;
}

function writeCache(key: string, vector: number[]): void {
  embeddingCache.delete(key);
  embeddingCache.set(key, vector);
  while (embeddingCache.size > EMBEDDING_CACHE_LIMIT) {
    const oldest = embeddingCache.keys().next().value;
    if (oldest === undefined) break;
    embeddingCache.delete(oldest);
  }
}

export function clearEmbeddingCache(): void {
  embeddingCache.clear();
}

/** Получает векторы через тот же OpenAI-совместимый сервер, что и основная LLM. */
export async function embedTexts(model: ModelConfig, texts: string[], trace?: ContextTrace): Promise<number[][]> {
  if (!model.embeddingModel?.trim()) throw new Error('Embedding model is not configured');
  const result = new Array<number[]>(texts.length);
  const missing: { index: number; text: string; key: string }[] = [];

  texts.forEach((text, index) => {
    const key = cacheKey(model, text);
    const cached = readCache(key);
    if (cached) result[index] = cached;
    else missing.push({ index, text, key });
  });
  const url = embeddingsUrl(resolveEmbeddingBaseUrl(model));
  trace?.event('Embedding API', 'Подготовка векторов',
    `Модель: ${model.embeddingModel}; URL: ${url}; текстов: ${texts.length}; из кэша: ${texts.length - missing.length}; запросить: ${missing.length}`);

  for (let offset = 0; offset < missing.length; offset += EMBEDDING_BATCH_SIZE) {
    const batch = missing.slice(offset, offset + EMBEDDING_BATCH_SIZE);
    trace?.event('Embedding API', 'Запрос /v1/embeddings',
      `URL: ${url}; пакет ${offset + 1}–${offset + batch.length}; текстов: ${batch.length}`);
    let response;
    try {
      response = await requestUrl({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          'Authorization': `Bearer ${model.apiKey || 'local'}`,
        },
        body: JSON.stringify({ model: model.embeddingModel, input: batch.map(item => item.text) }),
        throw: false,
      });
    } catch (error) {
      trace?.event('Embedding API', 'Ошибка запроса', traceError(error));
      throw error;
    }
    trace?.event('Embedding API', 'Ответ /v1/embeddings',
      `HTTP ${response.status}; получено векторов: ${Array.isArray(response.json?.data) ? response.json.data.length : 0}`);
    if (response.status !== 200) {
      throw new Error(`Embeddings API error: ${response.status} ${response.text.slice(0, 200)}`);
    }

    const data = response.json?.data as Array<{ index?: number; embedding?: number[] }> | undefined;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error('Embeddings API returned an invalid response');
    }
    const ordered = data.map((item, index) => ({ item, index }))
      .sort((a, b) => (a.item.index ?? a.index) - (b.item.index ?? b.index));
    ordered.forEach(({ item }, index) => {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0
        || item.embedding.some(value => !Number.isFinite(value))) {
        throw new Error('Embeddings API returned an invalid vector');
      }
      const target = batch[index];
      result[target.index] = item.embedding;
      writeCache(target.key, item.embedding);
    });
  }
  return result;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : -1;
}
