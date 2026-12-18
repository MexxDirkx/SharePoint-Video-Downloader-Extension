// How the extension copes with a long recording. Not part of the normal run: it downloads
// a made-up encrypted stream of the size you ask for, combines it and checks the result,
// while watching the browser's memory.
//
//   SPVD_LARGE_MB=1500 npm run test:e2e
//
// Two runs, for the two settings of "Save downloaded videos":
//  - kept in the browser: the real extension, popup and Save button;
//  - written to a folder: the folder picker can't be operated from a test, so a page runs
//    the extension's downloader.js and mp4mux.js with the browser's private file system
//    (the same file API as a picked folder) in place of the folder.
// Memory is that of all the browser's processes together (Linux only).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const browser = require('./browser.js');
const mock = require('./mock-sharepoint.js');
const mp4 = require('../helpers/mp4.js');

const megabytes = Number(process.env.SPVD_LARGE_MB) || 0;
const skip = !megabytes ? 'set SPVD_LARGE_MB to run it' : browser.missing() || false;
const MB = 1024 * 1024;
let b;

test.before(async () => {
  if (!skip) b = await browser.launch({ bigMegabytes: megabytes });
});

test.after(async () => {
  if (b) await b.close();
});

// Run `work` while sampling the browser's memory; returns [result, { start, peak }]
async function watched(work) {
  const start = b.memory();
  let peak = start;
  const timer = setInterval(() => (peak = Math.max(peak, b.memory())), 250);
  try {
    return [await work(), { start, peak }];
  } finally {
    clearInterval(timer);
  }
}

function report(what, memory, seconds) {
  console.log('# ' + what + ': ' + megabytes + ' MB stream in ' + seconds.toFixed(0) + ' s; browser memory ' +
    Math.round(memory.start / MB) + ' MB before, ' + Math.round(memory.peak / MB) + ' MB at its peak');
}

// The samples the combined file must hold, and where: checks the header in full and the
// bytes of `picks` samples per track against the stream's pattern. read(offset, length)
// returns bytes of the file.
async function checkBig(size, read) {
  const layout = mock.bigLayout(megabytes);
  const movie = mp4.readMovie(await read(0, Math.min(size, 8 * MB)));
  assert.deepEqual(movie.order, ['ftyp', 'moov', 'mdat']);
  assert.equal(movie.mdat.end, size);
  assert.deepEqual(movie.tracks.map(t => t.handler), ['vide', 'soun']);
  let total = 0;
  for (const [index, type] of [[0, 'video'], [1, 'audio']]) {
    const track = movie.tracks[index];
    const expected = layout[type];
    assert.equal(track.samples.length, layout.segments * expected.samples);
    assert.equal(track.duration, layout.segments * expected.samples * expected.duration);
    assert.equal(track.wideOffsets, size > 0xffffffff);
    total += track.samples.length * expected.size;
    const picks = new Set([0, 1, track.samples.length - 1]);
    while (picks.size < 60) picks.add(Math.floor(Math.random() * track.samples.length));
    for (const n of picks) {
      const sample = track.samples[n];
      assert.equal(sample.size, expected.size);
      assert.equal(sample.dts, n * expected.duration);
      const segment = Math.floor(n / expected.samples) + 1;
      const within = (n % expected.samples) * expected.size;
      const pattern = mock.bigSampleData(type, segment, expected.samples * expected.size).subarray(within, within + expected.size);
      const actual = await read(sample.offset, sample.size);
      assert.ok(actual.equals(pattern), type + ' sample ' + n + ' holds the bytes of segment ' + segment);
    }
  }
  assert.equal(size, movie.mdat.content + total);
}

test('kept in the browser: a large recording becomes one MP4', { skip, timeout: 3600000 }, async () => {
  const page = await b.openVideo('Big.mp4');
  const popup = await b.openPopup(page);
  await popup.waitForFunction(() => /Video found/.test(document.getElementById('page-status').textContent));
  await popup.waitForFunction(() => document.getElementById('filename').value === 'Big');
  const started = Date.now();
  const [text, memory] = await watched(async () => {
    await popup.click('#download-video');
    await popup.waitForFunction(() => /^Downloaded /.test(document.getElementById('job-text').textContent), null, { timeout: 3500000 });
    return popup.textContent('#job-text');
  });
  report('kept in the browser, download and combine', memory, (Date.now() - started) / 1000);
  assert.match(text, /^Downloaded Big\.mp4 \(/);

  const saving = Date.now();
  const panel = await b.panel(page);
  const [file, saveMemory] = await watched(() => b.saved(page, () => panel.click('Save Big.mp4')));
  report('kept in the browser, Save', saveMemory, (Date.now() - saving) / 1000);
  const size = fs.statSync(file.file).size;
  const fd = fs.openSync(file.file, 'r');
  try {
    await checkBig(size, async (offset, length) => {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, offset);
      return buffer;
    });
  } finally {
    fs.closeSync(fd);
    fs.rmSync(file.file);
  }
  console.log('# kept in the browser: the saved file is ' + (size / MB).toFixed(0) + ' MB and checks out');
  await popup.close();
  await page.close();
});

test('written to a folder: a large recording becomes one MP4', { skip, timeout: 3600000 }, async () => {
  const page = await b.context.newPage();
  await page.goto('https://' + mock.TENANT + '/folder-test.html');
  const started = Date.now();
  const [result, memory] = await watched(() => page.evaluate(async ({ manifestUrl, token }) => {
    /* global VideoMedia, VideoDownloader, VideoMux */
    const directory = await navigator.storage.getDirectory();
    const signal = new AbortController().signal;
    const headers = { 'x-spopactoken': token };
    const text = await (await fetch(manifestUrl, { credentials: 'omit', headers })).text();
    const plan = VideoMedia.dashDownloadPlan(new DOMParser().parseFromString(text, 'application/xml'), manifestUrl);
    for (const track of plan.tracks) {
      const key = new Uint8Array(await (await fetch(track.encryption.keyUrl, { credentials: 'omit', headers })).arrayBuffer());
      Object.assign(track, { key: await VideoDownloader.importKey(key), iv: new Uint8Array(track.encryption.iv), encryption: 'always',
        requestInit: { credentials: 'include' }, scan: VideoMux.collector(),
        sink: await VideoDownloader.fileSink(directory, track.type === 'video' ? 'Big.video.mp4' : 'Big.audio.m4a') });
    }
    const files = await VideoDownloader.downloadTracks(plan.tracks, signal, () => {});
    const during = [];
    for await (const name of directory.keys()) during.push(name);
    const combined = await VideoDownloader.combine(files, VideoMux.plan(plan.tracks.map(track => track.scan)), 'Big.mp4', directory, signal);
    const after = [];
    for await (const name of directory.keys()) after.push(name);
    // what the panel's "Remove the two track files" button does
    const removed = [];
    for (const file of files) removed.push(await file.remove());
    const left = [];
    for await (const name of directory.keys()) left.push(name);
    return { combined: { filename: combined.filename, size: combined.size }, during: during.sort(), after: after.sort(), removed, left };
  }, { manifestUrl: mock.manifestUrl('01BIG'), token: mock.TOKEN }));
  report('written to a folder, download and combine', memory, (Date.now() - started) / 1000);
  assert.deepEqual(result.during.filter(name => !/crswap$/.test(name)), ['Big.audio.m4a', 'Big.video.mp4']);
  assert.deepEqual(result.after, ['Big.audio.m4a', 'Big.mp4', 'Big.video.mp4'], 'the two track files stay next to the combined file');
  assert.deepEqual([result.removed, result.left], [[true, true], ['Big.mp4']], 'until they are removed');

  await checkBig(result.combined.size, async (offset, length) => Buffer.from(await page.evaluate(async range => {
    const directory = await navigator.storage.getDirectory();
    const file = await (await directory.getFileHandle('Big.mp4')).getFile();
    const bytes = new Uint8Array(await file.slice(range.offset, range.offset + range.length).arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return btoa(binary);
  }, { offset, length }), 'base64'));
  console.log('# written to a folder: the file is ' + (result.combined.size / MB).toFixed(0) + ' MB and checks out');
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('Big.mp4'));
  await page.close();
});
