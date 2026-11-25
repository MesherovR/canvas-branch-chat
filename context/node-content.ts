/**
 * Асинхронное чтение содержимого узлов: файлы Canvas и ссылки [[Заметка]].
 * Текст подключённых заметок тоже проходит фильтр релевантности.
 */

import { App, TFile } from 'obsidian';
import { CanvasRuntimeNode, ModelConfig } from '../types';
import { filterCandidatesAsync } from './relevance';

/**
 * Находит wiki-ссылки, читает соответствующие заметки и добавляет в конец
 * исходного текста только отобранные справочные материалы.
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
        // Недоступная ссылка не мешает использовать остальной текст узла.
      }
    }
  }

  if (candidates.length === 0) return text;
  const selected = await filterCandidatesAsync(app, modelConfig, text, candidates);
  const appendBlocks = selected.map(
    c => `\n\n--- [Справочный материал из [[${c.name}]]: ${c.file.name}] ---\n${c.content}\n---`
  );
  return text + appendBlocks.join('');
}

/**
 * Читает файловый или текстовый узел. Для файлового узла сначала загружает
 * заметку из Vault, затем раскрывает wiki-ссылки в полученном тексте.
 */
export async function getNodeTextAsync(
  app: App | undefined,
  node: CanvasRuntimeNode,
  modelConfig?: ModelConfig,
): Promise<string> {
  let baseText = '';
  const data = node.getData?.() as Record<string, any> | undefined;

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
  if (baseText && app) baseText = await resolveWikiLinksInText(app, baseText, modelConfig);
  return baseText;
}
