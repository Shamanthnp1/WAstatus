'use strict';

const { PlayBillingError, isPurchaseToken } = require('./playBilling');

// A pass Google confirmed is trusted this long before asking again, so a
// refund stops it within a few hours without a Google call on every upload.
const PASS_RECHECK_MS = 6 * 60 * 60 * 1000;

/**
 * Turns the X-StatusDrop-Pass header (a Google Play purchase token) into the
 * pass key a delivery is made with, or null. Never throws: a pass that can't
 * be confirmed just means a free code.
 */
function createPassResolver({ billing, quota, now = Date.now, logger = console }) {
  async function confirm(token) {
    const summary = await billing.verifyPass(token);
    const linkedKey = summary.linkedToken ? quota.passKey(summary.linkedToken) : null;
    const status = quota.recordPass(quota.passKey(token), {
      expiresAt: summary.expiresAt,
      active: summary.active,
      linkedKey,
    });
    return { summary, status };
  }

  async function resolve(token) {
    if (!billing || !quota || !isPurchaseToken(token)) return null;
    const key = quota.passKey(token);
    const known = quota.passStatus(key);
    if (known && now() - known.checkedAt < PASS_RECHECK_MS) return known.active ? key : null;
    try {
      const { status } = await confirm(token);
      return status.active ? key : null;
    } catch (err) {
      logger.warn(`[pass] Could not confirm a pass with Google Play: ${err.message}`);
      // Google unreachable: keep honouring a pass it confirmed before.
      return known && known.active && !(err instanceof PlayBillingError && err.status === 422) ? key : null;
    }
  }

  return { confirm, resolve };
}

function publicStatus(status, { pending = false } = {}) {
  if (!status) return { active: false, pending };
  const { checkedAt, ...rest } = status;
  void checkedAt;
  return { ...rest, pending };
}

/**
 * POST /api/mobile/pass {purchaseToken}: the app calls this after a purchase
 * and when it starts with a pass on the Google account. Google is asked
 * directly; the answer says whether the pass is active and how many of
 * today's codes are left.
 */
const CODE_PATTERN = /^[A-Z0-9]{9}$/;

/**
 * Optional `activationCode`: the code the app is showing. If the pass is
 * active, that code becomes a pass code (attachToCode), so a code made just
 * before buying, or held at the free limit, works without starting over.
 */
function registerPassRoutes(app, {
  limiter, billing, quota, resolver, attachToCode = () => null, now = Date.now, logger = console,
}) {
  app.post('/api/mobile/pass', limiter, async (req, res) => {
    if (!billing || !quota) {
      return res.status(503).json({ error: 'The pass is not available right now. Try again later.' });
    }
    const token = req.body && req.body.purchaseToken;
    if (!isPurchaseToken(token)) return res.status(400).json({ error: 'Invalid purchase token.' });
    const code = typeof req.body.activationCode === 'string' ? req.body.activationCode.toUpperCase() : null;
    if (code !== null && !CODE_PATTERN.test(code)) return res.status(400).json({ error: 'Invalid activation code.' });
    try {
      // A pass Google confirmed recently is answered from memory, so the app
      // can refresh today's count as often as it likes. New purchases and
      // top-ups have a new token, so they are always asked about.
      const known = quota.passStatus(quota.passKey(token));
      if (known && known.active && now() - known.checkedAt < PASS_RECHECK_MS) {
        const attached = code ? attachToCode(code, quota.passKey(token)) : null;
        return res.json({
          ...publicStatus(known),
          ...(attached ? { code: { activationCode: code, expiresAt: attached.expiresAt } } : {}),
        });
      }
      const { summary, status } = await resolver.confirm(token);
      logger.log(`[pass] Checked a pass with Google Play: ${summary.active ? 'active' : summary.pending ? 'payment pending' : 'not active'}${summary.test ? ' (test purchase)' : ''}`);
      const attached = code && status.active ? attachToCode(code, quota.passKey(token)) : null;
      return res.json({
        ...publicStatus(status, { pending: summary.pending }),
        ...(attached ? { code: { activationCode: code, expiresAt: attached.expiresAt } } : {}),
      });
    } catch (err) {
      const status = err instanceof PlayBillingError ? err.status : 500;
      if (status >= 500) logger.error(`[pass] Pass check failed: ${err.message}`);
      return res.status(status).json({
        error: status === 422
          ? 'Google Play could not find this purchase.'
          : 'Could not check the pass with Google Play. Try again in a minute.',
      });
    }
  });
}

module.exports = {
  PASS_RECHECK_MS,
  createPassResolver,
  publicStatus,
  registerPassRoutes,
};
