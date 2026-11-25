/** Сборка полного запроса для новой ветки: системный промпт, история и вопрос. */

import { App } from 'obsidian';
import { CanvasRuntimeView, ChatMessage, ModelConfig } from '../types';
import { buildContextFromChain, buildContextFromChainAsync } from './chain-builder';
import { resolveWikiLinksInText } from './node-content';
import { getAncestorChain } from './traversal';

/**
 * Асинхронный вариант поддерживает файлы, wiki-ссылки, семантический отбор и
 * токенный бюджет. Текущий вопрос добавляется последним user-сообщением.
 */
export async function buildBranchContextAsync(
  app: App | undefined,
  canvas: CanvasRuntimeView,
  sourceNodeId: string,
  branchDirection: string,
  systemPrompt?: string,
  recentFullCount?: number,
  truncateChars?: number,
  modelConfig?: ModelConfig,
  filterMode: 'always' | 'budget' | 'off' = 'always',
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

  let resolvedDirection = branchDirection;
  if (branchDirection && app) {
    resolvedDirection = await resolveWikiLinksInText(app, branchDirection, modelConfig);
  }

  const chain = getAncestorChain(canvas, sourceNodeId);
  const historyMessages = await buildContextFromChainAsync(app, canvas, chain, recentFullCount, truncateChars, modelConfig, {
    systemPrompt,
    tailQuery: resolvedDirection,
    relevanceQuery: branchDirection,
    filterMode,
  });
  messages.push(...historyMessages);

  if (resolvedDirection) messages.push({ role: 'user', content: resolvedDirection });
  return messages;
}

/**
 * Синхронный вариант для старых вызовов, которым не нужны чтение файлов и
 * модельные фильтры. Логика расположения сообщений совпадает с async-версией.
 */
export function buildBranchContext(
  canvas: CanvasRuntimeView,
  sourceNodeId: string,
  branchDirection: string,
  systemPrompt?: string,
  recentFullCount?: number,
  truncateChars?: number,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

  const chain = getAncestorChain(canvas, sourceNodeId);
  messages.push(...buildContextFromChain(canvas, chain, recentFullCount, truncateChars));
  if (branchDirection) messages.push({ role: 'user', content: branchDirection });
  return messages;
}
