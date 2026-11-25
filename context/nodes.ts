/**
 * Базовые операции с узлами Canvas: поиск, чтение текста и метаданных.
 * Здесь нет логики запросов к модели или подсчёта токенов.
 */

import type { CanvasTextData } from 'obsidian/canvas';
import { CanvasData, CanvasRuntimeNode, CanvasRuntimeView, ChatNodeData } from '../types';

/**
 * Возвращает родителя узла. При нескольких входящих рёбрах предпочитает
 * родителя с противоположной диалоговой ролью, чтобы сохранить чередование
 * user → assistant → user.
 */
export function findParentNodeId(
  canvas: CanvasRuntimeView,
  nodeId: string
): string | null {
  const data: CanvasData = canvas.getData();
  const parentIds: string[] = [];
  for (const edge of data.edges) {
    if (edge.toNode === nodeId) parentIds.push(edge.fromNode);
  }

  if (parentIds.length === 0) return null;
  if (parentIds.length === 1) return parentIds[0];

  const childRole = getNodeRole(findNodeById(canvas, nodeId)!);
  for (const parentId of parentIds) {
    const parentNode = findNodeById(canvas, parentId);
    if (!parentNode) continue;
    const parentRole = getNodeRole(parentNode);
    if (childRole === 'user' && parentRole === 'assistant') return parentId;
    if (childRole === 'assistant' && parentRole === 'user') return parentId;
  }

  return parentIds[0];
}

/** Возвращает ID всех узлов, в которые ведут рёбра из указанного узла. */
export function findChildNodeIds(
  canvas: CanvasRuntimeView,
  nodeId: string
): string[] {
  return canvas.getData().edges
    .filter(edge => edge.fromNode === nodeId)
    .map(edge => edge.toNode);
}

/**
 * Находит runtime-узел по ID. Obsidian не предоставляет стабильный публичный
 * getById, поэтому поддерживаем Map и объект в полях nodes/_nodes.
 */
export function findNodeById(
  canvas: CanvasRuntimeView,
  nodeId: string
): CanvasRuntimeNode | null {
  const internalCanvas = canvas as unknown as {
    nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
    _nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
  };
  const nodesMap = internalCanvas.nodes ?? internalCanvas._nodes;
  if (!nodesMap) return null;

  if (nodesMap instanceof Map) return nodesMap.get(nodeId) ?? null;
  return nodesMap[nodeId] ?? null;
}

/** Синхронно читает текст обычного текстового узла без раскрытия wiki-ссылок. */
export function getNodeText(node: CanvasRuntimeNode): string {
  if (typeof node.text === 'string') return node.text;
  return node.getData?.()?.text ?? '';
}

/**
 * Читает диалоговую роль сначала из сохранённых данных Canvas, затем из
 * runtime-объекта. Второй вариант нужен, пока Obsidian не синхронизировал узел.
 */
export function getNodeRole(node: CanvasRuntimeNode): 'user' | 'assistant' | 'branch-point' | null {
  try {
    const canvas = node.canvas;
    if (canvas) {
      const nodeData = (canvas.getData().nodes as ChatNodeData[]).find(n => n.id === node.id);
      if (nodeData?.chatRole) return nodeData.chatRole;
    }
    const data = node.getData() as Partial<ChatNodeData>;
    return data?.chatRole ?? null;
  } catch {
    return null;
  }
}

/** Возвращает время создания узла или null для старых узлов без метаданных. */
export function getNodeCreatedAt(node: CanvasRuntimeNode): number | null {
  try {
    const canvas = node.canvas;
    if (canvas) {
      const nodeData = (canvas.getData().nodes as ChatNodeData[]).find(n => n.id === node.id);
      if (nodeData?.createdAt) return nodeData.createdAt;
    }
    const data = node.getData() as Partial<ChatNodeData>;
    return data?.createdAt ?? null;
  } catch {
    return null;
  }
}

/** Помечает узел ролью и одновременно фиксирует время его создания. */
export function setNodeRole(node: CanvasRuntimeNode, role: 'user' | 'assistant' | 'branch-point'): void {
  setNodeMetadata(node, { chatRole: role, createdAt: Date.now() });
}

/** Сохраняет цвет узла через общий механизм метаданных. */
export function setNodeColor(node: CanvasRuntimeNode, color: string): void {
  setNodeMetadata(node, { color });
}

/**
 * Обновляет метаданные и в сохранённом JSON Canvas, и в runtime-узле, после
 * чего запрашивает сохранение. Ошибка записи не должна прерывать работу чата.
 */
export function setNodeMetadata(node: CanvasRuntimeNode, metadata: Record<string, unknown>): void {
  try {
    const canvas = node.canvas;
    if (canvas) {
      const canvasData = canvas.getData();
      const nodeData = canvasData.nodes.find((n: CanvasTextData) => n.id === node.id);
      if (nodeData) {
        Object.assign(nodeData, metadata);
        canvas.setData(canvasData);
        canvas.requestSave();
      }
    }
    const data = node.getData();
    node.setData({ ...data, ...metadata });
  } catch {
    // Недоступные внутренние данные Canvas не должны ломать отправку запроса.
  }
}
