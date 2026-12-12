/**
 * Быстрое чтение больших плашек и дословное извлечение нужных данных.
 * Модуль также владеет LRU-кэшем, чтобы не повторять одинаковые микро-запросы.
 */

import { createProvider } from '../providers';
import { ChatMessage, ModelConfig } from '../types';
import { extractKeywords, relevanceScore } from './relevance';
import { ContextTrace, traceError } from './trace';
import { ChainEntry } from './types';

const EXTRACT_CACHE_LIMIT = 50;
const EXTRACT_SOURCE_CAP = 8000;
const EXTRACT_BATCH_SOURCE_CAP = 2000;
const EXTRACT_RESULT_CAP = 1200;

/** Пустая строка означает успешный ответ «релевантных данных нет». */
const extractCache = new Map<string, string>();

/** Полностью очищает кэш; используется автотестами между независимыми сценариями. */
export function clearExtractCache(): void {
  extractCache.clear();
}

/** FNV-хэш позволяет отличить тексты одинаковой длины, но с разным содержимым. */
function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Ключ учитывает узел, вопрос, содержимое и модель, чтобы не смешивать результаты. */
const extractCacheKey = (entry: ChainEntry, queryText: string, modelConfig: ModelConfig) =>
  JSON.stringify([
    entry.nodeId,
    queryText,
    entry.text.length,
    hashText(entry.text),
    modelConfig.baseUrl || 'http://127.0.0.1:1234',
    modelConfig.model || '',
  ]);

/** Чтение обновляет позицию записи: недавно использованные удаляются последними. */
function readExtractCache(key: string): string | undefined {
  const cached = extractCache.get(key);
  if (cached !== undefined) {
    extractCache.delete(key);
    extractCache.set(key, cached);
  }
  return cached;
}

/** Сохраняет только успешный результат и вытесняет старейший после 50 записей. */
function writeExtractCache(key: string, value: string): void {
  extractCache.delete(key);
  extractCache.set(key, value);
  while (extractCache.size > EXTRACT_CACHE_LIMIT) {
    const oldest = extractCache.keys().next().value;
    if (oldest === undefined) break;
    extractCache.delete(oldest);
  }
}

type ParsedExtract =
  | { kind: 'data'; text: string }
  | { kind: 'none' }
  | { kind: 'invalid' };

const capExtract = (text: string): string =>
  text.length > EXTRACT_RESULT_CAP ? text.substring(0, EXTRACT_RESULT_CAP) + '…' : text;

const normalizeVerbatim = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Принимает только строки, которые действительно есть в источнике. Так ответ
 * экстрактора не может добавить в контекст выдуманную дату или число.
 */
function parseVerbatimExtract(responseText: string, sourceText: string): ParsedExtract {
  const cleaned = responseText.trim();
  if (cleaned === '-') return { kind: 'none' };
  if (!cleaned) return { kind: 'invalid' };

  const normalizedSource = normalizeVerbatim(sourceText);
  const candidates = cleaned
    .split(/\r?\n/)
    .map(line => line
      .replace(/^[-*•]\s+/, '')
      .replace(/^\d+[:.]\s+/, '')
      .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
      .trim())
    .filter(line => line.length > 2);
  const verbatimLines = candidates.filter(line =>
    normalizedSource.includes(normalizeVerbatim(line)));

  if (verbatimLines.length === 0) return { kind: 'invalid' };
  return { kind: 'data', text: capExtract(verbatimLines.join('\n')) };
}

/**
 * Для длинного текста передаёт начало, конец и наиболее релевантные фрагменты
 * середины. Поэтому нужный факт не теряется только потому, что он в конце.
 */
function excerptForExtraction(text: string, queryText: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const separator = '\n[...]\n';
  const chunkSize = Math.max(200, Math.floor(
    (maxChars >= 6000 ? maxChars / 4 : maxChars / 2) - separator.length,
  ));
  const chunks: { start: number; text: string }[] = [];
  for (let start = 0; start < text.length; start += chunkSize) {
    chunks.push({ start, text: text.substring(start, start + chunkSize) });
  }

  const selected = new Set<number>([0, chunks.length - 1]);
  const queryKeywords = extractKeywords(queryText);
  const candidates = chunks.slice(1, -1)
    .map((chunk, idx) => ({
      idx: idx + 1,
      score: relevanceScore(queryKeywords, chunk.text),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  for (const candidate of candidates) {
    const used = Array.from(selected).reduce((sum, idx) => sum + chunks[idx].text.length, 0)
      + separator.length * Math.max(0, selected.size - 1);
    if (used + separator.length + chunks[candidate.idx].text.length <= maxChars) {
      selected.add(candidate.idx);
    }
  }

  return chunks
    .filter((_, idx) => selected.has(idx))
    .map(chunk => chunk.text)
    .join(separator);
}

/**
 * Читает одну плашку. При недословном ответе использует безопасный фрагмент
 * самого источника; при сетевой ошибке возвращает null и не кэширует сбой.
 * При переданном trace записывает запрос, сырой ответ и итоговое решение.
 */
export async function extractRelevantData(
  modelConfig: ModelConfig | undefined,
  queryText: string,
  entry: ChainEntry,
  trace?: ContextTrace,
): Promise<string | null> {
  if (!modelConfig || !queryText.trim()) return null;

  const cacheKey = extractCacheKey(entry, queryText, modelConfig);
  const cached = readExtractCache(cacheKey);
  if (cached !== undefined) {
    trace?.event('Микро-экстрактор', 'Кэш: результат найден',
      `Узел: ${entry.nodeId} (${entry.summary}); результат: ${cached || 'релевантных данных нет'}`);
    return cached || null;
  }

  let result = '';
  try {
    const provider = createProvider(modelConfig, modelConfig.apiKey || '', modelConfig.baseUrl || 'http://127.0.0.1:1234');
    const microPrompt: ChatMessage[] = [
      {
        role: 'system',
        content: 'You are a precise data extractor. Given a user query and a source text, copy VERBATIM only the rows, figures and facts relevant to the query (table rows and numbers especially). Do not invent or paraphrase data. If nothing is relevant, output exactly "-". Output only the extracted data, no reasoning, max 150 words.',
      },
      {
        role: 'user',
        content: `Query: "${queryText}"\n\nSource:\n${excerptForExtraction(entry.text, queryText, EXTRACT_SOURCE_CAP)}`,
      },
    ];

    trace?.event('Микро-экстрактор', 'Запрос чтения',
      `Модель: ${modelConfig.model || modelConfig.alias || 'не указана'}; узел: ${entry.nodeId} (${entry.summary})\n`
      + `Запрос к модели:\n${microPrompt.map(message => `${message.role}:\n${message.content}`).join('\n\n---\n\n')}`);

    let responseText = '';
    await provider.streamChat(microPrompt, (token: string) => {
      responseText += token;
    }, undefined, { disableThinking: true, maxTokens: 1024 });
    trace?.event('Микро-экстрактор', 'Сырой ответ', responseText || '(пустой ответ)');

    const parsed = parseVerbatimExtract(responseText, entry.text);
    if (parsed.kind === 'none') {
      trace?.event('Микро-экстрактор', 'Релевантных данных не найдено', 'Модель вернула "-"');
      writeExtractCache(cacheKey, '');
      return null;
    }
    result = parsed.kind === 'data'
      ? parsed.text
      : excerptForExtraction(entry.text, queryText, EXTRACT_RESULT_CAP);
    trace?.event('Микро-экстрактор',
      parsed.kind === 'data' ? 'Дословные данные приняты' : 'Ответ недословный, взят безопасный фрагмент источника',
      result);
  } catch (error) {
    trace?.event('Микро-экстрактор', 'Ошибка чтения', traceError(error));
    return null;
  }

  writeExtractCache(cacheKey, result);
  return result || null;
}

/**
 * Читает несколько плашек одним запросом. Ответы разбираются по номерам
 * Source N и проверяются на дословность отдельно для каждого источника.
 * При переданном trace записывает запрос, сырой ответ и решение по каждому источнику.
 */
export async function extractRelevantDataBatch(
  modelConfig: ModelConfig | undefined,
  queryText: string,
  entries: ChainEntry[],
  trace?: ContextTrace,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  if (!modelConfig || !queryText.trim() || entries.length === 0) return results;

  const pending: ChainEntry[] = [];
  let cacheHits = 0;
  for (const entry of entries) {
    const cached = readExtractCache(extractCacheKey(entry, queryText, modelConfig));
    if (cached !== undefined) {
      cacheHits++;
      if (cached) results.set(entry.nodeId, cached);
    } else {
      pending.push(entry);
    }
  }
  if (cacheHits > 0) {
    trace?.event('Микро-экстрактор', 'Кэш: часть результатов найдена',
      `Из кэша: ${cacheHits} из ${entries.length} узлов; из них с данными: ${results.size}, без данных: ${cacheHits - results.size}`);
  }
  if (pending.length === 0) return results;

  try {
    const provider = createProvider(modelConfig, modelConfig.apiKey || '', modelConfig.baseUrl || 'http://127.0.0.1:1234');
    const sources = pending
      .map((entry, idx) => `Source ${idx + 1}:\n${excerptForExtraction(entry.text, queryText, EXTRACT_BATCH_SOURCE_CAP)}`)
      .join('\n\n');
    const microPrompt: ChatMessage[] = [
      {
        role: 'system',
        content: 'You are a precise data extractor. Given a user query and numbered source texts, copy VERBATIM only the rows, figures and facts relevant to the query from each source (table rows and numbers especially). Do not invent or paraphrase data. For every source output "N: data" or "N: -". Continue multi-line data until the next numbered source. Output nothing else, no reasoning, max 400 words.',
      },
      {
        role: 'user',
        content: `Query: "${queryText}"\n\n${sources}`,
      },
    ];

    trace?.event('Микро-экстрактор', 'Пакетный запрос чтения',
      `Модель: ${modelConfig.model || modelConfig.alias || 'не указана'}; узлов: ${pending.length}\n`
      + `Запрос к модели:\n${microPrompt.map(message => `${message.role}:\n${message.content}`).join('\n\n---\n\n')}`);

    let responseText = '';
    await provider.streamChat(microPrompt, (token: string) => {
      responseText += token;
    }, undefined, { disableThinking: true, maxTokens: 1024 });
    trace?.event('Микро-экстрактор', 'Сырой ответ пакетного чтения', responseText || '(пустой ответ)');

    const covered = new Set<number>();
    const markers = Array.from(responseText.matchAll(/^\s*(\d+)[:.]\s*/gm));
    for (let i = 0; i < markers.length; i++) {
      const marker = markers[i];
      const sourceIndex = Number(marker[1]) - 1;
      const entry = pending[sourceIndex];
      if (!entry || marker.index === undefined) continue;
      covered.add(sourceIndex);
      const start = marker.index + marker[0].length;
      const end = markers[i + 1]?.index ?? responseText.length;
      const parsed = parseVerbatimExtract(responseText.substring(start, end), entry.text);
      const result = parsed.kind === 'data'
        ? parsed.text
        : parsed.kind === 'invalid'
          ? excerptForExtraction(entry.text, queryText, EXTRACT_RESULT_CAP)
          : '';
      writeExtractCache(extractCacheKey(entry, queryText, modelConfig), result);
      if (result) results.set(entry.nodeId, result);
      trace?.candidate({
        stage: 'Микро-экстрактор: пакетное чтение',
        id: entry.nodeId,
        name: entry.summary,
        decision: result ? 'взят' : 'не взят',
        reason: parsed.kind === 'data'
          ? 'Дословные строки приняты'
          : parsed.kind === 'invalid'
            ? 'Ответ недословный, взят безопасный фрагмент источника'
            : 'Модель вернула "-": релевантных данных нет',
        excerpt: result || undefined,
      });
    }
    pending.forEach((entry, idx) => {
      if (covered.has(idx)) return;
      trace?.candidate({
        stage: 'Микро-экстрактор: пакетное чтение',
        id: entry.nodeId,
        name: entry.summary,
        decision: 'не взят',
        reason: 'В ответе модели нет блока с этим номером источника',
      });
    });
  } catch (error) {
    // Сбой не кэшируется: следующий запрос сможет повторить чтение.
    trace?.event('Микро-экстрактор', 'Ошибка пакетного чтения', traceError(error));
  }

  return results;
}
