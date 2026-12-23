'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { CURRENT_APP_VERSION, isOutdatedAppVersion } = require('../src/server/mobileUpload');

test('apps before 1.1.2 send no version header and count as outdated', () => {
  assert.strictEqual(isOutdatedAppVersion(undefined), true);
  assert.strictEqual(isOutdatedAppVersion(''), true);
});

test('versions below the current one are outdated', () => {
  assert.strictEqual(isOutdatedAppVersion('1.1.1'), true);
  assert.strictEqual(isOutdatedAppVersion('1.0.9'), true);
  assert.strictEqual(isOutdatedAppVersion('0.9.0'), true);
});

test('the current version and newer ones are not outdated', () => {
  assert.strictEqual(CURRENT_APP_VERSION, '1.1.2');
  assert.strictEqual(isOutdatedAppVersion('1.1.2'), false);
  assert.strictEqual(isOutdatedAppVersion(' 1.1.2 '), false);
  assert.strictEqual(isOutdatedAppVersion('1.1.10'), false);
  assert.strictEqual(isOutdatedAppVersion('1.2.0'), false);
  assert.strictEqual(isOutdatedAppVersion('2.0.0'), false);
});

test('a malformed header counts as outdated', () => {
  assert.strictEqual(isOutdatedAppVersion('1.2'), true);
  assert.strictEqual(isOutdatedAppVersion('latest'), true);
  assert.strictEqual(isOutdatedAppVersion('1.2.0-beta'), true);
});
