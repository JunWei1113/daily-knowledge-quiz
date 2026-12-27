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

// 代碼只有一筆，但不同原因與不同層次保留；同時出現時 ERROR 優先。
export function mergeIssues(...groups) {
  const unique = new Map();
  for (const group of groups) for (const issue of group) {
    const current = unique.get(issue.code) ?? {
      code: issue.code, severity: 'WARNING', reasons: [], layers: []
    };
    if (issue.severity !== 'WARNING') current.severity = 'ERROR';
    const reasons = issue.reasons ?? [issue.reason];
    const layers = issue.layers ?? [issue.layer ?? 'DAILY'];
    for (const reason of reasons) if (!current.reasons.includes(reason)) current.reasons.push(reason);
    for (const layer of layers) if (!current.layers.includes(layer)) current.layers.push(layer);
    unique.set(issue.code, current);
  }
  return [...unique.values()].sort((a, b) => a.code.localeCompare(b.code)).map(issue => ({
    ...issue, reason: issue.reasons.join('；'), layers: issue.layers.sort()
  }));
}

const v1Keys = ['schemaVersion', 'businessDate', 'checkedAt', 'origin', 'status', 'stages',
  'counts', 'pendingCount', 'errorCodes', 'dataBlobSha'];
const v2Keys = [...v1Keys, 'dailyPendingCount', 'historicalPendingCount',
  'dailyErrorCodes', 'historicalErrorCodes'];
const validCodes = value => Array.isArray(value) && value.every(errorCode);
const uniqueCodes = codes => [...new Set(codes)].sort();
const historicalCode = value => value === 'E009' || value === 'E010';

export function validateHeartbeat(status, data, now = new Date()) {
  const dailyIssues = [], historicalWarnings = [];
  const daily = (code, reason) => dailyIssues.push({ code, reason, severity: 'ERROR', layer: 'DAILY' });
  const history = (code, reason) => historicalWarnings.push({ code, reason, severity: 'WARNING', layer: 'HISTORICAL' });
  const expected = expectedDate(now);
  const version = status?.schemaVersion;
  // 舊 v1 不知道待辦屬於哪一層，不能依同一代碼猜測是歷史警告。
  let historicalQuality = 'UNCLASSIFIED';
  const result = () => ({
    expectedDate: expected, dailyIssues: mergeIssues(dailyIssues),
    historicalWarnings: mergeIssues(historicalWarnings), historicalQuality,
    issues: mergeIssues(dailyIssues, historicalWarnings)
  });
  if ((version !== 1 && version !== 2) ||
      !keysMatch(status, version === 2 ? v2Keys : v1Keys) ||
      !allowedStatuses.includes(status.status) ||
      !keysMatch(status.stages, ['dailyShare', 'spacePage', 'dataValidation']) ||
      !Object.values(status.stages).every(value => stageValues.includes(value)) ||
      !keysMatch(status.counts, ['articles', 'questions']) || !Object.values(status.counts).every(natural) ||
      !keysMatch(status.dataBlobSha, ['knowledge', 'questions']) || !Object.values(status.dataBlobSha).every(hash) ||
      !validCodes(status.errorCodes) ||
      !['SCHEDULED_SYNC', 'MANUAL_REPAIR', 'UNVERIFIED'].includes(status.origin)) {
    daily('E005', '同步狀態格式不合法；只容許公開欄位');
    return result();
  }
  if (version === 2) {
    const countsValid = status.status === 'NOT_RUN'
      ? status.dailyPendingCount === null && status.historicalPendingCount === null
      : natural(status.dailyPendingCount) && natural(status.historicalPendingCount) &&
        natural(status.dailyPendingCount + status.historicalPendingCount) &&
        status.pendingCount === status.dailyPendingCount + status.historicalPendingCount;
    if (!countsValid || !validCodes(status.dailyErrorCodes) || !validCodes(status.historicalErrorCodes) ||
        !status.historicalErrorCodes.every(historicalCode) ||
        !equivalent(uniqueCodes(status.errorCodes), uniqueCodes([...status.dailyErrorCodes, ...status.historicalErrorCodes])) ||
        (status.status !== 'NOT_RUN' &&
          ((status.historicalPendingCount > 0) !== (status.historicalErrorCodes.length > 0) ||
          (status.dailyPendingCount > 0 && status.dailyErrorCodes.length === 0))) ||
        (status.status === 'NOT_RUN' && status.historicalErrorCodes.length > 0)) {
      daily('E005', '雙層待補數與錯誤代碼不一致，或歷史代碼超出允許範圍');
      return result();
    }
    if (status.status !== 'NOT_RUN') {
      historicalQuality = status.historicalPendingCount > 0 ? 'PENDING' : 'CLEAR';
      for (const code of uniqueCodes(status.historicalErrorCodes)) history(code, '同步端已記錄歷史資料品質待辦');
    }
  }
  // 無執行證據不等於資料有錯；手動補登也不能冒充自動排程。
  if (status.status === 'NOT_RUN') {
    if (status.origin !== 'UNVERIFIED' || status.businessDate !== null || status.checkedAt !== null || status.pendingCount !== null)
      daily('E005', '未執行狀態不得包含執行日期、時間或待補資訊');
    daily('E001', '找不到已驗證的同步執行紀錄');
    for (const code of uniqueCodes(status.errorCodes)) daily(code, '同步端已記錄此錯誤');
  } else {
    const timestamp = typeof status.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(status.checkedAt)
      ? new Date(status.checkedAt) : null;
    if (!isDate(status.businessDate) || !timestamp || Number.isNaN(timestamp.valueOf()) ||
        timestamp > now || status.businessDate > taipeiClock(now).date || !natural(status.pendingCount)) {
      daily('E005', '執行日期、時間或待補筆數不合法');
    } else {
      const start = taipeiClock(timestamp);
      if (status.businessDate < expected) daily('E001', '最近同步紀錄早於預期日期');
      if (start.date < status.businessDate ||
          (status.origin === 'SCHEDULED_SYNC' && start.date === status.businessDate && start.minute < 23 * 60 + 25)) {
        daily('E005', '執行時間早於合理的排程視窗');
      }
    }
    if (status.origin !== 'SCHEDULED_SYNC') daily('E001', '僅有手動或未驗證紀錄，不能證明自動排程已執行');
    const stagesVerified = Object.values(status.stages).every(value => value === 'VERIFIED');
    if (status.status === 'SUCCESS' || status.status === 'NO_CHANGE') {
      if (!stagesVerified || status.pendingCount !== 0 || status.errorCodes.length !== 0)
        daily('E005', '成功狀態與階段驗證結果矛盾');
      if (version === 1 && status.pendingCount === 0 && status.errorCodes.length === 0 && stagesVerified)
        historicalQuality = 'CLEAR';
    } else if (version === 1) {
      daily('E009', '舊版未分類同步仍有失敗或未完成項目');
      for (const code of uniqueCodes(status.errorCodes)) daily(code, '同步端已記錄此錯誤');
    } else {
      for (const code of uniqueCodes(status.dailyErrorCodes)) daily(code, '同步端已記錄每日同步錯誤');
      if (!stagesVerified && status.dailyErrorCodes.length === 0)
        daily('E005', '每日階段未驗證但未宣告日常錯誤');
      if (!stagesVerified) daily('E009', '每日分享、正式百科或資料驗證階段未通過');
      if (status.status === 'FAILED') daily('E009', '同步端已宣告失敗');
      if (status.errorCodes.length === 0) daily('E005', '失敗或部分完成狀態未宣告錯誤');
      // 唯有明示歷史累積、日常無待辦／錯誤、全部階段 VERIFIED 的 PARTIAL，
      // 並經後續每日時效、來源、版本及部署檢查通過時，日常健康才可為真。
      const historyOnly = status.status === 'PARTIAL' && stagesVerified &&
        status.dailyPendingCount === 0 && status.dailyErrorCodes.length === 0 &&
        status.historicalPendingCount > 0;
      if (!historyOnly) daily('E009', '同步仍有每日失敗或未完成項目');
    }
  }
  if (!equivalent(status.counts, { articles: data.knowledge.articles.length, questions: data.questions.questions.length }) ||
      !equivalent(status.dataBlobSha, data.hashes)) {
    daily('E009', '同步紀錄中的資料版本與目前 main 資料不一致');
  }
  return result();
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

// 可在測試注入公開 fetcher；CLI 與測試使用相同入口，不會寫入任何資料。
export async function buildHealthReport(data, status, { now = new Date(), fetcher, retries, delayMs } = {}) {
  const dataCheck = validateData(data.knowledge, data.questions);
  let heartbeat = {
    expectedDate: expectedDate(now), dailyIssues: [], historicalWarnings: [], historicalQuality: 'UNCLASSIFIED'
  };
  let deployment = { ok: false, attempts: 0 };
  // 狀態值只輸出固定白名單，未知狀態不回顯原文字。
  const syncStatus = allowedStatuses.includes(status?.status) ? status.status : 'UNVERIFIED';
  if (dataCheck.ok) {
    heartbeat = validateHeartbeat(status, data, now);
    deployment = await checkDeployment(data, status, { fetcher, retries, delayMs });
  }
  const dataIssues = dataCheck.errors.map(issue => ({
    code: issue.code, severity: 'ERROR', layer: 'DAILY', reason: issue.reason
  }));
  const deploymentIssues = dataCheck.ok && !deployment.ok ? [{
    code: 'E008', severity: 'ERROR', layer: 'DAILY', reason: 'GitHub Pages 無法讀取或尚未部署相同資料'
  }] : [];
  const dailyIssues = mergeIssues(dataIssues, heartbeat.dailyIssues, deploymentIssues);
  const historicalWarnings = heartbeat.historicalWarnings;
  const dailyHealthVerified = dailyIssues.length === 0;
  const historicalQuality = heartbeat.historicalQuality;
  const issues = mergeIssues(dailyIssues, historicalWarnings);
  return {
    checkedAt: now.toISOString(), counts: dataCheck.counts, expectedBusinessDate: heartbeat.expectedDate,
    syncStatus, overallStatus: !dailyHealthVerified ? 'FAILED' :
      historicalQuality === 'PENDING' ? 'PARTIAL' : syncStatus,
    // heartbeatVerified 保留原有嚴格意義：僅全部無待辦且每日健康通過才為真。
    heartbeatVerified: dailyHealthVerified && issues.length === 0,
    dailyHealthVerified, historicalQuality, dailyIssues, historicalWarnings, issues,
    pendingCount: natural(status?.pendingCount) ? status.pendingCount : null,
    pagesVerified: deployment.ok, deploymentAttempts: deployment.attempts
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = '.';
  let data, status;
  try { data = await loadData(root); }
  catch { console.error('E005: GitHub 知識庫或題庫無法讀取／解析'); process.exit(1); }
  try { status = JSON.parse(await readFile(resolve(root, 'sync-status.json'), 'utf8')); }
  catch { console.error('E001: 缺少可解析的同步執行紀錄'); process.exit(1); }
  const report = await buildHealthReport(data, status);
  console.log(JSON.stringify(report, null, 2));
  if (!report.dailyHealthVerified) process.exitCode = 1;
}
