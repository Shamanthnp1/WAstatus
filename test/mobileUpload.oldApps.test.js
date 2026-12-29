'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const express = require('express');
const {
  OUTDATED_APP_MESSAGE,
  registerMobileUploadRoutes,
} = require('../src/server/mobileUpload');

const manifest = {
  profile: 'hd29',
  clips: [{
    order: 1,
    name: 'statusdrop_part_01.mp4',
    sizeBytes: 1_000_000,
    sha256: 'a'.repeat(64),
    durationSeconds: 20,
  }],
};

async function withServer(options, run) {
  const app = express();
  app.use(express.json());
  const logs = [];
  registerMobileUploadRoutes(app, {
    limiter: (req, res, next) => next(),
    uploadDir: os.tmpdir(),
    uploadToR2: async () => {},
    deleteFromR2: async () => {},
    probeClip: async () => ({}),
    createDeliverySession: () => ({}),
    logger: { log: (line) => logs.push(line), warn() {}, error() {} },
    ...options,
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/mobile/sessions`;
  // node:http with no keep-alive: Node's fetch leaves sockets that crash the
  // test runner's forced exit on Windows.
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
    await run(post, logs);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the message survives old apps cutting at the first ": "', () => {
  assert.ok(!OUTDATED_APP_MESSAGE.includes(': '));
  assert.match(OUTDATED_APP_MESSAGE, /Google Play/);
  assert.match(OUTDATED_APP_MESSAGE, /wastatusvideo\.com\/max/);
});

test('apps older than 1.1.2 are told to update before any clip uploads', async () => {
  await withServer({ blockOutdatedApps: true }, async (post, logs) => {
    for (const headers of [{}, { 'x-statusdrop-version': '1.1.1' }, { 'x-statusdrop-version': 'junk' }]) {
      const response = await post(headers);
      assert.strictEqual(response.status, 426);
      assert.strictEqual(response.body.error, OUTDATED_APP_MESSAGE);
      assert.strictEqual(response.body.sessionId, undefined);
    }
    assert.match(logs[0], /refused: app before 1\.1\.2/);
    assert.match(logs[1], /refused: app 1\.1\.1/);
  });
});

test('1.1.2 and newer upload as before', async () => {
  await withServer({ blockOutdatedApps: true }, async (post) => {
    for (const version of ['1.1.2', '1.2.0']) {
      const response = await post({ 'x-statusdrop-version': version });
      assert.strictEqual(response.status, 201, version);
      assert.ok(response.body.sessionId);
    }
  });
});

test('with the block off, old apps upload as before', async () => {
  await withServer({ blockOutdatedApps: false }, async (post) => {
    assert.strictEqual((await post()).status, 201);
  });
});
