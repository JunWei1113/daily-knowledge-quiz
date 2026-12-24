// 純 Node.js 資料驗證器：不讀取私人 Space、不連線、不修改任何資料。
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
// 正規化標點、空白及大小寫，只偵測近似字面重複；語意去重仍由 AI 負責。
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === value;
}
// Git blob SHA 包含 Git 的標頭，可與 GitHub Contents API 回傳的 SHA 比對。
export function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export const equivalent = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export async function loadData(dir = '.') {
  const files = await Promise.all(['knowledge.json', 'questions.json'].map(name => readFile(resolve(dir, name))));
  const [knowledge, questions] = files.map(bytes => JSON.parse(bytes.toString('utf8')));
  return { knowledge, questions, hashes: { knowledge: blobSha(files[0]), questions: blobSha(files[1]) } };
}

// 參考來源必須是公開 HTTPS 網址；禁止私人 ChatGPT 連結及常見憑證查詢參數。
// 此規則不能取代人工／AI 對文章文字與來源可信度的審查。
function publicSource(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password &&
      !/(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$|(^|\.)localhost$|\.local$/.test(host) &&
      !/^(\d+\.|\[)/.test(host) &&
      ![...url.searchParams.keys()].some(key => /^(token|access_token|refresh_token|id_token|api[_-]?key|secret|signature|sig|password|auth|x-amz-.+)$/i.test(key));
  } catch { return false; }
}

export function validateData(knowledge, questions, baseline = null) {
  const errors = [];
  const add = (code, location, reason) => errors.push({ code, location, reason });
  const checkHeader = (data, key) => {
    if (!isObject(data) || data.version !== 1 || !isDate(data.updatedAt) ||
        !Array.isArray(data[key]) || !data[key].length) {
      add('E005', key, '資料版本、更新日期或陣列不合法');
      return [];
    }
    return data[key];
  };
  const articles = checkHeader(knowledge, 'articles'), items = checkHeader(questions, 'questions');
  const articleIds = new Map(), questionIds = new Set(), titles = new Set(), texts = new Set(), covered = new Set();
  const fields = (entry, required, location) => {
    for (const key of required) if (!nonempty(entry[key])) add('E005', location, '必要文字欄位缺失：' + key);
  };
  for (const [i, a] of articles.entries()) {
    const loc = 'articles[' + i + ']';
    if (!isObject(a)) { add('E005', loc, '不是物件'); continue; }
    fields(a, ['id', 'title', 'category', 'summary', 'content', 'status'], loc);
    if (!/^K\d{3,}$/.test(a.id ?? '') || articleIds.has(a.id)) add('E005', loc, '知識 ID 格式錯誤或重複');
    else articleIds.set(a.id, a);
    if (!isDate(a.date) || a.date > knowledge.updatedAt) add('E005', loc, '文章日期不合法');
    if (nonempty(a.title)) {
      const key = normalize(a.title);
      if (!key || titles.has(key)) add('E004', loc, '知識標題字面重複或無有效文字');
      titles.add(key);
    }
    // 舊歷史摘要容許空來源；新內容必須另外依原排程規則完成可信來源查證。
    if (!Array.isArray(a.sources) || a.sources.some(s => !isObject(s) || !nonempty(s.title) || !publicSource(s.url))) {
      add('E010', loc, '參考來源格式不合法或包含禁止網址');
    }
  }
  for (const [i, q] of items.entries()) {
    const loc = 'questions[' + i + ']';
    if (!isObject(q)) { add('E005', loc, '不是物件'); continue; }
    fields(q, ['id', 'category', 'question', 'explanation', 'detailedExplanation', 'knowledgeId'], loc);
    if (!/^q\d{3,}$/.test(q.id ?? '') || questionIds.has(q.id)) add('E005', loc, '題目 ID 格式錯誤或重複');
    else questionIds.add(q.id);
    if (!isDate(q.date) || q.date > questions.updatedAt) add('E005', loc, '題目日期不合法');
    if (!Array.isArray(q.options) || q.options.length !== 3 || !q.options.every(nonempty) ||
        new Set(q.options.map(normalize)).size !== 3 || q.options.some(option => !normalize(option))) add('E005', loc, '選項須為三個不同的有效文字');
    if (!Number.isInteger(q.correctIndex) || q.correctIndex < 0 || q.correctIndex > 2) add('E005', loc, '正解索引超出 0–2');
    const article = articleIds.get(q.knowledgeId);
    if (!article || article.date !== q.date || article.category !== q.category) add('E005', loc, '知識關聯、日期或分類不一致');
    else covered.add(q.knowledgeId);
    if (nonempty(q.question)) {
      const key = normalize(q.question);
      if (!key || texts.has(key)) add('E004', loc, '題目字面重複或無有效文字');
      texts.add(key);
    }
    if ('sourceUrl' in q && !publicSource(q.sourceUrl)) add('E010', loc, '題目來源格式不合法或包含禁止網址');
  }
  for (const [id] of articleIds) if (!covered.has(id)) add('E009', id, '文章尚無關聯題目');
  // 以前一版作為基準，確保歷史 ID 不被刪除、重新分配或變更日期／分類。
  if (baseline) {
    const checkOld = (oldItems, newItems, type, keys) => {
      if (!Array.isArray(oldItems)) { add('E005', type, '基準檔案格式不合法'); return; }
      const map = new Map(newItems.filter(isObject).map(item => [item.id, item]));
      for (const old of oldItems) {
        const current = map.get(old.id);
        const loc = type + ' baseline';
        if (!current) add('E009', loc, '既有 ID 被移除');
        else if (keys.some(key => !equivalent(old[key], current[key]))) add('E005', loc, '既有 ID 的固定欄位被改動');
      }
    };
    checkOld(baseline.knowledge?.articles, articles, 'articles', ['date', 'category']);
    const oldArticles = new Map((baseline.knowledge?.articles ?? []).map(a => [a.id, a]));
    for (const [id, article] of articleIds) {
      const old = oldArticles.get(id);
      if (!old && (!Array.isArray(article.sources) || !article.sources.length)) {
        add('E010', id, '新文章必須具有已查證的公開來源');
      }
      if (old && (typeof article.content !== 'string' || article.content.length < old.content.length ||
          (old.sources ?? []).some(source => !article.sources?.some(s => s.url === source.url)))) {
        add('E009', id, '舊文章內容縮短或既有來源遺失');
      }
    }
    checkOld(baseline.questions?.questions, items, 'questions', ['date', 'category', 'knowledgeId', 'question', 'options', 'correctIndex']);
  }
  return { ok: errors.length === 0, errors, counts: { articles: articles.length, questions: items.length } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 2 || (args.length && (args[0] !== '--baseline-dir' || !args[1]))) throw new Error('參數不合法');
    const data = await loadData();
    const baseline = args.length ? await loadData(args[1]) : null;
    const result = validateData(data.knowledge, data.questions, baseline);
    // 日誌不輸出原文、URL、權杖或未知工具錯誤內容。
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error('E005: 無法讀取或解析資料，或參數不合法');
    process.exitCode = 1;
  }
}
