/**
 * Публичная точка входа для работы с контекстом.
 *
 * Реализация разделена по папке context/:
 * - nodes.ts — поиск узлов, текст и метаданные;
 * - node-content.ts — файлы Canvas и wiki-ссылки;
 * - traversal.ts — обход предков;
 * - relevance.ts — локальная и модельная оценка релевантности;
 * - extraction.ts — дословное чтение больших источников и кэш;
 * - budget.ts — Markdown-блоки и токенное сжатие;
 * - chain-builder.ts — управляемая история диалога;
 * - logger.ts — Markdown-лог точного контекста запроса;
 * - branch-builder.ts — контекст новой ветки;
 * - merge-builder.ts — объединение нескольких источников;
 * - system-prompt.ts — приоритет источника и формата последнего вопроса;
 * - chunking.ts — смысловые фрагменты больших источников;
 * - embeddings.ts — векторы через существующий OpenAI-совместимый сервер.
 *
 * Существующие импорты из './context' продолжают работать без изменений.
 */

export {
  findChildNodeIds,
  findNodeById,
  findParentNodeId,
  getNodeCreatedAt,
  getNodeRole,
  getNodeText,
  setNodeColor,
  setNodeMetadata,
  setNodeRole,
} from './context/nodes';
export { getNodeTextAsync, resolveWikiLinksInText } from './context/node-content';
export { getAncestorChain } from './context/traversal';
export { extractKeywords, filterCandidatesAsync, isSourceRelevantToQuery } from './context/relevance';
export { clearExtractCache } from './context/extraction';
export { chunkSourceText } from './context/chunking';
export { clearEmbeddingCache, embedTexts } from './context/embeddings';
export { shrinkTextToBudget, splitMarkdownBlocks } from './context/budget';
export { buildContextFromChain, buildContextFromChainAsync } from './context/chain-builder';
export { buildBranchContext, buildBranchContextAsync } from './context/branch-builder';
export { buildMergeContext, findEdgeLabel } from './context/merge-builder';
export { buildSystemPrompt } from './context/system-prompt';
export type { ContextOverhead } from './context/types';
