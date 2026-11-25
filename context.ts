/**
 * context.ts — Обход дерева диалогов + построение контекста
 *
 * Основные возможности:
 * 1. Восхождение по цепочке прямых предков (от текущего узла по ребрам к родительским)
 * 2. Сбор диалогового содержимого цепочки предков, построение массива сообщений в хронологическом порядке
 *
 * Стратегия MVP: только прямой предок, без обработки пересечений между ветками.
 */

import { App, TFile, Notice } from 'obsidian';
import { CanvasRuntimeNode, CanvasRuntimeView, ChatMessage, CanvasData, ChatNodeData, ModelConfig } from './types';
import type { CanvasTextData } from 'obsidian/canvas';
import { createProvider } from './providers';
import { estimateTokens, truncateText } from './utils';
import { t } from './locale';

// ============================================================
// Поиск рёбер Canvas
// ============================================================

/**
 * Находит ID родительского узла для данного узла в Canvas.
 *
 * Алгоритм выбора родительского узла при наличии нескольких входящих рёбер:
 * 1. Сначала ищется родитель с правильной ролью (user ← assistant, assistant ← user)
 *    — это обеспечивает корректную последовательность диалога.
 * 2. Если подходящего родителя по роли не найдено, возвращается первый из всех родителей.
 */
export function findParentNodeId(
  canvas: CanvasRuntimeView,
  nodeId: string
): string | null {
  const data: CanvasData = canvas.getData();

  // Собираем все входящие рёбра (fromNode)
  const parentIds: string[] = [];
  for (const edge of data.edges) {
    if (edge.toNode === nodeId) {
      parentIds.push(edge.fromNode);
    }
  }

  if (parentIds.length === 0) return null;
  if (parentIds.length === 1) return parentIds[0];

  // Много входящих рёбер: приоритет у родителя с правильной чередованной ролью
  const childRole = getNodeRole(findNodeById(canvas, nodeId)!);
  for (const pid of parentIds) {
    const parentNode = findNodeById(canvas, pid);
    if (!parentNode) continue;
    const parentRole = getNodeRole(parentNode);
    // родитель user должен быть assistant, родитель assistant должен быть user
    if (childRole === 'user' && parentRole === 'assistant') return pid;
    if (childRole === 'assistant' && parentRole === 'user') return pid;
  }

  // Fallback: первый входящий ребро
  return parentIds[0];
}

/**
 * Находит все прямые дочерние узлы для данного узла в Canvas.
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
/**
 * Поиск узлов и чтение текста/Markdown/WikiLink
 */
// ============================================================

/**
 * Поиск узла в Canvas по ID (объект времени выполнения).
 *
 * Obsidian Canvas хранит узлы во внутреннем словаре, но публичный API не предоставляет getById.
 * Мы используем свойство nodes для доступа к нему.
 */
export function findNodeById(
  canvas: CanvasRuntimeView,
  nodeId: string
): CanvasRuntimeNode | null {
  // Obsidian Canvas хранит узлы во внутреннем словаре (Map или объект)
  const internalCanvas = canvas as unknown as {
    nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
    _nodes?: Map<string, CanvasRuntimeNode> | Record<string, CanvasRuntimeNode>;
  };
  
  // Попробуем несколько вариантов внутренних имён свойств
  const nodesMap = internalCanvas.nodes ?? internalCanvas._nodes;
  if (!nodesMap) return null;

  // Map или объект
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
      // Fallback на случай ошибки сети или модели
    }
  }

  return allowEmpty ? [] : candidates;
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

// Получает текстовое содержимое узла (поддерживает асинхронное чтение узлов типа 'file' в Canvas и [[Вики-ссылки]])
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

// Получает текстовое содержимое узла (синхронная версия)
export function getNodeText(node: CanvasRuntimeNode): string {
  if (typeof node.text === 'string') return node.text;
  
  // 通过 getData 获取
  const data = node.getData?.();
  return data?.text ?? '';
}

// ============================================================
// Чтение и запись метаданных роли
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

// ============================================================
// Токенный бюджет: разбиение на блоки и укладка контекста
// ============================================================

interface MarkdownBlock {
  text: string;
  isTable: boolean;
  rows: number;
}

/**
 * Разбивает markdown на атомарные блоки: абзацы, таблицы, code fences.
 * Таблица (последовательность строк, начинающихся с |) — один блок,
 * чтобы при сжатии не разорвать её посередине.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split('\n');
  const blocks: MarkdownBlock[] = [];
  let current: string[] = [];
  let currentIsTable = false;
  let inCode = false;

  const flush = () => {
    if (current.length === 0) return;
    blocks.push({
      text: current.join('\n'),
      isTable: currentIsTable,
      rows: currentIsTable ? current.length : 0,
    });
    current = [];
    currentIsTable = false;
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        current.push(line);
        flush();
        inCode = false;
      } else {
        flush();
        current.push(line);
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      current.push(line);
      continue;
    }
    const isTableLine = line.trim().startsWith('|');
    if (isTableLine !== currentIsTable) flush();
    if (!line.trim() && !isTableLine) {
      flush();
      continue;
    }
    currentIsTable = isTableLine;
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * Сжимает текст до бюджета токенов по целым блокам.
 * Таблица либо входит целиком, либо заменяется плейсхолдером с числом строк —
 * половина таблицы для выводов по данным хуже, чем явная пометка об её отсутствии.
 */
export function shrinkTextToBudget(text: string, budgetTokens: number): string {
  if (estimateTokens(text) <= budgetTokens) return text;
  const blocks = splitMarkdownBlocks(text);
  const kept: string[] = [];
  let used = 0;

  for (const block of blocks) {
    const blockTokens = estimateTokens(block.text);
    if (used + blockTokens <= budgetTokens) {
      kept.push(block.text);
      used += blockTokens;
      continue;
    }
    if (block.isTable) {
      const placeholder = `[${t('context.tableDropped', { n: block.rows })}]`;
      const placeholderTokens = estimateTokens(placeholder);
      if (used + placeholderTokens <= budgetTokens) {
        kept.push(placeholder);
        used += placeholderTokens;
      }
      continue;
    }
    break;
  }

  if (kept.length === 0) return t('export.truncated').trim();
  return kept.join('\n\n') + t('export.truncated');
}

/** Доля ключевых слов запроса, встречающихся в тексте узла (0..1) */
function relevanceScore(queryKeywords: Set<string>, text: string): number {
  if (queryKeywords.size === 0) return 1;
  const nodeKeywords = extractKeywords(text.substring(0, 1500));
  let match = 0;
  for (const word of queryKeywords) {
    if (nodeKeywords.has(word)) match++;
  }
  return match / queryKeywords.size;
}

/** Узел цепочки с метаданными для семантического отбора и укладки в бюджет */
interface ChainEntry {
  nodeId: string;
  role: 'user' | 'assistant';
  text: string;
  summary: string;
  score: number;
  protected: boolean;
  tokens: number;
}

// ============================================================
// Быстрое чтение (серая зона фильтра и переполнение бюджета)
// ============================================================

/** Только успешные экстракты; '' означает осмысленный ответ «ничего релевантного». */
const EXTRACT_CACHE_LIMIT = 50;
const extractCache = new Map<string, string>();

/** Полный сброс кэша экстрактов (используется автотестами). */
export function clearExtractCache(): void {
  extractCache.clear();
}

/** Потолки источника и экстракта для одиночного и пакетного микро-чтения */
const EXTRACT_SOURCE_CAP = 8000;
const EXTRACT_BATCH_SOURCE_CAP = 2000;
const EXTRACT_RESULT_CAP = 1200;

function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const extractCacheKey = (entry: ChainEntry, queryText: string, modelConfig: ModelConfig) =>
  JSON.stringify([
    entry.nodeId,
    queryText,
    entry.text.length,
    hashText(entry.text),
    modelConfig.baseUrl || 'http://127.0.0.1:1234',
    modelConfig.model || '',
  ]);

function readExtractCache(key: string): string | undefined {
  const cached = extractCache.get(key);
  if (cached !== undefined) {
    extractCache.delete(key);
    extractCache.set(key, cached);
  }
  return cached;
}

function writeExtractCache(key: string, value: string): void {
  extractCache.delete(key);
  extractCache.set(key, value);
  while (extractCache.size > EXTRACT_CACHE_LIMIT) {
    const oldest = extractCache.keys().next().value;
    if (oldest === undefined) break;
    extractCache.delete(oldest);
  }
}

type ParsedExtract =
  | { kind: 'data'; text: string }
  | { kind: 'none' }
  | { kind: 'invalid' };

const capExtract = (text: string): string =>
  text.length > EXTRACT_RESULT_CAP ? text.substring(0, EXTRACT_RESULT_CAP) + '…' : text;

const normalizeVerbatim = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Оставляет только строки ответа, которые дословно существуют в источнике. */
function parseVerbatimExtract(responseText: string, sourceText: string): ParsedExtract {
  const cleaned = responseText.trim();
  if (cleaned === '-') return { kind: 'none' };
  if (!cleaned) return { kind: 'invalid' };

  const normalizedSource = normalizeVerbatim(sourceText);
  const candidates = cleaned
    .split(/\r?\n/)
    .map(line => line
      .replace(/^[-*•]\s+/, '')
      .replace(/^\d+[:.]\s+/, '')
      .replace(/^["'«»“”]+|["'«»“”]+$/g, '')
      .trim())
    .filter(line => line.length > 2);
  const verbatimLines = candidates.filter(line =>
    normalizedSource.includes(normalizeVerbatim(line)));

  if (verbatimLines.length === 0) return { kind: 'invalid' };
  return { kind: 'data', text: capExtract(verbatimLines.join('\n')) };
}

/** Выбирает фрагменты всего источника, а не только его начало. */
function excerptForExtraction(text: string, queryText: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const separator = '\n[...]\n';
  const chunkSize = Math.max(200, Math.floor(
    (maxChars >= 6000 ? maxChars / 4 : maxChars / 2) - separator.length,
  ));
  const chunks: { start: number; text: string }[] = [];
  for (let start = 0; start < text.length; start += chunkSize) {
    chunks.push({ start, text: text.substring(start, start + chunkSize) });
  }

  const selected = new Set<number>([0, chunks.length - 1]);
  const queryKeywords = extractKeywords(queryText);
  const candidates = chunks.slice(1, -1)
    .map((chunk, idx) => ({
      idx: idx + 1,
      score: relevanceScore(queryKeywords, chunk.text),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  for (const candidate of candidates) {
    const used = Array.from(selected).reduce((sum, idx) => sum + chunks[idx].text.length, 0)
      + separator.length * Math.max(0, selected.size - 1);
    if (used + separator.length + chunks[candidate.idx].text.length <= maxChars) {
      selected.add(candidate.idx);
    }
  }

  return chunks
    .filter((_, idx) => selected.has(idx))
    .map(chunk => chunk.text)
    .join(separator);
}

/**
 * Быстрое чтение плашки моделью: дословно извлекает данные, релевантные запросу.
 * Возвращает проверенный экстракт или null (ничего релевантного / ошибка).
 * Недословный ответ модели заменяется фрагментами самого источника.
 */
async function extractRelevantData(
  modelConfig: ModelConfig | undefined,
  queryText: string,
  entry: ChainEntry,
): Promise<string | null> {
  if (!modelConfig || !queryText.trim()) return null;

  const cacheKey = extractCacheKey(entry, queryText, modelConfig);
  const cached = readExtractCache(cacheKey);
  if (cached !== undefined) return cached || null;

  let result = '';
  try {
    const provider = createProvider(modelConfig, modelConfig.apiKey || '', modelConfig.baseUrl || 'http://127.0.0.1:1234');
    const microPrompt: ChatMessage[] = [
      {
        role: 'system',
        content: 'You are a precise data extractor. Given a user query and a source text, copy VERBATIM only the rows, figures and facts relevant to the query (table rows and numbers especially). Do not invent or paraphrase data. If nothing is relevant, output exactly "-". Output only the extracted data, no reasoning, max 150 words.',
      },
      {
        role: 'user',
        content: `Query: "${queryText}"\n\nSource:\n${excerptForExtraction(entry.text, queryText, EXTRACT_SOURCE_CAP)}`,
      },
    ];

    let responseText = '';
    await provider.streamChat(microPrompt, (token: string) => {
      responseText += token;
    }, undefined, { disableThinking: true, maxTokens: 1024 });

    const parsed = parseVerbatimExtract(responseText, entry.text);
    if (parsed.kind === 'none') {
      writeExtractCache(cacheKey, '');
      return null;
    }
    result = parsed.kind === 'data'
      ? parsed.text
      : excerptForExtraction(entry.text, queryText, EXTRACT_RESULT_CAP);
  } catch {
    return null;
  }

  writeExtractCache(cacheKey, result);
  return result || null;
}

/**
 * Одним запросом читает серую зону: фильтр отбросил плашки, но совпадение
 * ключевых слов говорит, что там могут быть нужные данные. Ответы попадают
 * в общий кэш только проверенные дословные данные. Недословный ответ
 * заменяется фрагментами источника, а сетевой сбой — обычной заглушкой.
 */
async function extractRelevantDataBatch(
  modelConfig: ModelConfig | undefined,
  queryText: string,
  entries: ChainEntry[],
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  if (!modelConfig || !queryText.trim() || entries.length === 0) return results;

  const pending: ChainEntry[] = [];
  for (const entry of entries) {
    const cached = readExtractCache(extractCacheKey(entry, queryText, modelConfig));
    if (cached !== undefined) {
      if (cached) results.set(entry.nodeId, cached);
    } else {
      pending.push(entry);
    }
  }
  if (pending.length === 0) return results;

  try {
    const provider = createProvider(modelConfig, modelConfig.apiKey || '', modelConfig.baseUrl || 'http://127.0.0.1:1234');
    const sources = pending
      .map((entry, idx) => `Source ${idx + 1}:\n${excerptForExtraction(entry.text, queryText, EXTRACT_BATCH_SOURCE_CAP)}`)
      .join('\n\n');
    const microPrompt: ChatMessage[] = [
      {
        role: 'system',
        content: 'You are a precise data extractor. Given a user query and numbered source texts, copy VERBATIM only the rows, figures and facts relevant to the query from each source (table rows and numbers especially). Do not invent or paraphrase data. For every source output "N: data" or "N: -". Continue multi-line data until the next numbered source. Output nothing else, no reasoning, max 400 words.',
      },
      {
        role: 'user',
        content: `Query: "${queryText}"\n\n${sources}`,
      },
    ];

    let responseText = '';
    await provider.streamChat(microPrompt, (token: string) => {
      responseText += token;
    }, undefined, { disableThinking: true, maxTokens: 1024 });

    const markers = Array.from(responseText.matchAll(/^\s*(\d+)[:.]\s*/gm));
    for (let i = 0; i < markers.length; i++) {
      const marker = markers[i];
      const sourceIndex = Number(marker[1]) - 1;
      const entry = pending[sourceIndex];
      if (!entry || marker.index === undefined) continue;
      const start = marker.index + marker[0].length;
      const end = markers[i + 1]?.index ?? responseText.length;
      const parsed = parseVerbatimExtract(responseText.substring(start, end), entry.text);
      const result = parsed.kind === 'data'
        ? parsed.text
        : parsed.kind === 'invalid'
          ? excerptForExtraction(entry.text, queryText, EXTRACT_RESULT_CAP)
          : '';
      writeExtractCache(extractCacheKey(entry, queryText, modelConfig), result);
      if (result) results.set(entry.nodeId, result);
    }
  } catch {
    // Сбои не кэшируются: следующий запрос сможет повторить чтение.
  }

  return results;
}

/** Дополнительные параметры бюджета: что уже занято системным промптом и текущим запросом */
export interface ContextOverhead {
  systemPrompt?: string;
  tailQuery?: string;
  relevanceQuery?: string;
  filterMode?: 'always' | 'budget' | 'off';
}

/**
 * 从祖先链构建对话消息列表
 *
 * 角色推断优先级：
 * 1. 节点元数据 chatRole（准确，创建时写入）
 * 2. 奇偶交替 fallback（兼容无元数据的老节点）
 *
 * Слои сжатия (по нарастанию):
 * 1. Символьная обрезка старых assistant-узлов (P2 #15, recentFullCount/truncateChars)
 * 2. Семантический отбор: нерелевантные запросу узлы диалога заменяются
 *    нейтральным плейсхолдером (filterMode: always / budget / off).
 *    Отброшенные узлы с ненулевым скором (серая зона) читаются одним батчем:
 *    вместо заглушки подставляется дословный экстракт, суммарно до 30% бюджета.
 *    Текущий вопрос и узел-источник, от которого он создан, обязательны;
 *    если родитель — старый короткий вопрос, источником становится наиболее
 *    релевантный содержательный предок. Остальные узлы могут быть удалены.
 * 3. Токенный бюджет (modelConfig.contextWindow): бюджет истории =
 *    окно − maxTokens(ответ) − 10% маржа − системный промпт − текущий запрос.
 *    Жертвуем сначала наименее релевантным, таблицы атомарны.
 *    Сходимость гарантирована: каждая итерация строго уменьшает размер.
 * 4. Быстрое чтение: релевантная плашка, которая не влезает в бюджет,
 *    перед выбрасыванием читается моделью — в контекст идёт дословный
 *    экстракт нужных строк/цифр вместо заглушки. Длинные источники передаются
 *    фрагментами из начала, конца и релевантных мест. Экстракты кэшируются.
 */
export async function buildContextFromChainAsync(
  app: App | undefined,
  canvas: CanvasRuntimeView,
  chainNodeIds: string[],
  recentFullCount: number = 3,
  truncateChars: number = 500,
  modelConfig?: ModelConfig,
  overhead: ContextOverhead = {},
): Promise<ChatMessage[]> {
  const filterMode = overhead.filterMode ?? 'always';

  // 1. Текущий вопрос и обязательный источник, от которого он создан
  let queryText = overhead.relevanceQuery?.trim() ?? '';
  let queryNodeId = '';
  let queryNodeIndex = -1;
  if (!queryText) {
    for (let i = chainNodeIds.length - 1; i >= 0; i--) {
      const node = findNodeById(canvas, chainNodeIds[i]);
      if (!node) continue;
      const role = getNodeRole(node);
      if (role === 'user' || !role) {
        queryText = getNodeText(node).trim();
        if (queryText) {
          queryNodeId = chainNodeIds[i];
          queryNodeIndex = i;
          break;
        }
      }
    }
  }
  let anchorNodeId = queryText && !queryNodeId
    ? chainNodeIds[chainNodeIds.length - 1] ?? ''
    : queryNodeIndex > 0
      ? chainNodeIds[queryNodeIndex - 1]
      : queryNodeId;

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

  // 3. Двухуровневая фильтрация источников (JS + Микро-LLM)
  let excludedNodeIds = new Set<string>();
  if (knowledgeCandidates.length > 1 && queryText) {
    const selected = await filterCandidatesAsync(app, modelConfig, queryText, knowledgeCandidates);
    const selectedIds = new Set(selected.map(s => s.id));
    excludedNodeIds = new Set(knowledgeCandidates.filter(k => !selectedIds.has(k.id)).map(k => k.id));
  }
  excludedNodeIds.delete(anchorNodeId);
  excludedNodeIds.delete(queryNodeId);

  // 4. Сборка записей цепочки (от новых к старым)
  const queryKeywords = extractKeywords(queryText);
  const entries: ChainEntry[] = [];
  let assistantSeen = 0;

  for (let i = chainNodeIds.length - 1; i >= 0; i--) {
    const nodeId = chainNodeIds[i];
    if (excludedNodeIds.has(nodeId)) continue;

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
    if (metaRole !== 'user' && metaRole !== 'assistant') continue;

    let cleanText = text;
    if (metaRole === 'assistant') {
      cleanText = cleanText.replace(/^>\s*[^\n]*\**[^\n]*\*\*\s*\n\n/, '').trim();
      assistantSeen++;
      if (assistantSeen > recentFullCount && cleanText.length > truncateChars) {
        cleanText = cleanText.substring(0, truncateChars) + t('export.truncated');
      }
    }

    const summary = (node.getData?.() as ChatNodeData | undefined)?.chatSummary
      || truncateText(cleanText.replace(/\s+/g, ' '), 80);

    entries.push({
      nodeId,
      role: metaRole,
      text: cleanText,
      summary,
      score: relevanceScore(queryKeywords, cleanText),
      protected: nodeId === anchorNodeId || nodeId === queryNodeId,
      tokens: estimateTokens(cleanText),
    });
  }

  // Старый короткий вопрос перед текущим — не источник: выбираем подходящий материал выше.
  const isShortQuestion = (entry: ChainEntry) => entry.role === 'user'
    && entry.text.length <= 500
    && !entry.text.includes('\n')
    && /[?？]|^(?:как|когда|где|почему|зачем|что|кто|сколько|расскажи|объясни|ответь|напиши|сделай|проанализируй|сравни|перечисли|посчитай|вычисли|what|when|where|why|how|explain|write|analyze)\b/i.test(entry.text.trim());
  const currentAnchor = entries.find(entry => entry.nodeId === anchorNodeId);
  if (currentAnchor && currentAnchor.nodeId !== queryNodeId && isShortQuestion(currentAnchor)) {
    const bestSource = entries
      .filter(entry => entry.nodeId !== queryNodeId && entry.nodeId !== anchorNodeId && !isShortQuestion(entry))
      .reduce<ChainEntry | null>((best, entry) => !best || entry.score > best.score ? entry : best, null);
    if (bestSource && bestSource.score > 0) anchorNodeId = bestSource.nodeId;
  }
  for (const entry of entries) {
    entry.protected = entry.nodeId === anchorNodeId || entry.nodeId === queryNodeId;
  }

  // 5. Семантический отбор узлов диалога: нерелевантные → нейтральный плейсхолдер
  const contextWindow = modelConfig?.contextWindow ?? 0;
  const reserveTokens = (modelConfig?.maxTokens ?? 4096) + Math.ceil(contextWindow * 0.1);
  const overheadTokens = estimateTokens(overhead.systemPrompt ?? '') + estimateTokens(overhead.tailQuery ?? '');
  const historyBudget = contextWindow > 0 ? contextWindow - reserveTokens - overheadTokens : 0;

  const totalTokens = () => entries.reduce((sum, e) => sum + e.tokens, 0);
  const setEntryText = (entry: ChainEntry, text: string) => {
    entry.text = text;
    entry.tokens = estimateTokens(text);
  };
  const placeholderFor = () => `[${t('context.droppedTurn')}]`;
  const extractTextFor = (entry: ChainEntry, extract: string) =>
    `[${t('context.extractedFrom', { summary: entry.summary })}]\n${extract}`;

  if (filterMode !== 'off' && queryText) {
    const candidates = entries.filter(e => !e.protected);
    const overBudget = historyBudget > 0 && totalTokens() > historyBudget;
    const shouldFilter = filterMode === 'always' || (filterMode === 'budget' && overBudget);

    if (shouldFilter && candidates.length > 0) {
      const selected = await filterCandidatesAsync(
        app,
        modelConfig,
        queryText,
        candidates.map((e, idx) => ({ id: idx, name: e.summary, content: e.text })),
        true,
      );
      const selectedIds = new Set(selected.map(s => s.id));
      const excluded = candidates.filter((_, idx) => !selectedIds.has(idx));
      const grayZone = excluded.filter(entry => entry.score > 0);
      const extracts = await extractRelevantDataBatch(modelConfig, queryText, grayZone);

      let extractedCount = 0;
      let grayZoneTokens = 0;
      const grayZoneBudget = historyBudget > 0 ? Math.floor(historyBudget * 0.3) : Number.POSITIVE_INFINITY;
      for (const entry of excluded) {
        const extract = extracts.get(entry.nodeId);
        if (extract) {
          const newText = extractTextFor(entry, extract);
          const newTokens = estimateTokens(newText);
          if (grayZoneTokens + newTokens <= grayZoneBudget) {
            setEntryText(entry, newText);
            grayZoneTokens += newTokens;
            extractedCount++;
            continue;
          }
        }
        setEntryText(entry, placeholderFor());
      }
      if (extractedCount > 0) {
        new Notice(t('context.extractedNotice', { n: extractedCount }));
      }
    }
  }

  // 6. Укладка в токенный бюджет (только если задан contextWindow)
  if (contextWindow > 0) {
    if (historyBudget <= 0) {
      new Notice(t('context.budgetImpossible'));
      // Запрос без user-сообщения недопустим: шаблоны моделей падают
      // ("No user query found in messages"). Даже при невозможном бюджете
      // отправляем текущий вопрос — последний user-узел цепочки.
      const lastUser = entries.find(e => e.role === 'user');
      return lastUser ? [{ role: 'user', content: lastUser.text }] : [];
    }

    if (totalTokens() > historyBudget) {
      // 6a. Жертвуем сначала наименее релевантными незащищёнными узлами
      const droppable = entries
        .map((entry, idx) => ({ entry, idx }))
        .filter(x => !x.entry.protected)
        .sort((a, b) => a.entry.score - b.entry.score || b.idx - a.idx);

      let droppedCount = 0;
      let extractedCount = 0;

      for (const { entry } of droppable) {
        if (totalTokens() <= historyBudget) break;
        if (entry.text === placeholderFor()) continue;

        // Спасение данных: релевантную плашку перед выбрасыванием
        // быстро читает модель и забирает дословный экстракт
        if (entry.score > 0) {
          const extract = await extractRelevantData(modelConfig, queryText, entry);
          if (extract) {
            const newText = extractTextFor(entry, extract);
            if (estimateTokens(newText) < entry.tokens) {
              setEntryText(entry, newText);
              extractedCount++;
              continue;
            }
          }
        }

        setEntryText(entry, placeholderFor());
        droppedCount++;
      }

      // 6b0. Главный источник нельзя потерять: если он сам больше бюджета,
      // читаем его и забираем дословные фрагменты для текущего вопроса.
      const anchorEntry = entries.find(entry => entry.nodeId === anchorNodeId);
      if (totalTokens() > historyBudget && anchorEntry && anchorEntry.tokens > historyBudget) {
        const extract = await extractRelevantData(modelConfig, queryText, anchorEntry);
        if (extract) {
          const newText = extractTextFor(anchorEntry, extract);
          if (estimateTokens(newText) < anchorEntry.tokens) {
            setEntryText(anchorEntry, newText);
            extractedCount++;
          }
        }
      }

      // 6b. Если всё ещё не влезает — блочное сжатие от старых к новым
      for (let i = entries.length - 1; i >= 0 && totalTokens() > historyBudget; i--) {
        const entry = entries[i];
        const excess = totalTokens() - historyBudget;
        const target = Math.max(64, entry.tokens - excess);
        setEntryText(entry, shrinkTextToBudget(entry.text, target));
      }

      if (extractedCount > 0) {
        new Notice(t('context.extractedNotice', { n: extractedCount }));
      }
      new Notice(t('context.budgetApplied', { used: totalTokens(), budget: historyBudget, dropped: droppedCount }));
    }
  }

  // entries 是倒序的，反转为正序（从根到当前）
  entries.reverse();
  const result = entries.map(e => ({ role: e.role, content: e.text }));

  if (contextWindow > 0) {
    console.debug('[BranchChat] итоговый контекст', {
      historyBudget,
      historyTokens: totalTokens(),
      messages: result,
    });
  }

  return result;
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
  filterMode: 'always' | 'budget' | 'off' = 'always',
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];

  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  // Направление разрешаем заранее: его токены учитываются в бюджете истории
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

  if (resolvedDirection) {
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
