import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadData, validateData, blobSha } from '../scripts/validate-data.mjs';
import { expectedDate, validateHeartbeat, checkDeployment, buildHealthReport, mergeIssues } from '../scripts/check-sync.mjs';

const data = await loadData();
const baselineStatus = JSON.parse(await readFile('sync-status.json', 'utf8'));
const fresh = () => structuredClone(data);
const now = new Date('2026-12-25T00:00:00Z'); // 台灣 12/25 08:00
const success = () => ({
  schemaVersion: 1, businessDate: '2026-12-24', checkedAt: '2026-12-24T23:35:00+08:00',
  origin: 'SCHEDULED_SYNC', status: 'SUCCESS',
  stages: { dailyShare: 'VERIFIED', spacePage: 'VERIFIED', dataValidation: 'VERIFIED' },
  counts: { articles: data.knowledge.articles.length, questions: data.questions.questions.length },
  pendingCount: 0, errorCodes: [], dataBlobSha: data.hashes
});

test('正式資料與 Git blob SHA', () => {
  assert.equal(validateData(data.knowledge, data.questions).ok, true);
  assert.equal(blobSha(Buffer.from('test\n')), '9daeafb9864cf43055ae93beb0afd6c7d144bfa4');
});
test('重複 ID、正解索引不合法', () => {
  const d = fresh();
  d.questions.questions[1].id = d.questions.questions[0].id;
  d.questions.questions[0].correctIndex = 3;
  assert.equal(validateData(d.knowledge, d.questions).ok, false);
});
test('字面重複、孤兒文章及錯誤關聯', () => {
  const d = fresh();
  d.questions.questions.forEach(q => { if (q.knowledgeId === d.knowledge.articles[0].id) q.knowledgeId = 'K99999'; });
  d.questions.questions[1].question = d.questions.questions[0].question + '！';
  const result = validateData(d.knowledge, d.questions);
  assert.ok(result.errors.some(e => e.code === 'E004'));
  assert.ok(result.errors.some(e => e.code === 'E009'));
  assert.ok(result.errors.some(e => e.code === 'E005'));
});
test('歷史保護：禁止刪除舊題或修改既有答案', () => {
  const d = fresh();
  d.questions.questions.pop();
  d.questions.questions[0].correctIndex = (d.questions.questions[0].correctIndex + 1) % 3;
  const result = validateData(d.knowledge, d.questions, data);
  assert.ok(result.errors.some(e => e.code === 'E009'));
  assert.ok(result.errors.some(e => e.code === 'E005'));
});
test('私密來源網址被拒絕', () => {
  const d = fresh();
  d.knowledge.articles[0].sources.push({ title: '測試', url: 'https://chatgpt.com/private/example' });
  assert.ok(validateData(d.knowledge, d.questions).errors.some(e => e.code === 'E010'));
});
test('台灣日期與部署寬限期', () => {
  assert.equal(expectedDate(new Date('2026-12-24T16:14:59Z')), '2026-12-23');
  assert.equal(expectedDate(new Date('2026-12-24T16:15:00Z')), '2026-12-24');
});
test('已驗證的正常同步或正常無新增', () => {
  assert.deepEqual(validateHeartbeat(success(), data, now).issues, []);
  const s = success(); s.status = 'NO_CHANGE';
  assert.deepEqual(validateHeartbeat(s, data, now).issues, []);
});
test('未執行、過期和手動補登不冒充自動成功', () => {
  const missing = { ...success(), status: 'NOT_RUN', origin: 'UNVERIFIED', checkedAt: null,
    businessDate: null, pendingCount: null, errorCodes: ['E001'] };
  assert.ok(validateHeartbeat(missing, data, now).issues.some(e => e.code === 'E001'));
  const old = { ...success(), businessDate: '2026-12-23', checkedAt: '2026-12-23T23:35:00+08:00' };
  assert.ok(validateHeartbeat(old, data, now).issues.some(e => e.code === 'E001'));
  assert.ok(validateHeartbeat({ ...success(), origin: 'MANUAL_REPAIR' }, data, now).issues.some(e => e.code === 'E001'));
});
test('假成功、部分失敗、版本衝突及隱私欄位', () => {
  for (const s of [
    { ...success(), pendingCount: 1 },
    { ...success(), status: 'PARTIAL', errorCodes: ['E002'] },
    { ...success(), dataBlobSha: { ...data.hashes, knowledge: '0'.repeat(40) } },
    { ...success(), privateDetail: 'not allowed' }
  ]) assert.ok(validateHeartbeat(s, data, now).issues.length);
});
test('公開 Pages 一致才算部署完成；延遲只重試讀取', async () => {
  let calls = 0;
  const fetcher = async url => {
    const path = new URL(url).pathname;
    calls++;
    const value = path.endsWith('knowledge.json') ? data.knowledge :
      path.endsWith('questions.json') ? data.questions : baselineStatus;
    return { ok: true, json: async () => structuredClone(value) };
  };
  assert.deepEqual(await checkDeployment(data, baselineStatus, { fetcher, retries: 0 }), { ok: true, attempts: 1 });
  assert.equal(calls, 3);
  const mismatch = async () => ({ ok: true, json: async () => ({}) });
  assert.deepEqual(await checkDeployment(data, baselineStatus, { fetcher: mismatch, retries: 1, delayMs: 0 }), { ok: false, attempts: 2, code: 'E008' });
});

const v2 = () => ({
  ...success(), schemaVersion: 2,
  dailyPendingCount: 0, historicalPendingCount: 0,
  dailyErrorCodes: [], historicalErrorCodes: []
});
const partial = () => ({
  ...v2(), status: 'PARTIAL', pendingCount: 2, historicalPendingCount: 2,
  errorCodes: ['E009', 'E010'], historicalErrorCodes: ['E009', 'E010']
});
const matchingFetch = (status, d = data) => async url => {
  assert.equal(new URL(url).origin, 'https://junwei1113.github.io');
  const pathname = new URL(url).pathname;
  return { ok: true, json: async () => structuredClone(pathname.endsWith('knowledge.json') ?
    d.knowledge : pathname.endsWith('questions.json') ? d.questions : status) };
};
const reportFor = (status, d = data) => buildHealthReport(d, status, {
  now, fetcher: matchingFetch(status, d), retries: 0
});

test('v2 SUCCESS、NO_CHANGE 雙層皆無待辦', async () => {
  for (const status of [v2(), { ...v2(), status: 'NO_CHANGE' }]) {
    const report = await reportFor(status);
    assert.equal(report.dailyHealthVerified, true);
    assert.equal(report.heartbeatVerified, true);
    assert.equal(report.historicalQuality, 'CLEAR');
    assert.deepEqual(report.issues, []);
    assert.equal(report.overallStatus, status.status);
  }
});

test('v2 歷史獨占 PARTIAL：每日健康與 Pages 通過，但整體仍 PARTIAL', async () => {
  const report = await reportFor(partial());
  assert.equal(report.syncStatus, 'PARTIAL');
  assert.equal(report.overallStatus, 'PARTIAL');
  assert.equal(report.dailyHealthVerified, true);
  assert.equal(report.heartbeatVerified, false);
  assert.equal(report.pagesVerified, true);
  assert.equal(report.historicalQuality, 'PENDING');
  assert.equal(report.pendingCount, 2);
  assert.deepEqual(report.dailyIssues, []);
  assert.deepEqual(report.historicalWarnings.map(x => x.code), ['E009', 'E010']);
  assert.ok(report.historicalWarnings.every(x => x.severity === 'WARNING'));
});

test('舊 v1 狀態 PARTIAL 不會以錯誤碼猜測歷史而降級', async () => {
  const report = await reportFor({ ...success(), status: 'PARTIAL', pendingCount: 2,
    errorCodes: ['E009', 'E010', 'E009'] });
  assert.equal(report.dailyHealthVerified, false);
  assert.equal(report.historicalQuality, 'UNCLASSIFIED');
  assert.deepEqual(report.dailyIssues.map(x => x.code), ['E009', 'E010']);
  assert.equal(report.dailyIssues[0].reasons.length, 2);
});

test('v2 錯誤代碼及待辦合計不一致不得被當作歷史警告', async () => {
  for (const status of [
    { ...partial(), historicalPendingCount: 3 },
    { ...partial(), historicalPendingCount: -1 },
    { ...partial(), dailyPendingCount: 1, historicalPendingCount: 1 },
    { ...partial(), historicalErrorCodes: [] },
    { ...partial(), historicalPendingCount: 0, pendingCount: 0 },
    { ...partial(), errorCodes: ['E009'] },
    { ...partial(), errorCodes: ['E009', 'E010', 'E005'] },
    { ...partial(), historicalErrorCodes: ['E005'], errorCodes: ['E005'] },
    { ...partial(), privateDetail: 'not allowed' },
    { ...partial(), schemaVersion: 3 },
    { ...partial(), status: 'UNKNOWN' },
    { ...partial(), status: 'SUCCESS' },
    { ...partial(), status: 'NO_CHANGE' }
  ]) {
    const report = await reportFor(status);
    assert.equal(report.dailyHealthVerified, false);
    assert.ok(report.dailyIssues.some(x => x.code === 'E005'));
  }
});

test('同碼跨層合併保留原因，最高嚴重度 ERROR；合法重複輸入不增加輸出筆數', async () => {
  const status = { ...partial(), errorCodes: ['E010', 'E009', 'E009'],
    historicalErrorCodes: ['E009', 'E009', 'E010'] };
  const report = await reportFor(status);
  assert.equal(report.dailyHealthVerified, true);
  assert.deepEqual(report.issues.map(x => x.code), ['E009', 'E010']);
  const both = { ...status, dailyErrorCodes: ['E009'], dailyPendingCount: 1, pendingCount: 3 };
  const failed = await reportFor(both);
  assert.equal(failed.dailyHealthVerified, false);
  const merged = failed.issues.find(x => x.code === 'E009');
  assert.equal(merged.severity, 'ERROR');
  assert.deepEqual(merged.layers, ['DAILY', 'HISTORICAL']);
  assert.ok(merged.reasons.length >= 3);
  assert.equal(failed.issues.filter(x => x.code === 'E009').length, 1);
  assert.deepEqual(mergeIssues([]), []);
});

test('v2 每日缺漏、FAILED 或任一階段未驗證絕不降級', async () => {
  const invalidStages = ['dailyShare', 'spacePage', 'dataValidation'];
  const states = [
    { ...partial(), status: 'FAILED' },
    { ...v2(), status: 'PARTIAL', errorCodes: ['E003'], dailyErrorCodes: ['E003'] },
    { ...partial(), dailyPendingCount: 1, pendingCount: 3,
      errorCodes: ['E003', 'E009', 'E010'], dailyErrorCodes: ['E003'] },
    ...invalidStages.map(key => ({ ...partial(), stages: { ...partial().stages, [key]: 'FAILED' } })),
    ...invalidStages.map(key => ({ ...partial(), stages: { ...partial().stages, [key]: 'UNVERIFIED' } }))
  ];
  for (const status of states) {
    const report = await reportFor(status);
    assert.equal(report.dailyHealthVerified, false);
    assert.equal(report.overallStatus, 'FAILED');
  }
});

test('v2 過期、手動補登、未驗證、未執行、非排程視窗不能證明每日健康', async () => {
  for (const status of [
    { ...partial(), businessDate: '2026-12-23', checkedAt: '2026-12-23T23:35:00+08:00' },
    { ...partial(), origin: 'MANUAL_REPAIR' },
    { ...partial(), origin: 'UNVERIFIED' },
    { ...partial(), checkedAt: '2026-12-24T23:24:59+08:00' },
    { ...partial(), checkedAt: '2026-12-25T08:01:00+08:00' },
    { ...v2(), status: 'NOT_RUN', origin: 'UNVERIFIED', checkedAt: null, businessDate: null,
      pendingCount: null, dailyPendingCount: null, historicalPendingCount: null,
      dailyErrorCodes: ['E001'], errorCodes: ['E001'] }
  ]) assert.equal((await reportFor(status)).dailyHealthVerified, false);
});

test('v2 有實際版本或計數不一致時，同碼歷史警告仍不能隱藏每日錯誤', async () => {
  for (const status of [
    { ...partial(), counts: { ...partial().counts, articles: 0 } },
    { ...partial(), dataBlobSha: { ...data.hashes, questions: '0'.repeat(40) } }
  ]) {
    const report = await reportFor(status);
    assert.equal(report.dailyHealthVerified, false);
    assert.equal(report.issues.find(x => x.code === 'E009').severity, 'ERROR');
    assert.deepEqual(report.issues.find(x => x.code === 'E009').layers, ['DAILY', 'HISTORICAL']);
  }
});

test('實際資料驗證 E009/E010 屬於阻斷錯誤，不能依歷史碼降級', async () => {
  const d = fresh();
  d.questions.questions.forEach(q => {
    if (q.knowledgeId === d.knowledge.articles[0].id) q.knowledgeId = 'K99999';
  });
  d.knowledge.articles[0].sources.push({ title: '測試', url: 'https://chatgpt.com/private/example' });
  const report = await reportFor(partial(), d);
  assert.equal(report.dailyHealthVerified, false);
  assert.equal(report.deploymentAttempts, 0);
  assert.equal(report.dailyIssues.find(x => x.code === 'E009').severity, 'ERROR');
  assert.equal(report.dailyIssues.find(x => x.code === 'E010').severity, 'ERROR');
  assert.equal(JSON.stringify(report).includes('chatgpt.com/private/example'), false);
});

test('歷史 PARTIAL Pages 不一致仍重試完整三檔、最多三次然後阻斷', async () => {
  let calls = 0;
  const status = partial();
  const badFetch = async () => { calls++; return { ok: true, json: async () => ({}) }; };
  const failure = await buildHealthReport(data, status, { now, fetcher: badFetch, retries: 2, delayMs: 0 });
  assert.equal(calls, 9);
  assert.equal(failure.dailyHealthVerified, false);
  assert.equal(failure.pagesVerified, false);
  assert.equal(failure.deploymentAttempts, 3);
  assert.ok(failure.dailyIssues.some(x => x.code === 'E008'));
  let laterCalls = 0;
  const later = async url => ++laterCalls <= 3 ? badFetch() : matchingFetch(status)(url);
  const ok = await buildHealthReport(data, status, { now, fetcher: later, retries: 2, delayMs: 0 });
  assert.equal(ok.dailyHealthVerified, true);
  assert.equal(ok.overallStatus, 'PARTIAL');
  assert.equal(ok.deploymentAttempts, 2);
});

test('台灣跨日與延遲排程：寬限期內前晚仍適用，之後更新預期日期', () => {
  assert.equal(expectedDate(new Date('2026-12-24T16:00:00Z')), '2026-12-23');
  assert.equal(expectedDate(new Date('2026-12-24T16:14:59Z')), '2026-12-23');
  assert.equal(expectedDate(new Date('2026-12-24T16:15:00Z')), '2026-12-24');
  assert.equal(expectedDate(new Date('2026-12-25T03:50:00Z')), '2026-12-24');
  assert.deepEqual(validateHeartbeat(partial(), data, new Date('2026-12-25T03:50:00Z')).dailyIssues, []);
});

test('真實 CLI 入口：歷史單獨 PARTIAL exit 0；每日缺漏 exit 1；保留公開狀態原值', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'quiz-health-cli-'));
  try {
    await copyFile('knowledge.json', join(folder, 'knowledge.json'));
    await copyFile('questions.json', join(folder, 'questions.json'));
    // 只用合成的公開 fixture 模擬 Pages，真正執行與 workflow 相同的 Node CLI。
    const preload = join(folder, 'mock-pages.mjs');
    await writeFile(preload, `import { readFile } from 'node:fs/promises';
globalThis.fetch = async url => ({ ok: true, json: async () => JSON.parse(await readFile(new URL(url).pathname.split('/').pop(), 'utf8')) });`);
    const local = new Date(Date.now() + 8 * 3600_000);
    const businessDate = expectedDate(new Date());
    const checkedAt = new Date(businessDate + 'T15:30:00Z').toISOString();
    const status = { ...partial(), businessDate, checkedAt };
    assert.ok(checkedAt <= new Date().toISOString(), String(local));
    for (const fixture of [status, { ...status, origin: 'MANUAL_REPAIR' }]) {
      await writeFile(join(folder, 'sync-status.json'), JSON.stringify(fixture));
      const result = spawnSync(process.execPath,
        ['--import', preload, resolve('scripts/check-sync.mjs')], { cwd: folder, encoding: 'utf8' });
      assert.equal(result.status, fixture.origin === 'SCHEDULED_SYNC' ? 0 : 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.syncStatus, 'PARTIAL');
      assert.equal(report.historicalQuality, 'PENDING');
      assert.equal(report.dailyHealthVerified, fixture.origin === 'SCHEDULED_SYNC');
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
