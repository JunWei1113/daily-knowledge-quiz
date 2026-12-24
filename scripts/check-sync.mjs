// 獨立唯讀監控：只檢查公開資料、執行憑證及 GitHub Pages，不會寫入或重試生成內容。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDate, equivalent, loadData, validateData } from './validate-data.mjs';

const SITE = 'https://junwei1113.github.io/daily-knowledge-quiz/';
const allowedStatuses = ['SUCCESS', 'NO_CHANGE', 'PARTIAL', 'FAILED', 'NOT_RUN'];
const stageValues = ['VERIFIED', 'FAILED', 'UNVERIFIED'];
const keysMatch = (obj, keys) => obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).sort().join('|') === [...keys].sort().join('|');
const natural = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const errorCode = value => typeof value === 'string' && /^E00[1-9]$|^E010$/.test(value);

// 台灣時間 UTC+8；00:15 之前仍在前晚部署寬限期，不能過早報警。
export function taipeiClock(now) {
  const local = new Date(now.valueOf() + 8 * 3600_000);
  return { date: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() };
}
export function expectedDate(now) {
  const local = taipeiClock(now);
  const day = new Date(local.date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() - (local.minute < 15 ? 2 : 1));
  return day.toISOString().slice(0, 10);
}

export function validateHeartbeat(status, data, now = new Date()) {
  const issues = [];
  const add = (code, reason) => issues.push({ code, reason });
  const expected = expectedDate(now);
  if (!keysMatch(status, ['schemaVersion', 'businessDate', 'checkedAt', 'origin', 'status', 'stages', 'counts', 'pendingCount', 'errorCodes', 'dataBlobSha']) ||
      status.schemaVersion !== 1 || !allowedStatuses.includes(status.status) ||
      !keysMatch(status.stages, ['dailyShare', 'spacePage', 'dataValidation']) ||
      !Object.values(status.stages).every(value => stageValues.includes(value)) ||
      !keysMatch(status.counts, ['articles', 'questions']) || !Object.values(status.counts).every(natural) ||
      !keysMatch(status.dataBlobSha, ['knowledge', 'questions']) || !Object.values(status.dataBlobSha).every(hash) ||
      !Array.isArray(status.errorCodes) || !status.errorCodes.every(errorCode) ||
      !['SCHEDULED_SYNC', 'MANUAL_REPAIR', 'UNVERIFIED'].includes(status.origin)) {
    add('E005', '同步狀態格式不合法；只容許公開欄位');
    return { expectedDate: expected, issues };
  }
  // 無執行證據並不等於資料有錯；以不同狀態明確區分。
  if (status.status === 'NOT_RUN') {
    if (status.origin !== 'UNVERIFIED' || status.businessDate !== null || status.checkedAt !== null || status.pendingCount !== null)
      add('E005', '未執行狀態不得包含執行日期、時間或待補資訊');
    add('E001', '找不到已驗證的同步執行紀錄');
  } else {
    const timestamp = typeof status.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(status.checkedAt)
      ? new Date(status.checkedAt) : null;
    if (!isDate(status.businessDate) || !timestamp || Number.isNaN(timestamp.valueOf()) ||
        timestamp > now || status.businessDate > taipeiClock(now).date || !natural(status.pendingCount)) {
      add('E005', '執行日期、時間或待補筆數不合法');
    } else {
      const start = taipeiClock(timestamp);
      if (status.businessDate < expected) add('E001', '最近同步紀錄早於預期日期');
      if (start.date < status.businessDate ||
          (status.origin === 'SCHEDULED_SYNC' && start.date === status.businessDate && start.minute < 23 * 60 + 25)) {
        add('E005', '執行時間早於合理的排程視窗');
      }
    }
    if (status.origin !== 'SCHEDULED_SYNC') add('E001', '僅有手動或未驗證紀錄，不能證明自動排程已執行');
    if (status.status === 'SUCCESS' || status.status === 'NO_CHANGE') {
      if (Object.values(status.stages).some(value => value !== 'VERIFIED') ||
          status.pendingCount !== 0 || status.errorCodes.length !== 0) add('E005', '成功狀態與階段驗證結果矛盾');
    } else {
      add('E009', '同步仍有失敗或未完成項目');
      for (const code of status.errorCodes) add(code, '同步端已記錄此錯誤');
    }
  }
  if (!equivalent(status.counts, { articles: data.knowledge.articles.length, questions: data.questions.questions.length }) ||
      !equivalent(status.dataBlobSha, data.hashes)) {
    add('E009', '同步紀錄中的資料版本與目前 main 資料不一致');
  }
  return { expectedDate: expected, issues };
}

// 只連線至固定的公開本站，拒絕重新導向；重試部署查詢而不重複提交。
async function fetchJson(file, fetcher = fetch) {
  const response = await fetcher(SITE + file + '?health=' + Date.now(), {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { 'Accept': 'application/json', 'Cache-Control': 'no-cache' }
  });
  if (!response.ok) throw new Error('HTTP');
  return response.json();
}
export async function checkDeployment(data, status, { fetcher = fetch, retries = 2, delayMs = 15_000 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const [knowledge, questions, publishedStatus] = await Promise.all(
        ['knowledge.json', 'questions.json', 'sync-status.json'].map(file => fetchJson(file, fetcher))
      );
      const validation = validateData(knowledge, questions);
      if (validation.ok && equivalent(knowledge, data.knowledge) &&
          equivalent(questions, data.questions) && equivalent(publishedStatus, status)) {
        return { ok: true, attempts: attempt + 1 };
      }
    } catch { /* 不把未知遠端回應或隱私資料輸出到公開日誌。 */ }
    if (attempt < retries) await new Promise(done => setTimeout(done, delayMs));
  }
  return { ok: false, attempts: retries + 1, code: 'E008' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = '.';
  const now = new Date();
  let data, status;
  try { data = await loadData(root); }
  catch { console.error('E005: GitHub 知識庫或題庫無法讀取／解析'); process.exit(1); }
  const dataCheck = validateData(data.knowledge, data.questions);
  if (!dataCheck.ok) { console.log(JSON.stringify(dataCheck, null, 2)); process.exit(1); }
  try { status = JSON.parse(await readFile(resolve(root, 'sync-status.json'), 'utf8')); }
  catch { console.error('E001: 缺少可解析的同步執行紀錄'); process.exit(1); }
  const heartbeat = validateHeartbeat(status, data, now);
  const deployment = await checkDeployment(data, status);
  const report = { checkedAt: now.toISOString(), counts: dataCheck.counts, expectedBusinessDate: heartbeat.expectedDate,
    heartbeatVerified: heartbeat.issues.length === 0, issues: heartbeat.issues,
    pagesVerified: deployment.ok, deploymentAttempts: deployment.attempts };
  if (!deployment.ok) report.issues.push({ code: 'E008', reason: 'GitHub Pages 無法讀取或尚未部署相同資料' });
  console.log(JSON.stringify(report, null, 2));
  if (report.issues.length) process.exitCode = 1;
}
