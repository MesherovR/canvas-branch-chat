/**
 * Оценка релевантности источников текущему вопросу.
 * Сначала применяется быстрый локальный фильтр, затем при необходимости микро-LLM.
 */

import { App, Notice } from 'obsidian';
import { createProvider } from '../providers';
import { ChatMessage, ModelConfig } from '../types';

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

  if (modelConfig && queryText.trim().length > 2) {
    try {
      const apiKey = modelConfig.apiKey || '';
      const baseUrl = modelConfig.baseUrl || 'http://127.0.0.1:1234';
      const provider = createProvider(modelConfig, apiKey, baseUrl);
      const sourcesList = candidates
        .map((c, i) => `${i + 1}. [${c.name}]: ${c.content.substring(0, 150)}`)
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
      const level2Filtered = candidates.filter((_, idx) => selectedIndexSet.has(idx));
      if (level2Filtered.length > 0 && level2Filtered.length < candidates.length) {
        new Notice(`🎯 ИИ-фильтр выбрал источники: ${level2Filtered.length} из ${candidates.length}`);
        return level2Filtered;
      }
      if (allowEmpty && level2Filtered.length === 0) return [];
    } catch {
      // При ошибке сети или модели используется безопасный fallback ниже.
    }
  }

  return allowEmpty ? [] : candidates;
}
