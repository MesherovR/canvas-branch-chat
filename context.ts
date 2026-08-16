/**
 * context.ts — 对话树遍历 + 上下文构建
 *
 * 核心能力：
 * 1. 沿直系祖先链向上遍历（从当前节点沿 edge 逐级追溯父节点）
 * 2. 收集祖先链上的对话内容，按时间顺序构建 messages 数组
 *
 * MVP 策略：只走直系祖先链，不处理跨分支交汇。
 */

import { App, TFile, Notice } from 'obsidian';
import { CanvasRuntimeNode, CanvasRuntimeView, ChatMessage, CanvasData, ChatNodeData, ModelConfig } from './types';
import type { CanvasTextData } from 'obsidian/canvas';
import { createProvider } from './providers';
import { t } from './locale';

// ============================================================
// Canvas 边查找
// ============================================================

/**
 * 查找给定节点的父节点 ID
 *
 * 当节点有多条入边时，按以下优先级选择"对话父节点"：
 * 1. 角色交替正确（user←assistant, assistant←user）
 * 2. 都不匹配时 fallback 到第一个入边
 */
export function findParentNodeId(
  canvas: CanvasRuntimeView,
  nodeId: string
): string | null {
  const data: CanvasData = canvas.getData();

  // 收集所有入边的 fromNode
  const parentIds: string[] = [];
  for (const edge of data.edges) {
    if (edge.toNode === nodeId) {
      parentIds.push(edge.fromNode);
    }
  }

  if (parentIds.length === 0) return null;
  if (parentIds.length === 1) return parentIds[0];

  // 多入边：优先选角色交替正确的父节点
  const childRole = getNodeRole(findNodeById(canvas, nodeId)!);
  for (const pid of parentIds) {
    const parentNode = findNodeById(canvas, pid);
    if (!parentNode) continue;
    const parentRole = getNodeRole(parentNode);
    // user 的父应为 assistant，assistant 的父应为 user
    if (childRole === 'user' && parentRole === 'assistant') return pid;
    if (childRole === 'assistant' && parentRole === 'user') return pid;
  }

  // fallback: 第一个入边
  return parentIds[0];
}

/**
 * 查找给定节点的所有直接子节点 ID
 */
export function findChildNodeIds(
  canvas: CanvasRuntimeView,
  nodeId: string
): string[] {
  const data: CanvasData = canvas.getData();
  return data.edges
    .filter((e) => e.fromNode === nodeId)
    .map((e) => e.toNode);
}

// ============================================================
// 节点查找与文本/Markdown/WikiLink 读取
// ============================================================

/**
 * 在 Canvas 中按 ID 查找节点（运行时对象）
 *
 * Obsidian Canvas 内部维护 nodes 字典，
 * 但公开 API 没有 getById。我们通过 nodes 属性访问。
 */
export function findNodeById(
  canvas: CanvasRuntimeView,
  nodeId: string
): CanvasRuntimeNode | null {
  // Obsidian Canvas 内部有 nodes 字典（Map 或对象）
  const internalCanvas = canvas as unknown as {
    nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
    _nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
  };
  
  // 尝试多种可能的内部属性名
  const nodesMap = internalCanvas.nodes ?? internalCanvas._nodes;
  if (!nodesMap) return null;

  // Map 或 Object
  if (nodesMap instanceof Map) {
    return nodesMap.get(nodeId) ?? null;
  }
  return nodesMap[nodeId] ?? null;
}

/**
 * Извлекает ключевые понятия (словники) из текста для локального фильтра релевантности
 */
export function extractKeywords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2); // Исключаем короткие предлоги
  return new Set(words);
}

/**
 * Оценивает релевантность заметки-источника по отношению к вопросу пользователя.
 * Анализирует имя заметки + заголовки # + первый абзац заметки.
 */
export function isSourceRelevantToQuery(queryText: string, noteName: string, noteContent: string): boolean {
  const queryKeywords = extractKeywords(queryText);
  if (queryKeywords.size === 0) return true;

  // Извлекаем заголовок + первые 400 символов заметки
  const headers = (noteContent.match(/^#{1,6}\s+.*$/gm) || []).join(' ');
  const leadParagraph = noteContent.substring(0, 400);
  const passportText = `${noteName} ${headers} ${leadParagraph}`.toLowerCase();

  const passportKeywords = extractKeywords(passportText);

  let matchCount = 0;
  for (const word of queryKeywords) {
    if (passportKeywords.has(word) || passportText.includes(word)) {
      matchCount++;
    }
  }

  return matchCount > 0;
}

/**
 * Двухуровневая фильтрация источников (Уровень 1: Локальный JS + Уровень 2: Микро-запрос к ИИ)
 */
export async function filterCandidatesAsync<T extends { name: string; content: string }>(
  app: App | undefined,
  modelConfig: ModelConfig | undefined,
  queryText: string,
  candidates: T[]
): Promise<T[]> {
  if (candidates.length <= 1) return candidates;

  // Уровень 1: Быстрый локальный фильтр ключевых слов (0 мс)
  const level1Filtered = candidates.filter(c => isSourceRelevantToQuery(queryText, c.name, c.content));
  if (level1Filtered.length > 0 && level1Filtered.length < candidates.length) {
    new Notice(`🎯 Выбрано релевантных источников (JS): ${level1Filtered.length} из ${candidates.length}`);
    return level1Filtered;
  }

  // Уровень 2: Микро-запрос к модели (если запрос обобщенный вроде "раскажи что тут")
  if (modelConfig && queryText.trim().length > 2) {
    try {
      const apiKey = modelConfig.apiKey || '';
      const baseUrl = modelConfig.baseUrl || 'http://127.0.0.1:1234';
      const provider = createProvider(modelConfig, apiKey, baseUrl);

      const sourcesList = candidates
        .map((c, i) => `${i + 1}. [${c.name}]: ${c.content.substring(0, 150)}`)
        .join('\n');

      const microPrompt: ChatMessage[] = [
        {
          role: 'system',
          content: 'You are a fast relevance filter. Given a user query and numbered sources, output ONLY the numbers of the relevant sources separated by commas (e.g. "1" or "1,2"). If all or none match, output all numbers.'
        },
        {
          role: 'user',
          content: `Query: "${queryText}"\n\nSources:\n${sourcesList}\n\nRelevant numbers:`
        }
      ];

      let responseText = '';
      await provider.streamChat(microPrompt, (token: string) => {
        responseText += token;
      });

      const numbers = (responseText.match(/\d+/g) || []).map(Number);
      const selectedIndexSet = new Set(numbers.map(n => n - 1));

      const level2Filtered = candidates.filter((_, idx) => selectedIndexSet.has(idx));
      if (level2Filtered.length > 0 && level2Filtered.length < candidates.length) {
        new Notice(`🎯 ИИ-фильтр выбрал источники: ${level2Filtered.length} из ${candidates.length}`);
        return level2Filtered;
      }
    } catch {
      // Fallback на случай ошибки сети или модели
    }
  }

  return candidates;
}

/**
 * Находит вики-ссылки вида [[ИмяЗаметки]] в тексте, читает файлы из Vault и подставляет их содержимое с фильтрацией релевантности
 */
export async function resolveWikiLinksInText(
  app: App,
  text: string,
  modelConfig?: ModelConfig,
): Promise<string> {
  const wikiLinkRegex = /\[\[([^\]\|#]+)(?:#[^\]\|]+)?(?:\|([^\]]+))?\]\]/g;
  const matches = Array.from(text.matchAll(wikiLinkRegex));

  if (matches.length === 0) return text;

  const resolvedFiles = new Set<string>();
  const candidates: { name: string; file: TFile; content: string }[] = [];

  for (const match of matches) {
    const linkName = match[1]?.trim();
    if (!linkName || resolvedFiles.has(linkName)) continue;
    resolvedFiles.add(linkName);

    let tFile = app.metadataCache.getFirstLinkpathDest(linkName, '');
    if (!tFile) {
      const allFiles = app.vault.getMarkdownFiles();
      tFile = allFiles.find(f => f.basename.toLowerCase() === linkName.toLowerCase() || f.path.toLowerCase() === linkName.toLowerCase()) || null;
    }

    if (tFile instanceof TFile) {
      try {
        const fileContent = await app.vault.read(tFile);
        candidates.push({ name: linkName, file: tFile, content: fileContent });
      } catch {
        // ignore read error
      }
    }
  }

  if (candidates.length === 0) return text;

  // Двухуровневая фильтрация источников (JS + Микро-LLM)
  const selected = await filterCandidatesAsync(app, modelConfig, text, candidates);

  const appendBlocks = selected.map(
    c => `\n\n--- [Справочный материал из [[${c.name}]]: ${c.file.name}] ---\n${c.content}\n---`
  );

  return text + appendBlocks.join('');
}

/**
 * 获取节点的文本内容（支持 async 读取 Canvas 中的 file 类型节点及 [[Вики-ссылки]]）
 */
export async function getNodeTextAsync(
  app: App | undefined,
  node: CanvasRuntimeNode,
  modelConfig?: ModelConfig,
): Promise<string> {
  let baseText = '';
  const data = node.getData?.() as Record<string, any> | undefined;

  // 1. 如果是 file 类型节点（Obsidian Canvas 原生 file 节点）
  if (data?.type === 'file' || (node as any).file) {
    const filePath = data?.file || (node as any).file?.path || (node as any).filePath;
    if (filePath && app) {
      const abstractFile = app.vault.getAbstractFileByPath(filePath);
      if (abstractFile instanceof TFile) {
        try {
          const fileContent = await app.vault.read(abstractFile);
          baseText = `--- [Содержимое файла заметки: ${abstractFile.name}] ---\n${fileContent}\n---`;
        } catch {
          baseText = `[Файл: ${filePath}]`;
        }
      }
    }
  }

  if (!baseText) {
    if (typeof node.text === 'string') baseText = node.text;
    else baseText = data?.text ?? '';
  }

  // 2. 如果有 app，解析 [[Вики-ссылки]]
  if (baseText && app) {
    baseText = await resolveWikiLinksInText(app, baseText, modelConfig);
  }

  return baseText;
}

/**
 * 获取节点的文本内容（同步版本）
 */
export function getNodeText(node: CanvasRuntimeNode): string {
  if (typeof node.text === 'string') return node.text;
  
  // 通过 getData 获取
  const data = node.getData?.();
  return data?.text ?? '';
}

// ============================================================
// 角色元数据读写
// ============================================================

/**
 * 从节点读取对话角色
 *
 * 优先从 canvas 数据层读取（可靠持久化），
 * fallback 到节点 getData（运行时可能未同步）
 */
export function getNodeRole(node: CanvasRuntimeNode): 'user' | 'assistant' | 'branch-point' | null {
  try {
    // 方式1：从 canvas 数据层读取（最可靠）
    const canvas = node.canvas;
    if (canvas) {
      const canvasData = canvas.getData();
      const nodeData = (canvasData.nodes as ChatNodeData[]).find(n => n.id === node.id);
      if (nodeData && nodeData.chatRole) {
        return nodeData.chatRole;
      }
    }
    // 方式2：从节点 getData 读取
    const data = node.getData() as Partial<ChatNodeData>;
    return data?.chatRole ?? null;
  } catch {
    return null;
  }
}

/**
 * P2 #14: 获取节点创建时间戳
 * fallback: null（旧节点可能没有）
 */
export function getNodeCreatedAt(node: CanvasRuntimeNode): number | null {
  try {
    const canvas = node.canvas;
    if (canvas) {
      const canvasData = canvas.getData();
      const nodeData = (canvasData.nodes as ChatNodeData[]).find(n => n.id === node.id);
      if (nodeData?.createdAt) return nodeData.createdAt;
    }
    const data = node.getData() as Partial<ChatNodeData>;
    return data?.createdAt ?? null;
  } catch {
    return null;
  }
}

/**
 * 在节点上写入对话角色元数据
 *
 * 同时写入 canvas 数据层（持久化）和节点运行时
 * P2 #14: 同时写入 createdAt 时间戳
 */
export function setNodeRole(node: CanvasRuntimeNode, role: 'user' | 'assistant' | 'branch-point'): void {
  setNodeMetadata(node, { chatRole: role, createdAt: Date.now() });
}

/**
 * P1 #6: 设置节点颜色（角色视觉区分）
 */
export function setNodeColor(node: CanvasRuntimeNode, color: string): void {
  setNodeMetadata(node, { color });
}

/**
 * P1 #8/#10: 批量写入节点元数据
 *
 * 同时写入 canvas 数据层（持久化）和节点运行时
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
    // 同时写入节点运行时
    const data = node.getData();
    node.setData({ ...data, ...metadata });
  } catch {
    // 忽略
  }
}

// ============================================================
// 直系祖先链遍历
// ============================================================

/**
 * 从指定节点向上遍历所有可达祖先（多父 DAG 感知），返回节点 ID 列表（从根到当前）
 *
 * P2 #13 修复：原版只走单条父链，多入边节点丢失上下文。
 * 现在用 DFS 收集所有可达祖先，再按 y 坐标排序（对话从上到下）。
 *
 * 防御：
 * - 环检测（visited 集合）
 * - 深度限制（maxDepth）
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

    // 遍历所有入边的父节点（多父感知）
    const data = canvas.getData();
    for (const edge of data.edges) {
      if (edge.toNode === nodeId) {
        collect(edge.fromNode);
      }
    }
  };

  collect(startNodeId);

  // 按 y 坐标排序（从上到下 = 时间顺序）
  collected.sort((a, b) => a.y - b.y);

  return collected.map(c => c.id);
}

// ============================================================
// 上下文构建
// ============================================================

/**
 * 从祖先链构建对话消息列表
 *
 * 角色推断优先级：
 * 1. 节点元数据 chatRole（准确，创建时写入）
 * 2. 奇偶交替 fallback（兼容无元数据的老节点）
 *
 * P2 #15: 分级压缩
 * - user 节点：永远发全文
 * - assistant 节点：最近 N 个发全文，更远截取前 M 字
 * - N 和 M 由设置控制
 */
export async function buildContextFromChainAsync(
  app: App | undefined,
  canvas: CanvasRuntimeView,
  chainNodeIds: string[],
  recentFullCount: number = 3,
  truncateChars: number = 500,
  modelConfig?: ModelConfig,
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];
  let assistantSeen = 0;

  // 1. Извлекаем главный текст вопроса пользователя (последнее текстовое сообщение)
  let queryText = '';
  for (let i = chainNodeIds.length - 1; i >= 0; i--) {
    const node = findNodeById(canvas, chainNodeIds[i]);
    if (!node) continue;
    const role = getNodeRole(node);
    if (role === 'user' || !role) {
      queryText = getNodeText(node).trim();
      if (queryText) break;
    }
  }

  // 2. Собираем все кандидаты заметок/конспектов/файлов из цепочки
  const knowledgeCandidates: { id: string; name: string; content: string }[] = [];
  for (const id of chainNodeIds) {
    const node = findNodeById(canvas, id);
    if (!node) continue;
    const data = node.getData?.() as Record<string, any> | undefined;
    const isDigest = data?.isDigest || (node as any).isDigest;
    const isFile = data?.type === 'file' || (node as any).file;
    if (isDigest || isFile) {
      const nodeText = await getNodeTextAsync(app, node, modelConfig);
      const name = isFile ? (data?.file || (node as any).file?.path || 'Файл') : (nodeText.substring(0, 40));
      knowledgeCandidates.push({ id: node.id, name, content: nodeText });
    }
  }

  // 3. Двухуровневая фильтрация (JS + Микро-LLM)
  let excludedNodeIds = new Set<string>();
  if (knowledgeCandidates.length > 1 && queryText) {
    const selected = await filterCandidatesAsync(app, modelConfig, queryText, knowledgeCandidates);
    const selectedIds = new Set(selected.map(s => s.id));
    excludedNodeIds = new Set(knowledgeCandidates.filter(k => !selectedIds.has(k.id)).map(k => k.id));
  }

  // 4. Сборка итоговых сообщений без отфильтрованных нерелевантных узлов
  for (let i = chainNodeIds.length - 1; i >= 0; i--) {
    const nodeId = chainNodeIds[i];
    if (excludedNodeIds.has(nodeId)) continue; // Отсекаем нерелевантную справку!

    const node = findNodeById(canvas, nodeId);
    if (!node) continue;

    let text = (await getNodeTextAsync(app, node, modelConfig)).trim();
    if (!text) continue;
    if (text === 'Loading...' || text === t('common.thinking')) continue;

    let metaRole = getNodeRole(node);
    if (!metaRole) {
      metaRole = 'user';
      setNodeRole(node, 'user');
    }
    if (metaRole !== 'user' && metaRole !== 'assistant') {
      continue;
    }

    let cleanText = text;
    if (metaRole === 'assistant') {
      cleanText = cleanText.replace(/^>\s*[^\n]*\**[^\n]*\*\*\s*\n\n/, '').trim();
      assistantSeen++;
      if (assistantSeen > recentFullCount && cleanText.length > truncateChars) {
        cleanText = cleanText.substring(0, truncateChars) + t('export.truncated');
      }
    }

    messages.push({ role: metaRole, content: cleanText });
  }

  messages.reverse();
  return messages;
}

export function buildContextFromChain(
  canvas: CanvasRuntimeView,
  chainNodeIds: string[],
  recentFullCount: number = 3,
  truncateChars: number = 500,
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  // 从尾部（最近）往前数 assistant 节点
  let assistantSeen = 0;

  for (let i = chainNodeIds.length - 1; i >= 0; i--) {
    const node = findNodeById(canvas, chainNodeIds[i]);
    if (!node) continue;

    const text = getNodeText(node).trim();
    if (!text) continue;
    if (text === 'Loading...' || text === t('common.thinking')) continue;

    // 从元数据读取角色（若未标记但节点有文本，默认为 'user' 以兼容 Obsidian 手动创建的 Canvas 节点）
    let metaRole = getNodeRole(node);
    if (!metaRole) {
      metaRole = 'user';
      setNodeRole(node, 'user');
    }
    if (metaRole !== 'user' && metaRole !== 'assistant') {
      // 未标记角色的节点跳过
      continue;
    }

    // 清理 assistant 节点中可能存在的模型标注前缀
    let cleanText = text;
    if (metaRole === 'assistant') {
      cleanText = cleanText.replace(/^>\s*[^\n]*\**[^\n]*\*\*\s*\n\n/, '').trim();
      assistantSeen++;
      // P2 #15: 超过最近 N 个的 assistant 节点截取前 M 字
      if (assistantSeen > recentFullCount && cleanText.length > truncateChars) {
        cleanText = cleanText.substring(0, truncateChars) + t('export.truncated');
      }
    }

    messages.push({ role: metaRole, content: cleanText });
  }

  // messages 是倒序的，反转为正序（从根到当前）
  messages.reverse();

  return messages;
}

export async function buildBranchContextAsync(
  app: App | undefined,
  canvas: CanvasRuntimeView,
  sourceNodeId: string,
  branchDirection: string,
  systemPrompt?: string,
  recentFullCount?: number,
  truncateChars?: number,
  modelConfig?: ModelConfig,
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];

  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  const chain = getAncestorChain(canvas, sourceNodeId);
  const historyMessages = await buildContextFromChainAsync(app, canvas, chain, recentFullCount, truncateChars, modelConfig);
  messages.push(...historyMessages);

  if (branchDirection) {
    let resolvedDirection = branchDirection;
    if (app) {
      resolvedDirection = await resolveWikiLinksInText(app, branchDirection, modelConfig);
    }
    messages.push({
      role: 'user',
      content: resolvedDirection,
    });
  }

  return messages;
}

/**
 * 构建带分支方向的完整上下文
 *
 * @param canvas Canvas 视图
 * @param sourceNodeId 分叉源节点 ID
 * @param branchDirection 分支方向标注
 * @param systemPrompt 系统提示词（来自设置）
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

  // 1. 系统提示
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  // 2. 祖先链对话历史（P2 #15: 分级压缩）
  const chain = getAncestorChain(canvas, sourceNodeId);
  const historyMessages = buildContextFromChain(canvas, chain, recentFullCount, truncateChars);
  messages.push(...historyMessages);

  // 3. 分支方向作为最后的 user 消息（而不是 system）
  //    这样 AI 明确知道这是用户的新提问，不会被忽略
  if (branchDirection) {
    messages.push({
      role: 'user',
      content: branchDirection,
    });
  }

  return messages;
}

// ============================================================
// 多节点合并上下文构建
// ============================================================

/** 查找节点入边的标签（分支方向标注） */
export function findEdgeLabel(
  canvas: CanvasRuntimeView,
  toNodeId: string,
): string | null {
  const data = canvas.getData();
  for (const edge of data.edges) {
    if (edge.toNode === toNodeId && edge.label) {
      return edge.label;
    }
  }
  return null;
}

/**
 * 构建合并上下文：收集多个节点内容 + 用户提示
 *
 * 每个节点作为独立分支呈现，附带入边标签（如果有）
 */
export function buildMergeContext(
  canvas: CanvasRuntimeView,
  sourceNodeIds: string[],
  userPrompt: string,
  systemPrompt?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  // 收集所有节点内容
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
