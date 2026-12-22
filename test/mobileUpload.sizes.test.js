'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PROFILES, validateMobileProbe } = require('../src/server/mobileUpload');

function probe(width, height) {
  return {
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '18.5' },
    streams: [
      {
        codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p',
        width, height, avg_frame_rate: '2997/100',
      },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: 44100 },
    ],
  };
}

const clip = { order: 1, durationSeconds: 18.5 };

for (const id of ['hd29', 'hd90', 'photo5']) {
  test(`${id} accepts 1152x1920 (1.2.0+) and 1080x1920 (older apps)`, () => {
    const profile = { ...PROFILES[id], maxDuration: 29 };
    assert.doesNotThrow(() => validateMobileProbe(probe(1152, 1920), clip, profile));
    assert.doesNotThrow(() => validateMobileProbe(probe(1080, 1920), clip, profile));
  });

  test(`${id} rejects other sizes`, () => {
    const profile = { ...PROFILES[id], maxDuration: 29 };
    assert.throws(() => validateMobileProbe(probe(1088, 1920), clip, profile), /H\.264 profile/);
    assert.throws(() => validateMobileProbe(probe(720, 1280), clip, profile), /H\.264 profile/);
  });
}

test('long59 only accepts 720x1280', () => {
  const profile = PROFILES.long59;
  assert.doesNotThrow(() => validateMobileProbe(probe(720, 1280), clip, profile));
  assert.throws(() => validateMobileProbe(probe(1152, 1920), clip, profile), /H\.264 profile/);
});
