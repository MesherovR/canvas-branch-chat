/** Разбиение Markdown и сжатие текста до заданного токенного бюджета. */

import { t } from '../locale';
import { estimateTokens } from '../utils';

/** Атомарный фрагмент Markdown; таблица хранится как один неделимый блок. */
export interface MarkdownBlock {
  text: string;
  isTable: boolean;
  rows: number;
}

/**
 * Разбивает текст на абзацы, таблицы и code fences. Это позволяет сокращать
 * контекст по логическим блокам, а не обрезать таблицу посередине строки.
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
 * Последовательно сохраняет блоки, пока они помещаются в бюджет. Невлезшая
 * таблица заменяется явной пометкой с числом строк: половина данных опаснее
 * отсутствия данных, потому что модель может сделать неверный вывод.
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
