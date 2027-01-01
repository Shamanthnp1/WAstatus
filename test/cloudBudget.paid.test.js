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

test('CLOUD_PAID_MESSAGES is off unless set to "on"', () => {
  assert.strictEqual(parseBudgetConfig({}).paidMessages, false);
  assert.strictEqual(parseBudgetConfig({ CLOUD_PAID_MESSAGES: 'yes' }).paidMessages, false);
  assert.strictEqual(parseBudgetConfig({ CLOUD_PAID_MESSAGES: ' ON ' }).paidMessages, true);
  assert.strictEqual(parseBudgetConfig({ CLOUD_MONTHLY_MESSAGE_BUDGET: '3000' }).monthlyLimit, 3000);
});

test('without paid messages, the first billed message pauses the line', () => {
  const { b, logs } = budget({ monthlyLimit: 3000 });
  assert.strictEqual(b.canSpend(1), true);
  b.markBillable();
  assert.strictEqual(b.canSpend(1), false);
  assert.strictEqual(b.pausedReason(), 'Meta reported a billable message');
  assert.match(logs.at(-1), /paused until next month/);
});

test('with paid messages, billing goes on up to the monthly budget', () => {
  const { b, logs } = budget({ monthlyLimit: 1002, paidMessages: true });
  for (let i = 0; i < 1000; i++) b.recordSend('+6281234567890');
  b.markBillable();
  assert.match(logs.at(-1), /Paid messages are on, up to the monthly budget of 1002/);
  assert.strictEqual(b.canSpend(1), true);
  assert.strictEqual(b.pausedReason(), null);
  b.recordSend('+6281234567890');
  b.recordSend('+6281234567890');
  assert.strictEqual(b.canSpend(1), false);
  assert.strictEqual(b.pausedReason(), 'monthly budget of 1002 messages used');
});
