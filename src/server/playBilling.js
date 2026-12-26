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
 * Settings:
 *   PLAY_SERVICE_ACCOUNT_JSON  service-account key (JSON, or the JSON in base64).
 *     Give it only "View financial data" and "Manage orders and subscriptions"
 *     in Play Console, not release permissions.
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

function createPlayBilling({
  serviceAccount,
  packageName = DEFAULT_PACKAGE,
  fetchImpl = fetch,
  now = Date.now,
}) {
  let cached = null; // { token, expiresAt }

  async function accessToken() {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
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
    cached = { token: body.access_token, expiresAt: now() + (Number(body.expires_in) || 3600) * 1000 };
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
    if (!res.ok) throw new PlayBillingError(503, `Google Play check failed (${res.status}).`);
    return text ? JSON.parse(text) : {};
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

  return { verifyPass };
}

module.exports = {
  PASS_PRODUCT_ID,
  PlayBillingError,
  createPlayBilling,
  isPurchaseToken,
  parseServiceAccount,
  summarizePurchase,
};
