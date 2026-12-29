'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { CodeQuota, parseQuotaConfig } = require('../src/server/codeQuota');

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2027-01-10T06:00:00Z');

function makeQuota(overrides = {}) {
  let now = START;
  const files = new Map();
  const fsImpl = {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: (f, data) => files.set(f, data),
    renameSync: (a, b) => { files.set(b, files.get(a)); files.delete(a); },
    mkdirSync: () => {},
  };
  const quota = new CodeQuota({
    file: '/home/quota.json', hashKey: 'secret', freeDailyCodes: 2,
    now: () => now, fsImpl, logger: { log() {}, error() {}, warn() {} }, ...overrides,
  });
  return { quota, files, fsImpl, advance: (ms) => { now += ms; }, now: () => now };
}

function activePass(quota, token = 'token-a', days = 30, now = START) {
  const key = quota.passKey(token);
  quota.recordPass(key, { expiresAt: now + days * DAY, active: true });
  return key;
}

test('free: 2 codes a day per WhatsApp number, then a limit', () => {
  const { quota } = makeQuota();
  assert.deepStrictEqual(quota.admit({ number: '60123456789' }), { ok: true, kind: 'free' });
  assert.deepStrictEqual(quota.admit({ number: '60123456789' }), { ok: true, kind: 'free' });
  assert.deepStrictEqual(quota.admit({ number: '60123456789' }), { ok: false, reason: 'free-limit', limit: 2 });
  // Another number has its own two.
  assert.strictEqual(quota.admit({ number: '919876543210' }).ok, true);
});

test('free codes reset at 00:00 UTC, for every country', () => {
  const { quota, advance } = makeQuota();
  quota.admit({ number: '1' + '5551234567' });
  quota.admit({ number: '1' + '5551234567' });
  assert.strictEqual(quota.admit({ number: '15551234567' }).ok, false);
  advance(13 * 60 * 60 * 1000); // 19:00 UTC: past midnight in India, not in UTC
  assert.strictEqual(quota.admit({ number: '15551234567' }).ok, false);
  advance(6 * 60 * 60 * 1000); // 01:00 UTC the next day
  assert.strictEqual(quota.admit({ number: '15551234567' }).ok, true);
});

test('no free limit while FREE_DAILY_CODES is off', () => {
  const { quota } = makeQuota({ freeDailyCodes: null });
  for (let i = 0; i < 10; i++) assert.deepStrictEqual(quota.admit({ number: '628111' }), { ok: true, kind: 'unlimited' });
});

test('pass: 20 codes a day, then a pass limit', () => {
  const { quota } = makeQuota();
  const key = activePass(quota);
  for (let i = 0; i < 20; i++) assert.strictEqual(quota.admit({ number: '628111222', passKey: key }).kind, 'pass');
  assert.deepStrictEqual(quota.admit({ number: '628111222', passKey: key }), { ok: false, reason: 'pass-limit', limit: 20 });
  assert.strictEqual(quota.passStatus(key).leftToday, 0);
});

test('pass: works on 2 WhatsApp numbers; a third number only gets free codes', () => {
  const { quota } = makeQuota();
  const key = activePass(quota);
  assert.strictEqual(quota.admit({ number: '601111', passKey: key }).kind, 'pass');
  assert.strictEqual(quota.admit({ number: '602222', passKey: key }).kind, 'pass');
  assert.strictEqual(quota.admit({ number: '601111', passKey: key }).kind, 'pass');
  assert.strictEqual(quota.admit({ number: '603333', passKey: key }).kind, 'free');
  assert.strictEqual(quota.admit({ number: '603333', passKey: key }).kind, 'free');
  assert.strictEqual(quota.admit({ number: '603333', passKey: key }).reason, 'free-limit');
  // The 20 a day are shared by both numbers.
  assert.strictEqual(quota.passStatus(key).usedToday, 3);
  assert.strictEqual(quota.passStatus(key).numbersUsed, 2);
});

test('expired or refunded passes give free codes only', () => {
  const { quota, advance } = makeQuota();
  const key = activePass(quota, 'short', 1);
  advance(2 * DAY);
  assert.strictEqual(quota.admit({ number: '601', passKey: key }).kind, 'free');
  const refunded = quota.passKey('refunded');
  quota.recordPass(refunded, { expiresAt: START + 20 * DAY, active: false });
  assert.strictEqual(quota.passStatus(refunded).active, false);
  assert.strictEqual(quota.admit({ number: '602', passKey: refunded }).kind, 'free');
});

test('a top-up keeps the numbers and today\'s count of the pass it extends', () => {
  const { quota } = makeQuota();
  const first = activePass(quota, 'first');
  quota.admit({ number: '601', passKey: first });
  quota.admit({ number: '602', passKey: first });
  const second = quota.passKey('second');
  quota.recordPass(second, { expiresAt: START + 60 * DAY, active: true, linkedKey: first });
  assert.strictEqual(quota.passStatus(first), null);
  assert.strictEqual(quota.passStatus(second).numbersUsed, 2);
  assert.strictEqual(quota.passStatus(second).usedToday, 2);
  assert.strictEqual(quota.admit({ number: '603', passKey: second }).kind, 'free');
});

test('refund gives back a code that was not delivered', () => {
  const { quota } = makeQuota();
  quota.admit({ number: '601' });
  quota.admit({ number: '601' });
  quota.refund({ number: '601', kind: 'free' });
  assert.strictEqual(quota.admit({ number: '601' }).ok, true);
  const key = activePass(quota);
  quota.admit({ number: '601', passKey: key });
  quota.refund({ number: '601', passKey: key, kind: 'pass' });
  assert.strictEqual(quota.passStatus(key).usedToday, 0);
});

test('the limit notice is sent once per number a day', () => {
  const { quota, advance } = makeQuota();
  assert.strictEqual(quota.markNotified('601'), true);
  assert.strictEqual(quota.markNotified('601'), false);
  advance(DAY);
  assert.strictEqual(quota.markNotified('601'), true);
});

test('counts survive a restart, and numbers and tokens are stored only as hashes', () => {
  const { quota, files, fsImpl, now } = makeQuota();
  const key = activePass(quota, 'very-secret-purchase-token');
  quota.admit({ number: '60123456789', passKey: key });
  quota.admit({ number: '919876543210' });
  quota.flush();
  const saved = files.get('/home/quota.json');
  assert.ok(!saved.includes('60123456789') && !saved.includes('919876543210'));
  assert.ok(!saved.includes('very-secret-purchase-token'));
  const again = new CodeQuota({
    file: '/home/quota.json', hashKey: 'secret', freeDailyCodes: 2, now, fsImpl, logger: { log() {}, error() {} },
  });
  assert.strictEqual(again.passStatus(key).usedToday, 1);
  again.admit({ number: '919876543210' });
  assert.strictEqual(again.admit({ number: '919876543210' }).reason, 'free-limit');
});

test('settings: the free limit is off unless FREE_DAILY_CODES is set', () => {
  assert.strictEqual(parseQuotaConfig({}).freeDailyCodes, null);
  assert.strictEqual(parseQuotaConfig({ FREE_DAILY_CODES: 'off' }).freeDailyCodes, null);
  const on = parseQuotaConfig({ FREE_DAILY_CODES: '2' });
  assert.strictEqual(on.freeDailyCodes, 2);
  assert.strictEqual(on.timeZone, 'UTC');
  assert.strictEqual(on.passDailyCodes, 20);
  assert.strictEqual(on.passNumbers, 2);
});
