/** Запись точного контекста основного запроса в отдельный Markdown-файл. */

import { App } from 'obsidian';
import { ChatMessage, ModelConfig } from '../types';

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
  messages: ChatMessage[];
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
      `### ${index + 1}. ${message.role}\n\n~~~~text\n${message.content}\n~~~~`
    ).join('\n\n');

    const content = `# Контекст запроса ${timestamp}\n\n`
      + `- Модель: ${model?.alias || model?.model || 'не указана'}\n`
      + `- Имя модели: ${model?.model || 'не указано'}\n`
      + `- Окно контекста: ${model?.contextWindow ?? 'не задано'}\n`
      + `- Макс. токенов ответа: ${model?.maxTokens ?? 'по умолчанию'}\n`
      + `- Режим фильтрации: ${details.filterMode}\n`
      + `- Бюджет истории: ${details.historyBudget} токенов\n`
      + `- Токенов истории: ${details.historyTokens}\n`
      + `- ID текущего вопроса: ${details.queryNodeId || 'вопрос передан отдельно'}\n`
      + `- ID главного источника: ${details.anchorNodeId || 'не найден'}\n`
      + `- Цепочка узлов: ${details.chainNodeIds.join(' → ')}\n\n`
      + `## Текущий вопрос\n\n${details.queryText || '(пусто)'}\n\n`
      + `## Сообщения, отправленные модели\n\n${messageBlocks}\n`;

    await app.vault.create(filePath, content);
    return filePath;
  } catch (error) {
    console.warn('[BranchChat] не удалось записать лог контекста', error);
    return null;
  }
}
