// End-to-end: Chromium with the extension loaded as it is, against a stand-in for SharePoint
// and Microsoft's media service (mock-sharepoint.js). Each test does what a user does: open
// a video page, open the popup, click Download Video or a transcript button, click Save in
// the panel on the page, and then looks at the files that were saved.
//
//   npm install && npx playwright-core install chromium     (once)
//   npm run test:e2e
//
// The tests are skipped, with the reason, when the browser or playwright-core is missing.
// A real SharePoint tenant is not involved: this checks the extension against what it
// expects SharePoint to do, not against SharePoint.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const browser = require('./browser.js');
const mock = require('./mock-sharepoint.js');
const mp4 = require('../helpers/mp4.js');
const stream = require('../helpers/stream.js');
const VideoMedia = require('../../media.js');

const ORACLE = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/dash/packets.json'), 'utf8'));
const skip = browser.missing() || false;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let b;

test.before(async () => {
  if (!skip) b = await browser.launch();
});

test.after(async () => {
  if (b) await b.close();
});

// ---- helpers

async function waitFor(check, what, ms) {
  const end = Date.now() + (ms || 30000);
  let last;
  for (;;) {
    last = await check();
    if (last) return last;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// Open a video and the popup for it, and wait until the popup says what `status` expects
// and has the file name from the page. The tabs are closed after the test.
const opened = [];
async function open(name, status, options) {
  const page = await b.openVideo(name, options);
  opened.push(page);
  const popup = await b.openPopup(page);
  opened.push(popup);
  await waitFor(async () => status.test(await popup.textContent('#page-status')), 'the popup to say ' + status);
  const expected = VideoMedia.fileBaseName(mock.CASES[name].title);
  await waitFor(async () => (await popup.inputValue('#filename')) === expected, 'the file name ' + expected);
  return { page, popup };
}

test.afterEach(async () => {
  for (const page of opened.splice(0)) await page.close().catch(() => {});
});

// Click Download Video and wait for the job text in the popup to match
async function download(popup, result) {
  await popup.click('#download-video');
  return waitFor(async () => {
    const text = await popup.textContent('#job-text');
    return result.test(text) ? text : null;
  }, 'the download to say ' + result);
}

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

// The packets of a track of an ordinary MP4, as ffprobe lists them (see packets.json)
function packets(file, track) {
  const edit = track.edits.find(([, mediaTime]) => mediaTime >= 0);
  const skipped = edit ? edit[1] : 0;
  return track.samples.map(s => [s.pts - skipped, s.dts - skipped, s.size, s.key ? 1 : 0, md5(file.subarray(s.offset, s.offset + s.size))]);
}

// The combined file must hold exactly the fixture's video and audio
function checkCombined(file) {
  const movie = mp4.readMovie(file);
  assert.deepEqual(movie.order, ['ftyp', 'moov', 'mdat']);
  assert.deepEqual(movie.tracks.map(t => t.handler), ['vide', 'soun']);
  assert.deepEqual(packets(file, movie.tracks[0]), ORACLE.video.packets);
  assert.deepEqual(packets(file, movie.tracks[1]), ORACLE.audio.packets);
  if (hasFfmpeg) {
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], { input: file, encoding: 'utf8' });
    assert.equal(decode.stderr, '', 'ffmpeg decodes the saved file without complaints');
  }
}

// ---- the tests

test('view-only video with an encrypted manifest stream: one MP4', { skip }, async () => {
  const { page, popup } = await open('Encrypted.mp4', /Video found\. Download Video saves/);
  assert.equal(await popup.inputValue('#filename'), 'Encrypted_ weekly sync', 'the name comes from the page, made safe for a file');
  const text = await download(popup, /^Downloaded /);
  assert.match(text, /^Downloaded Encrypted_ weekly sync\.mp4 \(0\.0 MB\)\. Use the Save button in the panel on the page to store it\.$/);
  assert.equal(await popup.isVisible('#job-command'), false, 'no ffmpeg command is needed');

  const panel = await b.panel(page);
  assert.deepEqual(panel.buttons, ['\u00d7', 'Save Encrypted_ weekly sync.mp4', 'Save as two files instead']);
  const file = await b.saved(page, () => panel.click('Save Encrypted_ weekly sync.mp4'));
  assert.equal(file.filename, 'Encrypted_ weekly sync.mp4');
  checkCombined(file.bytes());
  // and the browser's own player plays it to the end, picture and sound
  const played = await b.play(file.bytes());
  if (played) {
    assert.deepEqual([played.error, played.duration, played.width, played.height, played.ended, played.frames], [undefined, 3, 160, 90, true, 75]);
    assert.ok(played.videoBytes > 0 && played.audioBytes > 0, 'both tracks were decoded');
  }

  // The best streams were chosen (the others don't exist on the server), with the token
  // for the media service and the cookie for SharePoint
  assert.deepEqual(b.server.failures.filter(failure => !/favicon/.test(failure)), []);
  assert.ok(b.server.requests.some(request => /\/dash\/video\/3\.m4s/.test(request)));
  assert.ok(!b.server.requests.some(request => /\/dash\/(video|audio)\/4\.m4s/.test(request)), 'no segment past the end');

  // The two tracks can still be saved separately
  await panel.click('Save as two files instead');
  const both = await b.panel(page);
  assert.deepEqual(both.buttons.slice(2), ['Save Encrypted_ weekly sync.video.mp4', 'Save Encrypted_ weekly sync.audio.m4a', 'Copy ffmpeg command']);
  const video = await b.saved(page, () => both.click('Save Encrypted_ weekly sync.video.mp4'));
  assert.ok(video.bytes().equals(Buffer.concat(stream.parts(0))), 'the decrypted video track');
  const audio = await b.saved(page, () => both.click('Save Encrypted_ weekly sync.audio.m4a'));
  assert.ok(audio.bytes().equals(Buffer.concat(stream.parts(1))), 'the decrypted audio track');
  assert.match(both.text, /ffmpeg -i .*video\.mp4.* -i .*audio\.m4a.* -map 0:v -map 1:a -c copy/);
});

test('newer streaming format (oneDrive.transcode from a worker, key in the page): one MP4', { skip }, async () => {
  const { page, popup } = await open('Transcode.mp4', /Video found\. Download Video saves/);
  await download(popup, /^Downloaded Transcode\.mp4 /);
  const panel = await b.panel(page);
  const file = await b.saved(page, () => panel.click('Save Transcode.mp4'));
  checkCombined(file.bytes());
  // every segment exactly once, the signed query string unchanged
  const segments = b.server.requests.filter(request => /01TRANSCODE\/oneDrive\.transcode.*part=mediasegment/.test(request));
  assert.equal(new Set(segments).size, 6);
  assert.deepEqual(b.server.failures.filter(failure => /01TRANSCODE/.test(failure)), []);
});

test('a recording shown inside Teams is downloaded from its frame', { skip }, async () => {
  const { page, popup } = await open('Transcode.mp4', /Video found\. Download Video saves/, { teams: true });
  await download(popup, /^Downloaded Transcode\.mp4 /);
  // the panel is in the frame with the video, not in the Teams page around it
  assert.equal((await b.panel(page)).exists, false);
  const frame = page.frames().find(candidate => candidate.url().includes(mock.TENANT));
  const panel = await b.panel(page, frame);
  assert.deepEqual(panel.buttons, ['\u00d7', 'Save Transcode.mp4', 'Save as two files instead']);
  const file = await b.saved(page, () => panel.click('Save Transcode.mp4'));
  checkCombined(file.bytes());
});

test('unencrypted manifest stream served by the media service: one MP4, and commands under Advanced', { skip }, async () => {
  const { page, popup } = await open('Plain.mp4', /Video found/);
  await download(popup, /^Downloaded Plain\.mp4 /);
  const panel = await b.panel(page);
  checkCombined((await b.saved(page, () => panel.click('Save Plain.mp4'))).bytes());

  // Advanced: the commands are offered, with the token, quoted for the chosen terminal
  await popup.click('#advanced summary');
  await waitFor(() => popup.isVisible('#copy-best-quality'), 'the command buttons');
  const setShell = async shell => {
    await popup.click('#show-settings');
    await popup.selectOption('#shell', shell);
    await popup.click('#save-settings');
  };
  await setShell('posix');
  await popup.click('#copy-best-quality');
  const posix = await popup.textContent('#ffmpeg-command');
  assert.equal(posix, 'ffmpeg -headers \'X-SPOPacToken: ' + mock.TOKEN + '\' -i \'' + mock.manifestUrl('01PLAIN') +
    '\' -map 0:v:1 -map 0:a:1 -c copy Plain.mp4');
  await setShell('powershell');
  await popup.click('#copy-best-quality');
  assert.equal(await popup.textContent('#ffmpeg-command'), posix, 'PowerShell takes the same single quotes here');
  // Command Prompt would expand %3A%...% in the URL, so no command is made for it
  await setShell('cmd');
  await popup.click('#copy-best-quality');
  await waitFor(async () => /No command: The video's manifest URL contains more than one %/.test(await popup.textContent('#status')), 'the refusal');
  assert.equal(await popup.isVisible('#command-section'), false);
  await setShell('auto');
});

test('tracks the extension can\'t combine are saved as two files, with the ffmpeg command', { skip }, async () => {
  const { page, popup } = await open('Odd.mp4', /Video found/);
  const text = await download(popup, /^Downloaded /);
  assert.match(text, /^Downloaded Odd\.video\.mp4 \(0\.0 MB\), Odd\.audio\.m4a \(0\.0 MB\)\. Use the Save buttons in the panel on the page to store them\. /);
  assert.match(text, /They could not be combined into one file in the browser \(a fragment belongs to another track\)\./);
  assert.match(text, /run the ffmpeg command below/);
  assert.match(await popup.textContent('#job-command'), /^ffmpeg -i Odd\.video\.mp4 -i Odd\.audio\.m4a -map 0:v -map 1:a -c copy Odd\.mp4$/);
  const panel = await b.panel(page);
  assert.deepEqual(panel.buttons.slice(1), ['Save Odd.video.mp4', 'Save Odd.audio.m4a', 'Copy ffmpeg command']);
  const video = await b.saved(page, () => panel.click('Save Odd.video.mp4'));
  assert.ok(video.bytes().equals(Buffer.concat(stream.parts(0))));
  const audio = await b.saved(page, () => panel.click('Save Odd.audio.m4a'));
  assert.equal(audio.bytes().length, Buffer.concat(stream.parts(1)).length);
});

test('with "Combine" switched off in Settings, the two files are saved', { skip }, async () => {
  const { page, popup } = await open('Encrypted.mp4', /Video found/);
  await popup.click('#show-settings');
  assert.equal(await popup.isChecked('#combine'), true, 'combining is the default');
  await popup.uncheck('#combine');
  await popup.click('#save-settings');
  try {
    const text = await download(popup, /^Downloaded /);
    assert.match(text, /^Downloaded Encrypted_ weekly sync\.video\.mp4 \(0\.0 MB\), Encrypted_ weekly sync\.audio\.m4a \(0\.0 MB\)\./);
    assert.doesNotMatch(text, /could not be combined/);
    const panel = await b.panel(page);
    assert.deepEqual(panel.buttons.slice(1), ['Save Encrypted_ weekly sync.video.mp4', 'Save Encrypted_ weekly sync.audio.m4a', 'Copy ffmpeg command']);
  } finally {
    await popup.click('#show-settings');
    await popup.check('#combine');
    await popup.click('#save-settings');
  }
});

test('Widevine-protected video is refused', { skip }, async () => {
  const { page, popup } = await open('Drm.mp4', /Video found/);
  const before = b.server.requests.length;
  const text = await download(popup, /DRM/);
  assert.equal(text, 'This video is protected with Widevine DRM. It can only be played in the browser; it cannot be downloaded.');
  const after = b.server.requests.slice(before).filter(request => !/OPTIONS /.test(request));
  assert.ok(after.every(request => /videomanifest|download=1/.test(request)), 'no key or segment was requested: ' + after.join(', '));
  const panel = await b.panel(page);
  assert.deepEqual(panel.buttons, ['\u00d7']);
});

test('a file the owner allows to download is downloaded as it is', { skip }, async () => {
  const { page, popup } = await open('Downloadable.mp4', /No video stream seen yet: start playing the video\. Download Video already works/);
  const file = await b.saved(page, () => popup.click('#download-video'));
  assert.equal(file.filename, 'Downloadable.mp4');
  assert.ok(file.bytes().equals(mock.originalFile()));
  await waitFor(async () => /^Downloading the original file/.test(await popup.textContent('#job-text')), 'the job text');
});

test('transcript as SRT and WebVTT', { skip }, async () => {
  const { page, popup } = await open('Encrypted.mp4', /Video found/);
  const srt = await b.saved(popup, () => popup.click('#download-srt'));
  assert.equal(srt.filename, 'Encrypted_ weekly sync.srt');
  assert.equal(srt.bytes().toString(), VideoMedia.toSrt(mock.TRANSCRIPT));
  assert.match(srt.bytes().toString(), /^1\n00:00:00,500 --> 00:00:01,750\nCan everyone see the test pattern\?\n/);
  const vtt = await b.saved(popup, () => popup.click('#download-vtt'));
  assert.equal(vtt.filename, 'Encrypted_ weekly sync.vtt');
  assert.match(vtt.bytes().toString(), /^WEBVTT\n\n1\n00:00:00\.500 --> 00:00:01\.750\n<v Ada Lovelace>Can everyone see the test pattern\?\n/);
  assert.match(await popup.textContent('#status'), /Transcript saved \(2 lines\)/);

  // a video without one: the buttons are off
  const other = await open('Transcode.mp4', /Video found/);
  await waitFor(() => other.popup.isDisabled('#download-srt'), 'the transcript buttons to switch off');
  assert.equal(await other.popup.getAttribute('#download-srt', 'title'), 'This video has no transcript');
});

test('a connection lost in the middle of a part: the part is fetched again and the file is whole', { skip }, async () => {
  const { page, popup } = await open('Encrypted.mp4', /Video found/);
  const part = /01SEA\/dash\/video\/2\.m4s/;
  const before = b.server.requests.filter(request => part.test(request)).length;
  b.server.drops.push({ pattern: part, times: 1 });
  await download(popup, /^Downloaded Encrypted_ weekly sync\.mp4 /);
  assert.equal(b.server.drops[b.server.drops.length - 1].times, 0, 'the connection was cut once');
  assert.equal(b.server.requests.filter(request => part.test(request)).length - before, 2, 'the part was asked for twice');
  const panel = await b.panel(page);
  checkCombined((await b.saved(page, () => panel.click('Save Encrypted_ weekly sync.mp4'))).bytes());
});

test('a download can be cancelled, and started again', { skip }, async () => {
  const { page, popup } = await open('Encrypted.mp4', /Video found/);
  await page.route('**/dash/video/2.m4s*', route => setTimeout(() => route.continue(), 3000));
  await popup.click('#download-video');
  await waitFor(async () => /Downloading video 160x90 and audio/.test(await popup.textContent('#job-text')), 'the download to run');
  const running = await b.panel(page);
  assert.deepEqual(running.buttons, ['\u00d7', 'Cancel']);
  await running.click('Cancel');
  await waitFor(async () => (await popup.textContent('#job-text')) === 'Download cancelled.', 'the cancellation');
  assert.deepEqual((await b.panel(page)).buttons, ['\u00d7']);
  await page.unroute('**/dash/video/2.m4s*');
  await download(popup, /^Downloaded Encrypted_ weekly sync\.mp4 /);
});
