/** Объединение нескольких выбранных плашек в один пользовательский запрос. */

import { t } from '../locale';
import { CanvasRuntimeView, ChatMessage } from '../types';
import { findNodeById, getNodeText } from './nodes';

/** Возвращает подпись первого подписанного входящего ребра узла. */
export function findEdgeLabel(
  canvas: CanvasRuntimeView,
  toNodeId: string,
): string | null {
  for (const edge of canvas.getData().edges) {
    if (edge.toNode === toNodeId && edge.label) return edge.label;
  }
  return null;
}

/**
 * Представляет каждую плашку отдельным пронумерованным блоком, сохраняет
 * подписи веток и добавляет пользовательскую инструкцию после всех источников.
 */
export function buildMergeContext(
  canvas: CanvasRuntimeView,
  sourceNodeIds: string[],
  userPrompt: string,
  systemPrompt?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

  const branches: string[] = [];
  for (let i = 0; i < sourceNodeIds.length; i++) {
    const node = findNodeById(canvas, sourceNodeIds[i]);
    if (!node) continue;
    const text = getNodeText(node).trim();
    if (!text || text === t('common.thinking') || text === 'Loading...') continue;

    const edgeLabel = findEdgeLabel(canvas, sourceNodeIds[i]);
    const label = edgeLabel ? `（${edgeLabel}）` : '';
    branches.push(`${t('context.branchSeparator', { n: i + 1, label: label })}\n${text}`);
  }

  messages.push({
    role: 'user',
    content: `${branches.join('\n\n')}\n\n${userPrompt}`,
  });
  return messages;
}
