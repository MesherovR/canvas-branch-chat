/** Запись точного контекста основного запроса в отдельный Markdown-файл. */

import { App } from 'obsidian';
import { ChatMessage, ModelConfig } from '../types';
import { ContextTrace } from './trace';

export const CONTEXT_LOG_FOLDER = 'canvas-branch-chat-logs';

export interface ContextLogDetails {
  chainNodeIds: string[];
  queryNodeId: string;
  anchorNodeId: string;
  queryText: string;
  historyBudget: number;
  historyTokens: number;
  filterMode: 'always' | 'budget' | 'off';
  modelConfig?: ModelConfig;
  semanticChunks?: Array<{ index: number; score: number; text: string }>;
  trace?: ContextTrace;
  messages: ChatMessage[];
}

function textBlock(text: string): string {
  return `~~~~text\n${text}\n~~~~`;
}

/**
 * Сохраняет контекст в корне vault и возвращает путь к файлу. Секретные поля
 * конфигурации не записываются. Любая ошибка логирования остаётся в консоли
 * и не мешает отправке основного запроса.
 */
export async function writeContextLog(
  app: App | undefined,
  details: ContextLogDetails,
): Promise<string | null> {
  if (!app) return null;

  try {
    if (!app.vault.getAbstractFileByPath(CONTEXT_LOG_FOLDER)) {
      await app.vault.createFolder(CONTEXT_LOG_FOLDER);
    }

    const now = new Date();
    const timestamp = now.toISOString();
    const fileStamp = timestamp.replace(/[:.]/g, '-');
    const uniqueSuffix = Math.random().toString(36).slice(2, 8);
    const filePath = `${CONTEXT_LOG_FOLDER}/${fileStamp}-${uniqueSuffix}.md`;
    const model = details.modelConfig;
    const messageBlocks = details.messages.map((message, index) =>
      `### ${index + 1}. ${message.role}\n\n${textBlock(message.content)}`
    ).join('\n\n');
    const semanticBlocks = (details.semanticChunks || []).map(chunk =>
      `### Фрагмент ${chunk.index + 1} — сходство ${chunk.score.toFixed(4)}\n\n${textBlock(chunk.text)}`
    ).join('\n\n');
    const eventBlocks = (details.trace?.events || []).map((event, index) =>
      `### ${index + 1}. ${event.actor}: ${event.action}\n\n${event.details ? textBlock(event.details) : '(без подробностей)'}`
    ).join('\n\n');
    const candidateBlocks = (details.trace?.candidates || []).map(candidate => {
      const scores = [
        candidate.keywordScore === undefined ? '' : `совпадение слов: ${candidate.keywordScore.toFixed(4)}`,
        candidate.semanticScore === undefined ? '' : `семантическое сходство: ${candidate.semanticScore.toFixed(4)}`,
      ].filter(Boolean).join('; ');
      return `### ${candidate.stage}: ${candidate.decision.toUpperCase()}\n\n`
        + `- ID: ${candidate.id}\n`
        + `- Имя/начало: ${candidate.name}\n`
        + (candidate.role ? `- Роль: ${candidate.role}\n` : '')
        + (scores ? `- Оценки: ${scores}\n` : '')
        + `- Причина: ${candidate.reason}\n\n`
        + (candidate.excerpt ? textBlock(candidate.excerpt) : '(текст не записан)');
    }).join('\n\n');
    const chunkBlocks = (details.trace?.chunks || []).map(chunk =>
      `### Источник ${chunk.sourceId || 'без ID'}, фрагмент ${chunk.index + 1}: ${chunk.selected ? 'ВЗЯТ' : 'НЕ ВЗЯТ'}\n\n`
      + `- Сходство: ${chunk.score.toFixed(4)}\n`
      + `- Причина: ${chunk.reason}\n`
      + `- Источник: ${chunk.sourceName}\n\n`
      + textBlock(chunk.text)
    ).join('\n\n');

    const content = `# Контекст запроса ${timestamp}\n\n`
      + `- Диагностический формат: 2\n`
      + `- Модель: ${model?.alias || model?.model || 'не указана'}\n`
      + `- Имя модели: ${model?.model || 'не указано'}\n`
      + `- Embedding-модель: ${model?.embeddingModel || 'не задана'}\n`
      + `- Окно контекста: ${model?.contextWindow ?? 'не задано'}\n`
      + `- Макс. токенов ответа: ${model?.maxTokens ?? 'по умолчанию'}\n`
      + `- Режим фильтрации: ${details.filterMode}\n`
      + `- Бюджет истории: ${details.historyBudget} токенов\n`
      + `- Токенов истории: ${details.historyTokens}\n`
      + `- ID текущего вопроса: ${details.queryNodeId || 'вопрос передан отдельно'}\n`
      + `- ID главного источника: ${details.anchorNodeId || 'не найден'}\n`
      + `- Цепочка узлов: ${details.chainNodeIds.join(' → ')}\n\n`
      + `## Текущий вопрос\n\n${details.queryText || '(пусто)'}\n\n`
      + (eventBlocks ? `## Кто что сделал\n\n${eventBlocks}\n\n` : '')
      + (candidateBlocks ? `## Какие данные взяты и не взяты\n\n${candidateBlocks}\n\n` : '')
      + (chunkBlocks ? `## Оценки всех фрагментов главного источника\n\n${chunkBlocks}\n\n` : '')
      + (semanticBlocks ? `## Семантический выбор главного источника\n\n${semanticBlocks}\n\n` : '')
      + `## Сообщения, отправленные модели\n\n${messageBlocks}\n`;

    await app.vault.create(filePath, content);
    return filePath;
  } catch (error) {
    console.warn('[BranchChat] не удалось записать лог контекста', error);
    return null;
  }
}
