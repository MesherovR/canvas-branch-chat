/** Обход направленного графа Canvas для получения истории диалога. */

import { CanvasRuntimeView } from '../types';
import { findNodeById } from './nodes';

/**
 * Собирает всех достижимых предков узла, включая многородительские ветки.
 * visited защищает от циклов, maxDepth ограничивает объём обхода. Итоговый
 * порядок определяется координатой y: сверху вниз, от корня к текущему узлу.
 */
export function getAncestorChain(
  canvas: CanvasRuntimeView,
  startNodeId: string,
  maxDepth: number = 50
): string[] {
  const visited = new Set<string>();
  const collected: { id: string; y: number }[] = [];

  const collect = (nodeId: string) => {
    if (visited.has(nodeId) || collected.length >= maxDepth) return;
    visited.add(nodeId);

    const node = findNodeById(canvas, nodeId);
    if (!node) return;
    collected.push({ id: nodeId, y: node.y });

    for (const edge of canvas.getData().edges) {
      if (edge.toNode === nodeId) collect(edge.fromNode);
    }
  };

  collect(startNodeId);
  collected.sort((a, b) => a.y - b.y);
  return collected.map(c => c.id);
}
