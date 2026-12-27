'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  createPlayBilling,
  createWorkloadTokenSource,
  parseWorkloadConfig,
} = require('../src/server/playBilling');

const PROVIDER = '//iam.googleapis.com/projects/180643478213/locations/global/workloadIdentityPools/azure-statusdrop/providers/azure-uae';
const ENV = {
  PLAY_WIF_AZURE_RESOURCE: 'api://5fe42f1e-a12b-4bb6-892e-8b1498994b58',
  PLAY_WIF_PROVIDER: PROVIDER,
  PLAY_SERVICE_ACCOUNT_EMAIL: 'pass-checker@statusdrop-play.iam.gserviceaccount.com',
  IDENTITY_ENDPOINT: 'http://169.254.129.5:8081/msi/token',
  IDENTITY_HEADER: 'header-secret',
};

function fakeCloud({ azureOk = true, stsOk = true, impOk = true, playStatus = 404 } = {}) {
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.startsWith(ENV.IDENTITY_ENDPOINT)) return azureOk ? json(200, { access_token: 'azure-jwt' }) : json(400, {});
    if (u === 'https://sts.googleapis.com/v1/token') return stsOk ? json(200, { access_token: 'federated' }) : json(403, {});
    if (u.includes(':generateAccessToken')) {
      return impOk ? json(200, { accessToken: 'google-sa-token', expireTime: '2099-01-01T00:00:00Z' }) : json(403, {});
    }
    if (u.includes('androidpublisher')) return json(playStatus, { error: {} });
    throw new Error(`unexpected ${u}`);
  };
  return { calls, fetchImpl };
}

test('settings: all three needed, plus the Azure identity', () => {
  assert.strictEqual(parseWorkloadConfig({}), null);
  assert.strictEqual(parseWorkloadConfig(ENV).serviceAccountEmail, ENV.PLAY_SERVICE_ACCOUNT_EMAIL);
  assert.throws(() => parseWorkloadConfig({ ...ENV, PLAY_WIF_PROVIDER: 'azure-uae' }), /must all be set/);
  assert.throws(() => parseWorkloadConfig({ ...ENV, IDENTITY_ENDPOINT: '' }), /managed identity/);
});

test('Azure token -> Google exchange -> pass-checker token -> Play', async () => {
  const cloud = fakeCloud();
  const billing = createPlayBilling({
    tokenSource: createWorkloadTokenSource(parseWorkloadConfig(ENV), { fetchImpl: cloud.fetchImpl }),
    fetchImpl: cloud.fetchImpl,
  });
  const check = await billing.selfCheck();
  assert.deepStrictEqual(check, { ok: true, detail: 'Google Play answers' });

  const [azure, sts, imp, play] = cloud.calls;
  assert.ok(azure.url.includes(`resource=${encodeURIComponent(ENV.PLAY_WIF_AZURE_RESOURCE)}`));
  assert.strictEqual(azure.init.headers['X-IDENTITY-HEADER'], 'header-secret');
  const exchange = JSON.parse(sts.init.body);
  assert.strictEqual(exchange.audience, PROVIDER);
  assert.strictEqual(exchange.subjectToken, 'azure-jwt');
  assert.ok(imp.url.includes(encodeURIComponent(ENV.PLAY_SERVICE_ACCOUNT_EMAIL)));
  assert.strictEqual(imp.init.headers.authorization, 'Bearer federated');
  assert.deepStrictEqual(JSON.parse(imp.init.body).scope, ['https://www.googleapis.com/auth/androidpublisher']);
  assert.strictEqual(play.init.headers.authorization, 'Bearer google-sa-token');

  // The token is reused until it nears expiry.
  await billing.selfCheck();
  assert.strictEqual(cloud.calls.filter((c) => c.url.startsWith(ENV.IDENTITY_ENDPOINT)).length, 1);
});

test('the self-check says which step failed', async () => {
  for (const [opts, pattern] of [
    [{ azureOk: false }, /Azure identity token failed/],
    [{ stsOk: false }, /Google token exchange failed/],
    [{ impOk: false }, /pass-checker account failed/],
    [{ playStatus: 401 }, /no Play Console permission/],
  ]) {
    const cloud = fakeCloud(opts);
    const billing = createPlayBilling({
      tokenSource: createWorkloadTokenSource(parseWorkloadConfig(ENV), { fetchImpl: cloud.fetchImpl }),
      fetchImpl: cloud.fetchImpl,
    });
    const check = await billing.selfCheck();
    assert.strictEqual(check.ok, false);
    assert.match(check.detail, pattern);
  }
});
