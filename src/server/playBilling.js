'use strict';

const crypto = require('crypto');

/**
 * Checks StatusDrop pass purchases with Google Play (Play Developer API,
 * purchases.subscriptionsv2) and acknowledges them. The app's word is never
 * taken: a purchase only counts once Google confirms it.
 *
 * The pass is a prepaid (non-renewing) subscription. A top-up gets a new
 * purchase token whose linkedPurchaseToken is the previous one.
 *
 * Signs in as the pass-checker service account, which in Play Console has
 * only "View financial data" and "Manage orders and subscriptions" (no
 * release permissions). Either keyless (see parseWorkloadConfig: the Azure
 * web app's managed identity) or with a key:
 *   PLAY_SERVICE_ACCOUNT_JSON  service-account key (JSON, or the JSON in base64)
 *   PLAY_PACKAGE_NAME          default com.wastatusvideo.statusdrop
 */

const PASS_PRODUCT_ID = 'pass_30_days';
const DEFAULT_PACKAGE = 'com.wastatusvideo.statusdrop';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
// Play purchase tokens are long URL-safe strings.
const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{20,4096}$/;
// Entitled states. CANCELED still has access until expiryTime.
const ENTITLED_STATES = new Set(['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_CANCELED']);

class PlayBillingError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'PlayBillingError';
    this.status = status;
  }
}

function parseServiceAccount(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const json = text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8');
  const key = JSON.parse(json);
  if (!key.client_email || !key.private_key) throw new Error('PLAY_SERVICE_ACCOUNT_JSON has no client_email/private_key');
  return key;
}

function isPurchaseToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/**
 * Reads a subscriptionsv2 response into what the server needs.
 * @returns {{active: boolean, pending: boolean, expiresAt: number,
 *   acknowledged: boolean, linkedToken: string|null, orderId: string|null, test: boolean}}
 */
function summarizePurchase(body, now = Date.now()) {
  const item = (body.lineItems || []).find((line) => line.productId === PASS_PRODUCT_ID);
  if (!item) throw new PlayBillingError(422, 'This purchase is not a StatusDrop pass.');
  const expiresAt = Date.parse(item.expiryTime || '') || 0;
  const state = String(body.subscriptionState || '');
  return {
    active: ENTITLED_STATES.has(state) && expiresAt > now,
    pending: state === 'SUBSCRIPTION_STATE_PENDING',
    expiresAt,
    acknowledged: body.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    linkedToken: body.linkedPurchaseToken || null,
    orderId: body.latestOrderId || item.latestSuccessfulOrderId || null,
    test: Boolean(body.testPurchase),
  };
}

/**
 * Google access token without a key file: the server proves who it is with
 * its Azure App Service managed identity (IDENTITY_ENDPOINT/IDENTITY_HEADER),
 * Google's Security Token Service trusts that through a workload identity
 * pool, and the result may act as the pass-checker service account.
 *
 * Settings:
 *   PLAY_WIF_AZURE_RESOURCE     the Entra app the Azure token is for (api://...)
 *   PLAY_WIF_PROVIDER           //iam.googleapis.com/projects/N/locations/global/workloadIdentityPools/P/providers/X
 *   PLAY_SERVICE_ACCOUNT_EMAIL  pass-checker@statusdrop-play.iam.gserviceaccount.com
 */
function parseWorkloadConfig(env = process.env) {
  const azureResource = String(env.PLAY_WIF_AZURE_RESOURCE || '').trim();
  const provider = String(env.PLAY_WIF_PROVIDER || '').trim();
  const serviceAccountEmail = String(env.PLAY_SERVICE_ACCOUNT_EMAIL || '').trim();
  if (!azureResource && !provider && !serviceAccountEmail) return null;
  if (!azureResource || !/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[^/]+\/providers\/[^/]+$/.test(provider) ||
      !/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(serviceAccountEmail)) {
    throw new Error('PLAY_WIF_AZURE_RESOURCE, PLAY_WIF_PROVIDER and PLAY_SERVICE_ACCOUNT_EMAIL must all be set and valid');
  }
  if (!env.IDENTITY_ENDPOINT || !env.IDENTITY_HEADER) {
    throw new Error('no Azure managed identity (IDENTITY_ENDPOINT): turn on the web app\'s system-assigned identity');
  }
  return {
    azureResource,
    provider,
    serviceAccountEmail,
    identityEndpoint: env.IDENTITY_ENDPOINT,
    identityHeader: env.IDENTITY_HEADER,
  };
}

function createWorkloadTokenSource(config, { fetchImpl = fetch } = {}) {
  const fail = (step, status) => new PlayBillingError(503, `${step} failed (${status}).`);
  return async function workloadToken() {
    const azureUrl = `${config.identityEndpoint}?api-version=2019-08-01&resource=${encodeURIComponent(config.azureResource)}`;
    const azure = await fetchImpl(azureUrl, { headers: { 'X-IDENTITY-HEADER': config.identityHeader } });
    const azureBody = await azure.json().catch(() => ({}));
    if (!azure.ok || !azureBody.access_token) throw fail('Azure identity token', azure.status);

    const sts = await fetchImpl('https://sts.googleapis.com/v1/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
        audience: config.provider,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        subjectToken: azureBody.access_token,
      }),
    });
    const stsBody = await sts.json().catch(() => ({}));
    const federated = stsBody.access_token || stsBody.accessToken;
    if (!sts.ok || !federated) throw fail('Google token exchange', sts.status);

    const impersonate = await fetchImpl(
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(config.serviceAccountEmail)}:generateAccessToken`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${federated}`, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: [SCOPE], lifetime: '3600s' }),
      },
    );
    const impBody = await impersonate.json().catch(() => ({}));
    if (!impersonate.ok || !impBody.accessToken) throw fail('Acting as the pass-checker account', impersonate.status);
    return { token: impBody.accessToken, expiresAt: Date.parse(impBody.expireTime) || 0 };
  };
}

function keyTokenSource(serviceAccount, { fetchImpl, now }) {
  return async function keyToken() {
    const aud = serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';
    const iat = Math.floor(now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: serviceAccount.client_email, scope: SCOPE, aud, iat, exp: iat + 3600,
    })}`;
    const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(serviceAccount.private_key).toString('base64url');
    const res = await fetchImpl(aud, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new PlayBillingError(503, `Google sign-in failed (${res.status}).`);
    return { token: body.access_token, expiresAt: now() + (Number(body.expires_in) || 3600) * 1000 };
  };
}

/**
 * @param {object} options serviceAccount (a JSON key) or tokenSource (async
 *   () => {token, expiresAt}, for example createWorkloadTokenSource)
 */
function createPlayBilling({
  serviceAccount = null,
  tokenSource = null,
  packageName = DEFAULT_PACKAGE,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const source = tokenSource || keyTokenSource(serviceAccount, { fetchImpl, now });
  let cached = null; // { token, expiresAt }

  async function accessToken() {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
    cached = await source();
    return cached.token;
  }

  async function call(method, path, body) {
    const res = await fetchImpl(`${API}/applications/${encodeURIComponent(packageName)}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (res.status === 400 || res.status === 404 || res.status === 410) {
      throw new PlayBillingError(422, 'Google Play does not know this purchase.');
    }
    if (!res.ok) {
      const err = new PlayBillingError(503, res.status === 401 || res.status === 403
        ? `Google Play refused the check (${res.status}): the account has no Play Console permission for this app.`
        : `Google Play check failed (${res.status}).`);
      err.googleStatus = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }

  /**
   * Startup check with a made-up token: Google answering "unknown purchase"
   * proves sign-in and Play Console permission both work.
   */
  async function selfCheck() {
    try {
      await verifyPass(`statusdropSelfCheck.${'x'.repeat(40)}`);
      return { ok: true, detail: 'unexpected: a made-up purchase was accepted' };
    } catch (err) {
      if (err instanceof PlayBillingError && err.status === 422) return { ok: true, detail: 'Google Play answers' };
      return { ok: false, detail: err.message };
    }
  }

  /** Ask Google about a pass purchase; acknowledge it if it is new. */
  async function verifyPass(purchaseToken) {
    if (!isPurchaseToken(purchaseToken)) throw new PlayBillingError(400, 'Invalid purchase token.');
    const token = encodeURIComponent(purchaseToken);
    const summary = summarizePurchase(await call('GET', `/purchases/subscriptionsv2/tokens/${token}`), now());
    if (summary.active && !summary.acknowledged) {
      // Unacknowledged prepaid plans are refunded after three days.
      await call('POST', `/purchases/subscriptions/${PASS_PRODUCT_ID}/tokens/${token}:acknowledge`, {});
      summary.acknowledged = true;
    }
    return summary;
  }

  return { verifyPass, selfCheck };
}

module.exports = {
  PASS_PRODUCT_ID,
  PlayBillingError,
  createPlayBilling,
  createWorkloadTokenSource,
  isPurchaseToken,
  parseServiceAccount,
  parseWorkloadConfig,
  summarizePurchase,
};
