/**
 * context-budget.test.mjs — проверка управляемого контекста на РЕАЛЬНОМ коде.
 *
 * Запуск: node test/context-budget.test.mjs
 *
 * Реальный context.ts бандлится esbuild'ом со стабом obsidian (без сети),
 * Canvas заменён моком. Проверяются сценарии:
 *   A. Семантический отбор: нерелевантные узлы → нейтральные заглушки, таблица целиком
 *   B. Переполнение бюджета: узлы жертвуются по релевантности, сумма ≤ бюджета
 *   C. Атомарность таблицы при блочном сжатии защищённого узла
 *   D. filterMode 'off' + без окна → старое поведение, всё целиком
 *   E. filterMode 'always' без окна → фильтрация работает и без бюджета
 *   F. filterMode 'budget' при свободном окне → ничего не выкидывается
 *   G. Окно меньше системного промпта + запроса → пустая история + Notice
 *   H/H2. Быстрое чтение таблицы при переполнении бюджета
 *   I. Серая зона после LLM-фильтра → два источника читаются одним батчем
 *   I2. Ошибка батч-чтения → безопасный фолбэк на заглушки
 *   J. Смена темы → предыдущий assistant фильтруется без утечки старых данных
 *   K. Ответ в конце длинной статьи → экстрактор получает фрагменты всего текста
 *   L. Изменение текста без изменения длины → новое чтение вместо старого кэша
 *   M. Смена модели → новый кэш; неизменённый источник → повтор без запроса
 *   N. Ошибка чтения не кэшируется → следующий запрос повторяет попытку
 *   O. LRU-лимит: после 50 успешных экстрактов старейший вытесняется
 *   P. Старые сводки и недословный ответ экстрактора удаляются из контекста
 *   Q. Явный вопрос ветки: главный источник обязателен, единственный старый узел удаляется
 *   R. Старый вопрос-родитель не вытесняет релевантную статью из главных источников
 *   S. Итоговый контекст пишется в отдельный лог без API-ключей
 *   T. Системный промпт сохраняет готовый результат источника и краткость вопроса
 *   U. Эмбеддинги находят куски и сокращают список перед проверкой LLM
 *   V. Главный источник сокращается до нужных фрагментов; таблица для агрегации целая
 *   W. Диагностический лог показывает вызовы, оценки, решения и ошибки
 *   W2. Микро-экстрактор записывает в лог запросы, сырые ответы и решения
 *   X. Короткий старый ответ не остаётся якорем после смены темы на статью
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
function requestUrl(opts){
  const body = String(opts && opts.body);
  if (String(opts && opts.url).endsWith('/v1/embeddings')) {
    global.__embeddingCalls = (global.__embeddingCalls || 0) + 1;
    global.__embeddingBodies = global.__embeddingBodies || [];
    global.__embeddingUrls = global.__embeddingUrls || [];
    global.__embeddingBodies.push(JSON.parse(body));
    global.__embeddingUrls.push(String(opts.url));
    if (global.__embeddingFail) throw new Error('embedding model unavailable');
    const request = JSON.parse(body);
    const vectorFor = text => {
      const value = String(text).toLowerCase();
      if (value.includes('витамин') || value.includes('яблок')) return [1, 0, 0];
      if (value.includes('прибыл') || value.includes('продаж')) return [0, 1, 0];
      return [0, 0, 1];
    };
    return { status: 200, text: '', json: { data: request.input.map((text, index) => ({ index, embedding: vectorFor(text) })) } };
  }
  if (global.__filterResponse && body.includes('fast relevance filter')) {
    global.__filterBody = JSON.parse(body);
    return { status: 200, text: '', json: { choices: [{ message: { content: global.__filterResponse } }] } };
  }
  // Микро-чтение (одиночное или батч) можно сделать успешным через global.__extractResponse
  if (body.includes('precise data extractor')) {
    global.__extractCalls = (global.__extractCalls || 0) + 1;
    global.__extractBody = JSON.parse(body);
    if (global.__extractResponse) {
      return { status: 200, text: '', json: { choices: [{ message: { content: global.__extractResponse } }] } };
    }
  }
  throw new Error('network disabled in tests');
}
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
    nodes: specs.map(s => ({ id: s.id, type: 'text', text: s.text, chatRole: s.role, chatSummary: s.summary, x: 0, y: 0, width: 100, height: 100 })),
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

let buildContextFromChainAsync, estimateTokens, clearExtractCache;

// ---------- Данные ----------
const bigTable = (rows) => {
  const lines = ['| Месяц | Выручка | Расходы | Прибыль |', '|---|---|---|---|'];
  for (let i = 1; i <= rows; i++) {
    lines.push(i === 6
      ? '| Июнь | 168000 | 110000 | 58000 |'
      : `| Месяц ${i} | ${1000 * i} | ${700 * i} | ${300 * i} |`);
  }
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
      contents: `export { buildContextFromChainAsync, buildSystemPrompt, chunkSourceText, clearEmbeddingCache, clearExtractCache, embedTexts, filterCandidatesAsync } from './context';\nexport { setLocale } from './locale';\nexport { estimateTokens } from './utils';`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, format: 'cjs', platform: 'node',
    outfile: bundlePath,
    alias: { obsidian: stubPath },
    logLevel: 'silent',
  });
  const require = createRequire(import.meta.url);
  const bundled = require(bundlePath);
  const { buildSystemPrompt, chunkSourceText, clearEmbeddingCache, embedTexts, filterCandidatesAsync, setLocale } = bundled;
  ({ buildContextFromChainAsync, estimateTokens, clearExtractCache } = bundled);

  // ---------- A. Семантический отбор, таблица целиком ----------
  console.log('\n📦 A. Семантический отбор (окно 2048, таблица влезает)');
  {
    const specs = chainSpecs({ tableRows: 60 });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('все 9 узлов присутствуют (никто не исчез бесследно)', msgs.length === 9);
    check('нерелевантный борщ заменён нейтральной заглушкой без сводки', msgs.some(m => m.content === '[⚠ dialogue turn omitted]') && !msgs.some(m => m.content.includes('борщ')));
    check('последний узел (запрос) полный', msgs[msgs.length - 1].content === specs[8].text);
    check('предпоследний узел защищён и полный', msgs[msgs.length - 2].content === specs[7].text);
    check('релевантная таблица сохранена ЦЕЛИКОМ', msgs.some(m => m.content.includes(bigTable(60))));
    check('хронология: первым идёт заглушка корневого узла', msgs[0].content === '[⚠ dialogue turn omitted]');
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
    check('нерелевантное заменено нейтральной заглушкой даже без бюджета', msgs.some(m => m.content === '[⚠ dialogue turn omitted]'));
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
  // ---------- H. Быстрое чтение: экстракт вместо заглушки ----------
  console.log('\n📦 H. Таблица не влезает, но модель читает её и возвращает строку июня');
  {
    clearExtractCache();
    global.__extractResponse = '| Июнь | 168000 | 110000 | 58000 |';
    const specs = chainSpecs({ tableRows: 400 });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('в контексте есть извлечённая строка июня (58000)', msgs.some(m => m.content.includes('58000')));
    check('есть пометка дословного извлечения', msgs.some(m => m.content.includes('📖')));
    check('запрос пользователя полный', msgs[msgs.length - 1].content === specs[8].text);
    check('есть Notice об извлечении', (global.__notices || []).some(n => n.includes('extracted data')));
    check('микро-чтение идёт с reasoning_effort=none', global.__extractBody?.reasoning_effort === 'none');
    check('микро-чтение идёт с enable_thinking=false', global.__extractBody?.chat_template_kwargs?.enable_thinking === false);
    check('потолок микро-чтения 1024 токена (защита от зацикливания)', global.__extractBody?.max_tokens === 1024);
    global.__extractResponse = undefined;
  }

  // ---------- H2. Быстрое чтение в защищённом узле (6b0) ----------
  console.log('\n📦 H2. Таблица в защищённом узле → экстракт вместо 📊-заглушки');
  {
    clearExtractCache();
    global.__extractResponse = '| Июнь | 168000 | 110000 | 58000 |';
    const specs = chainSpecs({ tableRows: 400, tableInProtected: true });
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('в контексте есть извлечённая строка июня (58000)', msgs.some(m => m.content.includes('58000')));
    global.__extractResponse = undefined;
  }

  const grayZoneSpecs = () => [
    { id: 'u1', role: 'user', summary: 'данные продаж', text: 'Вот данные выручки:\n| Месяц | Выручка |\n| Июнь | 168000 |' },
    { id: 'a1', role: 'assistant', summary: 'данные прибыли', text: 'Данные прибыли:\n| Месяц | Прибыль |\n| Июнь | 58000 |' },
    { id: 'u2', role: 'user', summary: 'данные о погоде', text: 'Какая погода?' },
    { id: 'a2', role: 'assistant', summary: 'данные прогноза', text: 'Солнечно.' },
    { id: 'u3', role: 'user', summary: 'данные о продолжении', text: 'Продолжим.' },
    { id: 'a3', role: 'assistant', summary: 'данные о готовности', text: 'Готов помочь.' },
    { id: 'u4', role: 'user', text: 'Проанализируй данные' },
  ];

  // ---------- I. Серая зона: две плашки читаются одним батчем ----------
  console.log('\n📦 I. LLM-фильтр отбросил данные → серая зона читается одним батчем');
  {
    clearExtractCache();
    global.__notices = [];
    global.__extractCalls = 0;
    global.__filterResponse = '2';
    global.__extractResponse = '1: | Июнь | 58000 |\n2: | Июнь | 168000 |';
    const specs = grayZoneSpecs();
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('из первой серой плашки извлечена прибыль 58000', msgs.some(m => m.content.includes('58000')));
    check('из второй серой плашки извлечена выручка 168000', msgs.some(m => m.content.includes('168000')));
    check('обе серые плашки помечены как дословные извлечения', msgs.filter(m => m.content.includes('📖')).length === 2);
    check('плашка с нулевым скором осталась нейтральной заглушкой', msgs.some(m => m.content === '[⚠ dialogue turn omitted]'));
    check('выбранная фильтром плашка сохранена полностью', msgs.some(m => m.content === 'Солнечно.'));
    check('текущий запрос полный', msgs[msgs.length - 1].content === specs[6].text);
    check('две серые плашки прочитаны ровно одним вызовом', global.__extractCalls === 1);
    check('батч-запрос содержит оба нумерованных источника', ['Source 1:', 'Source 2:'].every(s => global.__extractBody?.messages?.[1]?.content.includes(s)));
    check('LLM-фильтр действительно участвовал в отборе', !!global.__filterBody);
    check('есть Notice о двух прочитанных плашках', (global.__notices || []).some(n => n.includes('extracted data') && n.includes('2')));
    global.__filterResponse = undefined;
    global.__extractResponse = undefined;
  }

  // ---------- I2. Ошибка батча: безопасный фолбэк на заглушки ----------
  console.log('\n📦 I2. Батч-чтение серой зоны упало → обычные заглушки, без выдуманных данных');
  {
    clearExtractCache();
    global.__extractCalls = 0;
    global.__filterResponse = '2';
    global.__extractResponse = undefined;
    const specs = grayZoneSpecs();
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('сумма токенов истории ≤ бюджета', totalTokens(msgs) <= budgetFor());
    check('ошибка чтения не добавляет выдуманные числа', !msgs.some(m => m.content.includes('58000') || m.content.includes('168000')));
    check('серая плашка заменена нейтральной заглушкой', msgs.some(m => m.content === '[⚠ dialogue turn omitted]'));
    check('был ровно один неудачный батч-запрос', global.__extractCalls === 1);
    check('текущий запрос не потерян', msgs[msgs.length - 1].content === specs[6].text);
    global.__filterResponse = undefined;
  }

  // ---------- J. Смена темы: старая ветка фильтруется, главный источник остаётся ----------
  console.log('\n📦 J. Смена темы → предыдущий финансовый ответ не попадает в контекст');
  {
    clearExtractCache();
    const specs = [
      { id: 'u1', role: 'user', text: 'Проанализируй таблицу выручки.' },
      { id: 'a1', role: 'assistant', text: 'Прибыль в июне составила 58000.' },
      { id: 'u2', role: 'user', text: 'Антарктидой назвали континент. В 1890-х годах название официально использовал Джон Джордж Бартоломью.' },
      { id: 'u3', role: 'user', text: 'Когда впервые Антарктиду назвали Антарктидой?' },
    ];
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('финансовый ответ прошлой темы отфильтрован', !msgs.some(m => m.content.includes('58000')));
    check('для финансового ответа оставлена нейтральная заглушка без сводки', msgs[1]?.content === '[⚠ dialogue turn omitted]');
    check('источник с правильной датой сохранён', msgs.some(m => m.content.includes('1890-х') && m.content.includes('Бартоломью')));
    check('текущий вопрос сохранён полностью', msgs[msgs.length - 1].content === specs[3].text);
  }

  // ---------- K. Длинная статья: экстрактор обязан видеть конец источника ----------
  console.log('\n📦 K. Ответ в конце длинной статьи → источник читается не только с начала');
  {
    clearExtractCache();
    const finalFact = 'Первое официальное использование названия Антарктида в 1890-х годах приписывается Джону Джорджу Бартоломью.';
    const longArticle = `Антарктидой называют южный континент.\n${filler('география', 120)}\n${finalFact}`;
    const specs = [
      { id: 'u1', role: 'user', text: longArticle },
      { id: 'a1', role: 'assistant', text: 'Хорошо.' },
      { id: 'u2', role: 'user', text: 'Когда Антарктиду назвали Антарктидой?' },
    ];
    global.__extractResponse = finalFact;
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    const extractorSource = global.__extractBody?.messages?.[1]?.content || '';
    check('статья действительно длиннее прежнего потолка 8000 символов', longArticle.length > 8000);
    check('экстрактор получил финальное предложение с датой', extractorSource.includes(finalFact));
    check('в итоговом контексте есть правильная дата', msgs.some(m => m.content.includes('1890-х')));
    check('бюджет истории соблюдён', totalTokens(msgs) <= budgetFor());
    global.__extractResponse = undefined;
  }

  const cacheSpecs = (sourceText) => [
    { id: 'u1', role: 'user', text: sourceText },
    { id: 'a1', role: 'assistant', text: 'Хорошо.' },
    { id: 'u2', role: 'user', text: 'Когда Антарктиду назвали Антарктидой?' },
  ];
  const cacheSource = () => `Антарктидой называют южный континент.\n${filler('география', 120)}\nПервая версия модели.\nВторая версия модели.\nAAAAA`;

  // ---------- L. Одинаковая длина не означает одинаковое содержимое ----------
  console.log('\n📦 L. Плашка изменена без изменения длины → кэш обязан перечитать текст');
  {
    clearExtractCache();
    global.__extractCalls = 0;
    const original = cacheSource();
    const changed = original.replace('AAAAA', 'BBBBB');
    global.__extractResponse = 'AAAAA';
    const firstSpecs = cacheSpecs(original);
    const firstCanvas = makeCanvas(firstSpecs);
    await buildContextFromChainAsync(undefined, firstCanvas, firstSpecs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    global.__extractResponse = 'BBBBB';
    const secondSpecs = cacheSpecs(changed);
    const secondCanvas = makeCanvas(secondSpecs);
    const secondMsgs = await buildContextFromChainAsync(undefined, secondCanvas, secondSpecs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    check('длина версий текста совпадает', original.length === changed.length);
    check('изменённый текст вызвал новое чтение', global.__extractCalls === 2);
    check('в контекст попал новый экстракт', secondMsgs.some(m => m.content.includes('BBBBB')));
    check('старый экстракт не переиспользован', !secondMsgs.some(m => m.content.includes('AAAAA')));
    global.__extractResponse = undefined;
  }

  // ---------- M. Кэш зависит от модели и ускоряет повтор того же чтения ----------
  console.log('\n📦 M. Другая модель → другой кэш; неизменённые данные → повтор без вызова');
  {
    clearExtractCache();
    global.__extractCalls = 0;
    const specs = cacheSpecs(cacheSource());
    const canvas = makeCanvas(specs);
    global.__extractResponse = 'Первая версия модели.';
    const firstMsgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    const repeatMsgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    check('повтор неизменённого чтения использует кэш', global.__extractCalls === 1 && repeatMsgs.some(m => m.content.includes('Первая версия модели.')));
    const otherModel = { ...model, baseUrl: 'http://127.0.0.1:9999', model: 'other-model' };
    global.__extractResponse = 'Вторая версия модели.';
    const otherMsgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, otherModel,
      { systemPrompt: SYS, filterMode: 'off' });
    check('смена модели вызвала новое чтение', global.__extractCalls === 2);
    check('экстракт другой модели не заменён старым', otherMsgs.some(m => m.content.includes('Вторая версия модели.')) && !otherMsgs.some(m => m.content.includes('Первая версия модели.')));
    check('первый экстракт тоже был получен', firstMsgs.some(m => m.content.includes('Первая версия модели.')));
    global.__extractResponse = undefined;
  }

  // ---------- N. Ошибка не кэшируется и разрешает повторную попытку ----------
  console.log('\n📦 N. Первый запрос упал → следующий такой же запрос пробует прочитать снова');
  {
    clearExtractCache();
    global.__extractCalls = 0;
    global.__extractResponse = undefined;
    const specs = cacheSpecs(cacheSource());
    const canvas = makeCanvas(specs);
    const failedMsgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    check('при сбое получена заглушка без экстракта', failedMsgs.some(m => m.content.includes('dialogue turn omitted')));
    global.__extractResponse = 'AAAAA';
    const retryMsgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'off' });
    check('после сбоя выполнена повторная попытка', global.__extractCalls === 2);
    check('повторная попытка вернула данные', retryMsgs.some(m => m.content.includes('AAAAA')));
    global.__extractResponse = undefined;
  }

  // ---------- O. LRU: не более 50 успешных экстрактов ----------
  console.log('\n📦 O. 51 источник → самый старый экстракт вытесняется, свежий остаётся');
  {
    clearExtractCache();
    global.__extractCalls = 0;
    global.__extractResponse = 'AAAAA';
    const limitedSpecs = (id) => [
      { id, role: 'user', text: cacheSource() },
      { id: 'a1', role: 'assistant', text: 'Хорошо.' },
      { id: 'u2', role: 'user', text: 'Когда Антарктиду назвали Антарктидой?' },
    ];
    const read = async (specs) => {
      const canvas = makeCanvas(specs);
      return buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
        { systemPrompt: SYS, filterMode: 'off' });
    };
    const firstSpecs = limitedSpecs('source0');
    let latestSpecs = firstSpecs;
    for (let i = 0; i <= 50; i++) {
      latestSpecs = limitedSpecs(`source${i}`);
      await read(latestSpecs);
    }
    check('51 уникальный источник потребовал 51 чтение', global.__extractCalls === 51);
    await read(firstSpecs);
    check('самая старая запись вытеснена и прочитана заново', global.__extractCalls === 52);
    await read(latestSpecs);
    check('свежая запись осталась в ограниченном кэше', global.__extractCalls === 52);
    global.__extractResponse = undefined;
  }

  // ---------- P. Реальный сбой: старые сводки + выдуманный экстракт ----------
  console.log('\n📦 P. Финансовые сводки и выдуманный 1783 год не должны попасть в контекст');
  {
    clearExtractCache();
    const finalFact = 'Первое официальное использование названия Антарктида в 1890-х годах приписывается Джону Джорджу Бартоломью.';
    const specs = [
      { id: 'u1', role: 'user', text: 'Вот таблица выручки:\n| Месяц | Выручка | Прибыль |' },
      { id: 'a1', role: 'assistant', text: 'Прибыль в июне не определена.' },
      { id: 'u2', role: 'user', text: `Антарктидой называют континент.\n${filler('география', 120)}\n${finalFact}` },
      { id: 'u3', role: 'user', text: 'Когда впервые Антарктиду назвали Антарктидой?' },
    ];
    global.__extractResponse = 'Термин Антарктида был coined в 1783 году.';
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('финансовая тема полностью отсутствует, включая сводки', !msgs.some(m => /прибыл|выручк/i.test(m.content)));
    check('выдуманный экстракт про 1783 год отклонён', !msgs.some(m => m.content.includes('1783')));
    check('вместо него использован дословный факт источника про 1890-е', msgs.some(m => m.content.includes(finalFact)));
    check('бюджет истории соблюдён', totalTokens(msgs) <= budgetFor());
    global.__extractResponse = undefined;
  }

  // ---------- Q. Вопрос ветки передан отдельно от обязательного источника ----------
  console.log('\n📦 Q. Главный источник сохраняется, а единственная нерелевантная плашка удаляется');
  {
    clearExtractCache();
    const question = 'Когда впервые Антарктиду назвали Антарктидой?';
    const article = 'Название Антарктида официально использовалось с 1890-х годов благодаря Джону Джорджу Бартоломью.';
    const specs = [
      { id: 'u1', role: 'user', summary: 'расчёт прибыли', text: 'Прибыль в июне составила 58000.' },
      { id: 'u2', role: 'user', text: article },
    ];
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, tailQuery: question, relevanceQuery: question, filterMode: 'always' });
    check('главный источник не заменён текстом текущего вопроса', msgs[msgs.length - 1].content === article);
    check('единственная старая плашка заменена нейтральной заглушкой', msgs[0]?.content === '[⚠ dialogue turn omitted]');
    check('старая финансовая сводка не утекла в контекст', !msgs.some(m => /прибыл|58000/i.test(m.content)));
    check('лишние узлы не добавлены', msgs.length === 2);
  }

  // ---------- R. Реальная цепочка: родитель текущего вопроса — другой старый вопрос ----------
  console.log('\n📦 R. Старый вопрос-родитель не должен вытеснять релевантную статью');
  {
    clearExtractCache();
    const finalFact = 'Первое официальное использование названия Антарктида в 1890-х годах приписывается Джону Джорджу Бартоломью.';
    const specs = [
      { id: 'u1', role: 'user', text: `Антарктидой называют континент.\n${filler('география', 120)}\n${finalFact}` },
      { id: 'u2', role: 'user', text: filler('яблоня', 20) },
      { id: 'u3', role: 'user', text: 'Какая прибыль в июне по таблице? Ответь одним числом.' },
      { id: 'u4', role: 'user', text: 'Когда впервые Антарктиду назвали Антарктидой?' },
    ];
    global.__extractResponse = finalFact;
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(undefined, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('старый вопрос про прибыль не сохранён как главный источник', !msgs.some(m => /прибыл|58000/i.test(m.content)));
    check('релевантная статья стала главным источником', msgs.some(m => m.content.includes(finalFact)));
    check('текущий вопрос сохранён полностью', msgs[msgs.length - 1].content === specs[3].text);
    check('бюджет истории соблюдён', totalTokens(msgs) <= budgetFor());
    global.__extractResponse = undefined;
  }

  // ---------- S. Файловый лог точного контекста ----------
  console.log('\n📦 S. Итоговый контекст сохраняется в отдельный Markdown-файл');
  {
    const files = [];
    const folders = [];
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async path => { folders.push(path); },
        create: async (path, content) => { files.push({ path, content }); },
      },
    };
    const loggedModel = { ...model, alias: 'test', model: 'test-model', apiKey: 'DO_NOT_LOG' };
    const specs = [{ id: 'u1', role: 'user', text: 'Сколько яблок нужно съесть?' }];
    const canvas = makeCanvas(specs);
    await buildContextFromChainAsync(app, canvas, ['u1'], 3, 500, loggedModel,
      { systemPrompt: SYS, filterMode: 'always' });
    check('создана отдельная папка логов', folders.includes('canvas-branch-chat-logs'));
    check('лог записан Markdown-файлом в отдельную папку', files.length === 1 && /^canvas-branch-chat-logs\/.+\.md$/.test(files[0].path));
    check('лог содержит точный системный промпт и вопрос', files[0]?.content.includes(SYS) && files[0].content.includes(specs[0].text));
    check('лог содержит ID главного источника', files[0]?.content.includes('ID главного источника: u1'));
    check('API-ключ не попадает в лог', !files[0]?.content.includes('DO_NOT_LOG'));

    const failingApp = { vault: { getAbstractFileByPath: () => { throw new Error('read-only vault'); } } };
    const msgs = await buildContextFromChainAsync(failingApp, canvas, ['u1'], 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    check('ошибка записи лога не прерывает запрос', msgs.length === 1 && msgs[0].content === specs[0].text);
  }

  // ---------- T. Приоритет готового результата источника и формата вопроса ----------
  console.log('\n📦 T. Системный промпт использует источник и соблюдает краткость');
  {
    setLocale('ru');
    const concise = buildSystemPrompt('Ты аналитик.', false);
    check('правила источника работают даже при выключенном резюме', concise.includes('готовый расчёт') && !concise.includes('раскройте их подробно'));
    check('базовый системный промпт сохранён', concise.startsWith('Ты аналитик.'));
    check('запрещены новые числа и диапазоны вне источника', concise.includes('не добавляйте новые числовые значения или диапазоны'));
    check('последний вопрос ограничивает тему ответа', concise.includes('только на последний вопрос пользователя'));

    const detailed = buildSystemPrompt(undefined, true);
    check('подробное резюме не конфликтует с форматом пользователя', detailed.includes('Если пользователь не задал другой формат') && detailed.includes('приоритетнее требования подробно раскрыть ответ'));

    setLocale('en');
    check('английские правила источника переведены', buildSystemPrompt(undefined, false).includes('completed calculation'));
    setLocale('zh');
    check('китайские правила источника переведены', buildSystemPrompt(undefined, false).includes('现成计算结果'));
  }

  // ---------- U. Эмбеддинги отбирают куски перед быстрой LLM ----------
  console.log('\n📦 U. Семантический предотбор больших источников');
  {
    clearEmbeddingCache();
    global.__embeddingCalls = 0;
    global.__embeddingBodies = [];
    global.__embeddingFail = false;
    const finalFact = 'В конце статьи указано: для суточной нормы витамина C нужно порядка 2 кг яблок.';
    const candidates = Array.from({ length: 10 }, (_, id) => ({
      id: `source-${id}`,
      name: `Источник ${id}`,
      content: filler('погоду', 4),
    }));
    candidates[4].content = `${filler('погоду', 80)}\n\n${finalFact}`;
    candidates[7].content = `${filler('погоду', 8)}\n\nВитамин C содержится в яблоках, но для нормы нужно около 2 кг.`;
    const semanticModel = { ...model, embeddingModel: 'test-embedding' };
    const question = 'Как восполнить витамин C?';
    global.__filterResponse = '1,2';

    const selected = await filterCandidatesAsync(undefined, semanticModel, question, candidates);
    check('эмбеддинги отправили оба релевантных источника на проверку LLM', selected.length === 2
      && selected.some(item => item.id === 'source-4') && selected.some(item => item.id === 'source-7'));
    check('была выполнена настоящая embedding-операция', global.__embeddingCalls === 1);
    const filterPrompt = global.__filterBody?.messages?.[1]?.content || '';
    check('LLM получила лучший кусок с фактом из конца статьи', filterPrompt.includes(finalFact));
    check('LLM не получила весь исходный список из десяти источников', !filterPrompt.includes('[Источник 9]'));

    const callsBeforeRepeat = global.__embeddingCalls;
    await filterCandidatesAsync(undefined, semanticModel, question, candidates);
    check('повторный отбор использует кэш векторов', global.__embeddingCalls === callsBeforeRepeat);

    const tableLines = ['| Месяц | Прибыль |', '|---|---|'];
    for (let i = 1; i <= 20; i++) tableLines.push(`| Месяц ${i} | ${i * 100} |`);
    const tableChunks = chunkSourceText(tableLines.join('\n'), 120);
    check('большая таблица разделена на несколько кусков', tableChunks.length > 1);
    check('каждый кусок таблицы повторяет заголовки', tableChunks.every(chunk => chunk.includes('| Месяц | Прибыль |') && chunk.includes('|---|---|')));
    check('строки таблицы не разорваны и не потеряны', tableChunks.every(chunk => chunk.split('\n').every(line => line.startsWith('|') && line.endsWith('|')))
      && (tableChunks.join('\n').match(/^\| Месяц \d+ \|/gm) || []).length === 20);

    clearEmbeddingCache();
    global.__embeddingFail = true;
    global.__filterResponse = '';
    const fallback = await filterCandidatesAsync(undefined, semanticModel, question, candidates);
    check('ошибка embeddings возвращает безопасный исходный список', fallback.length === candidates.length);
    global.__embeddingFail = false;
    global.__filterResponse = undefined;
  }

  // ---------- U2. Отдельный endpoint для embedding-модели ----------
  console.log('\n📦 U2. Отдельный endpoint для embedding-модели');
  {
    clearEmbeddingCache();
    global.__embeddingCalls = 0;
    global.__embeddingUrls = [];
    const separateModel = {
      ...model,
      baseUrl: 'http://127.0.0.1:1234/v1',
      embeddingModel: 'test-embedding',
      embeddingBaseUrl: 'http://192.168.1.50:11434/',
    };

    await embedTexts(separateModel, ['первый запрос']);
    check('embeddings идут на отдельный адрес, а не на адрес основной модели',
      global.__embeddingUrls.length === 1 && global.__embeddingUrls[0] === 'http://192.168.1.50:11434/v1/embeddings');

    await embedTexts({ ...separateModel, embeddingBaseUrl: '   ' }, ['второй запрос']);
    check('пустой отдельный адрес откатывается на API Endpoint основной модели',
      global.__embeddingUrls[1] === 'http://127.0.0.1:1234/v1/embeddings');
    clearEmbeddingCache();
  }

  // ---------- V. Семантическое сокращение обязательного главного источника ----------
  console.log('\n📦 V. Главный источник сокращается, старый диалог не спасается одним словом');
  {
    clearEmbeddingCache();
    clearExtractCache();
    global.__embeddingCalls = 0;
    global.__embeddingBodies = [];
    global.__embeddingFail = false;
    global.__filterResponse = undefined;
    global.__extractResponse = undefined;

    const startMarker = `${filler('введение', 2)} UNIQUE_START_MUST_NOT_REACH_FINAL_CONTEXT`;
    const supportingFact = 'В 100 г яблок содержится около 7 мг витамина C.';
    const finalFact = 'Для суточной нормы витамина C необходимо порядка 2 кг яблок.';
    const article = `${startMarker}\n\n${filler('ботанику', 100)}\n\n${supportingFact}\n\n${finalFact}`;
    const question = 'Сколько нужно съесть кг яблок для заполнения витамина C? Отвечай коротко.';
    const specs = [
      { id: 'article', role: 'user', text: article },
      { id: 'question', role: 'user', text: question },
    ];
    const files = [];
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async () => {},
        create: async (path, content) => { files.push({ path, content }); },
      },
    };
    const semanticModel = {
      baseUrl: '', apiKey: 'DO_NOT_LOG', embeddingModel: 'test-embedding',
      alias: 'test', model: 'test-model',
    };
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(app, canvas, specs.map(s => s.id), 3, 500, semanticModel,
      { systemPrompt: SYS, filterMode: 'always' });
    const anchor = msgs.find(message => message.content.includes(finalFact));

    check('главный источник действительно длинный', article.length > 2400);
    check('финальный ответ содержит готовый вывод про 2 кг', !!anchor);
    check('начало статьи не занимает место в сокращённом источнике', !msgs.some(message => message.content.includes(startMarker)));
    check('сокращение работает даже без заданного окна контекста', !!anchor && anchor.content.length < article.length);
    check('для главного источника вызваны embeddings', global.__embeddingCalls === 1);
    check('текущий вопрос остаётся полным', msgs[msgs.length - 1].content === question);
    check('лог содержит выбранные фрагменты и их оценки', files[0]?.content.includes('## Семантический выбор главного источника')
      && files[0]?.content.includes('сходство 1.0000') && files[0]?.content.includes(finalFact));
    check('лог содержит embedding-модель, но не API-ключ', files[0]?.content.includes('Embedding-модель: test-embedding')
      && !files[0]?.content.includes('DO_NOT_LOG'));

    clearEmbeddingCache();
    global.__filterResponse = '0';
    global.__filterBody = undefined;
    const oldDialogueSpecs = [
      { id: 'old-question', role: 'user', text: 'А сколько выручка в марте?' },
      { id: 'old-answer', role: 'assistant', text: 'В марте выручка составила 98000.' },
      { id: 'article', role: 'user', text: `${supportingFact} ${finalFact}` },
      { id: 'question', role: 'user', text: question },
    ];
    const oldDialogueCanvas = makeCanvas(oldDialogueSpecs);
    const filteredMsgs = await buildContextFromChainAsync(undefined, oldDialogueCanvas, oldDialogueSpecs.map(s => s.id), 3, 500, semanticModel,
      { filterMode: 'always' });
    check('общее слово "сколько" не сохраняет старую финансовую реплику', !filteredMsgs.some(message => /выручк|98000/i.test(message.content)));
    check('проверяющая LLM получила старый диалог и вернула 0', !!global.__filterBody);
    check('главный источник и текущий вопрос не удалены', filteredMsgs.some(message => message.content.includes(finalFact))
      && filteredMsgs[filteredMsgs.length - 1].content === question);
    global.__filterResponse = undefined;

    clearEmbeddingCache();
    global.__embeddingCalls = 0;
    const fullTable = bigTable(120);
    const tableSpecs = [
      { id: 'table', role: 'user', text: fullTable },
      { id: 'question', role: 'user', text: 'Какой самый прибыльный месяц?' },
    ];
    const tableCanvas = makeCanvas(tableSpecs);
    const tableMsgs = await buildContextFromChainAsync(undefined, tableCanvas, tableSpecs.map(s => s.id), 3, 500, semanticModel,
      { filterMode: 'always' });
    check('таблица для сравнения месяцев передана целиком', tableMsgs.some(message => message.content === fullTable));
    check('семантический Top-K не выбрасывает строки агрегатного запроса', global.__embeddingCalls === 0
      && tableMsgs.some(message => message.content.includes('| Месяц 120 |')));
  }

  // ---------- W. Диагностика всего конвейера в реальном файле лога ----------
  console.log('\n📦 W. Лог объясняет вызовы, оценки, отброшенные данные и ошибки');
  {
    const files = [];
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async () => {},
        create: async (path, content) => { files.push({ path, content }); },
      },
    };
    const semanticModel = {
      baseUrl: '', apiKey: 'DO_NOT_LOG', embeddingModel: 'test-embedding',
      alias: 'test', model: 'test-model',
    };
    const startMarker = `${filler('введение', 2)} UNIQUE_REJECTED_CHUNK`;
    const finalFact = 'Для суточной нормы витамина C необходимо порядка 2 кг яблок.';
    const article = `${startMarker}\n\n${filler('ботанику', 100)}\n\n${finalFact}`;
    const question = 'Сколько нужно съесть кг яблок для заполнения витамина C?';
    const specs = [
      { id: 'old-question', role: 'user', text: 'А сколько выручка в марте?' },
      { id: 'old-answer', role: 'assistant', text: 'В марте выручка составила 98000.' },
      { id: 'article', role: 'user', text: article },
      { id: 'question', role: 'user', text: question },
    ];

    clearEmbeddingCache();
    clearExtractCache();
    global.__embeddingFail = false;
    global.__filterResponse = '0';
    global.__extractResponse = undefined;
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(app, canvas, specs.map(s => s.id), 3, 500, semanticModel,
      { systemPrompt: SYS, filterMode: 'always' });
    const log = files[0]?.content || '';

    check('лог явно помечен новым диагностическим форматом', log.includes('Диагностический формат: 2'));
    check('видны запрос и ответ Embedding API', log.includes('Embedding API: Запрос /v1/embeddings')
      && log.includes('Embedding API: Ответ /v1/embeddings') && log.includes('HTTP 200'));
    check('виден сырой ответ проверяющей LLM', log.includes('Проверяющая LLM: Реплики диалога: сырой ответ')
      && /сырой ответ[\s\S]*?~~~~text\n0\n~~~~/.test(log));
    check('старая финансовая реплика записана как невзятая', log.includes('Итог по узлам: НЕ ВЗЯТ')
      && log.includes('old-answer') && log.includes('98000'));
    check('у каждого куска есть оценка, решение и причина', log.includes('## Оценки всех фрагментов главного источника')
      && /фрагмент \d+: ВЗЯТ/.test(log) && /фрагмент \d+: НЕ ВЗЯТ/.test(log)
      && log.includes('лучший фрагмент') && log.includes('Сходство: 1.0000'));
    check('отброшенный кусок доступен для диагностики, но не отправлен модели', log.includes(startMarker)
      && !msgs.some(message => message.content.includes(startMarker)));
    check('нужный факт записан как взятый и дошёл до модели', log.includes(finalFact)
      && msgs.some(message => message.content.includes(finalFact)));
    check('диагностический лог не раскрывает API-ключ', !log.includes('DO_NOT_LOG'));

    clearEmbeddingCache();
    global.__embeddingFail = true;
    global.__filterResponse = undefined;
    const failureSpecs = [specs[2], specs[3]];
    const failureCanvas = makeCanvas(failureSpecs);
    const failureMsgs = await buildContextFromChainAsync(app, failureCanvas, failureSpecs.map(s => s.id), 3, 500, semanticModel,
      { filterMode: 'always' });
    const failureLog = files[1]?.content || '';
    check('сбой embeddings записан с конкретной причиной', failureLog.includes('Embedding API: Ошибка запроса')
      && failureLog.includes('embedding model unavailable'));
    check('при сбое лог прямо сообщает, что источник оставлен полным', failureLog.includes('Главный источник оставлен полным из-за ошибки')
      && failureMsgs.some(message => message.content === article));
    check('ошибка диагностики не мешает отправке текущего вопроса', failureMsgs[failureMsgs.length - 1].content === question);
    global.__embeddingFail = false;
  }

  // ---------- W2. Микро-экстрактор оставляет след в диагностическом логе ----------
  console.log('\n📦 W2. Лог показывает запросы, сырые ответы и решения микро-экстрактора');
  {
    const files = [];
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async () => {},
        create: async (path, content) => { files.push({ path, content }); },
      },
    };
    const specs = grayZoneSpecs();
    const canvas = makeCanvas(specs);
    const run = () => buildContextFromChainAsync(app, canvas, specs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });

    clearExtractCache();
    global.__notices = [];
    global.__extractCalls = 0;
    global.__filterResponse = '2';
    global.__extractResponse = '1: | Июнь | 58000 |\n2: | Июнь | 168000 |';
    await run();
    const log = files[0]?.content || '';

    check('в логе есть пакетный запрос экстрактора с обоими источниками',
      log.includes('Микро-экстрактор: Пакетный запрос чтения')
      && log.includes('Source 1:') && log.includes('Source 2:'));
    check('в логе есть сырой ответ экстрактора', log.includes('Микро-экстрактор: Сырой ответ пакетного чтения')
      && log.includes('| Июнь | 58000 |'));
    check('источники с дословными строками записаны как взятые',
      (log.match(/Микро-экстрактор: пакетное чтение: ВЗЯТ/g) || []).length === 2
      && log.includes('Дословные строки приняты'));

    await run();
    const repeatLog = files[1]?.content || '';
    check('повторный запрос берёт оба результата из кэша без сетевого вызова',
      global.__extractCalls === 1 && repeatLog.includes('Микро-экстрактор: Кэш: часть результатов найдена'));

    clearExtractCache();
    global.__extractResponse = '1: | Июнь | 58000 |';
    await run();
    const partialLog = files[2]?.content || '';
    check('источник без блока в ответе записан как невзятый с причиной',
      partialLog.includes('Микро-экстрактор: пакетное чтение: НЕ ВЗЯТ')
      && partialLog.includes('нет блока с этим номером источника'));

    clearExtractCache();
    global.__extractCalls = 0;
    global.__filterResponse = undefined;
    global.__extractResponse = '| Июнь | 168000 | 110000 | 58000 |';
    const tableSpecs = chainSpecs({ tableRows: 400 });
    const tableCanvas = makeCanvas(tableSpecs);
    await buildContextFromChainAsync(app, tableCanvas, tableSpecs.map(s => s.id), 3, 500, model,
      { systemPrompt: SYS, filterMode: 'always' });
    const singleLog = files[3]?.content || '';
    check('одиночное чтение записывает запрос и дословный результат',
      singleLog.includes('Микро-экстрактор: Запрос чтения')
      && singleLog.includes('Микро-экстрактор: Сырой ответ')
      && singleLog.includes('Микро-экстрактор: Дословные данные приняты'));
    check('каждый сетевой вызов экстрактора оставил след в логе',
      global.__extractCalls === (singleLog.match(/Микро-экстрактор: Запрос чтения/g) || []).length
        + (singleLog.match(/Микро-экстрактор: Пакетный запрос чтения/g) || []).length
      && global.__extractCalls >= 1);
    global.__extractResponse = undefined;
  }

  // ---------- X. Короткий старый ответ не должен оставаться якорем после смены темы ----------
  console.log('\n📦 X. Статья заменяет короткий финансовый ответ в роли главного источника');
  {
    const files = [];
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        createFolder: async () => {},
        create: async (path, content) => { files.push({ path, content }); },
      },
    };
    const semanticModel = {
      baseUrl: '', apiKey: 'DO_NOT_LOG', embeddingModel: 'test-embedding',
      alias: 'test', model: 'test-model',
    };
    const startMarker = `Статья для чтения. ${filler('введение', 2)} UNIQUE_OLD_ANCHOR_START`;
    const finalFact = 'Для полного удовлетворения суточной потребности в витамине C необходимо порядка 2 кг яблок.';
    const article = `${startMarker}\n\n${filler('ботанику', 100)}\n\n${finalFact}`;
    const question = 'Сколько нужно съесть кг яблок для заполнения витамина C? Отвечай коротко.';
    const specs = [
      { id: 'article', role: 'user', text: article },
      { id: 'old-question', role: 'user', text: 'А сколько выручка в марте?' },
      { id: 'old-answer', role: 'assistant', text: 'В марте выручка составила 98000. Для других месяцев нужна таблица.' },
      { id: 'question', role: 'user', text: question },
    ];

    clearEmbeddingCache();
    clearExtractCache();
    global.__embeddingFail = false;
    global.__filterResponse = '0';
    global.__extractResponse = undefined;
    const canvas = makeCanvas(specs);
    const msgs = await buildContextFromChainAsync(app, canvas, specs.map(s => s.id), 3, 500, semanticModel,
      { systemPrompt: SYS, filterMode: 'always' });
    const log = files[0]?.content || '';

    check('статья выбрана главным источником вместо непосредственного старого ответа', log.includes('- ID главного источника: article'));
    check('смена якоря со старого ответа на статью записана в лог', log.includes('Главный источник пересмотрен')
      && log.includes('Был: old-answer; стал: article'));
    check('статья семантически сокращена, а готовый факт про 2 кг сохранён', log.includes('Главный источник сокращён')
      && msgs.some(message => message.content.includes(finalFact)));
    check('начало длинной статьи не отправлено модели', !msgs.some(message => message.content.includes(startMarker)));
    check('старый ответ про выручку не защищён и отсутствует в контексте', !msgs.some(message => /выручк|98000/i.test(message.content))
      && /Итог по узлам: НЕ ВЗЯТ[\s\S]*?ID: old-answer/.test(log));
    check('текущий вопрос сохранён после пересмотра якоря', msgs[msgs.length - 1].content === question);
    global.__filterResponse = undefined;
  }
} finally {
  fs.rmSync(stubPath, { force: true });
  fs.rmSync(bundlePath, { force: true });
}

console.log(`\n📊 Результат: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
