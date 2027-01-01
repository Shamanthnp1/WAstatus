const express = require('express');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
const axios = require('axios');
const rateLimit = require('express-rate-limit');
const ipKeyGenerator = rateLimit.ipKeyGenerator;
const { S3Client, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const compression = require('compression');
const crypto = require('crypto');
const { execFile } = require('child_process');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const { enforceInputLimits } = require('./src/server/inputLimits');
const { validateUploadRequest } = require('./src/server/videoTypes');
const { verifyChallenge, isValidSignature, summarizeEvent } = require('./src/server/metaWebhook');
const { isStaleMessage, MessageDeduper, WelcomeThrottle } = require('./src/server/inboundGuards');
const { JobStore } = require('./src/server/jobStore');
const { routeRecipes, collectAvailableAssets } = require('./src/server/processRouting');
const { planRecipeAssets, markLoopingImageInputs } = require('./src/server/assetResolver');
const { rasterizeTextOverlay } = require('./src/server/textRaster');
const tgsRaster = require('./src/server/tgsRaster');
const musicRoutes = require('./src/server/musicRoutes');
const { validateRecipe } = require('./src/server/recipeValidator');
const { planRender, planChunk, chunkCount } = require('./src/server/renderEngine');
const { RequestContext, cleanupRequest, makeR2Deps, startupSweep, makeSweepDeps } = require('./src/server/cleanup');
const { EncodeSemaphore, defaultEncodeSemaphore } = require('./src/server/encodeSemaphore');
const {
  runGatedEncode,
  buildRecipeCommand,
  encodeRecipePlan,
  tightenEncodeOptions,
  FULL_VIDEO_TIMEOUT_MS,
  CHUNK_TIMEOUT_MS,
  RETRY_SIZE_MB,
  MAX_ENCODE_ATTEMPTS,
} = require('./src/server/encodeExec');
const { CLIP_DURATION_LIMIT } = require('./src/shared/constants');
const {
  registerMobileUploadRoutes,
  MobileUploadError,
  DELIVERY_UNAVAILABLE_MESSAGE,
  FREE_DELIVERY_PAUSED_MESSAGE,
  CURRENT_APP_VERSION,
} = require('./src/server/mobileUpload');
const { registerWebRetirement } = require('./src/server/webRetirement');
const { downloadToFile } = require('./src/server/mediaDownload');
const { parseLineConfigs, isLineReady, pickDeliveryLine, isUnfinishedPairing, clearAuthDir, reconnectPlan } = require('./src/server/whatsappLines');
const {
  CLOUD_VIDEO_MAX_BYTES,
  parseCloudConfig,
  createCloudClient,
  extractInboundMessages,
  extractFailedStatuses,
  extractWabaId,
  hasBillableStatus,
  summarizeServiceUsage,
} = require('./src/server/cloudApi');
const { CloudBudget, parseBudgetConfig, callingCode } = require('./src/server/cloudBudget');
const { CodeQuota, parseQuotaConfig } = require('./src/server/codeQuota');
const {
  createPlayBilling,
  createWorkloadTokenSource,
  parseServiceAccount,
  parseWorkloadConfig,
} = require('./src/server/playBilling');
const { createPassResolver, registerPassRoutes } = require('./src/server/passRoutes');
const { acquireLease } = require('./src/server/waLease');
require('dotenv').config();

// ========================
// APP SETUP
// ========================
const app = express();
app.use(compression());
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

if (!ffmpegStatic) {
  console.error('ffmpeg-static path is null!');
  process.exit(1);
}

console.log('FFmpeg path:', ffmpegStatic);
console.log('FFprobe path:', ffprobePath);
ffmpeg.setFfmpegPath(ffmpegStatic);
ffmpeg.setFfprobePath(ffprobePath);

// ========================
// MIDDLEWARE
// ========================
app.use(cors({
  origin: [
    'https://wastatusvideo.com',
    'https://www.wastatusvideo.com',
    'https://wastatus-sigma.vercel.app',
    'http://localhost:3000'
  ],
  methods: ['GET', 'POST', 'PUT'],
  credentials: true
}));
// Keep the exact bytes of the body so the Meta webhook can verify its
// X-Hub-Signature-256 HMAC (which is computed over the raw payload).
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
app.use(express.static('public'));
// Serve Bootstrap Icons fonts/CSS for the in-app editor controls.
app.use('/vendor/bootstrap-icons', express.static(path.join(__dirname, 'node_modules/bootstrap-icons/font')));
// Serve @fontsource font CSS + files for the editor's text font picker.
app.use('/vendor/fonts', express.static(path.join(__dirname, 'node_modules/@fontsource')));
// Serve pako (gunzip .tgs) + lottie-web (render animated stickers) for the editor.
app.use('/vendor/pako', express.static(path.join(__dirname, 'node_modules/pako/dist')));
app.use('/vendor/lottie', express.static(path.join(__dirname, 'node_modules/lottie-web/build/player')));

// The website compressor is retired; the Android app compresses on-device.
// Answer the web-only routes (upload-url, process, job, library, music) with
// 410 Gone before they can start an upload or encode. Must stay registered
// ahead of musicRoutes and the /api/upload-url, /api/process and /api/job
// handlers below. See src/server/webRetirement.js.
registerWebRetirement(app);

// Mount the music / asset endpoints: GET /api/library (curated royalty-free
// library) and POST /api/music/upload-url + POST /api/music/validate (user
// audio upload path). No streaming-rip/import surface is exposed (Req 8.4).
musicRoutes.register(app);
app.use((req, res, next) => {
  req.on('aborted', () => {
    console.warn(`Request aborted by client: ${req.path}`);
  });
  next();
});

// ========================
// FOLDERS
// ========================
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });
if (!fs.existsSync('compressed')) fs.mkdirSync('compressed', { recursive: true });
// Persistent cache for animated .tgs stickers rendered to .webp (Stage 3), so
// built-in stickers are rendered once and reused across requests.
if (!fs.existsSync('tgs-cache')) fs.mkdirSync('tgs-cache', { recursive: true });

// ========================
// CLOUDFLARE R2 SETUP
// ========================
const r2Client = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

// ========================
// CLEANUP_PROCESS WIRING
// ========================
// Set of RequestContext ledgers for requests currently in progress. The
// Startup_Sweep consults this so live work is retained while orphan temp files
// from a previous run are reclaimed (Req 14.5). Each /api/process invocation
// registers its ledger here on entry and removes it in `finally`.
const activeRequests = new Set();

// Production Cleanup_Process dependencies built from the real R2/S3 client and
// `fs`. cleanupRequest(ctx, cleanupDeps) deletes every registered local path
// and R2 key, logs per-item failures without aborting (Req 14.6), then lists
// the request prefix and re-attempts any survivor (Req 14.7/14.8).
const cleanupDeps = makeR2Deps({
  r2Client,
  bucket: process.env.R2_BUCKET_NAME,
  DeleteObjectCommand,
  ListObjectsV2Command,
  fs,
  logger: console,
});

/**
 * Collect the R2 object keys of UPLOADED Music_Track / Sticker assets referenced
 * by a recipe. These are non-output assets baked into the single encode, so they
 * are safe to purge once rendering is done; they are registered in the request
 * ledger (cleaned in the request `finally`) AND carried on the session so
 * delivery-time cleanup re-attempts their removal within 60s of delivery (Req
 * 14.2/14.4). Library (server-owned) assets are not uploaded and carry no key,
 * so they are never deleted.
 *
 * @param {Object|null} recipe
 * @returns {string[]}
 */
function collectAssetR2Keys(recipe) {
  const keys = [];
  if (!recipe) return keys;
  const music = recipe.audio && recipe.audio.music;
  if (music) {
    if (music.key) keys.push(String(music.key));
    else if (music.assetRef) keys.push(`music/${music.assetRef}`);
  }
  const stickers = Array.isArray(recipe.stickers) ? recipe.stickers : [];
  for (const sticker of stickers) {
    // Only uploaded stickers carry an R2 key; library stickers are server-owned.
    if (sticker && sticker.key) keys.push(String(sticker.key));
  }
  return keys;
}

// ========================
// SESSION STORAGE
// ========================
const sessions = new Map();
const recentlySentCodes = new Set();
// A valid code can be claimed for five minutes. Once claimed, one delivery
// owner gets a bounded 30-minute attempt; duplicate messages never run a second
// sender against the same R2 objects.
const DELIVERY_ACTIVATION_TTL_MS = 5 * 60 * 1000;
const DELIVERY_WATCHDOG_MS = 30 * 60 * 1000;

async function expireDeliverySession(code, reason = 'expired', includeProcessing = false) {
  const session = sessions.get(code);
  if (!session || (!includeProcessing && session.status === 'processing')) return false;

  // Remove ownership synchronously before awaiting R2 so a redemption cannot
  // race an expiry callback that has already started deleting files.
  sessions.delete(code);
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  if (session.deliveryWatchdog) clearTimeout(session.deliveryWatchdog);
  for (const file of (session.files || [])) {
    try {
      await deleteFromR2(file.fileName);
      console.log(`R2 cleanup: ${file.fileName} deleted`);
    } catch (err) {
      console.error('R2 cleanup error:', err.message);
    }
  }
  for (const key of (session.assetKeys || [])) {
    try { await deleteFromR2(key); } catch (err) { console.error('R2 asset cleanup error:', err.message); }
  }
  console.log(`Session ${reason} & R2 cleaned: ${code}`);
  return true;
}

function scheduleDeliveryExpiry(code, session, ttlMs = DELIVERY_ACTIVATION_TTL_MS) {
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  session.expiryTimer = setTimeout(() => {
    expireDeliverySession(code, 'expired').catch((error) => {
      console.error(`Session expiry failed for ${code}:`, error.message);
    });
  }, ttlMs);
  session.expiryTimer.unref?.();
  return session.expiryTimer;
}

setInterval(async () => {
  const now = Date.now();
  for (const [code, session] of sessions.entries()) {
    if (session.status !== 'processing' && now - session.createdAt > DELIVERY_ACTIVATION_TTL_MS) {
      await expireDeliverySession(code, 'sweep-expired');
    }
  }
}, 60000).unref?.();

// =======================
// RATE LIMITING
// =======================
// Azure App Service's X-Forwarded-For includes the client PORT
// (e.g. "1.2.3.4:56789"), which express-rate-limit rejects as an invalid IP
// (ERR_ERL_INVALID_IP_ADDRESS) — breaking correct per-IP keying. Normalize to a
// clean IP here so requests are rate-limited by address, not address+port.
function clientIpKey(req) {
  let ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
  const v6 = ip.match(/^\[(.+)\]:\d+$/);            // "[::1]:5678" -> "::1"
  if (v6) ip = v6[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) { // "1.2.3.4:5678" -> "1.2.3.4"
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  // Run through the library's helper so IPv6 addresses are keyed by subnet
  // (prevents IPv6 users bypassing limits by rotating within their block).
  return ipKeyGenerator ? ipKeyGenerator(ip) : ip;
}

// Only the Android app's /api/mobile/* session + finalize routes use this now
// (the web routes answer 410 before reaching it). Each app delivery spends 2
// requests, and mobile carriers put many phones behind one IP — the library
// also groups IPv6 users by /56 subnet — so 200/day keeps people on the same
// network from locking each other out (100 deliveries per shared address).
const limiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 200,
  message: { error: 'Daily limit reached! Try again tomorrow.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/api/health',
  keyGenerator: clientIpKey,
  // We normalize the IP ourselves (Azure appends a port), so disable the
  // library's built-in IP validation that would otherwise error on it.
  validate: { ip: false },
});

// ========================
// HELPER FUNCTIONS
// ========================
function generateCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    const buffer = [];
    for (let i = 0; i < 9; i++) buffer.push(chars[crypto.randomInt(chars.length)]);
    if (!buffer.some((char) => /[0-9]/.test(char))) {
      buffer[crypto.randomInt(buffer.length)] = String(crypto.randomInt(10));
    }
    const code = buffer.join('');
    if (!sessions.has(code) && !recentlySentCodes.has(code)) return code;
  }
  throw new Error('Could not allocate a unique activation code.');
}

function getVideoDuration(filePath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error('ffprobe timeout after 30s'));
    }, 30000);
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) return reject(err);
      const duration = metadata.format.duration;
      console.log(`Video duration: ${duration} seconds`);
      resolve(duration);
    });
  });
}

function getVideoDimensions(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      const v = metadata.streams.find(s => s.codec_type === 'video');
      const hasAudio = metadata.streams.some(s => s.codec_type === 'audio');
      resolve({ width: v?.width || 1080, height: v?.height || 1920, hasAudio });
    });
  });
}

const mobileProbeSemaphore = new EncodeSemaphore(2);
const MAX_QUEUED_MOBILE_PROBES = 20;

async function probeMobileClip(filePath) {
  if (mobileProbeSemaphore.queued >= MAX_QUEUED_MOBILE_PROBES) {
    throw new Error('Mobile verification is busy. Please retry shortly.');
  }
  const release = await mobileProbeSemaphore.acquire();
  try {
    return await new Promise((resolve, reject) => {
      execFile(
        ffprobePath,
        [
          '-v', 'error',
          '-print_format', 'json',
          '-show_format',
          '-show_streams',
          filePath,
        ],
        {
          timeout: 30_000,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error) {
            return reject(new Error(
              error.killed
                ? 'Mobile clip ffprobe timeout after 30s'
                : `Mobile clip ffprobe failed: ${error.message}`,
            ));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch (_) {
            reject(new Error('Mobile clip ffprobe returned invalid metadata.'));
          }
        },
      );
    });
  } finally {
    release();
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Convert phone number to Baileys JID
function toJid(numberOrJid) {
  if (!numberOrJid) return null;
  if (numberOrJid.includes('@')) return numberOrJid;
  return `${numberOrJid.replace(/^\+/, '').replace(/\D/g, '')}@s.whatsapp.net`;
}

// Pseudonymous identifier for operational logs. Never log the sender's full
// WhatsApp JID/phone number or activation-message text.
function senderLogId(jid) {
  if (!jid) return 'unknown';
  return crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0, 10);
}



// Inbound guards (see src/server/inboundGuards.js for the full rationale).
// These exist because one customer received the welcome reply eight times in a
// minute: history replays looked live, duplicate deliveries were answered twice,
// and there was no per-sender throttle at all.
const messageDeduper = new MessageDeduper();
const welcomeThrottle = new WelcomeThrottle();

// Keep the throttle map from growing unbounded on a long-running process.
setInterval(() => welcomeThrottle.prune(), 10 * 60 * 1000).unref?.();

// ========================
// FFMPEG OPTIONS
// ========================
// Output frame rate handed to ffmpeg's -r. Capping at ~30fps keeps WhatsApp from
// re-encoding the clip at the Status step — it does not pass 60fps through.
// Set FPS_CAP=off to remove the flag and let the source frame rate survive.
const FPS_CAP = process.env.FPS_CAP || '29.97';

// Is a bare `ffmpeg` resolvable on PATH? Baileys needs this (it shells out to
// `ffmpeg` for video thumbnails + metadata); our own encoding uses the
// ffmpeg-static absolute path and does NOT depend on it. Cached after first call.
let _ffmpegOnPath = null;
function ffmpegOnPath() {
  if (_ffmpegOnPath !== null) return _ffmpegOnPath;
  try {
    require('child_process').execFileSync('ffmpeg', ['-version'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    _ffmpegOnPath = true;
  } catch (_) {
    _ffmpegOnPath = false;
  }
  return _ffmpegOnPath;
}

function getOutputOptions(duration, inputHeight = 1920, attempt = 0, enc = {}) {
  console.log(`✓ getOutputOptions called!`);
  // Encode target — defaults reproduce the exact WhatsApp_Spec 1080×1920 output
  // (byte-identical to the legacy path). The optional 60s mode overrides these
  // with a 720×1280 / lower-bitrate profile so a 60s clip still fits under 16MB.
  const W = enc.width || 1080;
  const H = enc.height || 1920;
  const crf = enc.crf != null ? enc.crf : 23;
  const maxrateK = enc.maxrateK != null ? enc.maxrateK : 3800;
  const bufsizeK = enc.bufsizeK != null ? enc.bufsizeK : 5700;
  let vfFilter = `scale=w=${W}:h=${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
  const base = [
    '-vf', vfFilter,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-color_primaries', 'bt470bg',
    '-color_trc', 'bt709',
    '-colorspace', 'bt470bg',
    '-crf', String(crf),
    '-maxrate', maxrateK + 'k',
    '-bufsize', bufsizeK + 'k',
    '-g', '250',
    '-profile:v', 'high',
    '-level:v', '4.0',
    '-x264-params', 'sei=0',
    // Frame-rate cap. This was disabled in "fps boosting" (2bbca92) to keep 60fps
    // smoothness, but that removed the guard the earlier comment warned about:
    // WhatsApp struggles with 60 FPS statuses and re-encodes them at the Status
    // step, which destroys the passthrough this whole spec exists to achieve.
    // Modern phones record 1080p60/4K60 by default, so most uploads were hitting it.
    // Set FPS_CAP=off to restore the uncapped behaviour for comparison.
    ...(FPS_CAP === 'off' ? [] : ['-r', FPS_CAP]),
    '-c:a', 'aac',
    '-ar', '44100',
    '-ac', '2',
    '-b:a', '128k',
    '-brand', 'isom',
    '-movflags', '+faststart',
    '-f', 'mp4',
    '-threads', '2',
  ];
  // Attempt 0 is the exact WhatsApp_Spec encode (byte-identical legacy output).
  // Retries (attempt > 0) progressively lower the bitrate so an over-size clip
  // actually shrinks instead of failing the "under 16MB" check forever.
  return tightenEncodeOptions(base, attempt);
}

// Encode profile for the optional "Longer clips — 60s per part" mode: 720×1280
// at ~2 Mbps. At this bitrate 720p looks cleaner than a starved 1080p, and a
// ~59s clip lands comfortably under the 16MB WhatsApp limit.
const LONG_CLIP_ENC = { width: 720, height: 1280, crf: 24, maxrateK: 2200, bufsizeK: 3300 };
const LONG_CLIP_SECONDS = 59; // safety margin under WhatsApp's ~60s ceiling

// ========================
// ENCODE EXECUTION (semaphore-gated, with timeouts + size retry)
// ========================
// The encode-execution helpers (runGatedEncode, buildRecipeCommand,
// encodeRecipePlan) and the timeout / retry constants live in
// ./src/server/encodeExec.js so they can be unit-tested deterministically with
// mocked ffmpeg, a mock semaphore, and a mock fs (no real encoding / real time).
// They are imported at the top of this file and used unchanged below.

async function splitVideo(inputPath, outputDir, duration, chunkDuration = 29, inputHeight = 1920, enc = {}) {
  const totalChunks = Math.ceil(duration / chunkDuration);
  console.log(`Splitting into ${totalChunks} chunks of ${chunkDuration}s each`);

  const chunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const startTime = i * chunkDuration;
    const chunkFileName = `chunk_${uuidv4()}.mp4`;
    const chunkPath = path.join(outputDir, chunkFileName);
    chunks.push({ index: i, startTime, chunkPath });
  }

  // Semaphore-gated fan-out: every chunk encode acquires a permit from the
  // shared EncodeSemaphore, so simultaneous encodes never exceed the CPU-derived
  // Concurrency_Limit and the rest queue (Req 13.1/13.2). This replaces the old
  // hardcoded BATCH_SIZE ladder + per-batch Promise.all. The ffmpeg command per
  // chunk is unchanged, so skip-path chunk output stays byte-for-byte identical.
  const chunkPaths = await Promise.all(
    chunks.map(async ({ index, startTime, chunkPath }) => {
      let startAttempt = (chunkDuration >= 59) ? 1 : 0;
      for (let attempt = startAttempt; attempt < MAX_ENCODE_ATTEMPTS; attempt++) {
        await runGatedEncode(
          () => ffmpeg(inputPath)
            .setStartTime(startTime)
            .setDuration(chunkDuration)
            .outputOptions(getOutputOptions(chunkDuration, inputHeight, attempt, enc)),
          chunkPath,
          CHUNK_TIMEOUT_MS,
          `Chunk ${index + 1}`
        );

        const sizeMB = fs.statSync(chunkPath).size / (1024 * 1024);
        if (sizeMB <= RETRY_SIZE_MB) {
          console.log(`✓ Chunk ${index + 1}/${totalChunks} done! Size: ${sizeMB.toFixed(2)}MB`);
          return chunkPath;
        }
        console.log(`⚠️ Chunk ${index + 1} failed size check (${sizeMB.toFixed(2)}MB > 15.5MB). Retrying...`);
      }
      throw new Error(`Chunk ${index + 1} could not be compressed under 16MB.`);
    })
  );
  return chunkPaths;
}

async function compressVideo(inputPath, outputPath, knownDuration, inputHeight = 1920, enc = {}) {
  const duration = Number.isFinite(knownDuration) ? knownDuration : await getVideoDuration(inputPath);
  let startAttempt = (duration >= 59) ? 1 : 0;

  for (let attempt = startAttempt; attempt < MAX_ENCODE_ATTEMPTS; attempt++) {
    console.log(`🎬 compressVideo → Attempt ${attempt} | height:${inputHeight}`);
    // Gated through the EncodeSemaphore with the 600s full-video timeout. The
    // ffmpeg command is unchanged, so skip-path output stays byte-for-byte
    // identical to the no-editor flow (Req 1.2/1.4/1.5).
    await runGatedEncode(
      () => ffmpeg(inputPath).outputOptions(getOutputOptions(duration, inputHeight, attempt, enc)),
      outputPath,
      FULL_VIDEO_TIMEOUT_MS,
      `compressVideo attempt ${attempt}`
    );

    const postFFmpegSha = await sha256File(outputPath);
    console.log(`🔬 [HASH] Post-FFmpeg local file: ${postFFmpegSha}`);

    const sizeMB = fs.statSync(outputPath).size / (1024 * 1024);
    if (sizeMB <= RETRY_SIZE_MB) {
      console.log(`✓ Compression successful! Size: ${sizeMB.toFixed(2)}MB`);
      return;
    }
    console.log(`⚠️ Attempt ${attempt} failed size check (${sizeMB.toFixed(2)}MB > 15.5MB). Retrying...`);
  }
  throw new Error('Video could not be compressed under 16MB even at 540p resolution.');
}

async function uploadToR2(filePath, fileName) {
  try {
    const r2Start = Date.now();
    console.log(`Uploading to R2: ${fileName}`);
    const stats = await fs.promises.stat(filePath);
    const fileStream = fs.createReadStream(filePath);
    const command = new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: fileName,
      Body: fileStream,
      ContentLength: stats.size,
      ContentType: 'video/mp4',
    });
    const abortController = new AbortController();
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        abortController.abort();
        fileStream.destroy();
        reject(new Error('R2 upload timeout after 5 minutes'));
      }, 300000);
    });
    try {
      await Promise.race([
        r2Client.send(command, { abortSignal: abortController.signal }),
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
    const publicUrl = `${process.env.R2_PUBLIC_URL}/${fileName}`;
    console.log(`R2 Upload success! ✓ (${((Date.now() - r2Start) / 1000).toFixed(2)}s)`);
    return publicUrl;
  } catch (error) {
    console.error('R2 Upload Error:', error.message);
    throw error;
  }
}

async function deleteFromR2(fileName) {
  await r2Client.send(new DeleteObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: fileName,
  }));
}

// ========================
// R2 ORPHAN SWEEP (safety net for the "code never redeemed" + restart case)
// ========================
// While the server runs, each session's expiry timer + the 60s interval sweep
// delete a never-redeemed video from R2 within ~5 min. But those timers live in
// memory: if the process restarts before they fire, the session Map is lost and
// the already-uploaded R2 object would be orphaned forever. This sweep reclaims
// such orphans by listing only the EPHEMERAL prefixes and deleting objects that
// are (a) older than a wide safety margin and (b) not referenced by any live
// session. Permanent assets (library/, stickers/) are never listed, so they are
// never at risk.
const R2_ORPHAN_AGE_MS = 30 * 60 * 1000; // 30 min — far beyond the 5-min delivery window
const R2_EPHEMERAL_PREFIXES = ['compressed_', 'chunk_', 'uploads/', 'music/', 'mobile-sealed/'];

async function listR2ObjectsByPrefix(prefix) {
  const objects = [];
  let ContinuationToken;
  do {
    const resp = await r2Client.send(new ListObjectsV2Command({
      Bucket: process.env.R2_BUCKET_NAME,
      Prefix: prefix,
      ContinuationToken,
    }));
    for (const obj of (resp.Contents || [])) objects.push(obj);
    ContinuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects;
}

async function sweepOrphanR2Objects() {
  // Names still owned by a live session (pending delivery / retry window) must
  // never be deleted, regardless of age.
  const tracked = new Set();
  for (const session of sessions.values()) {
    for (const f of (session.files || [])) if (f && f.fileName) tracked.add(f.fileName);
    for (const k of (session.assetKeys || [])) if (k) tracked.add(k);
  }
  const now = Date.now();
  let removed = 0;
  for (const prefix of R2_EPHEMERAL_PREFIXES) {
    let objects;
    try {
      objects = await listR2ObjectsByPrefix(prefix);
    } catch (err) {
      console.error(`R2 orphan sweep: list "${prefix}" failed: ${err.message}`);
      continue;
    }
    for (const obj of objects) {
      const key = obj.Key;
      if (!key || tracked.has(key)) continue; // owned by a live session
      const age = now - new Date(obj.LastModified).getTime();
      if (!(age > R2_ORPHAN_AGE_MS)) continue; // too fresh — could be in-flight
      try {
        await deleteFromR2(key);
        removed++;
        console.log(`🧹 R2 orphan removed: ${key} (age ${Math.round(age / 60000)}m)`);
      } catch (err) {
        console.error(`R2 orphan delete "${key}" failed: ${err.message}`);
      }
    }
  }
  if (removed) console.log(`🧹 R2 orphan sweep: removed ${removed} stale object(s).`);
  return removed;
}

// ========================
// BAILEYS WHATSAPP TRANSPORT
// ========================
// One entry per linked WhatsApp number ("line"). Each line has its own Baileys
// socket, auth folder, connection state and reconnect backoff. Line 1 uses the
// original WHATSAPP_BUSINESS_NUMBER / BAILEYS_AUTH_DIR, so a deployment without
// WHATSAPP_BUSINESS_NUMBER_2 runs exactly one line, as before. Auth folders are
// configurable so they can point at a persistent volume (Azure /home, etc.).
// See src/server/whatsappLines.js.
const WA_LINES = parseLineConfigs(process.env).map((config) => ({
  ...config,
  sock: null,
  connected: false,
  reconnecting: false,
  reconnectAttempts: 0, // consecutive failed reconnects; drives the backoff
  stopped: null,        // why the line gave up for good (see reconnectPlan), or null
  openedAt: 0,          // when the current connection opened (0 while down)
  lastAssignedAt: 0,    // order of the last activation code pointed at this line
}));

// WhatsApp Cloud API line (Meta's official API), next to the Baileys lines.
// Users reach it through the same wa.me link; their message arrives at
// POST /webhook and the clips go out through the Graph API. See
// src/server/cloudApi.js. A number on the Cloud API can't also be in a
// WhatsApp app, so a Baileys line with the same number is never started.
const CLOUD_CONFIG = parseCloudConfig(process.env);
const CLOUD_LINE = CLOUD_CONFIG.enabled ? {
  id: 'cloud',
  kind: 'cloud',
  number: CLOUD_CONFIG.number,
  phoneNumberId: CLOUD_CONFIG.phoneNumberId,
  client: createCloudClient({
    token: CLOUD_CONFIG.token,
    phoneNumberId: CLOUD_CONFIG.phoneNumberId,
    graphVersion: CLOUD_CONFIG.graphVersion,
  }),
  connected: false,  // true once the token and number check out (checkCloudLine)
  stopped: null,     // set when the settings point at the wrong number
  lastAssignedAt: 0,
} : null;
if (CLOUD_LINE) {
  for (const line of WA_LINES) {
    if (line.number && line.number === CLOUD_LINE.number) {
      line.replacedByCloud = true;
      line.stopped = 'this number now runs on the WhatsApp Cloud API';
    }
  }
}
// Messages the Cloud API line may send: inside Meta's 1,000 free a month by
// default, spread over the days left. See src/server/cloudBudget.js. Kept
// next to the login folders, so on Azure it lives in /home and survives restarts.
const CLOUD_BUDGET = CLOUD_LINE ? new CloudBudget({
  file: process.env.CLOUD_USAGE_FILE
    || path.join(path.dirname(path.resolve(WA_LINES[0].authDir)), '.statusdrop-cloud-usage.json'),
  ...parseBudgetConfig(process.env),
  // Keys the per-number hashes, so the usage file alone can't be matched back to numbers.
  hashKey: CLOUD_CONFIG.appSecret,
}) : null;

// Codes per WhatsApp number per day: FREE_DAILY_CODES free (off until the
// Play app sells the pass), or PASS_DAILY_CODES with a pass. See
// src/server/codeQuota.js. Counted on every line, Cloud API and Baileys.
const QUOTA_HASH_KEY = process.env.QUOTA_HASH_KEY || process.env.META_APP_SECRET || '';
const CODE_QUOTA = QUOTA_HASH_KEY ? new CodeQuota({
  file: process.env.CODE_QUOTA_FILE
    || path.join(path.dirname(path.resolve(WA_LINES[0].authDir)), '.statusdrop-code-quota.json'),
  hashKey: QUOTA_HASH_KEY,
  ...parseQuotaConfig(process.env),
}) : null;
if (!CODE_QUOTA) console.warn('[quota] No QUOTA_HASH_KEY or META_APP_SECRET: codes are not limited and the pass is off.');

// Google Play check for the pass. Signs in as the pass-checker account with
// the web app's Azure identity (PLAY_WIF_*, no key file), or with a JSON key
// (PLAY_SERVICE_ACCOUNT_JSON) as a fallback.
let PLAY_BILLING = null;
let PLAY_BILLING_MODE = 'off';
try {
  const packageName = process.env.PLAY_PACKAGE_NAME || undefined;
  const serviceAccount = parseServiceAccount(process.env.PLAY_SERVICE_ACCOUNT_JSON);
  const workload = serviceAccount ? null : parseWorkloadConfig(process.env);
  if (serviceAccount) {
    PLAY_BILLING = createPlayBilling({ serviceAccount, packageName });
    PLAY_BILLING_MODE = `key for ${serviceAccount.client_email}`;
  } else if (workload) {
    PLAY_BILLING = createPlayBilling({ tokenSource: createWorkloadTokenSource(workload), packageName });
    PLAY_BILLING_MODE = `Azure identity as ${workload.serviceAccountEmail}`;
  }
} catch (err) {
  console.error(`!!! [pass] Google Play pass check is off: ${err.message}`);
}
const PASS_RESOLVER = createPassResolver({ billing: PLAY_BILLING, quota: CODE_QUOTA });
console.log(`[quota] Free codes: ${CODE_QUOTA?.enabled ? `${CODE_QUOTA.freeDailyCodes} a day per WhatsApp number` : 'not limited'}; pass: ${PLAY_BILLING && CODE_QUOTA ? `${CODE_QUOTA.passDailyCodes} a day on up to ${CODE_QUOTA.passNumbers} numbers (${PLAY_BILLING_MODE})` : 'off (no Google Play sign-in set)'}.`);
// One check at start (logged): sign-in and Play Console permission both work.
if (PLAY_BILLING) {
  setTimeout(() => {
    PLAY_BILLING.selfCheck().then((r) => {
      if (r.ok) console.log(`[pass] Google Play pass check ready (${PLAY_BILLING_MODE}): ${r.detail}.`);
      else console.error(`!!! [pass] Google Play pass check is not working (${PLAY_BILLING_MODE}): ${r.detail}`);
    });
  }, 5000).unref();
}

// Every line that can take a delivery: the Cloud API line, then the Baileys
// lines that still run. Baileys-only work (connecting, the lease, shutdown)
// keeps using WA_LINES.
const BAILEYS_DELIVERY_LINES = WA_LINES.filter((line) => !line.replacedByCloud);
const DELIVERY_LINES = [
  ...(CLOUD_LINE ? [CLOUD_LINE] : []),
  ...BAILEYS_DELIVERY_LINES,
];
// When no Baileys number works, the Cloud API line takes over and may use the
// rest of the month's free messages, not just today's share. CLOUD_FALLBACK=off
// keeps it to the daily share.
const CLOUD_FALLBACK = process.env.CLOUD_FALLBACK !== 'off';
// Set on SIGTERM: Azure starts the new container before it stops the old one.
// The old one must hang up and stay down, or the two fight over the same
// WhatsApp login (code 440), which is what put both numbers into 403.
let shuttingDown = false;
// Handover lease on storage shared by old and new containers (/home on Azure),
// next to the login folders. Held while this process owns the WhatsApp lines.
const WA_LEASE_FILE = process.env.WA_LEASE_FILE
  || path.join(path.dirname(path.resolve(WA_LINES[0].authDir)), '.statusdrop-wa-lease.json');
const WA_LEASE_OWNER = `${os.hostname()}/${process.pid}/${new Date().toISOString()}`;
let waLease = null;
let lineAssignSeq = 0;

// Kill switch for moving the server: WHATSAPP_ENABLED=false keeps this process
// from connecting (or wiping) any WhatsApp line, while the HTTP server keeps
// running. Two servers using the same saved WhatsApp login must never be
// connected at once — they knock each other off and risk a logout — so the old
// server is switched off with this before its login files are copied over.
// Unset or anything else means enabled (unchanged behaviour).
const WHATSAPP_ENABLED = process.env.WHATSAPP_ENABLED !== 'false';

// Apps older than 1.1.2 (no forced Google Play update, clips that blur on
// Status) are told to update when they try to upload. BLOCK_OLD_APPS=off lets
// them upload again without a new deploy.
const BLOCK_OLD_APPS = process.env.BLOCK_OLD_APPS !== 'off';

function lineTag(line) { return `[WA ${line.id}]`; }

// Public status for /api/health. Never includes the phone number.
// WHATSAPP_ENABLED switches off Baileys only: the Cloud API line shares no
// login between servers, so it has no reason to stop during a move.
function lineStatus(line) {
  if (line.kind === 'cloud') {
    if (line.connected) {
      if (cloudCanTake(1)) return 'connected';
      // Today's share is used: 'fallback' while it covers for dead Baileys
      // numbers, 'paused' while Baileys carries the traffic.
      if (cloudFallbackActive() && cloudCanTake(1, { fallback: true })) return 'fallback';
      return 'paused';
    }
    return line.stopped ? 'stopped' : 'disconnected';
  }
  if (!WHATSAPP_ENABLED) return 'disabled';
  if (line.connected && line.sock) return 'connected';
  if (line.stopped) return 'stopped';
  return line.sock?.authState?.creds?.registered === false ? 'not_linked' : 'disconnected';
}

// Cloud API messages still owed to open deliveries on that line: one per clip
// not sent yet (the verified text rides on the first clip's caption).
function cloudReservedMessages() {
  let reserved = 0;
  for (const session of sessions.values()) {
    // Held codes (over the free limit, waiting for a pass) reserve nothing:
    // the limit notice must fit, and they need room again when sent.
    if (session.lineId === 'cloud' && !session.quotaHeld &&
        (session.status === 'pending' || session.status === 'processing')) {
      reserved += Math.max(0, (session.files?.length || 0) - (session.cloudSent || 0));
    }
  }
  return reserved;
}

// Room in the Cloud API budget for a new delivery of `clipCount` clips?
// fallback: only the monthly budget counts (see CLOUD_FALLBACK). pass: a pass
// holder's delivery, which may use paid messages (CLOUD_PAID_MESSAGES).
function cloudCanTake(clipCount = 1, { fallback = false, pass = false } = {}) {
  return !!CLOUD_BUDGET
    && CLOUD_BUDGET.canSpend(clipCount, cloudReservedMessages(), { ignoreDaily: fallback, pass });
}

function baileysReady() {
  return BAILEYS_DELIVERY_LINES.some(isLineReady);
}

// No Baileys number can deliver, so the Cloud API line covers for them.
function cloudFallbackActive() {
  return CLOUD_FALLBACK && !!CLOUD_LINE && isLineReady(CLOUD_LINE) && !baileysReady();
}

// Which line a new code points at, in this order:
//   1. Cloud API, while today's share of its free messages lasts
//   2. a Baileys number (the least busy one)
//   3. Cloud API again when no Baileys number works, using the rest of the
//      month's free messages
// Clips over the Cloud API's 16 MiB limit skip step 1 and go to Baileys.
// In step 3 a pass holder (pass) may also use paid messages.
// Returns { line, fallback } or null when nothing can deliver.
function chooseDeliveryLine(files, { pass = false } = {}) {
  const clips = files.length;
  const oversized = files.some((file) => Number(file.sizeBytes) > CLOUD_VIDEO_MAX_BYTES);
  const cloudUp = !!CLOUD_LINE && isLineReady(CLOUD_LINE);
  if (cloudUp && !oversized && cloudCanTake(clips)) return { line: CLOUD_LINE, fallback: false };
  const baileys = pickDeliveryLine(BAILEYS_DELIVERY_LINES, activeDeliveriesOn);
  if (baileys) return { line: baileys, fallback: false };
  if (cloudFallbackActive() && cloudCanTake(oversized ? 1 : clips, { fallback: true, pass })) {
    // An oversized code here only gets the one-message "too large" notice.
    return { line: CLOUD_LINE, fallback: true };
  }
  return null;
}

// True while some line can take a delivery of `clipCount` clips, for a free
// user or (pass) a pass holder. The mobile routes refuse new uploads
// otherwise: free users with FREE_DELIVERY_PAUSED_MESSAGE when only pass
// holders can still get one, everyone with 503 when nobody can.
function isWhatsAppDeliveryAvailable(clipCount = 1, { pass = false } = {}) {
  const cloudUp = !!CLOUD_LINE && isLineReady(CLOUD_LINE);
  if (cloudUp && cloudCanTake(clipCount)) return true;
  if (baileysReady()) return true;
  return cloudFallbackActive() && cloudCanTake(clipCount, { fallback: true, pass });
}

// Open (not yet delivered) activation codes pointed at this line.
function activeDeliveriesOn(line) {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.lineId === line.id && (session.status === 'pending' || session.status === 'processing')) {
      count++;
    }
  }
  return count;
}

// Device footprint = the client type WhatsApp shows for the linked device. We
// persist a randomly chosen footprint alongside the auth so it stays consistent
// across reconnects of the SAME session — but a RESET_BAILEYS re-link (which
// wipes the auth dir) regenerates a NEW random one. So each fresh link presents
// as a different device type, not a repeat of the previously flagged one.
// (Baileys already regenerates the Signal identity keys on re-link, so a re-link
// is cryptographically a new device regardless; this just varies the visible
// device type to match.)
const DEVICE_FOOTPRINT_POOL = [
  Browsers.macOS('Desktop'),
  Browsers.windows('Desktop'),
  Browsers.macOS('Chrome'),
  Browsers.windows('Chrome'),
  Browsers.ubuntu('Chrome'),
  Browsers.macOS('Safari'),
  Browsers.windows('Edge'),
];

function getOrCreateDeviceFootprint(dir) {
  const file = path.join(dir, 'device-footprint.json');
  try {
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved) && saved.length === 3) return saved;
    }
  } catch (e) { /* fall through and pick a fresh one */ }
  const choice = DEVICE_FOOTPRINT_POOL[Math.floor(Math.random() * DEVICE_FOOTPRINT_POOL.length)];
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(choice));
  } catch (e) { /* non-fatal — footprint just won't persist across restarts */ }
  return choice;
}

// Resolve the CURRENT WhatsApp Web protocol version at runtime. WhatsApp rejects
// clients announcing a stale version with a `405` close right after connecting —
// which looks exactly like a broken link. Baileys ships a hardcoded version that
// goes stale over time, so we fetch the live version instead: first straight from
// WhatsApp, then Baileys' own tracker, and only fall back to the bundled default
// if both network fetches fail. Cached so reconnects don't refetch every time.
let cachedWaVersion = null;
async function resolveWaVersion() {
  if (cachedWaVersion) return cachedWaVersion;
  try {
    const { version } = await fetchLatestWaWebVersion();
    cachedWaVersion = version;
    console.log(`WA Web version (live from WhatsApp): ${version.join('.')}`);
    return cachedWaVersion;
  } catch (e) {
    console.warn('Could not fetch live WA Web version:', e.message);
  }
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    console.log(`WA Web version (Baileys tracker): ${version.join('.')}`);
    return cachedWaVersion;
  } catch (e) {
    console.warn('Could not fetch Baileys tracker version:', e.message);
  }
  console.warn('Falling back to Baileys bundled WA Web version (may be stale → 405 risk).');
  return undefined; // let makeWASocket use its bundled default
}

// WhatsApp's own reason for closing a connection, for the log: the error text
// (for example "Stream Errored (conflict)") and the reason node's tag and
// attributes. Never includes keys, message content or phone numbers.
function closeReason(lastDisconnect) {
  const error = lastDisconnect?.error;
  if (!error) return '';
  const parts = [];
  if (error.message) parts.push(String(error.message).slice(0, 120));
  const data = error.data;
  if (data && typeof data === 'object') {
    const tag = typeof data.tag === 'string' ? data.tag : '';
    const attrs = data.attrs && typeof data.attrs === 'object' ? data.attrs : (!tag ? data : null);
    const safe = attrs
      ? Object.entries(attrs)
        .filter(([key, value]) => ['string', 'number'].includes(typeof value) && !/jid|id$|key|token/i.test(key))
        .map(([key, value]) => `${key}=${String(value).slice(0, 40)}`)
      : [];
    const detail = [tag, ...safe].filter(Boolean).join(' ');
    if (detail) parts.push(detail.slice(0, 160));
  }
  return parts.length ? `: ${parts.join(' | ')}` : '';
}

async function startBaileys(line) {
  if (line.reconnecting || line.stopped || shuttingDown) return;
  line.reconnecting = true;
  const tag = lineTag(line);

  try {
    let { state, saveCreds } = await useMultiFileAuthState(line.authDir);
    // A pairing code that expired (or was never entered) leaves half-made creds
    // behind. Logging in with them gets a 401 and makes the next pairing code
    // useless, so start this attempt from fresh creds instead. Never matches a
    // linked session (those are `registered`). The device footprint is kept so
    // the device type stays the same across retries.
    if (isUnfinishedPairing(state.creds)) {
      const removed = clearAuthDir(line.authDir, { keep: ['device-footprint.json'] });
      console.log(`${tag} Cleared an unfinished pairing attempt (${removed} file(s)); a fresh pairing code will be issued.`);
      ({ state, saveCreds } = await useMultiFileAuthState(line.authDir));
    }
    const waVersion = await resolveWaVersion();

    const rawSock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      // Use the live WhatsApp Web version so WhatsApp doesn't 405 us for looking
      // outdated. `undefined` means "use Baileys' bundled default" (fetch failed).
      ...(waVersion ? { version: waVersion } : {}),
      // Random-but-persisted device footprint: consistent across reconnects of
      // this session, but a fresh RESET_BAILEYS re-link picks a new one so the
      // new device doesn't look like the previously flagged one.
      browser: getOrCreateDeviceFootprint(line.authDir),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      printQRInTerminal: false,  // 🆕 disable QR
    });

    // NOTE: baileys-antiban v4.10.0 `wrapSocket().sendMessage()` crashes on every
    // send ("Cannot read properties of undefined (reading 'circuitBreaker')"),
    // which took down all delivery. So we do NOT wrap the socket. Delivery uses
    // the raw socket directly; anti-ban behavior is handled natively below
    // (typing/recording presence, paced outbound sends, reconnect backoff).
    line.sock = rawSock;

    rawSock.ev.on('creds.update', saveCreds);

    rawSock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect } = update;
      // QR intentionally not printed — we link via pairing code only (below).
      if (connection === 'close') {
        // A socket that was already replaced by a newer one: ignore it, or it
        // would mark the newer connection as down.
        if (line.sock !== rawSock) return;
        line.connected = false;
        line.reconnecting = false;
        const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
        // While the number isn't linked yet, a 401 is WhatsApp rejecting an
        // unfinished pairing attempt, not a real logout, so keep offering fresh
        // pairing codes. A LINKED number that gets 401 was logged out from the
        // phone and stays stopped until it is re-linked.
        const linked = !!rawSock?.authState?.creds?.registered;
        // Only a connection that stayed up resets the backoff. One that opens
        // and drops at once (as line 1 did before its 403s) keeps backing off.
        if (line.openedAt && Date.now() - line.openedAt >= 60_000) line.reconnectAttempts = 0;
        line.openedAt = 0;
        // Linked lines reconnect only after transient drops, with growing
        // gaps; a refusal from WhatsApp (403, 440, 401...) stops the line for
        // good, because knocking again is what gets numbers banned. See
        // reconnectPlan in src/server/whatsappLines.js.
        const plan = reconnectPlan({
          code,
          linked,
          attempt: line.reconnectAttempts + 1,
          shuttingDown,
        });
        console.log(`${tag} Baileys closed (code ${code}${closeReason(lastDisconnect)}). Reconnect: ${plan.reconnect}`);
        if (plan.reconnect) {
          line.reconnectAttempts += 1;
          // Not linked yet: reconnecting fast spits out a brand-new pairing
          // code every few seconds, so one code per minute (plan.delayMs).
          if (!linked) {
            console.log(`${tag} Not linked yet — showing one pairing code per minute. Enter the MOST RECENT code above and ignore the older ones.`);
          }
          const delay = plan.delayMs + randBetween(0, 1500);
          console.log(`${tag} Reconnecting in ${Math.round(delay / 1000)}s (attempt ${line.reconnectAttempts})`);
          setTimeout(() => startBaileys(line).catch(e => console.error(`${tag} Reconnect failed:`, e)), delay);
        } else {
          line.stopped = plan.reason;
          if (!shuttingDown) {
            console.error(`!!! ${tag} Stopped and will NOT reconnect: ${plan.reason}. Fix the cause (or re-link the number), then restart the server.`);
          }
        }
      } else if (connection === 'open') {
        line.connected = true;
        line.reconnecting = false;
        line.openedAt = Date.now(); // backoff resets once it has stayed up a minute
        console.log(`${tag} ✓ Baileys connected to WhatsApp`);
      }
    });

    // Pairing-code linking (no QR). Retries a few times since requestPairingCode
    // can fail if called before the socket is fully ready.
    if (!rawSock.authState.creds.registered) {
      const phoneNumber = line.number;
      if (!phoneNumber) {
        console.error(`!!! ${tag} Cannot request pairing code: ${line.numberEnv} is not set (use full international number, e.g. +9198XXXXXXXX).`);
      } else {
        let attempts = 0;
        const requestPair = async () => {
          attempts++;
          try {
            const code = await rawSock.requestPairingCode(phoneNumber);
            const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
            console.log('\n=========================================');
            console.log(`  PAIRING CODE (${line.id}): ${formatted}`);
            console.log(`  For number: +${phoneNumber}`);
            console.log('  In WhatsApp on that phone:');
            console.log('  Settings → Linked Devices → Link a Device');
            console.log('  → "Link with phone number instead" → enter this code');
            console.log('=========================================\n');
          } catch (err) {
            console.error(`${tag} Pairing code attempt ${attempts} failed:`, err.message);
            if (attempts < 4) setTimeout(requestPair, 5000);
            else console.error(`!!! ${tag} Could not obtain a pairing code after several tries. Verify ${line.numberEnv} and redeploy.`);
          }
        };
        setTimeout(requestPair, 3000);
      }
    }

    rawSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const from = msg.key.remoteJid;
        if (!from || from.endsWith('@g.us') || from === 'status@broadcast') continue;

        // GUARD 1 — drop history replays. On reconnect/relink Baileys re-emits
        // old messages as type 'notify', so they looked brand new and were
        // answered again.
        const staleness = isStaleMessage(msg.messageTimestamp);
        if (staleness.stale) {
          console.log(`${tag} Ignoring stale message from sender ${senderLogId(from)} (${staleness.ageSeconds}s old)`);
          continue;
        }

        // GUARD 2 — exact-duplicate suppression. WhatsApp can deliver the same
        // message id more than once; two upsert events for one message would
        // otherwise produce two replies. Ids are scoped per line; a missing id
        // stays missing so the deduper skips it, as before.
        const dedupeId = msg.key.id ? `${line.id}:${msg.key.id}` : msg.key.id;
        if (messageDeduper.isDuplicate(dedupeId)) {
          console.log(`${tag} Duplicate message id ${msg.key.id} — ignored`);
          continue;
        }

        const text = msg.message.conversation
          || msg.message.extendedTextMessage?.text
          || msg.message.imageMessage?.caption
          || msg.message.videoMessage?.caption
          || '';
        try {
          await handleIncomingMessage(line, from, text.trim());
        } catch (err) {
          console.error(`${tag} Message handler error:`, err.message);
        }
      }
    });
  } catch (err) {
    line.reconnecting = false;
    console.error(`${tag} Baileys startup error:`, err);
    setTimeout(() => startBaileys(line).catch(e => console.error(`${tag} Restart failed:`, e)), 5000);
  }
}

// Reject a promise if it doesn't settle within `ms`, so a stalled network call
// (R2 download, Baileys send) can never hang the delivery flow forever. The
// underlying operation is abandoned (its result is ignored) once we time out.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${label || 'operation'} timed out after ${Math.round(ms / 1000)}s`);
      e.isTimeout = true;
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Per-send wall-clock limits for WhatsApp delivery (prevents a stuck send from
// stranding a session in `processing`).
const WA_MESSAGE_TIMEOUT_MS = 30000;   // text message send
// Sized for the app's 90-second 1080p clips (about 44 MB at most).
const WA_DOWNLOAD_TIMEOUT_MS = 180000; // R2 -> temp file download
const WA_VIDEO_SEND_TIMEOUT_MS = 300000; // Baileys video upload+send

// Jitter + human-pacing helpers.
//
// randBetween  : uniform integer in [min,max] (used by the reconnect backoff).
// gaussianDelay: normally-distributed delay that CLUSTERS around `mean` (via the
//                Box–Muller transform), clamped to [min,max]. Real human timing
//                is bell-shaped, not flat — a fixed or uniform gap is easy for
//                WhatsApp to fingerprint as a bot, a Gaussian one is not.
// humanPause   : before a send, show typing/recording presence, hold for a
//                Gaussian pause (~6s), then clear it — mimicking a person
//                composing a reply. Best-effort: presence errors never block the
//                real send. Set HUMANIZE_SENDS=false to disable if you need raw speed.
function randBetween(min, max) { return Math.floor(min + Math.random() * (max - min + 1)); }

function gaussianDelay(mean, stddev, min, max) {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.round(Math.min(max, Math.max(min, mean + z * stddev)));
}

const HUMANIZE_SENDS = process.env.HUMANIZE_SENDS !== 'false'; // on by default

async function humanPause(line, jid, kind = 'text') {
  if (!HUMANIZE_SENDS) return;
  const presence = kind === 'video' ? 'recording' : 'composing';
  try {
    await line.sock.sendPresenceUpdate('available', jid);
    await line.sock.sendPresenceUpdate(presence, jid);
  } catch (e) { /* presence is best-effort — never block the actual send */ }
  // Cluster around ~6s: most pauses land ~4–8s, hard-capped to 2.5–11s.
  await new Promise(r => setTimeout(r, gaussianDelay(6000, 1500, 2500, 11000)));
  try { await line.sock.sendPresenceUpdate('paused', jid); } catch (e) { /* ignore */ }
}

// ========================
// MESSAGE VARIATION (anti-fingerprint)
// Hundreds of chats using the *identical* inbound/outbound text is a strong
// "automated broadcast service" signal. Rotating the phrasing makes each
// conversation look a little different. The inbound code is still parsed by the
// 9-char token fallback regex regardless of the words around it.
// ========================
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// Prefilled text for the wa.me link the user taps to message the bot. Each
// keeps the 9-char code as a standalone token so handleIncomingMessage still
// parses it.
// The code is embedded as a natural "order/reference" token. We deliberately
// avoid the word "code" so the message reads like an ordinary customer request.
// Parsing still works: codes are UPPERCASE A-Z0-9, and the parser's third
// pattern is a CASE-SENSITIVE 9-char token match, so it picks out the token
// without matching ordinary lowercase words around it.
const INBOUND_CODE_TEMPLATES = [
  c => `Hey! Just made my video on StatusDrop — order no. ${c}. Could you send the HD version? 🙏`,
  c => `Hi, my reference is ${c}, could you send my compressed video? 😊`,
  c => `Hello! My order number is ${c} — please send my HD status video.`,
  c => `Hi there, ref ${c} — could you send me my video in HD? 🎬`,
  c => `Just finished on StatusDrop, my reference number ${c}. Please send it over!`,
  c => `Hey, order ${c} — can you send my compressed video please? 🙏`,
  c => `Hi! My ref is ${c}, would love my HD video, thank you 😊`,
];
function buildInboundText(code) { return pick(INBOUND_CODE_TEMPLATES)(code); }

function createDeliverySession(files, caption = '', preferredCode = null, assetKeys = [], { appOutdated = false, passKey = null } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Cannot create an empty delivery session.');
  }
  // Cloud API's free share first, then Baileys, then Cloud API as a fallback
  // (chooseDeliveryLine). The mobile routes check isWhatsAppDeliveryAvailable()
  // first; this catches a line that dropped or filled up in between.
  const choice = chooseDeliveryLine(files, { pass: Boolean(passKey) });
  if (!choice) {
    // Only pass holders can get a delivery right now (paid Cloud API messages).
    if (!passKey && chooseDeliveryLine(files, { pass: true })) {
      throw new MobileUploadError(402, FREE_DELIVERY_PAUSED_MESSAGE);
    }
    throw new MobileUploadError(503, DELIVERY_UNAVAILABLE_MESSAGE);
  }
  const { line } = choice;
  if (choice.fallback) {
    console.log(`${lineTag(line)} Fallback: no Baileys number can deliver, this code uses the Cloud API (${CLOUD_BUDGET.summary()})`);
  }
  const activationCode = preferredCode && !sessions.has(preferredCode)
    ? preferredCode
    : generateCode();
  const createdAt = Date.now();
  const session = {
    // sizeBytes (when the caller knows it) lets the Cloud API line spot clips
    // over its limit before trying to send them.
    files: files.map((file) => ({ fileName: file.fileName, url: file.url, sizeBytes: file.sizeBytes })),
    assetKeys: Array.isArray(assetKeys) ? [...assetKeys] : [],
    createdAt,
    status: 'pending',
    expiryTimer: null,
    deliveryWatchdog: null,
    deliveryTimedOut: false,
    caption: String(caption || '').trim(),
    // Made by an app older than 1.1.2: the reply asks the user to update.
    appOutdated: Boolean(appOutdated),
    // Made with a confirmed pass (its key, never the purchase token), and how
    // the code was counted once redeemed ('pass' | 'free' | 'unlimited').
    passKey: passKey || null,
    quota: null,
    // The line whose number the code's WhatsApp link opens. Delivery itself is
    // done by whichever line receives the code, so a code sent to the other
    // number still works.
    lineId: line.id,
  };
  sessions.set(activationCode, session);
  scheduleDeliveryExpiry(activationCode, session);
  line.lastAssignedAt = ++lineAssignSeq;

  const waText = buildInboundText(activationCode);
  return {
    activationCode,
    waLink: `https://wa.me/${line.number}?text=${encodeURIComponent(waText)}`,
    fileCount: session.files.length,
    expiresAt: new Date(createdAt + DELIVERY_ACTIVATION_TTL_MS).toISOString(),
  };
}

// The posting instructions are important, so they stay constant; only the
// surrounding phrasing rotates.
// Posting instructions.
//
// Why the download + re-send detour: forwarding the video straight from this
// chat makes WhatsApp re-encode it at the Status step (you see a loading spinner
// and the result is soft). Saving it and sending it back into the chat makes
// WhatsApp re-upload it with its own full metadata, and forwarding THAT copy to
// Status is instant and keeps full HD. Verified by testing both paths with the
// same file. Baileys cannot attach everything a real WhatsApp client does
// (notably no streamingSidecar), so this is handled in the instructions.
const HD_STEPS =
  '📱 *How to post in full HD:*\n' +
  '1. Tap the video, then tap ⬇ *Download* to save it\n' +
  '2. Send it into any chat — easiest is *Message yourself* — via 📎 → *Gallery*\n' +
  '   (add your caption right there in "Add a caption…" if you want one)\n' +
  '3. On that *new* copy, tap the ↪ *Forward* icon → *My Status*\n' +
  '4. Post — done!\n\n' +
  '⚠️ *Important:* Steps 1–2 are what keep it in full HD — forwarding the original directly makes WhatsApp re-compress it. And do NOT edit or trim the video.';

// Shown above the HD steps, where the eye lands first. Points to Discord, not
// straight to an APK: these replies are part of the Google Play app's flow.
const MAX_PROMO_LINE =
  '⭐ *Download StatusDrop MAX for uninterrupted access* — get it from our Discord: https://discord.gg/aT4TNMQEK8';

// Only for codes made by an app older than 1.1.2 (it sends no version header).
// Those apps make 1080x1920 clips, which WhatsApp on some phones turns into
// 720p on Status; 1.1.2 makes clips it keeps sharp.
const UPDATE_APP_LINE =
  '🆕 *Video blurry on Status?* Update StatusDrop on Google Play, then make the video again in the app: https://play.google.com/store/apps/details?id=com.wastatusvideo.statusdrop';

function buildVerifiedMessage(count, { appOutdated = false } = {}) {
  const multi = count > 1;
  const openers = [
    '✓ Code verified!',
    '✅ Got it — code confirmed!',
    'Perfect, your code checks out! ✓',
    'Verified! ✅',
  ];
  const closers = [
    'Please wait a moment! 🎬',
    'Sending them your way now… 🎬',
    'Hang tight, coming right up! 🎬',
    'One moment please! 🎬',
  ];
  return (
    pick(openers) + '\n\n' +
    `Sending ${count} video${multi ? 's' : ''} now...\n\n` +
    (multi ? `📱 Your video was split into ${count} parts for WhatsApp Status!\n\n` : '') +
    (appOutdated ? UPDATE_APP_LINE + '\n\n' : '') +
    MAX_PROMO_LINE + '\n\n' +
    HD_STEPS + '\n\n' +
    pick(closers)
  );
}

const WELCOME_MESSAGES = [
  '👋 Welcome to StatusDrop! HD Status videos are now made with the StatusDrop Android app. Get it here: 🌐 https://wastatusvideo.com',
  'Hey there! 👋 To get HD videos for your status, install the StatusDrop Android app from https://wastatusvideo.com and compress your clip there.',
  'Hi! 👋 StatusDrop makes HD WhatsApp statuses with its Android app — get it at https://wastatusvideo.com 🌐',
];

// ---- Cloud API sends (CLOUD_LINE) ----
// Meta does not promise that back-to-back messages arrive in order, so each
// send waits a moment before the next one starts.
const CLOUD_SEND_GAP_MS = 1200;
// Sent instead of the clips when one is over Meta's 16 MiB limit, which only
// the app's 90-second "no splitting" option produces. Points to Discord, not
// straight to an APK: these replies are part of the Google Play app's flow.
const CLOUD_OVERSIZED_REPLY =
  '⚠️ This video is too large to send here: the 90-second (no splitting) option is disabled in the Play Store version of StatusDrop.\n\n' +
  '⭐ To use it, get *StatusDrop MAX* (free) from our Discord: https://discord.gg/aT4TNMQEK8\n' +
  'Then in MAX tap ⋮ → *Delivery method* and choose either:\n' +
  '• *My WhatsApp (Message yourself)*: your own WhatsApp sends the clips to your Message yourself chat\n' +
  '• *My second number as a bot*: a second number you own sends the clips to you\n\n' +
  'Or choose *1080p, 29-second parts* in this app and send the new code.';

// Sent once a day to a number that already had today's deliveries on the
// Cloud API line (CLOUD_USER_DAILY_DELIVERIES, default 7).
function buildUserLimitReply(limit) {
  return (
    `⏳ You've reached today's limit of ${limit} videos on the StatusDrop number. ` +
    'It resets at midnight India time (18:30 UTC). Please try again tomorrow.\n\n' +
    '⭐ For more videos, get *StatusDrop MAX* (free) from our Discord: https://discord.gg/aT4TNMQEK8\n' +
    'Then in MAX tap ⋮ → *Delivery method* and choose either:\n' +
    '• *My WhatsApp (Message yourself)*: your own WhatsApp sends the clips to your Message yourself chat\n' +
    '• *My second number as a bot*: a second number you own sends the clips to you'
  );
}

// The code is spent and its clips deleted; the notice goes out once per
// number per day, so repeated codes after the limit cost nothing.
async function rejectUserLimitedCloudDelivery(line, from, code) {
  recentlySentCodes.add(code);
  setTimeout(() => recentlySentCodes.delete(code), 600000).unref?.();
  await expireDeliverySession(code, 'daily per-number limit', true);
  const notify = CLOUD_BUDGET.markUserNotified(from);
  console.log(`${lineTag(line)} Code ${code}: +${callingCode(from)} sender ${senderLogId(from)} reached the daily limit of ${CLOUD_BUDGET.userDailyLimit}${notify ? ', sending the notice' : ' (already told today)'}`);
  if (!notify) return;
  try {
    await sendWhatsAppMessage(line, from, buildUserLimitReply(CLOUD_BUDGET.userDailyLimit));
  } catch (err) {
    console.error('Failed daily-limit notice:', err.message);
  }
}

const PLAY_LISTING_URL = 'https://play.google.com/store/apps/details?id=com.wastatusvideo.statusdrop';

// Sent once a day to a number over its code limit (CODE_QUOTA).
function buildQuotaLimitReply(verdict) {
  if (verdict.reason === 'pass-limit') {
    return (
      `⏳ You've used all ${verdict.limit} codes of your pass for today. ` +
      'They reset every day at 00:00 UTC. Please try again tomorrow.'
    );
  }
  return (
    `⏳ You've used your ${verdict.limit} free code${verdict.limit === 1 ? '' : 's'} for today. ` +
    'They reset every day at 00:00 UTC.\n\n' +
    '⭐ To get this video now: in the StatusDrop app tap ⋮ → *Get the pass*, then send this same code here again within 15 minutes. ' +
    `The *1-month pass* gives ${CODE_QUOTA.passDailyCodes} codes a day, and split parts count as one code.\n` +
    `Don't see it? Update StatusDrop on Google Play: ${PLAY_LISTING_URL}`
  );
}

// Like the Cloud per-number limit: the code is spent and its clips deleted,
// then one notice a day. Expiring first frees the Cloud API messages this
// code had reserved, so the notice always fits in the budget.
// A code over the free limit is kept this long (instead of deleted), so the
// user can buy the pass in the app, which then covers this code, and send it
// again without compressing the video again.
const QUOTA_HOLD_MS = 15 * 60 * 1000;

async function holdFreeLimitedCode(line, from, code, session, verdict) {
  // Only the first time: sending the code again doesn't keep it alive longer.
  if (!session.quotaHeld) {
    session.quotaHeld = true;
    session.expiresAtMs = Date.now() + QUOTA_HOLD_MS;
    scheduleDeliveryExpiry(code, session, QUOTA_HOLD_MS);
  }
  const notify = CODE_QUOTA.markNotified(from);
  console.log(`${lineTag(line)} Code ${code}: +${callingCode(from)} sender ${senderLogId(from)} is over the free limit of ${verdict.limit}; kept 15 min for a pass${notify ? ', sending the notice' : ' (already told today)'}`);
  if (!notify) return;
  try {
    await sendWhatsAppMessage(line, from, buildQuotaLimitReply(verdict));
  } catch (err) {
    console.error('Failed code-limit notice:', err.message);
  }
}

/**
 * The app bought or restored a pass while this code was waiting: the code
 * becomes a pass code. Returns the code's (maybe extended) expiry, or null
 * when the code is gone, already counted or being delivered.
 */
function attachPassToCode(code, passKey) {
  const session = sessions.get(code);
  if (!session || session.status !== 'pending' || session.quota || !passKey) return null;
  session.passKey = passKey;
  if (session.quotaHeld) {
    // A fresh window to send the same code again.
    session.expiresAtMs = Date.now() + QUOTA_HOLD_MS;
    scheduleDeliveryExpiry(code, session, QUOTA_HOLD_MS);
  }
  console.log(`Code ${code}: now covered by a pass`);
  const expiresAt = session.expiresAtMs || session.createdAt + DELIVERY_ACTIVATION_TTL_MS;
  return { expiresAt: new Date(expiresAt).toISOString() };
}

async function rejectQuotaLimitedDelivery(line, from, code, verdict) {
  recentlySentCodes.add(code);
  setTimeout(() => recentlySentCodes.delete(code), 600000).unref?.();
  await expireDeliverySession(code, verdict.reason, true);
  const notify = CODE_QUOTA.markNotified(from);
  console.log(`${lineTag(line)} Code ${code}: +${callingCode(from)} sender ${senderLogId(from)} is over the ${verdict.reason} of ${verdict.limit}${notify ? ', sending the notice' : ' (already told today)'}`);
  if (!notify) return;
  try {
    await sendWhatsAppMessage(line, from, buildQuotaLimitReply(verdict));
  } catch (err) {
    console.error('Failed code-limit notice:', err.message);
  }
}

// A code that was counted but not delivered gets its count back.
function refundQuota(session, from) {
  if (!CODE_QUOTA || !session.quota) return;
  CODE_QUOTA.refund({ number: from, passKey: session.passKey, kind: session.quota });
  session.quota = null;
}

function isOversizedForCloud(session) {
  return (session.files || []).some((file) => Number(file.sizeBytes) > CLOUD_VIDEO_MAX_BYTES);
}

// One reply, then the code is spent and its files deleted, so sending the
// code again doesn't cost another message.
async function rejectOversizedCloudDelivery(line, from, code) {
  recentlySentCodes.add(code);
  setTimeout(() => recentlySentCodes.delete(code), 600000).unref?.();
  await expireDeliverySession(code, 'too large for the Cloud API', true);
  console.log(`${lineTag(line)} Code ${code} is over the 16 MiB Cloud API limit (90-second clip): sent the MAX notice to +${callingCode(from)}`);
  try {
    await sendWhatsAppMessage(line, from, CLOUD_OVERSIZED_REPLY);
  } catch (err) {
    console.error('Failed oversized-clip notice:', err.message);
  }
}

// Runs one Graph API call. A rejected access token takes the line offline at
// once, so new uploads get "try again later" instead of a code nobody answers.
async function cloudCall(line, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.isTokenError && line.connected) {
      line.connected = false;
      console.error(`!!! ${lineTag(line)} Access token rejected: create a new one and update WHATSAPP_CLOUD_TOKEN (${err.message})`);
    }
    throw err;
  }
}

// The line counts as connected once Meta accepts the token and confirms the
// Phone number ID really is WHATSAPP_CLOUD_NUMBER. Rechecked every 10 minutes,
// so an expired token turns into "try again later" for new uploads.
const CLOUD_CHECK_INTERVAL_MS = 10 * 60 * 1000;
async function checkCloudLine() {
  const line = CLOUD_LINE;
  if (!line || line.stopped || shuttingDown) return;
  const tag = lineTag(line);
  try {
    const info = await line.client.getNumber();
    const shown = String(info.display_phone_number || '').replace(/\D/g, '');
    if (shown && shown !== line.number) {
      line.connected = false;
      line.stopped = 'WHATSAPP_CLOUD_PHONE_NUMBER_ID belongs to a different number than WHATSAPP_CLOUD_NUMBER';
      console.error(`!!! ${tag} Stopped: ${line.stopped}. Fix the settings, then restart.`);
      return;
    }
    if (!line.connected) {
      console.log(`${tag} ✓ WhatsApp Cloud API ready for +${line.number} (quality ${info.quality_rating || 'unknown'}, name ${info.name_status || 'unknown'})`);
    }
    line.connected = true;
  } catch (err) {
    if (line.connected || !line.lastCheckFailed) {
      console.error(`!!! ${tag} Cloud API check failed${err.isTokenError ? ' (access token rejected: update WHATSAPP_CLOUD_TOKEN)' : ''}: ${err.message}`);
    }
    line.connected = false;
    line.lastCheckFailed = true;
    return;
  }
  line.lastCheckFailed = false;
}

// Text replies (welcome, expired code, retry notes) are extras: they only go
// out while the budget has room beyond the clips already promised, so a busy
// day can't push the bill past the free messages.
// Meta's own count of this month's service messages (pricing analytics, a few
// hours behind). It catches messages this process never saw, and a billed one
// pauses the line. Needs the WhatsApp Business Account ID, which arrives with
// the first webhook (or WHATSAPP_CLOUD_WABA_ID).
const CLOUD_USAGE_SYNC_MS = 30 * 60 * 1000;
let cloudUsageSyncFailed = false;
async function syncCloudUsageFromMeta() {
  const waba = CLOUD_BUDGET?.wabaId;
  if (!CLOUD_LINE || !waba || shuttingDown) return;
  // Daily buckets may be aligned to UTC rather than the budget timezone; 12 h
  // of slack keeps this month's first bucket and drops last month's last one.
  const since = CLOUD_BUDGET.monthStartSeconds() - 12 * 3600;
  try {
    const points = await CLOUD_LINE.client.pricingAnalytics(waba, since, Date.now() / 1000);
    CLOUD_BUDGET.syncFromMeta(summarizeServiceUsage(points, since));
    cloudUsageSyncFailed = false;
  } catch (err) {
    if (!cloudUsageSyncFailed) console.warn(`${lineTag(CLOUD_LINE)} Could not read usage from Meta: ${err.message}`);
    cloudUsageSyncFailed = true;
  }
}

async function sendCloudText(line, to, message) {
  if (!CLOUD_BUDGET.canSpend(1, cloudReservedMessages(), { ignoreDaily: cloudFallbackActive() })) {
    console.log(`${lineTag(line)} Reply skipped: the message budget is full (${CLOUD_BUDGET.summary()})`);
    return false;
  }
  await cloudCall(line, () => line.client.sendText(to, message));
  CLOUD_BUDGET.recordSend(to);
  await new Promise((resolve) => setTimeout(resolve, CLOUD_SEND_GAP_MS));
  return true;
}

// On the Cloud API line each delivery costs one message per clip: the
// verified note and posting steps ride on the first clip's caption instead of
// a separate text (captions are limited to 1,024 characters).
const CLOUD_CAPTION_MAX = 1024;
function buildCloudCaption(index, total, userCaption = '', { appOutdated = false } = {}) {
  const parts = [];
  if (index === 0) {
    parts.push(total > 1
      ? `✅ Code verified! Part 1 of ${total}, the other parts follow. Your video was split for WhatsApp Status.`
      : '✅ Code verified! Here is your HD video.');
    if (appOutdated) parts.push(UPDATE_APP_LINE);
    parts.push(MAX_PROMO_LINE);
    parts.push('📱 *Post in full HD:* tap ⬇ to save it, send it to *Message yourself* via 📎 → Gallery, then forward that new copy to *My Status*. Don\'t edit or trim it.');
    if (userCaption) parts.push(userCaption);
  } else {
    parts.push(`Part ${index + 1} of ${total}`);
  }
  return parts.join('\n\n').slice(0, CLOUD_CAPTION_MAX);
}

// Same file as Baileys sends, uploaded to Meta first (tested to keep full
// quality on Status). Clips over 16 MiB are stopped before this (see
// isOversizedForCloud); the size check here catches any that slip through.
async function sendCloudVideo(line, to, videoUrl, caption, { index = 0, total = 1 } = {}) {
  const tmpPath = path.resolve('compressed', `wa_send_${uuidv4()}.mp4`);
  await fs.promises.mkdir(path.dirname(tmpPath), { recursive: true });
  try {
    await downloadToFile(videoUrl, tmpPath, {
      timeoutMs: WA_DOWNLOAD_TIMEOUT_MS,
      label: 'R2 clip download',
    });
    const { size } = await fs.promises.stat(tmpPath);
    if (size > CLOUD_VIDEO_MAX_BYTES) {
      const err = new Error(`Clip is ${(size / 1e6).toFixed(1)} MB, over the Cloud API's 16 MiB limit`);
      err.oversized = true;
      throw err;
    }
    const fileName = total > 1 ? `StatusDrop-part-${index + 1}.mp4` : 'StatusDrop.mp4';
    // A file-backed Blob streams from disk instead of sitting in memory.
    const blob = await fs.openAsBlob(tmpPath, { type: 'video/mp4' });
    const mediaId = await cloudCall(line, () => line.client.uploadMedia(blob, fileName));
    await cloudCall(line, () => line.client.sendVideo(to, mediaId, caption));
    CLOUD_BUDGET.recordSend(to);
    console.log(`${lineTag(line)} Video sent via Cloud API ✓ (${(size / 1e6).toFixed(1)} MB)`);
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => { });
  }
  await new Promise((resolve) => setTimeout(resolve, CLOUD_SEND_GAP_MS));
}

async function sendWhatsAppMessage(line, to, message) {
  if (line.kind === 'cloud') return sendCloudText(line, to, message);
  if (!line.sock || !line.connected) throw new Error(`Baileys ${line.id} not connected`);
  const jid = toJid(to);
  await humanPause(line, jid, 'text');
  await withTimeout(line.sock.sendMessage(jid, { text: message }), WA_MESSAGE_TIMEOUT_MS, 'WhatsApp message send');
}

/**
 * Probe a downloaded video file for the metadata WhatsApp expects on a
 * videoMessage. Failures are non-fatal: we return {} and the send proceeds
 * without metadata rather than dropping the user's video.
 *
 * @param {string} filePath encoded mp4 on disk
 * @returns {Promise<{width?: number, height?: number, seconds?: number}>}
 */
async function probeVideoMeta(filePath) {
  try {
    const [dims, duration] = await Promise.all([
      getVideoDimensions(filePath),
      getVideoDuration(filePath),
    ]);
    const meta = {};
    if (Number.isFinite(dims?.width) && Number.isFinite(dims?.height)) {
      meta.width = Math.round(dims.width);
      meta.height = Math.round(dims.height);
    }
    if (Number.isFinite(duration) && duration > 0) {
      meta.seconds = Math.round(duration);
    }
    return meta;
  } catch (err) {
    console.warn('Video metadata probe failed (sending without it):', err.message);
    return {};
  }
}

async function sendWhatsAppVideo(line, to, videoUrl, caption, part = {}) {
  if (line.kind === 'cloud') return sendCloudVideo(line, to, videoUrl, caption, part);
  if (!line.sock || !line.connected) throw new Error(`Baileys ${line.id} not connected`);
  const jid = toJid(to);

  // Human pacing: show "recording" presence and hold a Gaussian pause before
  // sending.
  await humanPause(line, jid, 'video');

  // Stream the clip from R2 to a short-lived file instead of holding it in RAM
  // (bounded by a timeout so a stalled fetch can't hang the whole delivery).
  // Baileys reads it from disk ({ url: path }) and writes its own encrypted copy
  // to disk too, so a send no longer keeps the whole video in memory. The
  // startup sweep removes any copy left behind by a crash.
  const tmpPath = path.resolve('compressed', `wa_send_${uuidv4()}.mp4`);
  await fs.promises.mkdir(path.dirname(tmpPath), { recursive: true });
  try {
    await downloadToFile(videoUrl, tmpPath, {
      timeoutMs: WA_DOWNLOAD_TIMEOUT_MS,
      label: 'R2 clip download',
    });

    // Baileys does NOT populate video metadata: its message builder computes
    // `seconds` only for audio (mediaType === 'audio'), and backfills width/height
    // from the 32x32 thumbnail probe. So videos ship with no duration and wrong or
    // missing dimensions — unlike a real WhatsApp client, which always sends them.
    // The receiving app then has to DECODE the file to derive them, and once it is
    // decoding it re-encodes, which is what destroys quality when forwarding to
    // Status. Probe the real values and pass them explicitly.
    const meta = await probeVideoMeta(tmpPath);

    await withTimeout(
      line.sock.sendMessage(jid, {
        video: { url: tmpPath },
        caption: caption,
        mimetype: 'video/mp4',
        ...meta, // width, height, seconds — omitted entirely if the probe failed
      }),
      WA_VIDEO_SEND_TIMEOUT_MS,
      'WhatsApp video send'
    );
    console.log(`${lineTag(line)} Video sent via Baileys! ✓ ${meta.width ? `(${meta.width}x${meta.height}, ${meta.seconds}s)` : '(metadata unavailable)'}`);
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => { });
  }
}

// ========================
// INCOMING MESSAGE HANDLER
// (your old webhook logic, transport-swapped)
// ========================
// `line` is the WhatsApp line that received the message; every reply and the
// video delivery go out through that same line.
async function handleIncomingMessage(line, from, text) {
  console.log(`${lineTag(line)} Message received from sender ${senderLogId(from)}`);

  // Extract the 9-char code. Order matters:
  //  1) "code (is/:) XXXXXXXXX" — the natural-sentence prefill (case-insensitive).
  //  2) legacy "Activation Code: XXXXXXXXX" prefill (older links).
  //  3) bare UPPERCASE 9-char token — CASE-SENSITIVE on purpose: codes are always
  //     uppercase A-Z0-9, so this won't grab an ordinary lowercase word that
  //     happens to be 9 letters long (e.g. "reference") when the code is embedded
  //     in a sentence.
  const codeMatch =
       text?.match(/\bcode\b\s*(?:is)?\s*:?\s*([A-Z0-9]{9})\b/i)
    || text?.match(/Activation Code[:\s]+([A-Z0-9]{9})/i)
    || text?.match(/\b([A-Z0-9]{9})\b/);

  if (!codeMatch) {
    // GUARD 3 — one welcome per sender per cooldown window. Someone typing
    // "hi", "hello", "?" in quick succession used to get a reply to every one,
    // which reads as spam and is exactly the behaviour that gets a number
    // reported. Silence is the right response to a repeat non-code message.
    // Throttled per line: each number is its own chat for the user.
    const welcomeKey = `${line.id}|${from}`;
    if (!welcomeThrottle.shouldSend(welcomeKey)) {
      console.log(`${lineTag(line)} Welcome already sent to sender ${senderLogId(from)} recently — staying quiet`);
      return;
    }
    welcomeThrottle.markSent(welcomeKey);
    try {
      await sendWhatsAppMessage(line, from, pick(WELCOME_MESSAGES));
    } catch (err) {
      console.error('Failed welcome message:', err.message);
      welcomeThrottle.clear(welcomeKey); // send failed — allow a retry next time
    }
    return;
  }

  const code = codeMatch[1].toUpperCase();

  if (recentlySentCodes.has(code)) {
    console.log(`Duplicate for sent code: ${code} — ignored!`);
    return;
  }

  const session = sessions.get(code);

  if (!session) {
    try {
      await sendWhatsAppMessage(line, from,
        '✗ Invalid or expired code! ' +
        'Please compress your video again in the StatusDrop app.'
      );
    } catch (err) {
      console.error('Failed to send expired message:', err.message);
    }
    return;
  }

  if (session.status === 'sent') {
    console.log(`Duplicate webhook for code: ${code} — ignoring!`);
    return;
  }
  if (session.status === 'processing') {
    // The current attempt exclusively owns this session. Every network phase is
    // bounded and the watchdog asks that owner to stop, so a duplicate message
    // must never start a concurrent sender for the same R2 objects.
    console.log(`Duplicate webhook for code: ${code} while processing - ignoring!`);
    return;
  }
  if (session.status === 'failed') {
    try {
      await sendWhatsAppMessage(line, from,
        'Failed to send your video. ' +
        'Please compress your video again in the StatusDrop app and try with a new code.'
      );
    } catch (err) {
      console.error('Failed retry message:', err.message);
    }
    return;
  }

  // Cloud API line: a 90-second clip over 16 MiB can't be sent at all, so
  // say so once instead of trying (each failed try used to cost a reply).
  if (line.kind === 'cloud' && isOversizedForCloud(session)) {
    await rejectOversizedCloudDelivery(line, from, code);
    return;
  }

  // Cloud API line: each WhatsApp number gets a few deliveries a day, so a
  // handful of heavy users can't use up everyone's share of the free messages.
  // Replaced by the free/pass code limits once they are on (FREE_DAILY_CODES).
  if (line.kind === 'cloud' && !CODE_QUOTA?.enabled && !CLOUD_BUDGET.userCanDeliver(from)) {
    await rejectUserLimitedCloudDelivery(line, from, code);
    return;
  }

  // Cloud API line: never deliver past the message budget. A code made for
  // this line was admitted under the budget and already has its clips
  // reserved, so only the monthly total is checked again. A code made for
  // another number needs room now. Telling the user would cost a message too,
  // so it stays quiet.
  if (line.kind === 'cloud') {
    // A code held at the free limit gave up its reserved messages.
    // A pass holder's code may use paid messages (CLOUD_PAID_MESSAGES).
    const pass = Boolean(session.passKey);
    const room = session.lineId === line.id && !session.quotaHeld
      ? CLOUD_BUDGET.canSpend(0, cloudReservedMessages(), { ignoreDaily: true, pass })
      : cloudCanTake(session.files.length, { fallback: session.quotaHeld || cloudFallbackActive(), pass });
    if (!room) {
      console.warn(`${lineTag(line)} Not delivering ${code}: ${CLOUD_BUDGET.pausedReason(cloudReservedMessages(), { pass }) || 'message budget full'} (${CLOUD_BUDGET.summary()})`);
      return;
    }
  }

  // Free codes per WhatsApp number, or the pass the code was made with. A
  // retry of a code that already counted doesn't count again.
  if (CODE_QUOTA && !session.quota) {
    const verdict = CODE_QUOTA.admit({ number: from, passKey: session.passKey });
    if (!verdict.ok) {
      if (verdict.reason === 'free-limit') await holdFreeLimitedCode(line, from, code, session, verdict);
      else await rejectQuotaLimitedDelivery(line, from, code, verdict);
      return;
    }
    session.quota = verdict.kind;
    session.quotaHeld = false;
    if (verdict.kind === 'pass') {
      const pass = CODE_QUOTA.passStatus(session.passKey);
      console.log(`Code ${code}: pass code, ${pass.usedToday}/${pass.dailyLimit} today`);
    }
  }

  // A code only has five minutes to be claimed. Once a valid message claims it,
  // cancel that deadline so a long ordered send cannot lose its R2 files midway.
  if (session.expiryTimer) {
    clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
  }
  if (session.deliveryWatchdog) clearTimeout(session.deliveryWatchdog);
  session.deliveryTimedOut = false;
  session.deliveryWatchdog = setTimeout(() => {
    if (sessions.get(code) === session && session.status === 'processing') {
      // Do not delete R2 under the active sender. Its bounded network operation
      // will return to this owner, which observes the flag and performs cleanup.
      session.deliveryTimedOut = true;
      console.warn(`Delivery watchdog requested cancellation for: ${code}`);
    }
  }, DELIVERY_WATCHDOG_MS);
  session.deliveryWatchdog.unref?.();

  session.status = 'processing';
  session.processingSince = Date.now();
  sessions.set(code, session);

  // Baileys sends the verified note as its own text. The Cloud API line puts
  // it on the first clip's caption instead, which halves its message bill.
  if (line.kind !== 'cloud') {
    try {
      await sendWhatsAppMessage(line, from, buildVerifiedMessage(session.files.length, { appOutdated: session.appOutdated }));
    } catch (err) {
      console.error('Failed code verified message:', err.message);
    }
  }

  const waStartTime = Date.now();
  try {
    for (let i = 0; i < session.files.length; i++) {
      if (session.deliveryTimedOut) throw new Error('Delivery watchdog elapsed.');
      const file = session.files[i];
      const isMultiple = session.files.length > 1;
      const videoSendStart = Date.now();

      // Build caption: user caption on FIRST part only, nothing on subsequent parts
      let videoCaption = '';
      if (line.kind === 'cloud') {
        videoCaption = buildCloudCaption(i, session.files.length, session.caption, { appOutdated: session.appOutdated });
      } else if (i === 0 && session.caption) {
        // First video/part — use user's caption
        videoCaption = session.caption;
      }
      // All other parts (i > 0) — no caption at all (empty string)

      await sendWhatsAppVideo(line, from, file.url, videoCaption, { index: i, total: session.files.length });
      // Clips already sent no longer count as reserved in the Cloud API budget.
      if (line.kind === 'cloud' && session.lineId === line.id) session.cloudSent = i + 1;
      if (session.deliveryTimedOut) throw new Error('Delivery watchdog elapsed.');

      console.log(`✓ Video ${i + 1}/${session.files.length} sent (${((Date.now() - videoSendStart) / 1000).toFixed(2)}s)`);
      // Spacing between parts is handled by humanPause() before each send.
    }
    console.log(`✓ All sends completed (${((Date.now() - waStartTime) / 1000).toFixed(2)}s)`);
    session.status = 'sent';
    if (line.kind === 'cloud') {
      // Country calling code only, never the number: for pricing by region.
      const today = CLOUD_BUDGET.recordDelivery(from);
      const perUser = CLOUD_BUDGET.userDailyLimit ? ` · this number ${today}/${CLOUD_BUDGET.userDailyLimit} today` : '';
      console.log(`${lineTag(line)} Delivered ${session.files.length} clip(s) to +${callingCode(from)}${perUser} · messages ${CLOUD_BUDGET.summary()}`);
    }
  } catch (err) {
    if (session.deliveryTimedOut) {
      console.error(`Delivery watchdog stopped ${code}:`, err.message);
      refundQuota(session, from);
      await expireDeliverySession(code, 'delivery-watchdog', true);
      return;
    }
    if (sessions.get(code) !== session) {
      console.warn(`Delivery owner for ${code} changed; stale failure will not restore it.`);
      return;
    }
    // Not delivered: the code doesn't count. A retry counts it again.
    refundQuota(session, from);
    // A clip over the Cloud API limit will never go through: no retry.
    if (err.oversized && line.kind === 'cloud') {
      await rejectOversizedCloudDelivery(line, from, code);
      return;
    }
    // Delivery stalled/failed — but the video was ALREADY processed and is
    // sitting in R2. Do NOT discard it or brick the code: reset to a retryable
    // state and keep the R2 files so the user can simply resend the same code.
    // The session's existing expiry timer still bounds how long the files live.
    session.status = 'pending';
    session.processingSince = 0;
    session.deliveryTimedOut = false;
    if (session.deliveryWatchdog) {
      clearTimeout(session.deliveryWatchdog);
      session.deliveryWatchdog = null;
    }
    session.createdAt = Date.now();
    scheduleDeliveryExpiry(code, session);
    sessions.set(code, session);
    console.error('Video send failed:', err.message);
    try {
      await sendWhatsAppMessage(line, from,
        'Hit a temporary hiccup sending your video. Please send your code again in a moment to retry. 🎬'
      );
    } catch (messageErr) {
      console.error('Failed send-failure message:', messageErr.message);
    }
    return; // keep files + existing expiry timer so the retry can deliver
  }

  // SUCCESS only — purge the delivered files and any uploaded music/sticker R2
  // assets (Req 14.2), then schedule session cleanup. (On failure we returned
  // above WITHOUT deleting, so a resend can still find the files.)
  if (session.deliveryWatchdog) {
    clearTimeout(session.deliveryWatchdog);
    session.deliveryWatchdog = null;
  }
  for (const file of session.files) {
    try {
      await deleteFromR2(file.fileName);
      console.log(`R2 deleted after send: ${file.fileName}`);
    } catch (err) {
      console.error('R2 delete error:', err.message);
    }
  }
  if (Array.isArray(session.assetKeys)) {
    for (const assetKey of session.assetKeys) {
      try {
        await deleteFromR2(assetKey);
        console.log(`R2 asset deleted after send: ${assetKey}`);
      } catch (err) {
        console.error('R2 asset delete error:', err.message);
      }
    }
  }

  if (session.expiryTimer) {
    clearTimeout(session.expiryTimer);
    console.log(`Original timer cancelled for: ${code}`);
  }
  const newTimer = setTimeout(() => {
    sessions.delete(code);
    console.log(`Session cleaned after ${session.status}: ${code}`);
  }, 300000);
  session.files = [];
  session.assetKeys = [];
  session.createdAt = Date.now();
  session.expiryTimer = newTimer;
  sessions.set(code, session);

  recentlySentCodes.add(code);
  setTimeout(() => recentlySentCodes.delete(code), 600000);
}

// ========================
// EXPRESS ROUTES
// ========================
app.use((req, res, next) => {
  if (req.path === '/api/process') {
    req.setTimeout(900000);
    res.setTimeout(900000);
  }
  next();
});

app.get('/api/health', (req, res) => {
  // `ffmpegOnPath` matters for delivery quality, not just encoding: Baileys
  // shells out to a BARE `ffmpeg` to build the video thumbnail and derive
  // width/height/duration. Without it, outgoing videoMessages carry no
  // metadata and WhatsApp re-encodes them when forwarded to Status instead of
  // passing them through. Surfaced here so it can be verified, not assumed.
  // `baileys` stays the single summary field existing checks rely on: it reads
  // "connected" while ANY line can deliver. `whatsappLines` shows each line
  // (connected / disconnected / not_linked) without exposing phone numbers.
  res.json({
    status: '✓ Server Running!',
    baileys: isWhatsAppDeliveryAvailable() ? 'connected' : 'disconnected',
    whatsappLines: DELIVERY_LINES.map((line) => ({ line: line.id, status: lineStatus(line) })),
    ffmpegOnPath: ffmpegOnPath(),
    fpsCap: FPS_CAP,
  });
});

app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

// ========================
// META WEBHOOK (WhatsApp Cloud API)
// ========================
//   GET  /webhook -> echo hub.challenge when hub.verify_token matches ours.
//   POST /webhook -> accept events and answer 200 fast, or Meta retries.
//
// With the Cloud API line on (CLOUD_LINE), a user's message to that number
// arrives here and can trigger a delivery, exactly like a Baileys message.
// The line only runs with META_APP_SECRET set, so every POST that reaches
// handleIncomingMessage carries a valid X-Hub-Signature-256. Without the Cloud
// API line, POSTs are only logged.
const WEBHOOK_VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || '';
const META_APP_SECRET = process.env.META_APP_SECRET || '';

// Message types that can carry an activation code. Reactions, stickers,
// voice notes and the like are ignored instead of getting a welcome reply.
const CLOUD_TEXT_TYPES = new Set(['text', 'button', 'interactive', 'image', 'video', 'document']);
// Meta retries a webhook it couldn't deliver (for example during a restart).
// Codes live five minutes, so anything older is a replay, not a live request.
const CLOUD_STALE_SECONDS = 5 * 60;

function handleCloudWebhook(body) {
  const line = CLOUD_LINE;
  const tag = lineTag(line);
  const wabaId = extractWabaId(body, line.phoneNumberId);
  if (wabaId && !CLOUD_BUDGET.wabaId) {
    CLOUD_BUDGET.setWabaId(wabaId);
    syncCloudUsageFromMeta().catch(() => {});
  }
  // A delivery report priced 'regular' means Meta started billing: the free
  // tier is gone, so the line pauses for the rest of the month.
  if (hasBillableStatus(body, line.phoneNumberId)) CLOUD_BUDGET.markBillable();
  for (const failure of extractFailedStatuses(body, line.phoneNumberId)) {
    console.warn(`${tag} Delivery report: a message failed (code ${failure.code}: ${failure.title})`);
  }
  for (const msg of extractInboundMessages(body, line.phoneNumberId)) {
    const from = msg.from;
    if (!CLOUD_TEXT_TYPES.has(msg.type)) {
      console.log(`${tag} Ignoring a ${msg.type} message from sender ${senderLogId(from)}`);
      continue;
    }
    const staleness = isStaleMessage(msg.timestamp, Date.now(), CLOUD_STALE_SECONDS);
    if (staleness.stale) {
      console.log(`${tag} Ignoring stale message from sender ${senderLogId(from)} (${staleness.ageSeconds}s old)`);
      continue;
    }
    if (messageDeduper.isDuplicate(`${line.id}:${msg.id}`)) {
      console.log(`${tag} Duplicate message id — ignored`);
      continue;
    }
    // Not awaited: one user's delivery must not hold up another's.
    handleIncomingMessage(line, from, msg.text).catch((err) => {
      console.error(`${tag} Message handler error:`, err.message);
    });
  }
}

app.get('/webhook', (req, res) => {
  const result = verifyChallenge({
    mode: req.query['hub.mode'],
    token: req.query['hub.verify_token'],
    challenge: req.query['hub.challenge'],
  }, WEBHOOK_VERIFY_TOKEN);

  if (!result.ok) {
    console.warn(`Webhook verification refused: ${result.reason}`);
    return res.sendStatus(result.status);
  }
  console.log('✓ Webhook verified by Meta');
  res.status(200).send(result.challenge);
});

app.post('/webhook', (req, res) => {
  if (!isValidSignature(req.rawBody, req.get('x-hub-signature-256'), META_APP_SECRET)) {
    console.warn('Webhook POST rejected: bad X-Hub-Signature-256');
    return res.sendStatus(403);
  }
  // Acknowledge immediately — Meta retries if we are slow.
  res.sendStatus(200);
  try {
    console.log(`📩 Webhook event: ${summarizeEvent(req.body)}`);
  } catch (err) {
    console.error('Webhook logging error:', err.message);
  }
  if (CLOUD_LINE && !shuttingDown) {
    try {
      handleCloudWebhook(req.body);
    } catch (err) {
      console.error(`${lineTag(CLOUD_LINE)} Webhook handling error:`, err.message);
    }
  }
});

app.post('/api/upload-url', limiter, async (req, res) => {
  try {
    const { filename, contentType, fileSize } = req.body;
    // Single testable gate. contentType is NOT required: browsers frequently
    // report an empty MIME type (notably for .mkv), so the filename extension
    // acts as the fallback signal. See src/server/videoTypes.js.
    const gate = validateUploadRequest({ filename, contentType, fileSize });
    if (!gate.ok) {
      return res.status(gate.status).json({ error: gate.error });
    }
    const ext = path.extname(filename).toLowerCase();
    const key = `uploads/${uuidv4()}${ext}`;
    res.json({
      uploadUrl: `https://upload.wastatusvideo.com/upload/${key}`,
      key,
    });
  } catch (error) {
    console.error('Upload URL error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Background job store for /api/process. See src/server/jobStore.js for why.
const jobStore = new JobStore();
setInterval(() => jobStore.sweep(), 5 * 60 * 1000).unref?.();

/**
 * Poll a background job. The client hits this after /api/process hands back a
 * jobId, so a killed connection (Azure's ~240s cap, a backgrounded mobile tab,
 * flaky network) no longer loses the activation code.
 */
app.get('/api/job/:jobId', (req, res) => {
  const job = jobStore.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found or expired. Please compress again.' });
  }
  if (job.status === 'processing') return res.json({ status: 'processing' });
  if (job.status === 'done') return res.json({ status: 'done', ...job.result });
  return res.json({ status: 'error', ...job.error, httpStatus: job.httpStatus });
});

app.post('/api/process', limiter, async (req, res) => {
  // Async mode: answer immediately with a jobId and finish the work in the
  // background. The client opts in with `async: true`, so an older cached
  // frontend still gets the original synchronous response and keeps working
  // during the window where Vercel and Azure are on different versions.
  const asyncMode = req.body && req.body.async === true;
  let jobId = null;
  if (asyncMode) {
    jobId = jobStore.create();
    res.status(202).json({ jobId });
  }

  // Routes each of the handler's responses to either the live HTTP response
  // (sync mode) or the job record (async mode), so the logic below is identical
  // in both modes.
  const reply = {
    json: (body) => {
      if (asyncMode) jobStore.resolve(jobId, body);
      else res.json(body);
    },
    status: (code) => ({
      json: (body) => {
        if (asyncMode) jobStore.reject(jobId, code, body);
        else res.status(code).json(body);
      },
    }),
  };

  try {
    const { files } = req.body;

    // Input-limit gate: runs BEFORE any download/encode (Req 1.6, 13.5, 13.6).
    // Added-audio size per video comes from the recipe's Music_Track asset size
    // when present in the request body (forward-compatible with the recipes map).
    const recipes = req.body.recipes || null;
    const gate = enforceInputLimits(files, {
      getAudioBytes: recipes
        ? (file) => {
            const music = file && file.key && recipes[file.key]
              && recipes[file.key].audio && recipes[file.key].audio.music;
            return music ? Number(music.sizeBytes) : undefined;
          }
        : undefined,
    });
    if (!gate.ok) {
      return reply.status(400).json({ error: gate.error, limit: gate.limit });
    }

    // Process only the retained set (first 3 videos in upload order).
    const acceptedFiles = gate.retained;
    const totalSizeMB = acceptedFiles.reduce((sum, f) => sum + f.size, 0) / (1024 * 1024);
    console.log(`📥 Processing ${acceptedFiles.length} file(s) — Total: ${totalSizeMB.toFixed(1)}MB`);

    const activationCode = generateCode();
    const r2Files = [];
    const uploadedKeys = acceptedFiles.map(f => f.key);

    // Per-request artifact ledger. Every download, output, and chunk is
    // registered here so the cleanup wiring (task 10.6) can purge the request
    // from disk and R2 on success or any failure. We populate it now.
    const requestContext = new RequestContext(activationCode);
    // Track this request as in-progress so the Startup_Sweep retains its live
    // temp files; removed in `finally`.
    activeRequests.add(requestContext);

    // Output clips/chunks uploaded to R2 are DELIVERY artifacts: they must
    // survive the request `finally` so handleIncomingMessage can send them, then
    // delete them within 60s of delivery (Req 14.2). They are tracked here
    // (NOT in the cleanup ledger) on success; on ANY failure before delivery
    // hand-off they are added to the ledger so partial outputs are purged too
    // (Req 14.3).
    const outputR2Keys = new Set();
    // Uploaded Music_Track / Sticker R2 asset keys for the whole request. Stored
    // on the session so delivery-time cleanup re-attempts their removal (Req 14.2).
    const assetR2Keys = [];
    // Set true once outputs have been handed to the session for delivery.
    let deliveryHandedOff = false;
    // Set when a Render_Engine failure occurs so its source upload is retained
    // for the no-editor compression flow (Req 15.7).
    let renderFailureSourcePath = null;

    // Route each retained upload to its OWN recipe by upload key (Property 2 /
    // Req 1.3, 1.4). A file without a matching key is routed as skipped
    // (recipe === null → byte-identical legacy path, Req 1.2/1.5).
    const routed = routeRecipes(acceptedFiles, recipes);
    // Optional set of client-validated asset ids (music/sticker uploads that
    // passed the /api/music/validate boundary). Full asset wiring lands later.
    const validatedAssets = req.body.assets;

    try {
      // ---- Phase A: download, probe, route, validate, and PLAN each video. ----
      // No encode (Compression_Pass) is started in this phase, so a recipe that
      // fails validation rejects the whole request before any encode runs
      // (Req 2.7, 3.8).
      const prepared = await Promise.all(
        acceptedFiles.map(async (fileInfo, index) => {
          const { key, originalName, size } = fileInfo;
          const inputUrl = `${process.env.R2_PUBLIC_URL}/${key}`;
          console.log(`📹 [${index + 1}/${acceptedFiles.length}] Processing: ${originalName} (${(size / 1024 / 1024).toFixed(1)}MB)`);
          const localInputPath = path.join('uploads', `input_${uuidv4()}${path.extname(originalName)}`);
          requestContext.addLocalPath(localInputPath);

          const response = await axios.get(inputUrl, { responseType: 'stream', timeout: 300000 });
          await new Promise((resolve, reject) => {
            const writer = fs.createWriteStream(localInputPath);
            response.data.pipe(writer);
            writer.on('finish', resolve);
            writer.on('error', reject);
            response.data.on('error', reject);
          });
          await deleteFromR2(key);

          const duration = await getVideoDuration(localInputPath);
          const dimensions = await getVideoDimensions(localInputPath);

          // Look up this video's recipe (null => skipped / legacy path).
          const recipe = routed[index] ? routed[index].recipe : null;

          // Register every uploaded Music_Track / Sticker R2 asset referenced by
          // the recipe so the request `finally` purges them (Req 14.4), and carry
          // them onto the session for delivery-time re-attempt (Req 14.2).
          for (const assetKey of collectAssetR2Keys(recipe)) {
            requestContext.addR2Key(assetKey);
            assetR2Keys.push(assetKey);
          }

          if (recipe) {
            // Validate BEFORE any encode. On the first fault, reject with the
            // offending field + permitted bound and start NO Compression_Pass
            // (Req 2.7, 3.8). The downloaded source stays on local disk.
            const availableAssets = collectAvailableAssets(recipe, validatedAssets);
            const validation = validateRecipe(recipe, {
              sourceDuration: duration,
              availableAssets,
            });
            if (!validation.ok) {
              const err = new Error(
                `Recipe validation failed for "${originalName}": ${validation.error.reason}`
              );
              err.isRecipeValidationError = true;
              err.validationError = validation.error;
              err.fileName = originalName;
              throw err;
            }
          }

          // ---- Stage 1: resolve overlay/music asset files for the graph. ----
          // Built-in stickers (/stickers/...) and library audio (/library/...)
          // resolve to local public files; uploaded assets (carrying an R2 key)
          // are downloaded to temp and registered for request cleanup. The
          // resulting map is consumed by planRender via meta.assetPaths.
          let assetPaths;
          if (recipe) {
            const { localPaths, remotes } = planRecipeAssets(recipe, {
              publicDir: path.join(__dirname, 'public'),
              tmpDir: 'uploads',
              genId: uuidv4,
            });
            assetPaths = Object.assign({}, localPaths);
            for (const r of remotes) {
              requestContext.addLocalPath(r.tmpPath);
              const assetUrl = `${process.env.R2_PUBLIC_URL}/${r.key}`;
              const aResp = await axios.get(assetUrl, { responseType: 'stream', timeout: 300000 });
              await new Promise((resolve, reject) => {
                const w = fs.createWriteStream(r.tmpPath);
                aResp.data.pipe(w);
                w.on('finish', resolve);
                w.on('error', reject);
                aResp.data.on('error', reject);
              });
              assetPaths[r.ref] = r.tmpPath;
            }

            // ---- Stage 3: convert animated .tgs stickers to alpha .webp. ----
            // ffmpeg can't render Lottie, so each .tgs is rasterized to an
            // animated webp (reusing the Stage 1 webp overlay path). Built-in
            // stickers are cached on disk and rendered once; uploaded ones go to
            // a request temp file. A render failure leaves the .tgs unmapped so
            // only that sticker is dropped — the rest of the edit still renders.
            if (tgsRaster.available()) {
              const stickerList = Array.isArray(recipe.stickers) ? recipe.stickers : [];
              const dropped = [];
              for (const s of stickerList) {
                const ref = s && s.assetRef;
                if (typeof ref !== 'string' || !/\.tgs$/i.test(ref) || !assetPaths[ref]) continue;
                try {
                  const srcTgs = assetPaths[ref];
                  const isStatic = ref.indexOf('/stickers/') === 0 || ref.indexOf('/library/') === 0;
                  if (isStatic) {
                    const cached = path.join('tgs-cache', path.basename(ref).replace(/\.tgs$/i, '') + '.apng');
                    if (!fs.existsSync(cached)) await tgsRaster.renderTgsToApng(srcTgs, cached);
                    assetPaths[ref] = cached;
                  } else {
                    const apngOut = path.join('uploads', `asset_${uuidv4()}.apng`);
                    await tgsRaster.renderTgsToApng(srcTgs, apngOut);
                    requestContext.addLocalPath(apngOut);
                    assetPaths[ref] = apngOut;
                  }
                } catch (tgsErr) {
                  console.warn(`tgs render failed for ${ref}: ${tgsErr.message}`);
                  delete assetPaths[ref];
                  dropped.push(s); // drop just this sticker; keep the rest of the edit
                }
              }
              if (dropped.length) recipe.stickers = stickerList.filter((s) => dropped.indexOf(s) === -1);
            }

            // Drop any overlay/music asset we could NOT resolve to a local file
            // (e.g. an upload that didn't finish, leaving a client-local ref) so
            // a missing input never fails the whole encode — the rest of the
            // edits still render. Mirrors the dev-render harness behaviour.
            if (Array.isArray(recipe.stickers)) {
              recipe.stickers = recipe.stickers.filter((s) => s && assetPaths[s.assetRef]);
            }
            if (recipe.audio && recipe.audio.music && !assetPaths[recipe.audio.music.assetRef]) {
              console.warn(`Dropping unresolved music asset "${recipe.audio.music.assetRef}" for "${originalName}"`);
              recipe.audio.music = null;
            } else if (recipe.audio && recipe.audio.music) {
              console.log(`🎵 Music resolved for "${originalName}": ${recipe.audio.music.assetRef} -> ${assetPaths[recipe.audio.music.assetRef]}`);
            }
          }

          // Rasterize each Text_Overlay to a transparent PNG (Stage 2) and map
          // it by overlay id for the render graph. Files are registered for
          // request cleanup. Skipped when the recipe has no text overlays.
          let textRasterPaths;
          if (recipe && Array.isArray(recipe.textOverlays) && recipe.textOverlays.length) {
            textRasterPaths = {};
            for (const t of recipe.textOverlays) {
              const textPng = path.join('uploads', `text_${uuidv4()}.png`);
              await rasterizeTextOverlay(t, textPng);
              requestContext.addLocalPath(textPng);
              textRasterPaths[t.id] = textPng;
            }
          }

          // Build the single-encode RenderPlan. recipe === null yields the
          // byte-identical legacy plan (Property 1); a recipe folds its edits
          // into one Compression_Pass (Req 2.6, 12.3).
          const plan = planRender(recipe, {
            width: dimensions.width,
            height: dimensions.height,
            duration,
            hasSourceAudio: dimensions.hasAudio !== false,
            key,
            path: localInputPath,
            assetPaths,
            textRasterPaths,
          });
          // Loop animated .webp sticker inputs for the full clip (Stage 1),
          // bounded to the planned output duration so the encode terminates.
          markLoopingImageInputs(plan, Number.isFinite(plan.plannedDuration) ? plan.plannedDuration : duration);

          return { fileInfo, localInputPath, duration, dimensions, recipe, plan };
        })
      );

      // Optional "Longer clips — 60s per part" mode (non-edited path only):
      // split at ~59s and encode 720×1280 so each part still fits under 16MB.
      // Default (off) keeps the byte-identical 1080×1920 / ~29s behavior.
      const longClips = req.body.longClips === true || req.body.longClips === 'true';
      const skipClipLen = longClips ? LONG_CLIP_SECONDS : 29;
      const skipEnc = longClips ? LONG_CLIP_ENC : {};
      if (longClips) console.log('🎚️ Longer-clips mode ON: 720p, ~59s parts');

      // ---- Phase B: encode each prepared video through the EncodeSemaphore. ----
      // Skip/legacy plans (filterComplex === '') run the unchanged
      // compressVideo/splitVideo path so output stays byte-for-byte identical to
      // the no-editor flow. Recipe plans execute the -filter_complex graph from
      // the RenderPlan / per-chunk ChunkRenderPlan. Every ffmpeg invocation is
      // gated by the shared semaphore, so concurrent encodes across all files and
      // chunks never exceed the CPU-derived Concurrency_Limit (Req 13.1/13.2).
      const allGroupResults = await Promise.all(
        prepared.map(async ({ fileInfo, localInputPath, duration, dimensions, recipe, plan }) => {
          let retainSource = false;
          try {
            const isSkip = !plan.filterComplex; // legacy/skip plan
            const plannedDuration = Number.isFinite(plan.plannedDuration)
              ? plan.plannedDuration
              : duration;

            // ----- Skip / legacy path (byte-identical) -----
            if (isSkip) {
              // Longer-clips mode: ~59s parts at 720p (a <=59s video becomes a
              // single 720p part). Default: ~29s parts at full 1080p HD.
              const clipLen = longClips ? LONG_CLIP_SECONDS : 29;
              const enc = longClips ? LONG_CLIP_ENC : {};
              if (duration <= clipLen) {
                const outputFileName = `compressed_${uuidv4()}.mp4`;
                const outputPath = path.join('compressed', outputFileName);
                requestContext.addLocalPath(outputPath);
                await compressVideo(localInputPath, outputPath, duration, dimensions.height, enc);
                const url = await uploadToR2(outputPath, outputFileName);
                // Output is a delivery artifact — tracked separately so the
                // request `finally` does NOT purge it before delivery (Req 14.2).
                outputR2Keys.add(outputFileName);
                await fs.promises.unlink(outputPath).catch(() => { });
                return [{ fileName: outputFileName, url }];
              }
              const chunkPaths = await splitVideo(localInputPath, 'compressed', duration, clipLen, dimensions.height, enc);
              const chunkResults = [];
              for (let i = 0; i < chunkPaths.length; i++) {
                const chunkPath = chunkPaths[i];
                const chunkFileName = path.basename(chunkPath);
                requestContext.addLocalPath(chunkPath);
                const url = await uploadToR2(chunkPath, chunkFileName);
                outputR2Keys.add(chunkFileName);
                await fs.promises.unlink(chunkPath).catch(() => { });
                chunkResults.push({ fileName: chunkFileName, url });
              }
              return chunkResults;
            }

            // ----- Recipe path: execute the filter graph in one encode -----
            // A Render_Engine failure here is surfaced with the specific video
            // identified and its source retained for the no-editor flow (Req
            // 15.6/15.7). Cleanup of partial render artifacts still runs.
            try {
              if (plannedDuration <= CLIP_DURATION_LIMIT) {
                const outputFileName = `compressed_${uuidv4()}.mp4`;
                const outputPath = path.join('compressed', outputFileName);
                requestContext.addLocalPath(outputPath);
                await encodeRecipePlan(plan, outputPath, FULL_VIDEO_TIMEOUT_MS, `Edited video "${fileInfo.originalName}"`);
                const url = await uploadToR2(outputPath, outputFileName);
                outputR2Keys.add(outputFileName);
                await fs.promises.unlink(outputPath).catch(() => { });
                return [{ fileName: outputFileName, url }];
              }

              // Trimmed/edited duration exceeds the clip limit → split into chunks
              // and render overlays in every chunk via planChunk (Req 4.6, 11.x).
              const count = chunkCount(plannedDuration, CLIP_DURATION_LIMIT);
              const indexedResults = await Promise.all(
                Array.from({ length: count }, (_, i) => i).map(async (i) => {
                  const chunkPlan = planChunk(plan, i, CLIP_DURATION_LIMIT);
                  markLoopingImageInputs(chunkPlan, CLIP_DURATION_LIMIT);
                  const chunkFileName = `chunk_${uuidv4()}.mp4`;
                  const chunkPath = path.join('compressed', chunkFileName);
                  requestContext.addLocalPath(chunkPath);
                  await encodeRecipePlan(chunkPlan, chunkPath, CHUNK_TIMEOUT_MS, `Edited chunk ${i + 1} of "${fileInfo.originalName}"`);
                  const url = await uploadToR2(chunkPath, chunkFileName);
                  outputR2Keys.add(chunkFileName);
                  await fs.promises.unlink(chunkPath).catch(() => { });
                  return { index: i, fileName: chunkFileName, url };
                })
              );
              // Preserve chunk order regardless of completion order.
              indexedResults.sort((a, b) => a.index - b.index);
              return indexedResults.map(({ fileName, url }) => ({ fileName, url }));
            } catch (renderErr) {
              // Retain this source upload so the user can still post via the
              // no-editor compression flow (Req 15.7).
              retainSource = true;
              renderFailureSourcePath = localInputPath;
              const err = new Error(
                `Failed to apply edits to "${fileInfo.originalName}": ${renderErr.message}`
              );
              err.isRenderError = true;
              err.fileName = fileInfo.originalName;
              err.cause = renderErr.message;
              throw err;
            }
          } finally {
            // Remove the local source unless it must be retained for the
            // no-editor fallback after a Render_Engine failure (Req 15.7).
            if (!retainSource) {
              await fs.promises.unlink(localInputPath).catch(() => { });
            }
          }
        })
      );

      for (const group of allGroupResults) {
        for (const { fileName, url } of group) {
          r2Files.push({ fileName, url });
        }
      }
      console.log(`🎉 All ${r2Files.length} file(s) ready!`);

      // Get user caption (optional) and hand the finished files to the shared
      // five-minute activation/Baileys flow. Mobile finalization uses the same
      // helper, while this website response remains byte-for-byte compatible.
      const userCaption = req.body.caption?.trim() || '';
      const delivery = createDeliverySession(
        r2Files,
        userCaption,
        activationCode,
        assetR2Keys,
      );
      // Outputs are now owned by the session for delivery; the request `finally`
      // must NOT purge the R2 output clips (Req 14.2).
      deliveryHandedOff = true;

      reply.json({
        success: true,
        activationCode: delivery.activationCode,
        waLink: delivery.waLink,
        fileCount: delivery.fileCount,
      });

    } catch (processingError) {
      // A recipe that failed validation rejects the request with HTTP 400,
      // naming the offending field and its permitted bound. No Compression_Pass
      // was started (validation runs in Phase A, before any encode) — Req 3.8.
      if (processingError && processingError.isRecipeValidationError) {
        console.warn(`✗ Recipe validation failed: ${processingError.message}`);
        for (const key of uploadedKeys) {
          try { await deleteFromR2(key); } catch (cleanupErr) { console.error(`Failed cleanup ${key}:`, cleanupErr.message); }
        }
        const ve = processingError.validationError || {};
        return reply.status(400).json({
          error: processingError.message,
          field: ve.field,
          bound: ve.bound,
          fileName: processingError.fileName,
        });
      }
      // A Render_Engine failure identifies the specific video and the cause, and
      // leaves that video's source available for the no-editor compression flow
      // (Req 15.6/15.7). Partial render artifacts are purged by the `finally`
      // Cleanup_Process below.
      if (processingError && processingError.isRenderError) {
        console.error(`✗ Render failed: ${processingError.message}`);
        return reply.status(422).json({
          error: processingError.message,
          fileName: processingError.fileName,
          cause: processingError.cause,
        });
      }
      console.error('✗ Processing error, cleaning up R2 uploads...');
      for (const key of uploadedKeys) {
        try { await deleteFromR2(key); } catch (cleanupErr) { console.error(`Failed cleanup ${key}:`, cleanupErr.message); }
      }
      throw processingError;
    } finally {
      // Cleanup_Process (Req 14.1/14.3/14.4): purge every registered local path
      // and non-output R2 asset (music/sticker), logging per-item failures and
      // continuing (Req 14.6), then verifying the request prefix is empty in R2.
      //   - On SUCCESS (deliveryHandedOff): the R2 output clips are owned by the
      //     session and are NOT purged here; delivery cleanup removes them later.
      //   - On ANY FAILURE before hand-off: partial output clips already uploaded
      //     to R2 are added to the ledger so nothing leaks (Req 14.3).
      //   - On a Render_Engine failure: the failed video's source is retained for
      //     the no-editor flow (Req 15.7).
      if (!deliveryHandedOff) {
        for (const key of outputR2Keys) {
          requestContext.addR2Key(key);
        }
      }
      if (renderFailureSourcePath) {
        requestContext.localPaths.delete(renderFailureSourcePath);
      }
      try {
        await cleanupRequest(requestContext, cleanupDeps);
      } catch (cleanupErr) {
        console.error(`Cleanup failed for ${activationCode}:`, cleanupErr.message);
      }
      activeRequests.delete(requestContext);
    }
  } catch (error) {
    console.error('✗ Process error:', error);
    reply.status(500).json({ error: error.message });
  }
});

// Mobile clips are already compressed on-device. Each upload is streamed through
// an exact byte/SHA-256 gate, ffprobed, and sealed under a server-generated R2
// key before the shared activation/Baileys session receives ownership.
const mobileUploadStore = registerMobileUploadRoutes(app, {
  limiter,
  uploadDir: path.join(process.cwd(), 'uploads'),
  uploadToR2,
  deleteFromR2,
  probeClip: probeMobileClip,
  createDeliverySession,
  isDeliveryAvailable: isWhatsAppDeliveryAvailable,
  resolvePass: PASS_RESOLVER.resolve,
  passStatus: (key) => CODE_QUOTA?.passStatus(key) || null,
  // Apps older than 1.1.2 are told to update instead of uploading.
  // BLOCK_OLD_APPS=off lets them upload again.
  blockOutdatedApps: BLOCK_OLD_APPS,
  logger: console,
});

// The 1-month pass (Google Play prepaid plan): the app reports a purchase,
// the server confirms it with Google.
registerPassRoutes(app, {
  limiter,
  billing: PLAY_BILLING,
  quota: CODE_QUOTA,
  resolver: PASS_RESOLVER,
  attachToCode: attachPassToCode,
  logger: console,
});

// Keep a live reference for operational diagnostics and future graceful-shutdown
// cleanup without exposing bearer capabilities through an HTTP route.
void mobileUploadStore;

// ========================
// ERROR HANDLER
// ========================
app.use((err, req, res, next) => {
  if (err?.message === 'Request aborted' || err?.code === 'ECONNABORTED' || err?.type === 'request.aborted') {
    console.warn('Client aborted - cleaning up');
    if (!res.headersSent) res.status(499).end();
    return;
  }
  console.error('Unhandled error:', err);
  if (!res.headersSent) res.status(500).json({ error: err.message });
});

// ========================
// START SERVER
// ========================
const server = app.listen(PORT, () => {
  console.log(`
================================
→ StatusDrop Server Running!
================================
Local: http://localhost:${PORT}
================================
  `);
  // One-time WhatsApp re-link, per line: when RESET_BAILEYS=true (line 1) or
  // RESET_BAILEYS_2=true (line 2), wipe that line's saved session on boot so
  // Baileys starts fresh and prints a new pairing code for its number. Do this
  // ONCE at process start (never on reconnect, which would break an in-progress
  // link). Set the flag back to false after linking, or every restart will
  // unlink that number. Skipped while WhatsApp is switched off.
  for (const line of WA_LINES) {
    if (!line.reset || !WHATSAPP_ENABLED) continue;
    try {
      // Delete the CONTENTS of the auth dir, not the folder itself: on a mounted
      // volume, removing the mount point fails with EBUSY.
      const dir = line.authDir;
      let removed = 0;
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
          removed++;
        }
      }
      console.log(`🔑 ${lineTag(line)} ${line.resetEnv}=true → cleared ${removed} saved session file(s). A new pairing code will appear below. Set ${line.resetEnv}=false after linking.`);
    } catch (e) {
      console.error(`${lineTag(line)} Failed to clear ${line.authDir}:`, e.message);
    }
  }

  // Surface the Baileys media dependency explicitly. Without a bare `ffmpeg` on
  // PATH, Baileys silently ships videoMessages with no thumbnail/dimensions/
  // duration, and WhatsApp re-encodes them at the Status step instead of
  // forwarding them through.
  if (ffmpegOnPath()) {
    console.log('✓ ffmpeg is on PATH — Baileys can attach video thumbnail + metadata.');
  } else {
    console.warn('!!! ffmpeg is NOT on PATH. Baileys cannot build video thumbnails, so sent videos will lack metadata and WhatsApp will re-encode them on Status. Check the Dockerfile symlink.');
  }

  // Start each WhatsApp line after Express is up so pairing codes show in logs.
  // One after another, so the WA Web version is fetched once and both lines
  // don't hit WhatsApp at the same instant.
  console.log(`[apps] Apps older than ${CURRENT_APP_VERSION}: ${BLOCK_OLD_APPS ? 'told to update, no uploads' : 'allowed (BLOCK_OLD_APPS=off)'}.`);
  console.log(`WhatsApp lines configured: ${DELIVERY_LINES.map((line) => line.id).join(', ') || 'none'}`);
  if (CLOUD_LINE) {
    for (const line of WA_LINES.filter((l) => l.replacedByCloud)) {
      console.log(`${lineTag(line)} Not started: its number runs on the WhatsApp Cloud API (${lineTag(CLOUD_LINE)}).`);
    }
    checkCloudLine().catch((err) => console.error('Cloud API check failed:', err.message));
    setInterval(() => {
      checkCloudLine().catch((err) => console.error('Cloud API check failed:', err.message));
    }, CLOUD_CHECK_INTERVAL_MS).unref();
    if (process.env.WHATSAPP_CLOUD_WABA_ID) CLOUD_BUDGET.setWabaId(process.env.WHATSAPP_CLOUD_WABA_ID);
    const perNumber = CODE_QUOTA?.enabled ? 'replaced by the code limits' : `${CLOUD_BUDGET.userDailyLimit || 'unlimited'} deliveries a day`;
    console.log(`${lineTag(CLOUD_LINE)} Message budget: ${CLOUD_BUDGET.summary()} (timezone ${CLOUD_BUDGET.timeZone}), paid messages ${CLOUD_BUDGET.paidMessages ? `for pass holders, up to ${CLOUD_BUDGET.limitFor(true)} a month` : 'off'}, per number ${perNumber}. Countries this month: ${CLOUD_BUDGET.countrySummary()}`);
    syncCloudUsageFromMeta().catch(() => {});
    setInterval(() => {
      syncCloudUsageFromMeta().catch(() => {});
    }, CLOUD_USAGE_SYNC_MS).unref();
    // A short report every 6 hours: usage against the budget and countries.
    setInterval(() => {
      console.log(`${lineTag(CLOUD_LINE)} Usage: ${CLOUD_BUDGET.summary()}. Countries this month: ${CLOUD_BUDGET.countrySummary()}`);
    }, 6 * 60 * 60 * 1000).unref();
  } else if (CLOUD_CONFIG.configured) {
    console.error(`!!! WhatsApp Cloud API line is off: ${CLOUD_CONFIG.reason}.`);
  }
  if (!WHATSAPP_ENABLED) {
    console.warn('!!! WHATSAPP_ENABLED=false — not connecting any WhatsApp line. Mobile uploads answer 503 until it is re-enabled.');
  } else {
    // During a restart or deploy, Azure keeps the old container running until
    // this one passes its warm-up probe, then sends the old one SIGTERM. Two
    // connections with one login get both kicked (440) and then refused (403),
    // so connect only once no other container holds the lines: right away on a
    // cold start, or about a second after the old container hangs up. See
    // src/server/waLease.js. WA_START_DELAY_MS adds an optional extra wait.
    const extraDelayMs = Math.max(0, Number(process.env.WA_START_DELAY_MS ?? 0) || 0);
    (async () => {
      if (extraDelayMs) {
        console.log(`Waiting an extra ${Math.round(extraDelayMs / 1000)}s before connecting WhatsApp (WA_START_DELAY_MS).`);
        await new Promise((resolve) => setTimeout(resolve, extraDelayMs));
      }
      waLease = await acquireLease({
        file: WA_LEASE_FILE,
        owner: WA_LEASE_OWNER,
        log: (message) => console.log(message),
        cancelled: () => shuttingDown,
        onLost: (other) => {
          console.error(`!!! Another container (${other}) took the WhatsApp lines; hanging up so two containers never share a login.`);
          for (const line of WA_LINES) {
            line.stopped = 'another container took over the WhatsApp lines';
            try { line.sock?.end?.(undefined); } catch (e) { /* already closed */ }
          }
        },
      });
      if (!waLease) return; // shutting down before we got the lines
      for (const line of WA_LINES) {
        await startBaileys(line).catch(err => console.error(`${lineTag(line)} Baileys startup failed:`, err));
      }
    })().catch((err) => console.error('WhatsApp startup failed:', err));
  }

  // Startup_Sweep: reclaim disk by deleting orphan temp files in uploads/,
  // compressed/, and assets/ that are not tied to an active in-progress request
  // (Req 14.5). At boot nothing is in-flight, so leftovers from a prior run are
  // removed; live work is retained via the activeRequests ledger set.
  startupSweep(activeRequests, makeSweepDeps({ fs, baseDir: process.cwd() }))
    .then((sweep) => {
      console.log(`🧹 Startup sweep: removed ${sweep.deleted.length} orphan file(s), retained ${sweep.retained.length}.`);
    })
    .catch((err) => console.error('Startup sweep failed:', err.message));

  // R2 orphan sweep: reclaim never-redeemed outputs/inputs/music left in R2 by a
  // prior run that restarted before its in-memory expiry timers fired. Runs once
  // at boot and every 15 minutes thereafter. Only ephemeral prefixes are listed
  // and only objects older than 30 min and not owned by a live session are
  // removed, so in-flight work and permanent assets are never affected.
  sweepOrphanR2Objects().catch((err) => console.error('R2 orphan sweep failed:', err.message));
  setInterval(() => {
    sweepOrphanR2Objects().catch((err) => console.error('R2 orphan sweep failed:', err.message));
  }, 15 * 60 * 1000);
});

server.requestTimeout = 0;
server.headersTimeout = 620000;
server.keepAliveTimeout = 610000;

// Azure (and Docker) send SIGTERM to the old container during a restart. Node
// runs as PID 1 here, which ignores SIGTERM unless handled, so without this
// the old container stayed connected to WhatsApp next to the new one.
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  CLOUD_BUDGET?.flush();
  CODE_QUOTA?.flush();
  console.log(`${signal} received: closing WhatsApp lines so another container can take over cleanly.`);
  for (const line of WA_LINES) {
    line.stopped = line.stopped || 'the server is shutting down';
    try {
      line.sock?.end?.(undefined);
    } catch (e) { /* already closed */ }
  }
  server.close();
  // Release the WhatsApp lease once the sockets have had a moment to close, so
  // the new container connects about a second later. Azure allows 5 s.
  setTimeout(() => {
    waLease?.stop();
    console.log('WhatsApp lease released.');
  }, 1000).unref();
  // Exit even if uploads are still open.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
