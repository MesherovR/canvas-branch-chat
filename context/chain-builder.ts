/**
 * Превращает цепочку узлов Canvas в массив сообщений для модели.
 * Async-вариант выполняет полный управляемый отбор и сжатие контекста.
 */

import { App, Notice } from 'obsidian';
import { t } from '../locale';
import { CanvasRuntimeView, ChatMessage, ChatNodeData, ModelConfig } from '../types';
import { estimateTokens, truncateText } from '../utils';
import { shrinkTextToBudget } from './budget';
import { SOURCE_CHUNK_CHARS } from './chunking';
import { extractRelevantData, extractRelevantDataBatch } from './extraction';
import { writeContextLog } from './logger';
import { getNodeTextAsync } from './node-content';
import { findNodeById, getNodeRole, getNodeText, setNodeRole } from './nodes';
import { extractKeywords, filterCandidatesAsync, relevanceScore, ScoredSourceChunk, selectRelevantChunks } from './relevance';
import { ContextTrace, traceError } from './trace';
import { ChainEntry, ContextOverhead } from './types';

/**
 * Строит историю от корня к текущему узлу в несколько этапов:
 * 1. Определяет текущий вопрос и обязательный источник-якорь.
 * 2. Читает узлы и удаляет нерелевантные заметки, файлы и конспекты.
 * 3. Заменяет ненужные реплики нейтральными заглушками, а спорные плашки
 *    при возможности заменяет дословными извлечениями.
 * 4. Вычитает из окна ответ, системный промпт, текущий вопрос и 10% запаса.
 * 5. Жертвует наименее полезными узлами и сжимает оставшиеся Markdown-блоки.
 *
 * Текущий вопрос всегда сохраняется. Если его родитель — старый короткий
 * вопрос или разговорный ответ, якорем может стать более подходящий предок.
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
  const trace = new ContextTrace();
  trace.event('Сборщик контекста', 'Начало обработки',
    `Узлов в цепочке: ${chainNodeIds.length}; режим: ${filterMode}; окно: ${modelConfig?.contextWindow ?? 'не задано'}; embedding: ${modelConfig?.embeddingModel || 'не задана'}`);

  // Вопрос может быть передан отдельно при создании новой ветки. Иначе это
  // последний непустой user-узел цепочки.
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

  // Обычно главный источник — непосредственный родитель текущего вопроса.
  // Для отдельно переданного вопроса это последний узел исходной цепочки.
  let anchorNodeId = queryText && !queryNodeId
    ? chainNodeIds[chainNodeIds.length - 1] ?? ''
    : queryNodeIndex > 0
      ? chainNodeIds[queryNodeIndex - 1]
      : queryNodeId;

  // Файлы, конспекты и заметки сначала фильтруются отдельно от обычных реплик.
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

  let excludedNodeIds = new Set<string>();
  if (knowledgeCandidates.length > 1 && queryText) {
    const selected = await filterCandidatesAsync(app, modelConfig, queryText, knowledgeCandidates, false, trace, 'Файлы и конспекты');
    const selectedIds = new Set(selected.map(s => s.id));
    excludedNodeIds = new Set(knowledgeCandidates.filter(k => !selectedIds.has(k.id)).map(k => k.id));
    trace.event('Сборщик контекста', 'Файлы и конспекты после фильтра',
      `Взято: ${selected.map(item => item.id).join(', ') || 'никто'}; исключено: ${Array.from(excludedNodeIds).join(', ') || 'никто'}`);
  } else if (knowledgeCandidates.length > 0) {
    trace.event('Сборщик контекста', 'Отдельный фильтр файлов и конспектов пропущен',
      `Кандидатов: ${knowledgeCandidates.length}; для отдельного фильтра нужны вопрос и минимум два кандидата`);
  }

  // Даже ошибка фильтра не должна удалить текущий вопрос или его источник.
  excludedNodeIds.delete(anchorNodeId);
  excludedNodeIds.delete(queryNodeId);

  // Читаем цепочку от новых узлов к старым: так удобно ограничить число
  // последних полных ответов ассистента. Перед возвратом порядок переворачивается.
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

  // Короткий вопрос или разговорный ответ перед новым вопросом не всегда
  // является главным источником. Небольшие таблицы при этом не пересматриваем.
  const isShortQuestion = (entry: ChainEntry) => entry.role === 'user'
    && entry.text.length <= 500
    && !entry.text.includes('\n')
    && /[?？]|^(?:как|когда|где|почему|зачем|что|кто|сколько|расскажи|объясни|ответь|напиши|сделай|проанализируй|сравни|перечисли|посчитай|вычисли|what|when|where|why|how|explain|write|analyze)\b/i.test(entry.text.trim());
  const isShortConversationalAnswer = (entry: ChainEntry) => entry.role === 'assistant'
    && entry.text.length <= 500
    && !/^\s*\|/m.test(entry.text);
  const currentAnchor = entries.find(entry => entry.nodeId === anchorNodeId);
  if (currentAnchor && currentAnchor.nodeId !== queryNodeId
    && (isShortQuestion(currentAnchor) || isShortConversationalAnswer(currentAnchor))) {
    const bestSource = entries
      .filter(entry => entry.nodeId !== queryNodeId && entry.nodeId !== anchorNodeId && !isShortQuestion(entry))
      .reduce<ChainEntry | null>((best, entry) => {
        if (!best || entry.score > best.score) return entry;
        if (entry.score < best.score) return best;
        return entry.text.length > best.text.length ? entry : best;
      }, null);
    const shouldReplace = bestSource && bestSource.score > 0 && (
      isShortQuestion(currentAnchor)
      || (bestSource.text.length > SOURCE_CHUNK_CHARS
        && bestSource.score >= currentAnchor.score
        && bestSource.text.length > currentAnchor.text.length)
    );
    if (shouldReplace) {
      const previousAnchorNodeId = anchorNodeId;
      anchorNodeId = bestSource.nodeId;
      trace.event('Сборщик контекста', 'Главный источник пересмотрен',
        `Был: ${previousAnchorNodeId}; стал: ${anchorNodeId}; прежний источник: короткая ${currentAnchor.role === 'assistant' ? 'ответная реплика' : 'реплика вопроса'}; словесная оценка нового источника: ${bestSource.score.toFixed(4)}`);
    }
  }
  for (const entry of entries) {
    entry.protected = entry.nodeId === anchorNodeId || entry.nodeId === queryNodeId;
  }
  trace.event('Сборщик контекста', 'Вопрос и главный источник определены',
    `Вопрос: ${queryNodeId || 'передан отдельно'}; главный источник: ${anchorNodeId || 'не найден'}; прочитано узлов: ${entries.length}`);

  // В истории можно использовать только место, оставшееся после обязательных
  // частей запроса и резерва на ответ модели.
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
  let semanticChunks: ScoredSourceChunk[] = [];

  // Главный источник обязателен, но не обязан передаваться целиком. Вопросы,
  // требующие сравнения всей таблицы, исключены: Top-K не должен потерять строки.
  const semanticAnchor = entries.find(entry => entry.nodeId === anchorNodeId);
  const aggregateTableQuery = /(?:сам(?:ый|ая|ое)|наибольш|наименьш|максим|миним|средн|общ|сумм|все|кажд|сравни|проанализ|вывод|динамик|тренд|highest|lowest|average|total|all|compare)/i.test(queryText);
  if (filterMode !== 'off' && modelConfig?.embeddingModel?.trim() && queryText
    && semanticAnchor && semanticAnchor.nodeId !== queryNodeId
    && semanticAnchor.text.length > SOURCE_CHUNK_CHARS
    && !(aggregateTableQuery && /^\s*\|/m.test(semanticAnchor.text))) {
    try {
      const selected = await selectRelevantChunks(
        modelConfig, queryText, semanticAnchor.summary, semanticAnchor.text, trace, semanticAnchor.nodeId,
      );
      const selectedText = selected.map(chunk => chunk.text).join('\n\n[...]\n\n');
      if (selected.length > 0 && selectedText.length < semanticAnchor.text.length) {
        const originalLength = semanticAnchor.text.length;
        semanticChunks = selected;
        setEntryText(semanticAnchor,
          `[${t('context.semanticExtractedFrom', { summary: semanticAnchor.summary })}]\n${selectedText}`);
        trace.event('Сборщик контекста', 'Главный источник сокращён',
          `ID: ${semanticAnchor.nodeId}; было символов: ${originalLength}; стало символов: ${semanticAnchor.text.length}`);
        new Notice(t('context.semanticAnchorNotice', { n: selected.length }));
      } else {
        trace.event('Сборщик контекста', 'Главный источник оставлен без сокращения',
          'Выбранные фрагменты пусты или занимают не меньше места, чем исходный текст');
      }
    } catch (error) {
      trace.event('Embeddings', 'Главный источник оставлен полным из-за ошибки', traceError(error));
      console.warn('[BranchChat] семантическое сокращение главного источника недоступно', error);
      new Notice(t('context.semanticUnavailable'));
    }
  } else {
    const reason = filterMode === 'off' ? 'фильтрация выключена'
      : !modelConfig?.embeddingModel?.trim() ? 'embedding-модель не задана'
        : !queryText ? 'текущий вопрос пуст'
          : !semanticAnchor ? 'главный источник не найден'
            : semanticAnchor.nodeId === queryNodeId ? 'главный источник является текущим вопросом'
              : semanticAnchor.text.length <= SOURCE_CHUNK_CHARS ? `источник короткий: не больше ${SOURCE_CHUNK_CHARS} символов`
                : 'запрос требует агрегации всей таблицы';
    trace.event('Embeddings', 'Семантическое сокращение главного источника пропущено', reason);
  }

  const logContext = async (historyMessages: ChatMessage[]) => {
    const impossibleBudget = contextWindow > 0 && historyBudget <= 0;
    const fallbackUser = impossibleBudget ? entries.find(entry => entry.role === 'user') : undefined;
    for (const entry of entries) {
      const omitted = impossibleBudget ? entry !== fallbackUser : entry.text === placeholderFor();
      const roleReason = impossibleBudget ? omitted
        ? 'окно не вмещает обязательные части запроса; узел не вошёл в fallback'
        : 'единственная user-реплика, сохранённая при невозможном бюджете'
        : entry.nodeId === queryNodeId ? 'текущий вопрос всегда сохраняется'
          : entry.nodeId === anchorNodeId ? semanticChunks.length > 0
            ? 'главный источник сохранён как семантически выбранные фрагменты'
            : 'главный источник защищён от удаления'
            : omitted ? 'узел исключён фильтром релевантности или при укладке в бюджет'
              : 'узел сохранён в итоговом контексте';
      trace.candidate({
        stage: 'Итог по узлам',
        id: entry.nodeId,
        name: entry.summary,
        role: entry.role,
        keywordScore: entry.score,
        decision: omitted ? 'не взят' : 'взят',
        reason: roleReason,
        excerpt: entry.text.substring(0, 1200),
      });
    }
    trace.event('Сборщик контекста', 'Итоговый контекст подготовлен',
      `Сообщений истории: ${historyMessages.length}; токенов истории: ${historyMessages.reduce((sum, message) => sum + estimateTokens(message.content), 0)}`);
    const messages: ChatMessage[] = [];
    if (overhead.systemPrompt) messages.push({ role: 'system', content: overhead.systemPrompt });
    messages.push(...historyMessages);
    if (overhead.tailQuery) messages.push({ role: 'user', content: overhead.tailQuery });
    await writeContextLog(app, {
      chainNodeIds,
      queryNodeId,
      anchorNodeId,
      queryText,
      historyBudget,
      historyTokens: historyMessages.reduce((sum, message) => sum + estimateTokens(message.content), 0),
      filterMode,
      modelConfig,
      semanticChunks,
      trace,
      messages,
    });
  };

  // После сокращения якоря фильтр проверяет остальные узлы. Для «серой зоны»,
  // где есть совпадения ключевых слов, пытаемся спасти дословные данные.
  if (filterMode !== 'off' && queryText) {
    const candidates = entries.filter(e => !e.protected);
    const overBudget = historyBudget > 0 && totalTokens() > historyBudget;
    const shouldFilter = filterMode === 'always' || (filterMode === 'budget' && overBudget);
    trace.event('Сборщик контекста', 'Проверка реплик диалога',
      `Кандидатов: ${candidates.length}; фильтр будет применён: ${shouldFilter ? 'да' : 'нет'}; токенов сейчас: ${totalTokens()}; бюджет: ${historyBudget || 'не задан'}`);

    if (shouldFilter && candidates.length > 0) {
      const selected = await filterCandidatesAsync(
        app,
        modelConfig,
        queryText,
        candidates.map((e, idx) => ({ id: idx, name: e.summary, content: e.text })),
        true,
        trace,
        'Реплики диалога',
      );
      const selectedIds = new Set(selected.map(s => s.id));
      const excluded = candidates.filter((_, idx) => !selectedIds.has(idx));
      const grayZone = excluded.filter(entry => entry.score > 0);
      const extracts = await extractRelevantDataBatch(modelConfig, queryText, grayZone, trace);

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
      if (extractedCount > 0) new Notice(t('context.extractedNotice', { n: extractedCount }));
    }
  }

  // Токенный бюджет применяется только при явно заданном окне модели.
  if (contextWindow > 0) {
    trace.event('Токенный бюджет', 'Проверка окна контекста',
      `Окно: ${contextWindow}; доступно истории: ${historyBudget}; занято историей: ${totalTokens()}; резерв ответа и запаса: ${reserveTokens}`);
    if (historyBudget <= 0) {
      new Notice(t('context.budgetImpossible'));
      // Даже при невозможном бюджете оставляем user-сообщение: без него
      // chat-шаблоны моделей завершаются ошибкой "No user query found".
      const lastUser = entries.find(e => e.role === 'user');
      const fallbackMessages: ChatMessage[] = lastUser ? [{ role: 'user', content: lastUser.text }] : [];
      await logContext(fallbackMessages);
      return fallbackMessages;
    }

    if (totalTokens() > historyBudget) {
      // Сначала сокращаем незащищённые узлы от наименее релевантных.
      const droppable = entries
        .map((entry, idx) => ({ entry, idx }))
        .filter(x => !x.entry.protected)
        .sort((a, b) => a.entry.score - b.entry.score || b.idx - a.idx);

      let droppedCount = 0;
      let extractedCount = 0;
      for (const { entry } of droppable) {
        if (totalTokens() <= historyBudget) break;
        if (entry.text === placeholderFor()) continue;

        if (entry.score > 0) {
          const extract = await extractRelevantData(modelConfig, queryText, entry, trace);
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

      // Если сам главный источник больше бюджета, сохраняем из него только
      // проверенные дословные фрагменты вместо удаления всего источника.
      const anchorEntry = entries.find(entry => entry.nodeId === anchorNodeId);
      if (totalTokens() > historyBudget && anchorEntry && anchorEntry.tokens > historyBudget) {
        const extract = await extractRelevantData(modelConfig, queryText, anchorEntry, trace);
        if (extract) {
          const newText = extractTextFor(anchorEntry, extract);
          if (estimateTokens(newText) < anchorEntry.tokens) {
            setEntryText(anchorEntry, newText);
            extractedCount++;
          }
        }
      }

      // Последний этап — сжатие целых Markdown-блоков от старых к новым.
      for (let i = entries.length - 1; i >= 0 && totalTokens() > historyBudget; i--) {
        const entry = entries[i];
        const excess = totalTokens() - historyBudget;
        const target = Math.max(64, entry.tokens - excess);
        setEntryText(entry, shrinkTextToBudget(entry.text, target));
      }

      if (extractedCount > 0) new Notice(t('context.extractedNotice', { n: extractedCount }));
      new Notice(t('context.budgetApplied', { used: totalTokens(), budget: historyBudget, dropped: droppedCount }));
    }
  }

  entries.reverse();
  const result = entries.map(e => ({ role: e.role, content: e.text }));
  if (contextWindow > 0) {
    console.debug('[BranchChat] итоговый контекст', {
      historyBudget,
      historyTokens: totalTokens(),
      messages: result,
    });
  }
  await logContext(result);
  return result;
}

/**
 * Лёгкий синхронный вариант: читает только обычные текстовые узлы, сокращает
 * старые ответы ассистента и не вызывает модель для фильтрации или извлечения.
 */
export function buildContextFromChain(
  canvas: CanvasRuntimeView,
  chainNodeIds: string[],
  recentFullCount: number = 3,
  truncateChars: number = 500,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let assistantSeen = 0;

  for (let i = chainNodeIds.length - 1; i >= 0; i--) {
    const node = findNodeById(canvas, chainNodeIds[i]);
    if (!node) continue;

    const text = getNodeText(node).trim();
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
    messages.push({ role: metaRole, content: cleanText });
  }

  messages.reverse();
  return messages;
}
