/**
 * Оценка релевантности источников текущему вопросу.
 * Сначала применяется быстрый локальный фильтр, затем семантический предотбор
 * по кускам источников, и только после него проверяющая микро-LLM.
 */

import { App, Notice } from 'obsidian';
import { createProvider } from '../providers';
import { ChatMessage, ModelConfig } from '../types';
import { chunkSourceText } from './chunking';
import { cosineSimilarity, embedTexts } from './embeddings';
import { ContextTrace, traceError } from './trace';

const SEMANTIC_REVIEW_LIMIT = 6;
const SEMANTIC_EXCERPT_CHARS = 1200;

interface SemanticCandidate<T> {
  candidate: T;
  originalIndex: number;
  excerpt: string;
  score: number;
}

function candidateId<T>(candidate: T, index: number): string {
  const id = (candidate as T & { id?: string | number }).id;
  return id === undefined ? String(index) : String(id);
}

/**
 * Сравнивает вопрос со всеми кусками источников и оставляет для LLM только
 * наиболее близкие кандидаты с лучшим фрагментом каждого из них.
 */
async function semanticPrefilter<T extends { name: string; content: string }>(
  modelConfig: ModelConfig,
  queryText: string,
  candidates: T[],
  trace?: ContextTrace,
  stage = 'Фильтр источников',
): Promise<SemanticCandidate<T>[]> {
  const chunks = candidates.flatMap((candidate, originalIndex) =>
    chunkSourceText(candidate.content).map(text => ({
      originalIndex,
      text: `${candidate.name}\n${text}`,
      excerpt: text,
    })));
  trace?.event('Embeddings', `${stage}: семантический предотбор`,
    `Источников: ${candidates.length}; фрагментов: ${chunks.length}; лимит для LLM: ${Math.min(SEMANTIC_REVIEW_LIMIT, candidates.length)}`);
  const vectors = await embedTexts(modelConfig, [queryText, ...chunks.map(chunk => chunk.text)], trace);
  const queryVector = vectors[0];
  const best = new Map<number, SemanticCandidate<T>>();

  chunks.forEach((chunk, index) => {
    const score = cosineSimilarity(queryVector, vectors[index + 1]);
    const current = best.get(chunk.originalIndex);
    if (!current || score > current.score) {
      best.set(chunk.originalIndex, {
        candidate: candidates[chunk.originalIndex],
        originalIndex: chunk.originalIndex,
        excerpt: chunk.excerpt,
        score,
      });
    }
  });

  const ranked = Array.from(best.values())
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex);
  const limit = Math.min(SEMANTIC_REVIEW_LIMIT, candidates.length);
  const reviewIndices = new Set(ranked.slice(0, limit).map(item => item.originalIndex));
  ranked.forEach((item, rank) => {
    const reviewed = reviewIndices.has(item.originalIndex);
    trace?.candidate({
      stage: `${stage}: embeddings`,
      id: candidateId(item.candidate, item.originalIndex),
      name: item.candidate.name,
      semanticScore: item.score,
      decision: reviewed ? 'передан проверяющей LLM' : 'не передан проверяющей LLM',
      reason: `Место по сходству: ${rank + 1} из ${ranked.length}; лимит: ${limit}`,
      excerpt: item.excerpt.substring(0, SEMANTIC_EXCERPT_CHARS),
    });
  });
  return ranked.slice(0, limit);
}

export interface ScoredSourceChunk {
  index: number;
  text: string;
  score: number;
}

/**
 * Выбирает лучший кусок, второй при сопоставимой оценке и соседей лучшего.
 * Возвращаемый порядок соответствует исходному тексту, а не рейтингу.
 */
export async function selectRelevantChunks(
  modelConfig: ModelConfig,
  queryText: string,
  name: string,
  content: string,
  trace?: ContextTrace,
  sourceId = '',
): Promise<ScoredSourceChunk[]> {
  const chunks = chunkSourceText(content);
  trace?.event('Embeddings', 'Анализ главного источника',
    `ID: ${sourceId || 'не указан'}; фрагментов: ${chunks.length}; символов: ${content.length}`);
  const vectors = await embedTexts(modelConfig, [queryText, ...chunks.map(text => `${name}\n${text}`)], trace);
  const ranked = chunks.map((text, index) => ({
    index,
    text,
    score: cosineSimilarity(vectors[0], vectors[index + 1]),
  })).sort((a, b) => b.score - a.score || a.index - b.index);
  if (ranked.length === 0) return [];

  const best = ranked[0];
  const reasons = new Map<number, string>([[best.index, 'лучший фрагмент']]);
  const second = ranked[1];
  if (second && second.score > 0 && best.score - second.score <= 0.1) {
    reasons.set(second.index, 'второй фрагмент с близкой оценкой');
  }
  if (best.index > 0 && !reasons.has(best.index - 1)) reasons.set(best.index - 1, 'предыдущий сосед лучшего фрагмента');
  if (best.index + 1 < ranked.length && !reasons.has(best.index + 1)) reasons.set(best.index + 1, 'следующий сосед лучшего фрагмента');

  const byOriginalOrder = [...ranked].sort((a, b) => a.index - b.index);
  for (const chunk of byOriginalOrder) {
    trace?.chunk({
      sourceId,
      sourceName: name,
      index: chunk.index,
      score: chunk.score,
      selected: reasons.has(chunk.index),
      reason: reasons.get(chunk.index) || 'оценка ниже, не выбран и не является соседом лучшего',
      text: chunk.text,
    });
  }
  const selected = ranked.filter(chunk => reasons.has(chunk.index)).sort((a, b) => a.index - b.index);
  trace?.event('Embeddings', 'Результат анализа главного источника',
    `Выбрано: ${selected.length} из ${ranked.length}; номера: ${selected.map(chunk => chunk.index + 1).join(', ')}`);
  return selected;
}

/** Выделяет слова длиннее двух символов для сравнения вопроса и источника. */
export function extractKeywords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(word => word.length > 2);
  return new Set(words);
}

/**
 * Проверяет совпадение ключевых слов с именем заметки, заголовками и началом
 * текста. Это дешёвый отбор кандидатов, а не окончательная оценка смысла.
 */
export function isSourceRelevantToQuery(queryText: string, noteName: string, noteContent: string): boolean {
  const queryKeywords = extractKeywords(queryText);
  if (queryKeywords.size === 0) return true;

  const headers = (noteContent.match(/^#{1,6}\s+.*$/gm) || []).join(' ');
  const leadParagraph = noteContent.substring(0, 400);
  const passportText = `${noteName} ${headers} ${leadParagraph}`.toLowerCase();
  const passportKeywords = extractKeywords(passportText);

  let matchCount = 0;
  for (const word of queryKeywords) {
    if (passportKeywords.has(word) || passportText.includes(word)) matchCount++;
  }
  return matchCount > 0;
}

/** Возвращает долю ключевых слов вопроса, найденных в первых 1500 символах текста. */
export function relevanceScore(queryKeywords: Set<string>, text: string): number {
  if (queryKeywords.size === 0) return 1;
  const nodeKeywords = extractKeywords(text.substring(0, 1500));
  let match = 0;
  for (const word of queryKeywords) {
    if (nodeKeywords.has(word)) match++;
  }
  return match / queryKeywords.size;
}

/**
 * Оставляет источники, полезные для вопроса. Если локальный фильтр не дал
 * однозначного сокращения списка, модель возвращает только номера источников.
 * allowEmpty разрешает удалить все кандидаты; без него сохраняется безопасный
 * fallback на исходный список.
 */
export async function filterCandidatesAsync<T extends { name: string; content: string }>(
  app: App | undefined,
  modelConfig: ModelConfig | undefined,
  queryText: string,
  candidates: T[],
  allowEmpty = false,
  trace?: ContextTrace,
  stage = 'Фильтр источников',
): Promise<T[]> {
  if (candidates.length === 0) return candidates;
  const recordLocal = (selected: T[], reason: string) => {
    const selectedSet = new Set(selected);
    candidates.forEach((candidate, index) => trace?.candidate({
      stage: `${stage}: решение`,
      id: candidateId(candidate, index),
      name: candidate.name,
      decision: selectedSet.has(candidate) ? 'взят' : 'не взят',
      reason,
      excerpt: candidate.content.substring(0, SEMANTIC_EXCERPT_CHARS),
    }));
  };
  const semanticEnabled = Boolean(modelConfig?.embeddingModel?.trim()) && queryText.trim().length > 2;
  if (candidates.length === 1 && !semanticEnabled) {
    const selected = !allowEmpty || isSourceRelevantToQuery(queryText, candidates[0].name, candidates[0].content)
      ? candidates : [];
    recordLocal(selected, 'Единственный кандидат проверен локально по ключевым словам');
    return selected;
  }

  const level1Filtered = candidates.filter(c => isSourceRelevantToQuery(queryText, c.name, c.content));
  if (!semanticEnabled && level1Filtered.length > 0 && level1Filtered.length < candidates.length) {
    new Notice(`🎯 Выбрано релевантных источников (JS): ${level1Filtered.length} из ${candidates.length}`);
    recordLocal(level1Filtered, 'Локальный фильтр ключевых слов сократил список без LLM');
    return level1Filtered;
  }

  let reviewCandidates: SemanticCandidate<T>[] = candidates.map((candidate, originalIndex) => ({
    candidate,
    originalIndex,
    excerpt: candidate.content.substring(0, 150),
    score: 0,
  }));

  if (semanticEnabled && modelConfig) {
    try {
      const semanticCandidates = await semanticPrefilter(modelConfig, queryText, candidates, trace, stage);
      if (semanticCandidates.length > 0) {
        reviewCandidates = semanticCandidates;
        new Notice(`🧭 Эмбеддинги отобрали для проверки: ${semanticCandidates.length} из ${candidates.length}`);
      }
    } catch (error) {
      trace?.event('Embeddings', `${stage}: сбой, проверяющая LLM получает исходный список`, traceError(error));
    }
  }

  if (modelConfig && queryText.trim().length > 2) {
    try {
      const apiKey = modelConfig.apiKey || '';
      const baseUrl = modelConfig.baseUrl || 'http://127.0.0.1:1234';
      const provider = createProvider(modelConfig, apiKey, baseUrl);
      const sourcesList = reviewCandidates
        .map((item, i) => `${i + 1}. [${item.candidate.name}]: ${item.excerpt.substring(0, SEMANTIC_EXCERPT_CHARS)}`)
        .join('\n');
      const emptyInstruction = allowEmpty ? 'If none match, output 0.' : 'If none match, output all numbers.';

      trace?.event('Проверяющая LLM', `${stage}: запрос релевантности`,
        `Модель: ${modelConfig.model || modelConfig.alias || 'не указана'}; кандидатов: ${reviewCandidates.length}; разрешён пустой результат: ${allowEmpty ? 'да' : 'нет'}`);
      const microPrompt: ChatMessage[] = [
        {
          role: 'system',
          content: `You are a fast relevance filter. Given a user query and numbered sources, output ONLY the numbers of the relevant sources separated by commas (e.g. "1" or "1,2"). If all match, output all numbers. ${emptyInstruction}`
        },
        {
          role: 'user',
          content: `Query: "${queryText}"\n\nSources:\n${sourcesList}\n\nRelevant numbers:`
        }
      ];

      let responseText = '';
      await provider.streamChat(microPrompt, (token: string) => {
        responseText += token;
      }, undefined, { disableThinking: true, maxTokens: 64 });
      trace?.event('Проверяющая LLM', `${stage}: сырой ответ`, responseText || '(пустой ответ)');

      const numbers = (responseText.match(/\d+/g) || []).map(Number);
      const selectedIndexSet = new Set(numbers.map(n => n - 1));
      const level2Filtered = reviewCandidates.filter((_, idx) => selectedIndexSet.has(idx));
      const reduced = level2Filtered.length < reviewCandidates.length || reviewCandidates.length < candidates.length;
      const recordReview = (selected: SemanticCandidate<T>[], reason: string) => {
        const selectedSet = new Set(selected);
        reviewCandidates.forEach(item => trace?.candidate({
          stage: `${stage}: решение`,
          id: candidateId(item.candidate, item.originalIndex),
          name: item.candidate.name,
          semanticScore: semanticEnabled ? item.score : undefined,
          decision: selectedSet.has(item) ? 'взят' : 'не взят',
          reason,
          excerpt: item.excerpt.substring(0, SEMANTIC_EXCERPT_CHARS),
        }));
      };
      if (level2Filtered.length > 0) {
        if (reduced) new Notice(`🎯 ИИ-фильтр выбрал источники: ${level2Filtered.length} из ${candidates.length}`);
        recordReview(level2Filtered, `Проверяющая LLM вернула номера: ${numbers.join(', ') || 'нет'}`);
        return level2Filtered.sort((a, b) => a.originalIndex - b.originalIndex).map(item => item.candidate);
      }
      if (allowEmpty) {
        recordReview([], `Проверяющая LLM не признала кандидатов релевантными; сырой ответ: ${responseText || '(пусто)'}`);
        return [];
      }
      recordReview(reviewCandidates, 'Пустой ответ LLM не разрешён; применён безопасный fallback');
      return reviewCandidates.sort((a, b) => a.originalIndex - b.originalIndex).map(item => item.candidate);
    } catch (error) {
      trace?.event('Проверяющая LLM', `${stage}: ошибка проверки`, traceError(error));
    }
  } else {
    trace?.event('Проверяющая LLM', `${stage}: проверка пропущена`, 'Не задана модель или вопрос слишком короткий');
  }

  const fallback = allowEmpty ? [] : reviewCandidates
    .sort((a, b) => a.originalIndex - b.originalIndex)
    .map(item => item.candidate);
  recordLocal(fallback, allowEmpty
    ? 'Нет подтверждённых кандидатов; разрешён пустой результат'
    : 'Семантическая или LLM-проверка не дала результата; сохранён безопасный список');
  return fallback;
}
