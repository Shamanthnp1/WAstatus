'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { createPlayBilling, summarizePurchase, PlayBillingError } = require('../src/server/playBilling');
const { CodeQuota } = require('../src/server/codeQuota');
const { createPassResolver, registerPassRoutes } = require('../src/server/passRoutes');

const NOW = Date.parse('2027-01-10T06:00:00Z');
const TOKEN = 'abcdefghij.klmnopqrstuvwxyz-0123456789_AAAA';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = {
  client_email: 'pass-checker@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.example/token',
};

function purchase({ state = 'SUBSCRIPTION_STATE_ACTIVE', days = 30, ack = false, product = 'pass_30_days', linked } = {}) {
  return {
    subscriptionState: state,
    acknowledgementState: ack ? 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' : 'ACKNOWLEDGEMENT_STATE_PENDING',
    latestOrderId: 'GPA.1234-5678-9012-34567',
    ...(linked ? { linkedPurchaseToken: linked } : {}),
    lineItems: [{ productId: product, expiryTime: new Date(NOW + days * 86400000).toISOString() }],
  };
}

// A stand-in for Google: sign-in, subscriptionsv2 and acknowledge.
function fakeGoogle(responses) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (String(url).startsWith('https://oauth2.example')) return json(200, { access_token: 'fake', expires_in: 3600 });
    if (String(url).endsWith(':acknowledge')) return json(200, {});
    const token = decodeURIComponent(String(url).split('/tokens/')[1]);
    const body = responses[token];
    return body ? json(200, body) : json(404, { error: { message: 'not found' } });
  };
  return { calls, fetchImpl };
}

function makeQuota() {
  return new CodeQuota({ file: null, hashKey: 'k', freeDailyCodes: 2, now: () => NOW, logger: { log() {}, error() {}, warn() {} } });
}

test('an active pass is confirmed and acknowledged once', async () => {
  const google = fakeGoogle({ [TOKEN]: purchase() });
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  const result = await billing.verifyPass(TOKEN);
  assert.strictEqual(result.active, true);
  assert.strictEqual(result.acknowledged, true);
  assert.strictEqual(google.calls.filter((c) => c.url.endsWith(':acknowledge')).length, 1);
  assert.ok(google.calls.some((c) => c.url.includes('/purchases/subscriptionsv2/tokens/')));
});

test('an already acknowledged pass is not acknowledged again', async () => {
  const google = fakeGoogle({ [TOKEN]: purchase({ ack: true }) });
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  await billing.verifyPass(TOKEN);
  assert.strictEqual(google.calls.filter((c) => c.url.endsWith(':acknowledge')).length, 0);
});

test('fake, pending, expired and other-product purchases are not active', async () => {
  assert.strictEqual(summarizePurchase(purchase({ state: 'SUBSCRIPTION_STATE_PENDING' }), NOW).active, false);
  assert.strictEqual(summarizePurchase(purchase({ state: 'SUBSCRIPTION_STATE_PENDING' }), NOW).pending, true);
  assert.strictEqual(summarizePurchase(purchase({ state: 'SUBSCRIPTION_STATE_EXPIRED' }), NOW).active, false);
  assert.strictEqual(summarizePurchase(purchase({ days: -1 }), NOW).active, false);
  assert.throws(() => summarizePurchase(purchase({ product: 'something_else' }), NOW), PlayBillingError);
  const google = fakeGoogle({});
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  await assert.rejects(billing.verifyPass(TOKEN), (err) => err.status === 422);
  await assert.rejects(billing.verifyPass('../../etc/passwd'), (err) => err.status === 400);
});

test('a top-up carries the pass over from the token it extends', async () => {
  const quota = makeQuota();
  const google = fakeGoogle({
    [TOKEN]: purchase(),
    [`${TOKEN}-topup`]: purchase({ days: 60, linked: TOKEN }),
  });
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  const resolver = createPassResolver({ billing, quota, now: () => NOW });
  const first = await resolver.resolve(TOKEN);
  quota.admit({ number: '601', passKey: first });
  const second = await resolver.resolve(`${TOKEN}-topup`);
  assert.notStrictEqual(second, first);
  assert.strictEqual(quota.passStatus(second).usedToday, 1);
  assert.strictEqual(quota.passStatus(second).numbersUsed, 1);
});

test('resolver: no pass header, a fake token or no billing means a free code', async () => {
  const quota = makeQuota();
  const google = fakeGoogle({});
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  const resolver = createPassResolver({ billing, quota, now: () => NOW, logger: { warn() {} } });
  assert.strictEqual(await resolver.resolve(undefined), null);
  assert.strictEqual(await resolver.resolve(TOKEN), null);
  const off = createPassResolver({ billing: null, quota, now: () => NOW });
  assert.strictEqual(await off.resolve(TOKEN), null);
});

test('resolver: a confirmed pass is reused for 6 hours, then checked again', async () => {
  let now = NOW;
  const quota = new CodeQuota({ file: null, hashKey: 'k', freeDailyCodes: 2, now: () => now, logger: { log() {} } });
  const google = fakeGoogle({ [TOKEN]: purchase({ ack: true }) });
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => now });
  const resolver = createPassResolver({ billing, quota, now: () => now });
  const checks = () => google.calls.filter((c) => c.url.includes('subscriptionsv2')).length;
  assert.ok(await resolver.resolve(TOKEN));
  assert.ok(await resolver.resolve(TOKEN));
  assert.strictEqual(checks(), 1);
  now += 7 * 60 * 60 * 1000;
  assert.ok(await resolver.resolve(TOKEN));
  assert.strictEqual(checks(), 2);
});

test('POST /api/mobile/pass reports the pass, and rejects unknown purchases', async () => {
  const quota = makeQuota();
  const google = fakeGoogle({ [TOKEN]: purchase() });
  const billing = createPlayBilling({ serviceAccount, fetchImpl: google.fetchImpl, now: () => NOW });
  const app = express();
  app.use(express.json());
  const resolver = createPassResolver({ billing, quota, now: () => NOW });
  const attached = [];
  const attachToCode = (code, key) => {
    attached.push([code, key]);
    return { expiresAt: '2027-01-10T06:15:00.000Z' };
  };
  registerPassRoutes(app, {
    limiter: (req, res, next) => next(), billing, quota, resolver, attachToCode, now: () => NOW, logger: { log() {}, error() {} },
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/mobile/pass`;
  try {
    // node:http with no keep-alive: Node's fetch leaves sockets that crash
    // the test runner's forced exit on Windows.
    const post = (body) => new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request(url, {
        method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(data);
    });
    const ok = await post({ purchaseToken: TOKEN });
    const status = await ok.json();
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(status.active, true);
    assert.strictEqual(status.leftToday, 20);
    assert.strictEqual(status.numbersLimit, 2);
    assert.strictEqual(status.checkedAt, undefined);
    assert.strictEqual((await post({ purchaseToken: `${TOKEN}-unknown` })).status, 422);
    assert.strictEqual((await post({ purchaseToken: 'short' })).status, 400);
    assert.strictEqual((await post({ purchaseToken: TOKEN, activationCode: 'bad code' })).status, 400);
    // The code on screen is moved onto the pass.
    const covered = await (await post({ purchaseToken: TOKEN, activationCode: 'abc123xyz' })).json();
    assert.deepStrictEqual(attached, [['ABC123XYZ', quota.passKey(TOKEN)]]);
    assert.deepStrictEqual(covered.code, { activationCode: 'ABC123XYZ', expiresAt: '2027-01-10T06:15:00.000Z' });
    // Refreshing a pass Google confirmed recently doesn't ask Google again,
    // and shows today's count.
    const googleChecks = () => google.calls.filter((c) => c.url.includes('subscriptionsv2')).length;
    const before = googleChecks();
    quota.admit({ number: '601', passKey: quota.passKey(TOKEN) });
    const refreshed = await (await post({ purchaseToken: TOKEN })).json();
    assert.strictEqual(googleChecks(), before);
    assert.strictEqual(refreshed.leftToday, 19);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
