/** Внутренние типы сборщика контекста, общие для фильтрации и извлечения. */

/** Узел истории, подготовленный к отбору и укладке в токенный бюджет. */
export interface ChainEntry {
  nodeId: string;
  role: 'user' | 'assistant';
  text: string;
  summary: string;
  score: number;
  protected: boolean;
  tokens: number;
}

/** Текст и настройки, которые занимают место в окне вне истории диалога. */
export interface ContextOverhead {
  systemPrompt?: string;
  tailQuery?: string;
  relevanceQuery?: string;
  filterMode?: 'always' | 'budget' | 'off';
}
