import { splitMarkdownBlocks } from './budget';

export const SOURCE_CHUNK_CHARS = 2400;
const LONG_CHUNK_OVERLAP = 200;

function splitLongText(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      const boundary = Math.max(text.lastIndexOf('\n', end), text.lastIndexOf(' ', end));
      if (boundary > start + Math.floor(maxChars / 2)) end = boundary + 1;
    }
    chunks.push(text.substring(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(start + 1, end - LONG_CHUNK_OVERLAP);
  }
  return chunks.filter(Boolean);
}

function chunkTable(table: string, maxChars: number): string[] {
  const lines = table.split('\n');
  const hasHeader = lines.length >= 2 && /^\|?\s*:?-+/.test(lines[1].trim());
  const header = hasHeader ? lines.slice(0, 2).join('\n') : '';
  const rows = hasHeader ? lines.slice(2) : lines;
  const chunks: string[] = [];
  let current = header;

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = header;
  };

  for (const row of rows) {
    if (row.length > maxChars) {
      flush();
      chunks.push(...splitLongText(row, maxChars));
      continue;
    }
    const separator = current ? '\n' : '';
    if (current && current.length + separator.length + row.length > maxChars) flush();
    current += (current ? '\n' : '') + row;
  }
  flush();
  return chunks;
}

/** Делит источник по Markdown-блокам; строки таблиц не разрываются. */
export function chunkSourceText(text: string, maxChars: number = SOURCE_CHUNK_CHARS): string[] {
  const cleanText = text.trim();
  if (!cleanText) return [];
  if (cleanText.length <= maxChars) return [cleanText];

  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const block of splitMarkdownBlocks(cleanText)) {
    if (block.text.length > maxChars) {
      flush();
      chunks.push(...(block.isTable ? chunkTable(block.text, maxChars) : splitLongText(block.text, maxChars)));
      continue;
    }
    const separator = current ? '\n\n' : '';
    if (current && current.length + separator.length + block.text.length > maxChars) flush();
    current += separator + block.text;
  }
  flush();
  return chunks;
}
