/**
 * context-budget.test.mjs — проверка управляемого контекста на РЕАЛЬНОМ коде.
 *
 * Запуск: node test/context-budget.test.mjs
 *
 * Реальный context.ts бандлится esbuild'ом со стабом obsidian (без сети),
 * Canvas заменён моком. Проверяются сценарии:
 *   A. Семантический отбор: нерелевантные узлы → сводки, таблица целиком
 *   B. Переполнение бюджета: узлы жертвуются по релевантности, сумма ≤ бюджета
 *   C. Атомарность таблицы при блочном сжатии защищённого узла
 *   D. filterMode 'off' + без окна → старое поведение, всё целиком
 *   E. filterMode 'always' без окна → фильтрация работает и без бюджета
 *   F. filterMode 'budget' при свободном окне → ничего не выкидывается
 *   G. Окно меньше системного промпта + запроса → пустая история + Notice
 */

import * as esbuild from 'esbuild';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const stubPath = path.join(__dirname, '.obsidian-stub.cjs');
const bundlePath = path.join(__dirname, '.context-bundle.cjs');

global.window = {};

fs.writeFileSync(stubPath, `
class Notice { constructor(msg){ (global.__notices = global.__notices || []).push(String(msg)); } }
class TFile {}
class App {}
const Platform = {};
function requestUrl(){ throw new Error('network disabled in tests'); }
module.exports = { Notice, TFile, App, Platform, requestUrl };
`);

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}`); }
}

// ---------- Мок Canvas ----------
function makeCanvas(specs) {
  const data = {
    nodes: specs.map(s => ({ id: s.id, type: 'text', text: s.text, chatRole: s.role, x: 0, y: 0, width: 100, height: 100 })),
    edges: [],
  };
  const nodes = new Map();
  const canvas = { nodes, getData: () => data, setData: () => {}, requestSave: () => {} };
  for (const s of specs) {
    const nodeData = data.nodes.find(n => n.id === s.id);
    nodes.set(s.id, {
      id: s.id, text: s.text, x: 0, y: 0, width: 100, height: 100, canvas,
      getData: () => nodeData,
      setData: d => Object.assign(nodeData, d),
      setText: t => { nodeData.text = t; },
    });
  }
  return canvas;
}

const totalTokens = msgs => msgs.reduce((sum, m) => sum + estimateTokens(m.content), 0);
const hasPartialTable = (msgs, fullTable) => {
  const joined = msgs.map(m => m.content).join('\n');
  const hasRows = joined.split('\n').some(l => l.trim().startsWith('|'));
  return hasRows && !joined.includes(fullTable);
};

let buildContextFromChainAsync, estimateTokens;

// ---------- Данные ----------
const bigTable = (rows) => {
  const lines = ['| Месяц | Выручка | Расходы | Прибыль |', '|---|---|---|---|'];
  for (let i = 1; i <= rows; i++) lines.push(`| Месяц ${i} | ${1000 * i} | ${700 * i} | ${300 * i} |`);
  return lines.join('\n');
};
const filler = (word, n) => Array(n).fill(`Длинный текст про ${word}, обсуждение кулинарии и прогнозов синоптиков.`).join(' ');

function chainSpecs({ tableRows, tableInProtected = false, long = true }) {
  const table = bigTable(tableRows);
  return [
    { id: 'u1', role: 'user', text: 'Расскажи про продажи' },
    { id: 'a1', role: 'assistant', text: 'Общие сведения о продажах.' },
    { id: 'u2', role: 'user', text: 'Какой рецепт борща?' },
    { id: 'a2', role: 'assistant', text: long ? filler('борщ', 40) : 'Рецепт борща прост.' },
    { id: 'u3', role: 'user', text: 'А погода какая будет?' },
    { id: 'a3', role: 'assistant', text: long ? filler('погоду', 40) : 'Погода солнечная.' },
    tableInProtected
      ? { id: 'u4', role: 'user', text: 'Вот данные по выручке, проанализируй' }
      : { id: 'u4', role: 'user', text: `Вот таблица выручки:\n\n${table}` },
    tableInProtected
      ? { id: 'a4', role: 'assistant', text: `Анализ выручки по таблице:\n\n${table}` }
      : { id: 'a4', role: 'assistant', text: 'Вижу таблицу выручки по месяцам.' },
    { id: 'u5', role: 'user', text: 'Сделай выводы по таблице выручки' },
  ];
}

const CW = 2048, MT = 512;
const SYS = 'Ты аналитик.';
const model = { contextWindow: CW, maxTokens: MT, baseUrl: '', apiKey: '' };
const budgetFor = () => CW - MT - Math.ceil(CW * 0.1) - estimateTokens(SYS);

try {
  await esbuild.build({
    stdin: {
      contents: `export { buildContextFromChainAsync } from './context';\nexport { estimateTokens } from './utils';`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, format: 'cjs', platform: 'node',
    outfile: bundlePath,
    alias: { obsidian: stubPath },
    logLevel: 'silent',
  });
  const require = createRequire(import.meta.url);
  ({ buildContextFromChainAsync, estimateTokens } = require(bundlePath));

  // ---------- A. Семантический отбор, таблица целиком ----------
  console.log('\n📦 A. Семантический отбор (окно 2048, таблица влезает)');
  {
    const specs = chainSpecs({ tableRows: 60 });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('все 9 узлов присутствуют (никто не исчез бесследно)', msgs.length === 9);
    check('нерелевантный борщ заменён сводкой', msgs.some(m => m.content.includes('dialogue turn omitted') && m.content.includes('борщ')));
    check('последний узел (запрос) полный', msgs[msgs.length - 1].content === specs[8].text);
    check('предпоследний узел защищён и полный', msgs[msgs.length - 2].content === specs[7].text);
    check('релевантная таблица сохранена ЦЕЛИКОМ', msgs.some(m => m.content.includes(bigTable(60))));
    check('хронология: первым идёт корневой узел', msgs[0].content.includes('Расскажи про продажи'));
  }

  // ---------- B. Переполнение бюджета: жертвы по релевантности ----------
  console.log('\n📦 B. Таблица не влезает в окно → узлы сворачиваются, лимит не превышен');
  {
    const specs = chainSpecs({ tableRows: 400 });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('запрос пользователя всё ещё полный', msgs[msgs.length - 1].content === specs[8].text);
    check('нет разорванной таблицы', !hasPartialTable(msgs, bigTable(400)));
    check('есть Notice о сжатии', (global.__notices || []).some(n => n.includes('compressed') || n.includes('🗜')));
  }

  // ---------- C. Атомарность таблицы в защищённом узле ----------
  console.log('\n📦 C. Таблица в защищённом узле → блочное сжатие, 📊-плейсхолдер вместо половины');
  {
    const specs = chainSpecs({ tableRows: 400, tableInProtected: true });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('есть 📊-плейсхолдер с числом строк', msgs.some(m => m.content.includes('📊') && m.content.includes('402')));
    check('нет разорванной таблицы', !hasPartialTable(msgs, bigTable(400)));
  }

  // ---------- D. filterMode off + без окна: старое поведение ----------
  console.log('\n📦 D. Фильтрация выключена, окно не задано → всё целиком');
  {
    const specs = chainSpecs({ tableRows: 5, long: false });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500,
      { baseUrl: '', apiKey: '' }, { filterMode: 'off' });
    check('9 сообщений', msgs.length === 9);
    check('борщ полный', msgs[3].content === specs[3].text);
    check('погода полная', msgs[5].content === specs[5].text);
    check('таблица полная', msgs[6].content === specs[6].text);
  }

  // ---------- E. always без окна ----------
  console.log('\n📦 E. Фильтрация "всегда" без заданного окна');
  {
    const specs = chainSpecs({ tableRows: 5, long: false });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500,
      { baseUrl: '', apiKey: '' }, { filterMode: 'always' });
    check('нерелевантное заменено сводкой даже без бюджета', msgs.some(m => m.content.includes('dialogue turn omitted')));
    check('защищённые узлы нетронуты', msgs[7].content === specs[7].text && msgs[8].content === specs[8].text);
  }

  // ---------- F. budget при свободном окне ----------
  console.log('\n📦 F. Фильтрация "при нехватке" и свободное окно → ничего не выкидывается');
  {
    const specs = chainSpecs({ tableRows: 5, long: false });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500,
      { contextWindow: 100000, maxTokens: 4096, baseUrl: '', apiKey: '' }, { filterMode: 'budget' });
    check('нет сводок-плейсхолдеров', !msgs.some(m => m.content.includes('dialogue turn omitted')));
    check('борщ полный', msgs[3].content === specs[3].text);
  }

  // ---------- G. Окно меньше запроса ----------
  console.log('\n📦 G. Окно меньше Max Tokens → история отброшена, но текущий запрос ОБЯЗАН уйти');
  {
    global.__notices = [];
    const specs = chainSpecs({ tableRows: 5, long: false });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500,
      { contextWindow: 256, maxTokens: 512, baseUrl: '', apiKey: '' }, { systemPrompt: SYS, filterMode: 'always' });
    check('есть ровно одно сообщение', msgs.length === 1);
    check('это user-сообщение с текущим запросом (регрессия: No user query found)',
      msgs[0]?.role === 'user' && msgs[0]?.content === specs[8].text);
    check('есть предупреждение пользователю', global.__notices.some(n => n.includes('Window too small')));
  }
} finally {
  fs.rmSync(stubPath, { force: true });
  fs.rmSync(bundlePath, { force: true });
}

console.log(`\n📊 Результат: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
