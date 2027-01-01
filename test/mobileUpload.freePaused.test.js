'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const express = require('express');
const {
  DELIVERY_UNAVAILABLE_MESSAGE,
  FREE_DELIVERY_PAUSED_MESSAGE,
  registerMobileUploadRoutes,
  requireDeliveryAvailable,
  sendsPassOnlyAtFinalize,
} = require('../src/server/mobileUpload');

const TOKEN = 'a-valid-looking-purchase-token';
const manifest = {
  profile: 'hd29',
  clips: [{ order: 1, name: 'statusdrop_part_01.mp4', sizeBytes: 1_000_000, sha256: 'a'.repeat(64), durationSeconds: 20 }],
};

// Only pass holders can get a delivery (no Baileys line, free Cloud messages used).
const passOnly = (clips, { pass = false } = {}) => pass;
const nobody = () => false;

async function withServer(isDeliveryAvailable, run) {
  const app = express();
  app.use(express.json());
  const resolved = [];
  registerMobileUploadRoutes(app, {
    limiter: (req, res, next) => next(),
    uploadDir: os.tmpdir(),
    uploadToR2: async () => {},
    deleteFromR2: async () => {},
    probeClip: async () => ({}),
    createDeliverySession: () => ({}),
    isDeliveryAvailable,
    resolvePass: async (token) => {
      resolved.push(token);
      return token === TOKEN ? 'pass-key' : null;
    },
    blockOutdatedApps: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/mobile/sessions`;
  const post = (headers = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify(manifest);
    const req = http.request(url, {
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
  try {
    await run(post, resolved);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the message survives old apps cutting at the first ": "', () => {
  assert.ok(!FREE_DELIVERY_PAUSED_MESSAGE.includes(': '));
  assert.match(FREE_DELIVERY_PAUSED_MESSAGE, /1-month pass/);
});

test('only 1.2.0 sends its pass at finalize alone', () => {
  assert.strictEqual(sendsPassOnlyAtFinalize('1.2.0'), true);
  assert.strictEqual(sendsPassOnlyAtFinalize('1.1.2'), false);
  assert.strictEqual(sendsPassOnlyAtFinalize('1.2.1'), false);
  assert.strictEqual(sendsPassOnlyAtFinalize(undefined), false);
});

test('when only pass holders can get a delivery, free users are told before uploading', async () => {
  await withServer(passOnly, async (post, resolved) => {
    for (const version of ['1.1.2', '1.2.1']) {
      const response = await post({ 'x-statusdrop-version': version });
      assert.strictEqual(response.status, 402, version);
      assert.strictEqual(response.body.error, FREE_DELIVERY_PAUSED_MESSAGE);
    }
    const wrongPass = await post({ 'x-statusdrop-version': '1.2.1', 'x-statusdrop-pass': 'not-a-pass' });
    assert.strictEqual(wrongPass.status, 402);
    assert.deepStrictEqual(resolved.filter(Boolean), ['not-a-pass']);
  });
});

test('pass holders upload; 1.2.0 may upload and is decided at finalize', async () => {
  await withServer(passOnly, async (post) => {
    const pass = await post({ 'x-statusdrop-version': '1.2.1', 'x-statusdrop-pass': TOKEN });
    assert.strictEqual(pass.status, 201);
    assert.ok(pass.body.sessionId);
    assert.strictEqual((await post({ 'x-statusdrop-version': '1.2.0' })).status, 201);
  });
});

test('when nobody can get a delivery, everyone gets the unavailable message', async () => {
  await withServer(nobody, async (post) => {
    const response = await post({ 'x-statusdrop-version': '1.2.1', 'x-statusdrop-pass': TOKEN });
    assert.strictEqual(response.status, 503);
    assert.strictEqual(response.body.error, DELIVERY_UNAVAILABLE_MESSAGE);
  });
});

test('normal times: nobody is asked about a pass', async () => {
  await withServer(() => true, async (post, resolved) => {
    assert.strictEqual((await post({ 'x-statusdrop-version': '1.2.1' })).status, 201);
    assert.deepStrictEqual(resolved, []);
  });
});

test('at finalize a free 1.2.0 upload is refused with the pass message', async () => {
  await assert.rejects(
    requireDeliveryAvailable(passOnly, 1, { getPassKey: async () => null }),
    (error) => error.status === 402 && error.message === FREE_DELIVERY_PAUSED_MESSAGE,
  );
  await requireDeliveryAvailable(passOnly, 1, { getPassKey: async () => 'pass-key' });
});
