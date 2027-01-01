'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { CloudBudget, parseBudgetConfig } = require('../src/server/cloudBudget');

// 10 Jan 2027, 12:00 India time.
const NOW = Date.parse('2027-01-10T06:30:00Z');

function budget(options = {}) {
  const fsImpl = {
    readFileSync() { throw new Error('no file'); },
    writeFileSync() {},
    renameSync() {},
    mkdirSync() {},
  };
  const logs = [];
  const logger = { log: (line) => logs.push(line), error: (line) => logs.push(line), warn() {} };
  const b = new CloudBudget({ file: 'usage.json', daily: 'off', now: () => NOW, fsImpl, logger, ...options });
  return { b, logs };
}

function send(b, count) {
  for (let i = 0; i < count; i++) b.recordSend('+6281234567890');
}

test('settings: paid messages off unless "on"; pass budget optional', () => {
  assert.strictEqual(parseBudgetConfig({}).paidMessages, false);
  assert.strictEqual(parseBudgetConfig({}).passMonthlyLimit, null);
  assert.strictEqual(parseBudgetConfig({ CLOUD_PAID_MESSAGES: 'yes' }).paidMessages, false);
  assert.strictEqual(parseBudgetConfig({ CLOUD_PAID_MESSAGES: ' ON ' }).paidMessages, true);
  assert.strictEqual(parseBudgetConfig({ CLOUD_PASS_MESSAGE_BUDGET: '3000' }).passMonthlyLimit, 3000);
});

test('without paid messages, everyone stops at the monthly budget and at the first bill', () => {
  const { b, logs } = budget({ monthlyLimit: 950, passMonthlyLimit: 3000 });
  send(b, 950);
  assert.strictEqual(b.canSpend(1), false);
  assert.strictEqual(b.canSpend(1, 0, { pass: true }), false);
  b.markBillable();
  assert.strictEqual(b.canSpend(0, 0, { pass: true }), false);
  assert.match(logs.at(-1), /paused until next month/);
});

test('with paid messages, free users stop at 950 and pass holders carry on to the pass budget', () => {
  const { b, logs } = budget({ monthlyLimit: 950, passMonthlyLimit: 1002, paidMessages: true });
  send(b, 950);
  assert.strictEqual(b.canSpend(1), false);
  assert.strictEqual(b.pausedReason(), 'monthly budget of 950 messages used');
  assert.strictEqual(b.canSpend(1, 0, { pass: true }), true);
  assert.strictEqual(b.pausedReason(0, { pass: true }), null);

  send(b, 50);
  b.markBillable();
  assert.match(logs.at(-1), /Free users stop; pass holders carry on up to 1002/);
  assert.strictEqual(b.canSpend(0), false, 'free users never use paid messages');
  assert.strictEqual(b.pausedReason(), 'Meta reported a billable message');
  assert.strictEqual(b.canSpend(2, 0, { pass: true }), true);
  assert.strictEqual(b.canSpend(3, 0, { pass: true }), false);
  send(b, 2);
  assert.strictEqual(b.pausedReason(0, { pass: true }), 'monthly budget of 1002 messages used');
});

test('paid messages without a pass budget give pass holders nothing extra', () => {
  const { b } = budget({ monthlyLimit: 950, paidMessages: true });
  send(b, 950);
  assert.strictEqual(b.canSpend(1, 0, { pass: true }), false);
});
