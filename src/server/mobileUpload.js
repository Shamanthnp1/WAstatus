'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const MAX_MOBILE_CLIPS = 24;
// Default per-clip cap: WhatsApp's long-standing 16 MB passthrough limit.
const MAX_CLIP_BYTES = 15_800_000;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const UPLOAD_IDLE_TTL_MS = 10 * 60 * 1000;
const UPLOAD_ABSOLUTE_TTL_MS = 60 * 60 * 1000;
const CLIP_UPLOAD_TIMEOUT_MS = 6 * 60 * 1000;
const FINALIZED_TOMBSTONE_MS = 10 * 60 * 1000;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
// Since app 1.2.0 the full-HD profiles are 1152x1920: WhatsApp on some phones
// re-encodes 1080x1920 clips to 720p when they are forwarded to Status, but
// leaves 1152x1920 alone. Apps before 1.2.0 still send 1080x1920.
const FULL_HD_SIZES = Object.freeze([
  Object.freeze({ width: 1152, height: 1920 }),
  Object.freeze({ width: 1080, height: 1920 }),
]);
// Must match the app's QualityProfile (Dart) and EncodingProfile (Kotlin).
const PROFILES = Object.freeze({
  hd29: Object.freeze({ sizes: FULL_HD_SIZES, maxDuration: 29, maxClipBytes: MAX_CLIP_BYTES }),
  long59: Object.freeze({
    sizes: Object.freeze([Object.freeze({ width: 720, height: 1280 })]),
    maxDuration: 59,
    maxClipBytes: MAX_CLIP_BYTES,
  }),
  // One full-HD clip up to WhatsApp's 90-second Status limit, at the hd29
  // bitrate. About 44 MB at most, so a bigger cap and a longer upload window.
  hd90: Object.freeze({
    sizes: FULL_HD_SIZES,
    maxDuration: 89,
    maxClipBytes: 60_000_000,
    uploadTimeoutMs: 20 * 60 * 1000,
  }),
  // A photo turned into a full-HD video on the phone: 5 seconds, or (app
  // 1.2.0+) as long as the music the user added, up to 29 seconds.
  photo5: Object.freeze({ sizes: FULL_HD_SIZES, maxDuration: 29, maxClipBytes: MAX_CLIP_BYTES }),
});

// Oldest app version that makes clips WhatsApp keeps sharp on Status. Apps
// from 1.1.2 send X-StatusDrop-Version; older ones send nothing.
const CURRENT_APP_VERSION = '1.1.2';

function versionParts(value) {
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(String(value || '').trim());
  return match ? match.slice(1).map(Number) : null;
}

/** True when the X-StatusDrop-Version header is missing or below [minimum]. */
function isOutdatedAppVersion(header, minimum = CURRENT_APP_VERSION) {
  const have = versionParts(header);
  const need = versionParts(minimum);
  if (!have || !need) return true;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] < need[i];
  }
  return false;
}

// Shown in apps older than CURRENT_APP_VERSION when they try to upload. Those
// apps can't be made to update (the forced Google Play update arrived in
// 1.1.2), and their clips blur on Status. Keep ": " out of this text: apps up
// to 1.1.1 show only the part after the first ": ". They show it in a
// 4-second snack bar, so it stays short.
const OUTDATED_APP_MESSAGE =
  'This version of StatusDrop is no longer supported. ' +
  'Update StatusDrop on Google Play. ' +
  'On StatusDrop MAX, get the new MAX at wastatusvideo.com/max.';

function formatMegabytes(bytes) {
  return `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/, '')} MB`;
}

class MobileUploadError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'MobileUploadError';
    this.status = status;
  }
}

function validateMobileManifest(body) {
  if (!body || typeof body !== 'object') {
    throw new MobileUploadError(400, 'A JSON upload manifest is required.');
  }
  const profile = PROFILES[body.profile];
  if (!profile) {
    throw new MobileUploadError(400, 'Unknown mobile quality profile.');
  }
  if (!Array.isArray(body.clips) || body.clips.length === 0) {
    throw new MobileUploadError(400, 'At least one processed clip is required.');
  }
  if (body.clips.length > MAX_MOBILE_CLIPS) {
    throw new MobileUploadError(413, `A mobile delivery can contain at most ${MAX_MOBILE_CLIPS} clips.`);
  }

  let totalBytes = 0;
  const clips = body.clips.map((raw, index) => {
    const expectedOrder = index + 1;
    if (!raw || typeof raw !== 'object' || raw.order !== expectedOrder) {
      throw new MobileUploadError(400, `Clip orders must be consecutive from 1; expected ${expectedOrder}.`);
    }
    if (typeof raw.name !== 'string' || raw.name.length < 1 || raw.name.length > 128 ||
        path.basename(raw.name) !== raw.name || !/^[A-Za-z0-9._ -]+\.mp4$/i.test(raw.name)) {
      throw new MobileUploadError(400, `Clip ${expectedOrder} has an invalid MP4 filename.`);
    }
    if (!Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes < 1 || raw.sizeBytes > profile.maxClipBytes) {
      throw new MobileUploadError(
        413,
        `Clip ${expectedOrder} must be between 1 byte and ${formatMegabytes(profile.maxClipBytes)}.`,
      );
    }
    totalBytes += raw.sizeBytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new MobileUploadError(413, 'Processed clips exceed the 500 MB total limit.');
    }
    if (!Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0 ||
        raw.durationSeconds > profile.maxDuration + 0.75) {
      throw new MobileUploadError(
        400,
        `Clip ${expectedOrder} exceeds the ${profile.maxDuration}-second profile limit.`,
      );
    }
    if (typeof raw.sha256 !== 'string' || !HASH_PATTERN.test(raw.sha256)) {
      throw new MobileUploadError(400, `Clip ${expectedOrder} has an invalid SHA-256 digest.`);
    }
    return Object.freeze({
      order: expectedOrder,
      name: raw.name,
      sizeBytes: raw.sizeBytes,
      durationSeconds: raw.durationSeconds,
      sha256: raw.sha256,
    });
  });

  return Object.freeze({
    profileId: body.profile,
    profile,
    clips: Object.freeze(clips),
    totalBytes,
  });
}

function parseFrameRate(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value) return NaN;
  const [numerator, denominator = '1'] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return NaN;
  return numerator / denominator;
}

function validateMobileProbe(metadata, manifestClip, profile) {
  const formatName = String(metadata?.format?.format_name || '');
  if (!formatName.split(',').some((name) => name === 'mp4' || name === 'mov')) {
    throw new MobileUploadError(422, `Clip ${manifestClip.order} is not an MP4 video.`);
  }

  const streams = Array.isArray(metadata?.streams) ? metadata.streams : [];
  const videos = streams.filter((stream) => stream.codec_type === 'video');
  const audios = streams.filter((stream) => stream.codec_type === 'audio');
  const otherStreams = streams.filter((stream) => !['video', 'audio'].includes(stream.codec_type));
  if (videos.length !== 1 || audios.length > 1 || otherStreams.length > 0) {
    throw new MobileUploadError(422, `Clip ${manifestClip.order} has unsupported media streams.`);
  }

  const video = videos[0];
  const frameRate = parseFrameRate(video.avg_frame_rate || video.r_frame_rate);
  const sizeMatches = profile.sizes.some(
    (size) => Number(video.width) === size.width && Number(video.height) === size.height,
  );
  if (video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || !sizeMatches ||
      !Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 30.1) {
    throw new MobileUploadError(422, `Clip ${manifestClip.order} does not match the selected H.264 profile.`);
  }

  if (audios.length === 1) {
    const audio = audios[0];
    if (audio.codec_name !== 'aac' || Number(audio.channels || 0) < 1 || Number(audio.channels) > 2 ||
        Number(audio.sample_rate || 0) < 1 || Number(audio.sample_rate) > 48000) {
      throw new MobileUploadError(422, `Clip ${manifestClip.order} has unsupported audio.`);
    }
  }

  const duration = Number(metadata?.format?.duration || video.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > profile.maxDuration + 0.75 ||
      Math.abs(duration - manifestClip.durationSeconds) > 1.0) {
    throw new MobileUploadError(422, `Clip ${manifestClip.order} has an unexpected duration.`);
  }
}

function tokenDigest(token) {
  return crypto.createHash('sha256').update(token).digest();
}

function hasValidToken(session, authorization) {
  const match = typeof authorization === 'string' && authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const supplied = tokenDigest(match[1]);
  return supplied.length === session.tokenDigest.length &&
    crypto.timingSafeEqual(supplied, session.tokenDigest);
}

class MobileUploadStore {
  constructor({ deleteFromR2, logger = console }) {
    this.sessions = new Map();
    this.deleteFromR2 = deleteFromR2;
    this.logger = logger;
  }

  create(manifest) {
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString('base64url');
    const createdAt = Date.now();
    const session = {
      id,
      tokenDigest: tokenDigest(token),
      manifest,
      createdAt,
      expiresAt: createdAt + UPLOAD_IDLE_TTL_MS,
      absoluteExpiresAt: createdAt + UPLOAD_ABSOLUTE_TTL_MS,
      state: 'uploading',
      slots: manifest.clips.map((clip) => ({ manifest: clip, status: 'pending', key: null, url: null })),
      result: null,
      timer: null,
      inFlight: 0,
    };
    this.sessions.set(id, session);
    this.scheduleExpiry(session);
    return { session, token };
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  scheduleExpiry(session) {
    if (session.timer) clearTimeout(session.timer);
    const delay = Math.max(1, session.expiresAt - Date.now());
    session.timer = setTimeout(() => this.expire(session.id), delay);
    session.timer.unref?.();
  }

  touch(session) {
    const now = Date.now();
    if (now >= session.absoluteExpiresAt || session.state === 'finalized') return false;
    session.expiresAt = Math.min(
      session.absoluteExpiresAt,
      now + UPLOAD_IDLE_TTL_MS,
    );
    this.scheduleExpiry(session);
    return true;
  }

  async expire(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.state === 'finalized') return;
    if (Date.now() < session.expiresAt) {
      this.scheduleExpiry(session);
      return;
    }
    // Active request phases are independently bounded (stream, probe, and R2).
    // Let their finally blocks release ownership rather than deleting underneath.
    if (session.inFlight > 0) {
      session.timer = setTimeout(() => this.expire(id), 30_000);
      session.timer.unref?.();
      return;
    }
    this.sessions.delete(id);
    if (session.timer) clearTimeout(session.timer);
    const keys = session.slots.map((slot) => slot.key).filter(Boolean);
    await Promise.all(keys.map(async (key) => {
      try {
        await this.deleteFromR2(key);
      } catch (error) {
        this.logger.error(`Mobile upload cleanup failed for ${key}: ${error.message}`);
      }
    }));
  }

  markFinalized(session, result) {
    session.state = 'finalized';
    session.result = Object.freeze({ ...result });
    session.slots.forEach((slot) => { slot.ownedByDelivery = true; });
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      this.sessions.delete(session.id);
    }, FINALIZED_TOMBSTONE_MS);
    session.timer.unref?.();
  }
}

// Shown in the app when no WhatsApp line is connected. The app keeps the
// finished clips, so the user only needs to tap upload again later.
const DELIVERY_UNAVAILABLE_MESSAGE =
  'WhatsApp delivery is temporarily unavailable. Your clips are still on this phone. Please try again in a few minutes.';

function mobileErrorResponse(res, error, logger = console) {
  // MobileUploadError messages are written for the user, so they are returned
  // as-is (including the deliberate 503 below). Anything else is unexpected:
  // log it in full and return a generic message.
  const expected = error instanceof MobileUploadError;
  const status = expected ? error.status : 500;
  if (!expected) logger.error('Mobile upload error:', error);
  else if (status >= 500) logger.warn(`Mobile upload refused (${status}): ${error.message}`);
  return res.status(status).json({
    error: expected ? error.message : 'Mobile upload failed. Please try again.',
  });
}

// Shown to free users when no free WhatsApp line can deliver but pass holders
// still can (the Cloud API's paid messages). 402: apps retry only 408, 409,
// 429 and 5xx, so it shows at once; from 1.2.1 the app adds a pass button.
// No ": " (older apps cut at the first one).
const FREE_DELIVERY_PAUSED_MESSAGE =
  'Free delivery is paused right now because of high demand. ' +
  'With the 1-month pass, your videos keep coming. ' +
  'Get the pass in the app, or try again later.';

// From this version the app sends its pass when an upload starts. 1.2.0 (the
// first with the pass) sends it only at finalize.
const PASS_AT_START_VERSION = '1.2.1';
const FIRST_PASS_VERSION = '1.2.0';

/** True for apps that may hold a pass but only say so at finalize. */
function sendsPassOnlyAtFinalize(appVersion) {
  return !isOutdatedAppVersion(appVersion, FIRST_PASS_VERSION) &&
    isOutdatedAppVersion(appVersion, PASS_AT_START_VERSION);
}

// Refuse new work while no WhatsApp line can deliver it. Without this the app
// would upload, receive an activation code, and the user's message would go
// unanswered (the bot ignores messages older than 90s once it reconnects).
// clipCount lets a line with a message budget (Cloud API) say no before the
// clips upload instead of after. When only pass holders can get a delivery,
// free users get FREE_DELIVERY_PAUSED_MESSAGE. getPassKey is called only then
// (it may ask Google Play); passMayFollow lets an upload start whose pass is
// only sent at finalize.
async function requireDeliveryAvailable(isDeliveryAvailable, clipCount, {
  getPassKey = async () => null,
  passMayFollow = false,
} = {}) {
  if (isDeliveryAvailable(clipCount)) return;
  if (!isDeliveryAvailable(clipCount, { pass: true })) {
    throw new MobileUploadError(503, DELIVERY_UNAVAILABLE_MESSAGE);
  }
  if (passMayFollow || await getPassKey()) return;
  throw new MobileUploadError(402, FREE_DELIVERY_PAUSED_MESSAGE);
}

function requireAuthorizedSession(store, req) {
  const session = store.get(req.params.sessionId);
  if (!session) throw new MobileUploadError(404, 'Mobile upload session was not found or has expired.');
  if (!hasValidToken(session, req.get('authorization'))) {
    throw new MobileUploadError(401, 'Invalid mobile upload capability.');
  }
  if (session.state !== 'finalized' &&
      (Date.now() >= session.expiresAt || Date.now() >= session.absoluteExpiresAt)) {
    store.expire(session.id).catch(() => {});
    throw new MobileUploadError(410, 'Mobile upload session has expired.');
  }
  return session;
}

function registerMobileUploadRoutes(app, {
  limiter,
  uploadDir,
  uploadToR2,
  deleteFromR2,
  probeClip,
  createDeliverySession,
  // (clipCount, {pass}) => boolean: true while some WhatsApp line can take a
  // delivery of that many clips for a free user (or, with pass, a pass
  // holder). Defaults to always-available so callers that don't pass it keep
  // working.
  isDeliveryAvailable = () => true,
  // (purchaseToken) => Promise<passKey|null>: the X-StatusDrop-Pass header,
  // confirmed with Google Play. Without a pass a code is a free code.
  resolvePass = async () => null,
  // (passKey) => the pass status for the app, or null.
  passStatus = () => null,
  // True: apps older than CURRENT_APP_VERSION get OUTDATED_APP_MESSAGE
  // instead of an upload, before any clip is sent.
  blockOutdatedApps = false,
  logger = console,
}) {
  const store = new MobileUploadStore({ deleteFromR2, logger });

  app.post('/api/mobile/sessions', limiter, async (req, res) => {
    try {
      const appVersion = req.get('x-statusdrop-version');
      if (blockOutdatedApps && isOutdatedAppVersion(appVersion)) {
        logger.log(`Mobile upload refused: app ${appVersion || 'before 1.1.2'} is no longer supported`);
        // 426 Upgrade Required: old apps retry only 408, 409, 429 and 5xx,
        // so the message shows at once.
        throw new MobileUploadError(426, OUTDATED_APP_MESSAGE);
      }
      const manifest = validateMobileManifest(req.body);
      await requireDeliveryAvailable(isDeliveryAvailable, manifest.clips.length, {
        getPassKey: () => resolvePass(req.get('x-statusdrop-pass')),
        passMayFollow: sendsPassOnlyAtFinalize(appVersion),
      });
      const { session, token } = store.create(manifest);
      const origin = `${req.protocol}://${req.get('host')}`;
      return res.status(201).json({
        sessionId: session.id,
        uploadToken: token,
        uploadExpiresAt: new Date(session.expiresAt).toISOString(),
        uploadAbsoluteExpiresAt: new Date(session.absoluteExpiresAt).toISOString(),
        uploads: session.slots.map((slot) => ({
          order: slot.manifest.order,
          method: 'PUT',
          url: `${origin}/api/mobile/sessions/${encodeURIComponent(session.id)}/clips/${slot.manifest.order}`,
          headers: { 'Content-Type': 'video/mp4' },
        })),
      });
    } catch (error) {
      return mobileErrorResponse(res, error, logger);
    }
  });

  app.put('/api/mobile/sessions/:sessionId/clips/:order', async (req, res) => {
    let session;
    let slot;
    let tempPath;
    let sealedKey;
    let countedInFlight = false;
    try {
      session = requireAuthorizedSession(store, req);
      if (session.state !== 'uploading') {
        throw new MobileUploadError(409, 'This mobile upload is no longer accepting clips.');
      }
      const order = Number(req.params.order);
      slot = session.slots[order - 1];
      if (!Number.isSafeInteger(order) || !slot || slot.manifest.order !== order) {
        throw new MobileUploadError(404, 'Unknown mobile clip slot.');
      }
      if (slot.status === 'uploaded') {
        req.resume();
        return res.json({ success: true, order, sizeBytes: slot.manifest.sizeBytes });
      }
      if (slot.status === 'receiving') {
        throw new MobileUploadError(409, 'This clip is already uploading.');
      }

      const contentType = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const contentLength = Number(req.get('content-length'));
      if (contentType !== 'video/mp4') {
        throw new MobileUploadError(415, 'Mobile clips must use video/mp4.');
      }
      if (!Number.isSafeInteger(contentLength) || contentLength !== slot.manifest.sizeBytes) {
        throw new MobileUploadError(400, 'Clip Content-Length does not match the manifest.');
      }

      if (!store.touch(session)) {
        throw new MobileUploadError(410, 'Mobile upload session has expired.');
      }
      slot.status = 'receiving';
      session.inFlight += 1;
      countedInFlight = true;
      await fs.promises.mkdir(uploadDir, { recursive: true });
      tempPath = path.join(uploadDir, `mobile_${crypto.randomUUID()}.mp4`);
      const hash = crypto.createHash('sha256');
      let received = 0;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          received += chunk.length;
          if (received > slot.manifest.sizeBytes || received > session.manifest.profile.maxClipBytes) {
            return callback(new MobileUploadError(413, 'Uploaded clip exceeds its declared size.'));
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      const abortController = new AbortController();
      const uploadTimer = setTimeout(
        () => abortController.abort(),
        session.manifest.profile.uploadTimeoutMs || CLIP_UPLOAD_TIMEOUT_MS,
      );
      uploadTimer.unref?.();
      try {
        await pipeline(
          req,
          meter,
          fs.createWriteStream(tempPath, { flags: 'wx' }),
          { signal: abortController.signal },
        );
      } catch (error) {
        if (abortController.signal.aborted) {
          throw new MobileUploadError(408, 'Clip upload timed out.');
        }
        throw error;
      } finally {
        clearTimeout(uploadTimer);
      }
      if (received !== slot.manifest.sizeBytes) {
        throw new MobileUploadError(400, 'Uploaded clip ended before its declared size.');
      }
      if (!store.touch(session)) {
        throw new MobileUploadError(410, 'Mobile upload session expired while receiving the clip.');
      }
      const actualDigest = Buffer.from(hash.digest('hex'), 'hex');
      const expectedDigest = Buffer.from(slot.manifest.sha256, 'hex');
      if (actualDigest.length !== expectedDigest.length || !crypto.timingSafeEqual(actualDigest, expectedDigest)) {
        throw new MobileUploadError(422, `Clip ${order} failed its integrity check.`);
      }

      const metadata = await probeClip(tempPath);
      validateMobileProbe(metadata, slot.manifest, session.manifest.profile);
      sealedKey = `mobile-sealed/${session.id}/${crypto.randomBytes(12).toString('hex')}_${order}.mp4`;
      const url = await uploadToR2(tempPath, sealedKey);
      if (store.get(session.id) !== session || !store.touch(session)) {
        await deleteFromR2(sealedKey).catch(() => {});
        sealedKey = null;
        throw new MobileUploadError(410, 'Mobile upload session expired while receiving the clip.');
      }

      slot.key = sealedKey;
      slot.url = url;
      slot.status = 'uploaded';
      sealedKey = null;
      return res.status(201).json({
        success: true,
        order,
        sizeBytes: received,
        uploadExpiresAt: new Date(session.expiresAt).toISOString(),
      });
    } catch (error) {
      if (slot && slot.status === 'receiving') slot.status = 'pending';
      if (sealedKey) await deleteFromR2(sealedKey).catch(() => {});
      return mobileErrorResponse(res, error, logger);
    } finally {
      if (tempPath) await fs.promises.unlink(tempPath).catch(() => {});
      if (countedInFlight && session && session.inFlight > 0) session.inFlight -= 1;
      if (session &&
          (Date.now() >= session.expiresAt || Date.now() >= session.absoluteExpiresAt) &&
          session.state !== 'finalized') {
        store.expire(session.id).catch(() => {});
      }
    }
  });

  app.post('/api/mobile/sessions/:sessionId/finalize', limiter, async (req, res) => {
    let session;
    let countedInFlight = false;
    try {
      session = requireAuthorizedSession(store, req);
      if (session.state === 'finalized') return res.json(session.result);
      if (session.state !== 'uploading') {
        throw new MobileUploadError(409, 'This mobile upload cannot be finalized right now.');
      }
      if (session.slots.some((slot) => slot.status !== 'uploaded' || !slot.key || !slot.url)) {
        throw new MobileUploadError(409, 'Upload every clip before finalizing.');
      }
      session.state = 'finalizing';
      session.inFlight += 1;
      countedInFlight = true;
      const passKey = await resolvePass(req.get('x-statusdrop-pass'));
      // Checked again here: WhatsApp may have dropped while the clips uploaded.
      // The session goes back to 'uploading', so the app can finalize again.
      await requireDeliveryAvailable(isDeliveryAvailable, session.slots.length, {
        getPassKey: async () => passKey,
      });

      const files = session.slots.map((slot) => ({
        fileName: slot.key,
        url: slot.url,
        sizeBytes: slot.manifest.sizeBytes,
      }));
      const appVersion = req.get('x-statusdrop-version');
      const appOutdated = isOutdatedAppVersion(appVersion);
      logger.log(`Mobile delivery: ${files.length} clip(s) from app ${appOutdated ? `${appVersion || 'before 1.1.2'} (outdated)` : appVersion}${passKey ? ' with a pass' : ''}`);
      const delivery = await createDeliverySession(files, '', null, [], { appOutdated, passKey });
      const pass = passKey ? passStatus(passKey) : null;
      const result = {
        success: true,
        activationCode: delivery.activationCode,
        whatsAppUrl: delivery.waLink,
        fileCount: delivery.fileCount,
        expiresAt: delivery.expiresAt,
        ...(pass ? { pass: { active: pass.active, leftToday: pass.leftToday, dailyLimit: pass.dailyLimit, expiresAt: pass.expiresAt } } : {}),
      };
      store.markFinalized(session, result);
      return res.json(result);
    } catch (error) {
      if (session && session.state === 'finalizing') session.state = 'uploading';
      return mobileErrorResponse(res, error, logger);
    } finally {
      if (countedInFlight && session && session.inFlight > 0) session.inFlight -= 1;
    }
  });

  return store;
}

module.exports = {
  CURRENT_APP_VERSION,
  OUTDATED_APP_MESSAGE,
  FREE_DELIVERY_PAUSED_MESSAGE,
  sendsPassOnlyAtFinalize,
  requireDeliveryAvailable,
  DELIVERY_UNAVAILABLE_MESSAGE,
  isOutdatedAppVersion,
  MAX_MOBILE_CLIPS,
  MAX_CLIP_BYTES,
  MAX_TOTAL_BYTES,
  PROFILES,
  MobileUploadError,
  MobileUploadStore,
  validateMobileManifest,
  validateMobileProbe,
  registerMobileUploadRoutes,
};
