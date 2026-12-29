'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dayKey } = require('./cloudBudget');

/**
 * How many codes each WhatsApp number may redeem a day.
 *
 * Free: FREE_DAILY_CODES a day per WhatsApp number (counted when the code is
 * redeemed, because only then does the server know the number). A code counts
 * once, however many clips it has.
 *
 * Pass (Google Play prepaid plan): PASS_DAILY_CODES a day per pass, on at most
 * PASS_NUMBERS WhatsApp numbers. A pass locks to the first numbers that redeem
 * its codes, so a shared pass gives other people only free codes.
 *
 * Days follow QUOTA_TZ (default UTC: one reset moment for users in every\n * country; the app shows it in the phone's own time). Numbers and purchase tokens are
 * stored only as keyed hashes (hashKey is never written to the file).
 *
 * Settings:
 *   FREE_DAILY_CODES  number, or 'off' (default) for no free limit
 *   PASS_DAILY_CODES  default 20
 *   PASS_NUMBERS      default 2
 *   QUOTA_TZ          default UTC (the app assumes UTC too)
 *   CODE_QUOTA_FILE   where the counts are kept
 */

const DEFAULT_PASS_DAILY_CODES = 20;
const DEFAULT_PASS_NUMBERS = 2;
const DEFAULT_TIME_ZONE = 'UTC';
// Expired passes are kept a while so a late refund check or top-up still finds them.
const EXPIRED_PASS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function positiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseQuotaConfig(env = process.env) {
  const freeRaw = String(env.FREE_DAILY_CODES ?? 'off').trim().toLowerCase();
  const free = Number.parseInt(freeRaw, 10);
  let timeZone = String(env.QUOTA_TZ || DEFAULT_TIME_ZONE).trim();
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
  } catch (_) {
    timeZone = DEFAULT_TIME_ZONE;
  }
  return {
    // null = no free limit (the default until the app can sell passes).
    freeDailyCodes: freeRaw === 'off' || !Number.isFinite(free) || free < 0 ? null : free,
    passDailyCodes: positiveInt(env.PASS_DAILY_CODES, DEFAULT_PASS_DAILY_CODES),
    passNumbers: positiveInt(env.PASS_NUMBERS, DEFAULT_PASS_NUMBERS),
    timeZone,
  };
}

class CodeQuota {
  constructor({
    file,
    hashKey,
    freeDailyCodes = null,
    passDailyCodes = DEFAULT_PASS_DAILY_CODES,
    passNumbers = DEFAULT_PASS_NUMBERS,
    timeZone = DEFAULT_TIME_ZONE,
    now = Date.now,
    fsImpl = fs,
    logger = console,
  }) {
    if (!hashKey) throw new Error('CodeQuota needs a hashKey');
    this.file = file;
    this.hashKey = hashKey;
    this.freeDailyCodes = freeDailyCodes;
    this.passDailyCodes = passDailyCodes;
    this.passNumbers = passNumbers;
    this.timeZone = timeZone;
    this.now = now;
    this.fs = fsImpl;
    this.logger = logger;
    this.saveTimer = null;
    this.state = this._load();
    this._rollover();
  }

  /** True when free codes are limited (FREE_DAILY_CODES is a number). */
  get enabled() {
    return this.freeDailyCodes !== null;
  }

  _hash(kind, value) {
    return crypto.createHmac('sha256', this.hashKey).update(`${kind}:${value}`).digest('hex').slice(0, 24);
  }

  numberKey(number) {
    return this._hash('wa', String(number || '').replace(/\D/g, ''));
  }

  /** Key for a Google Play purchase token. The token itself is never stored. */
  passKey(purchaseToken) {
    return this._hash('pass', String(purchaseToken || ''));
  }

  _empty(day) {
    return { version: 1, day, free: {}, notified: {}, passes: {} };
  }

  _load() {
    const today = dayKey(new Date(this.now()), this.timeZone);
    try {
      const saved = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
      if (saved && saved.version === 1) {
        return {
          ...this._empty(today),
          day: saved.day || today,
          free: saved.free || {},
          notified: saved.notified || {},
          passes: saved.passes || {},
        };
      }
    } catch (_) { /* first run, or unreadable: start from zero */ }
    return this._empty(today);
  }

  _rollover() {
    const today = dayKey(new Date(this.now()), this.timeZone);
    const s = this.state;
    if (s.day === today) return;
    const limited = Object.keys(s.notified).length;
    const freeUsers = Object.keys(s.free).length;
    this.logger.log(`[quota] Day ${s.day}: ${freeUsers} number(s) used free codes, ${limited} reached a limit.`);
    s.day = today;
    s.free = {};
    s.notified = {};
    const cutoff = this.now() - EXPIRED_PASS_KEEP_MS;
    for (const [key, pass] of Object.entries(s.passes)) {
      pass.used = 0;
      pass.day = today;
      if (pass.expiresAt < cutoff) delete s.passes[key];
    }
    this._scheduleSave();
  }

  /**
   * Save what Google said about a pass. `linkedKey` is the pass this one
   * tops up (Play gives a top-up a new purchase token): its numbers and
   * today's count carry over.
   */
  recordPass(key, { expiresAt, active, linkedKey = null }) {
    this._rollover();
    const s = this.state;
    let pass = s.passes[key];
    if (!pass && linkedKey && s.passes[linkedKey]) {
      pass = { ...s.passes[linkedKey] };
      delete s.passes[linkedKey];
    }
    pass = pass || { numbers: [], used: 0, day: s.day };
    pass.expiresAt = Number(expiresAt) || 0;
    pass.revoked = !active && pass.expiresAt > this.now();
    pass.checkedAt = this.now();
    s.passes[key] = pass;
    this._scheduleSave();
    return this.passStatus(key);
  }

  /** The pass as the app shows it, or null if the server doesn't know it. */
  passStatus(key) {
    this._rollover();
    const pass = key && this.state.passes[key];
    if (!pass) return null;
    const active = !pass.revoked && pass.expiresAt > this.now();
    return {
      active,
      expiresAt: new Date(pass.expiresAt).toISOString(),
      dailyLimit: this.passDailyCodes,
      usedToday: pass.used,
      leftToday: Math.max(0, this.passDailyCodes - pass.used),
      numbersUsed: pass.numbers.length,
      numbersLimit: this.passNumbers,
      checkedAt: pass.checkedAt || 0,
    };
  }

  /**
   * Decide whether `number` may redeem a code made with pass `passKey` (or
   * none), and count it if so. Call once per code, when delivery starts.
   * @returns {{ok: true, kind: 'pass'|'free'|'unlimited'} |
   *   {ok: false, reason: 'free-limit'|'pass-limit', limit: number}}
   */
  admit({ number, passKey = null }) {
    this._rollover();
    const s = this.state;
    const who = this.numberKey(number);
    const pass = passKey && s.passes[passKey];
    if (pass && !pass.revoked && pass.expiresAt > this.now()) {
      const bound = pass.numbers.includes(who);
      if (bound || pass.numbers.length < this.passNumbers) {
        if (pass.used >= this.passDailyCodes) {
          return { ok: false, reason: 'pass-limit', limit: this.passDailyCodes };
        }
        if (!bound) {
          pass.numbers.push(who);
          this.logger.log(`[quota] A pass is now used on ${pass.numbers.length} of ${this.passNumbers} WhatsApp numbers.`);
        }
        pass.used += 1;
        this._scheduleSave();
        return { ok: true, kind: 'pass' };
      }
      // A third number: the pass doesn't cover it, so it is a free code.
    }
    if (!this.enabled) return { ok: true, kind: 'unlimited' };
    const used = s.free[who] || 0;
    if (used >= this.freeDailyCodes) {
      return { ok: false, reason: 'free-limit', limit: this.freeDailyCodes };
    }
    s.free[who] = used + 1;
    this._scheduleSave();
    return { ok: true, kind: 'free' };
  }

  /** Give back a code that was admitted but couldn't be delivered. */
  refund({ number, passKey = null, kind }) {
    this._rollover();
    const s = this.state;
    if (kind === 'pass' && passKey && s.passes[passKey]) {
      s.passes[passKey].used = Math.max(0, s.passes[passKey].used - 1);
    } else if (kind === 'free') {
      const who = this.numberKey(number);
      if (s.free[who]) s.free[who] -= 1;
    } else {
      return;
    }
    this._scheduleSave();
  }

  /** True the first time today, so a limit notice goes out once per number a day. */
  markNotified(number) {
    this._rollover();
    const who = this.numberKey(number);
    if (this.state.notified[who]) return false;
    this.state.notified[who] = true;
    this._scheduleSave();
    return true;
  }

  _scheduleSave() {
    if (this.saveTimer || !this.file) return;
    this.saveTimer = setTimeout(() => this.flush(), 1000);
    this.saveTimer.unref?.();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.file) return;
    try {
      this.fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      this.fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      this.fs.renameSync(tmp, this.file);
    } catch (err) {
      this.logger.error(`[quota] Could not save code counts to ${this.file}: ${err.message}`);
    }
  }
}

module.exports = {
  DEFAULT_PASS_DAILY_CODES,
  DEFAULT_PASS_NUMBERS,
  CodeQuota,
  parseQuotaConfig,
};
