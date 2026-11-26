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

const SEMANTIC_REVIEW_LIMIT = 6;
const SEMANTIC_EXCERPT_CHARS = 1200;

interface SemanticCandidate<T> {
  candidate: T;
  originalIndex: number;
  excerpt: string;
  score: number;
}

/**
 * Сравнивает вопрос со всеми кусками источников и оставляет для LLM только
 * наиболее близкие кандидаты с лучшим фрагментом каждого из них.
 */
async function semanticPrefilter<T extends { name: string; content: string }>(
  modelConfig: ModelConfig,
  queryText: string,
  candidates: T[],
): Promise<SemanticCandidate<T>[]> {
  const chunks = candidates.flatMap((candidate, originalIndex) =>
    chunkSourceText(candidate.content).map(text => ({
      originalIndex,
      text: `${candidate.name}\n${text}`,
      excerpt: text,
    })));
  const vectors = await embedTexts(modelConfig, [queryText, ...chunks.map(chunk => chunk.text)]);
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

  const limit = Math.min(SEMANTIC_REVIEW_LIMIT, candidates.length);
  return Array.from(best.values())
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex)
    .slice(0, limit);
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
): Promise<T[]> {
  if (candidates.length === 0) return candidates;
  if (candidates.length === 1) {
    if (!allowEmpty || isSourceRelevantToQuery(queryText, candidates[0].name, candidates[0].content)) {
      return candidates;
    }
    return [];
  }

  const level1Filtered = candidates.filter(c => isSourceRelevantToQuery(queryText, c.name, c.content));
  if (level1Filtered.length > 0 && level1Filtered.length < candidates.length) {
    new Notice(`🎯 Выбрано релевантных источников (JS): ${level1Filtered.length} из ${candidates.length}`);
    return level1Filtered;
  }

  let reviewCandidates: SemanticCandidate<T>[] = candidates.map((candidate, originalIndex) => ({
    candidate,
    originalIndex,
    excerpt: candidate.content.substring(0, 150),
    score: 0,
  }));

  if (modelConfig?.embeddingModel?.trim() && queryText.trim().length > 2) {
    try {
      const semanticCandidates = await semanticPrefilter(modelConfig, queryText, candidates);
      if (semanticCandidates.length > 0) {
        reviewCandidates = semanticCandidates;
        new Notice(`🧭 Эмбеддинги отобрали для проверки: ${semanticCandidates.length} из ${candidates.length}`);
      }
    } catch {
      // Если embedding-модель недоступна, LLM проверяет исходный список.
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

      const numbers = (responseText.match(/\d+/g) || []).map(Number);
      const selectedIndexSet = new Set(numbers.map(n => n - 1));
      const level2Filtered = reviewCandidates.filter((_, idx) => selectedIndexSet.has(idx));
      const reduced = level2Filtered.length < reviewCandidates.length || reviewCandidates.length < candidates.length;
      if (level2Filtered.length > 0 && reduced) {
        new Notice(`🎯 ИИ-фильтр выбрал источники: ${level2Filtered.length} из ${candidates.length}`);
        return level2Filtered.sort((a, b) => a.originalIndex - b.originalIndex).map(item => item.candidate);
      }
      if (allowEmpty && level2Filtered.length === 0) return [];
    } catch {
      // При ошибке сети или модели используется безопасный fallback ниже.
    }
  }

  return allowEmpty ? [] : reviewCandidates
    .sort((a, b) => a.originalIndex - b.originalIndex)
    .map(item => item.candidate);
}
