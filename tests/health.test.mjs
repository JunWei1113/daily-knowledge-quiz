import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadData, validateData, blobSha } from '../scripts/validate-data.mjs';
import { expectedDate, validateHeartbeat, checkDeployment } from '../scripts/check-sync.mjs';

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
