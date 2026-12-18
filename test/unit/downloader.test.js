// downloader.js: fetching the parts of a track from a server, decrypting them (AES-128-CBC,
// Web Crypto), recognising what is not video, retries, cancelling, the two ways of storing
// a track (in the browser's Blob store or in a folder), and joining the tracks into one MP4.
//
// A local HTTP server serves the synthetic stream of test/fixtures/dash, plain or encrypted
// the way SharePoint does it. node has fetch, Blob and crypto.subtle like the browser has;
// the folder is an in-memory stand-in for the File System Access API.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const VideoDownloader = require('../../downloader.js');
const VideoMedia = require('../../media.js');
const VideoMux = require('../../mp4mux.js');
const mp4 = require('../helpers/mp4.js');
const stream = require('../helpers/stream.js');

// ---- the server
//   /plain/<file>      the part as it is
//   /sea/<file>        the part encrypted with stream.KEY and stream.IV
//   /busy/<n>/<file>   HTTP 503 for the first n requests of that URL, then the part (encrypted)
//   /slow/<file>       the encrypted part after 150 ms
//   /drop/<n>/<file>   for the first n requests of that URL, the headers and half of the
//                      encrypted part, then the connection is cut; after that the part
//   /html/<file>       an error page with status 200
//   anything else      404
const seen = new Map();
let server;
let origin;

function handle(request, response) {
  const [, kind, ...rest] = request.url.split('/');
  const name = rest[rest.length - 1];
  const count = (seen.get(request.url) || 0) + 1;
  seen.set(request.url, count);
  const send = (status, body, type) => {
    response.writeHead(status, { 'Content-Type': type || 'video/mp4', 'Content-Length': body.length });
    response.end(body);
  };
  let part;
  try {
    part = stream.read(name);
  } catch (e) {
    return send(404, Buffer.from('not found'), 'text/plain');
  }
  if (kind === 'plain') return send(200, part);
  if (kind === 'sea') return send(200, stream.encrypt(part));
  if (kind === 'slow') return setTimeout(() => send(200, stream.encrypt(part)), 150);
  if (kind === 'html') return send(200, Buffer.from('<!DOCTYPE html><html><body>Sign in</body></html>'), 'text/html');
  if (kind === 'busy') return count <= Number(rest[0]) ? send(503, Buffer.from('busy'), 'text/plain') : send(200, stream.encrypt(part));
  if (kind === 'drop') {
    const body = stream.encrypt(part);
    if (count > Number(rest[0])) return send(200, body);
    response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': body.length });
    response.write(body.subarray(0, body.length >> 1));
    return setTimeout(() => response.socket.destroy(), 20);
  }
  return send(404, Buffer.from('not found'), 'text/plain');
}

test.before(async () => {
  server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

// ---- helpers

// A track for downloadTracks. options: kind (URL prefix), encryption, key, sink, scan
async function track(type, options) {
  const o = Object.assign({ kind: 'sea', encryption: 'always' }, options);
  const names = stream.partNames(type === 'video' ? 0 : 1);
  return {
    type,
    initUrl: origin + '/' + o.kind + '/' + names[0],
    segments: names.slice(1).map(name => origin + '/' + (o.segmentKind || o.kind) + '/' + name),
    requestInit: {},
    encryption: o.encryption,
    key: o.key === undefined ? await VideoDownloader.importKey(stream.KEY) : o.key,
    iv: new Uint8Array(stream.IV),
    sink: o.sink || VideoDownloader.blobSink(type + '.mp4', 'video/mp4'),
    scan: o.scan ? VideoMux.collector() : undefined
  };
}

function plainTrack(type) {
  return Buffer.concat(stream.parts(type === 'video' ? 0 : 1));
}

async function bytes(blob) {
  return Buffer.from(await blob.arrayBuffer());
}

// The combined file the muxer makes from the plain parts, without any downloading
function expectedMovie() {
  const tracks = [stream.parts(0), stream.parts(1)];
  const collectors = tracks.map(parts => {
    const collector = VideoMux.collector();
    parts.forEach((part, i) => collector.add(i, part));
    return collector;
  });
  const plan = VideoMux.plan(collectors);
  return Buffer.concat([Buffer.from(plan.header)].concat(plan.pieces.map(piece =>
    tracks[piece.track][piece.part].subarray(piece.offset, piece.offset + piece.size))));
}

const live = () => new AbortController().signal;
const quiet = () => {};

// ---- downloading and decrypting

test('encrypted parts are downloaded, decrypted and stored in order', async () => {
  const tracks = [await track('video'), await track('audio')];
  const progress = [];
  const files = await VideoDownloader.downloadTracks(tracks, live(), (done, total) => progress.push([done, total]));
  assert.deepEqual(files.map(f => [f.filename, f.size]), [['video.mp4', plainTrack('video').length], ['audio.mp4', plainTrack('audio').length]]);
  assert.ok((await bytes(files[0].blob)).equals(plainTrack('video')));
  assert.ok((await bytes(files[1].blob)).equals(plainTrack('audio')));
  assert.equal(files[0].blob.type, 'video/mp4');
  // 4 parts per track: progress from 0 of 8 to 8 of 8
  assert.deepEqual(progress[0], [0, 8]);
  assert.deepEqual(progress[progress.length - 1], [8, 8]);
});

test('plain parts are stored as they are', async () => {
  const tracks = [await track('video', { kind: 'plain', encryption: 'none', key: null })];
  const [file] = await VideoDownloader.downloadTracks(tracks, live(), quiet);
  assert.ok((await bytes(file.blob)).equals(plainTrack('video')));
});

test('"detect" decrypts only when the first part is not a plain MP4 header', async () => {
  const plain = await track('video', { kind: 'plain', encryption: 'detect' });
  const encrypted = await track('audio', { kind: 'sea', encryption: 'detect' });
  const files = await VideoDownloader.downloadTracks([plain, encrypted], live(), quiet);
  assert.equal(plain.encryption, 'none');
  assert.equal(encrypted.encryption, 'always');
  assert.ok((await bytes(files[0].blob)).equals(plainTrack('video')));
  assert.ok((await bytes(files[1].blob)).equals(plainTrack('audio')));
});

test('an encrypted track without a key, or with the wrong key, fails and keeps nothing', async () => {
  const noKey = await track('video', { key: null });
  await assert.rejects(VideoDownloader.downloadTracks([noKey], live(), quiet), /video is encrypted and no decryption key was found/);

  const wrong = await track('video', { key: await VideoDownloader.importKey(Buffer.alloc(16, 7)) });
  await assert.rejects(VideoDownloader.downloadTracks([wrong], live(), quiet),
    /Part 1 of the video (could not be decrypted: the key doesn't match|is not video data after decryption)/);

  // encrypted data taken for plain video
  const undetected = await track('video', { encryption: 'none', key: null });
  await assert.rejects(VideoDownloader.downloadTracks([undetected], live(), quiet), /Part 1 of the video is not video data/);
});

test('an error page with status 200 is not stored as video', async () => {
  const tracks = [await track('video', { kind: 'plain', segmentKind: 'html', encryption: 'none', key: null })];
  await assert.rejects(VideoDownloader.downloadTracks(tracks, live(), quiet),
    /Part \d of the video is not video data \(the server sent something else, such as an error page\)/);
});

test('a part that is not there fails the download; a busy server is tried again', async () => {
  const missing = await track('video');
  missing.segments.push(origin + '/sea/seg-0-99.m4s');
  await assert.rejects(VideoDownloader.downloadTracks([missing], live(), quiet), /Downloading part 5 of the video failed: HTTP 404/);

  const busy = await track('audio', { kind: 'sea', segmentKind: 'busy/1' });
  const notes = [];
  const [file] = await VideoDownloader.downloadTracks([busy], live(), (done, total, note) => note && notes.push(note));
  assert.ok((await bytes(file.blob)).equals(plainTrack('audio')));
  assert.equal(notes.length, 3, 'each of the three segments was retried once');
  assert.match(notes[0], /The server is busy \(HTTP 503\), retrying in 1s/);
});

test('a connection that drops in the middle of a part is tried again', async () => {
  const dropped = await track('video', { kind: 'sea', segmentKind: 'drop/1' });
  const notes = [];
  const [file] = await VideoDownloader.downloadTracks([dropped], live(), (done, total, note) => note && notes.push(note));
  assert.ok((await bytes(file.blob)).equals(plainTrack('video')), 'the whole track, nothing twice or missing');
  assert.equal(notes.length, 3, 'each of the three segments was retried once');
  assert.match(notes[0], /^The connection was interrupted, retrying in 1s\.\.\.$/);
  for (const url of dropped.segments) assert.equal(seen.get(new URL(url).pathname), 2);
});

test('a connection that keeps dropping fails the download with a plain message', async () => {
  // eight attempts per part, without the waiting in between
  const retryDelayMs = VideoMedia.retryDelayMs;
  VideoMedia.retryDelayMs = () => 1;
  try {
    const directory = new stream.MemoryDirectory();
    const sink = await VideoDownloader.fileSink(directory, 'video.mp4');
    const dropped = await track('video', { kind: 'sea', segmentKind: 'drop/99', sink });
    await assert.rejects(VideoDownloader.downloadTracks([dropped], live(), quiet), error => {
      assert.match(error.message, /^Downloading part \d of the video failed: the connection to the server was lost and 8 attempts did not get the part \(.+\)\. Check your internet connection and download again\.$/);
      return true;
    });
    assert.ok(dropped.segments.some(url => seen.get(new URL(url).pathname) === 8), 'eight attempts');
    assert.deepEqual(directory.names(), [], 'nothing half-written is left');
  } finally {
    VideoMedia.retryDelayMs = retryDelayMs;
  }
});

test('fetchBuffer reads the body; fetchWithRetry leaves it to the caller', async () => {
  const names = stream.partNames(0);
  const { response, buffer } = await VideoDownloader.fetchBuffer(origin + '/plain/' + names[0], {}, live(), quiet);
  assert.equal(response.status, 200);
  assert.ok(Buffer.from(buffer).equals(stream.read(names[0])));
  const missing = await VideoDownloader.fetchBuffer(origin + '/nothing/here', {}, live(), quiet);
  assert.deepEqual([missing.response.status, missing.buffer], [404, null]);
  const plain = await VideoDownloader.fetchWithRetry(origin + '/plain/' + names[0], {}, live(), quiet);
  assert.equal((await plain.arrayBuffer()).byteLength, stream.read(names[0]).length);
});

test('cancelling stops the download with an AbortError and leaves no file', async () => {
  const controller = new AbortController();
  const directory = new stream.MemoryDirectory({ 'video.mp4': Buffer.from('an older download') });
  const sink = await VideoDownloader.fileSink(directory, 'video.mp4');
  assert.equal(sink.filename, 'video (1).mp4');
  const slow = await track('video', { kind: 'sea', segmentKind: 'slow', sink });
  const running = VideoDownloader.downloadTracks([slow], controller.signal, done => {
    if (done === 1) controller.abort();
  });
  await assert.rejects(running, error => error.name === 'AbortError');
  assert.deepEqual(directory.names(), ['video.mp4'], 'the unfinished file is gone, the older one is kept');
  assert.equal(directory.files.get('video.mp4').toString(), 'an older download');
});

// ---- storing a track in a folder

test('a folder file is written in order, however the parts arrive', async () => {
  const directory = new stream.MemoryDirectory();
  const sink = await VideoDownloader.fileSink(directory, 'track.mp4');
  const part = i => Buffer.from('part ' + i + ';');
  sink.put(2, part(2));
  await sink.put(0, part(0));
  assert.equal(directory.writes, 1, 'part 2 waits for part 1');
  sink.put(3, part(3));
  await sink.put(1, part(1));
  const file = await sink.finish();
  assert.equal(directory.files.get('track.mp4').toString(), 'part 0;part 1;part 2;part 3;');
  assert.deepEqual([file.filename, file.size, file.saved], ['track.mp4', 28, true]);
  // byte ranges of a part, for combine()
  await file.open();
  assert.equal((await bytes(file.slice(2, 1, 4))).toString(), 'art ');
  assert.equal(await file.remove(), true);
  assert.deepEqual(directory.names(), []);
  assert.equal(await file.remove(), true, 'already gone');
});

test('a folder file lets only a few parts run ahead of the one it waits for', async () => {
  const directory = new stream.MemoryDirectory();
  const sink = await VideoDownloader.fileSink(directory, 'track.mp4');
  let allowed = false;
  await sink.room(7); // 8 ahead of part 0 is the limit
  const waiting = sink.room(8).then(() => (allowed = true));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(allowed, false, 'part 8 has to wait until part 0 is written');
  await sink.put(0, Buffer.from('x'));
  await waiting;
  assert.equal(allowed, true);
  // a cancelled download releases what waits
  const stuck = sink.room(50);
  await sink.abort();
  await assert.rejects(stuck, error => error.name === 'AbortError');
});

test('file names that are taken get a number', async () => {
  const directory = new stream.MemoryDirectory({ 'Talk.mp4': Buffer.alloc(1), 'Talk (1).mp4': Buffer.alloc(1), 'noext': Buffer.alloc(1) });
  assert.equal((await VideoDownloader.fileSink(directory, 'Talk.mp4')).filename, 'Talk (2).mp4');
  assert.equal((await VideoDownloader.fileSink(directory, 'noext')).filename, 'noext (1)');
  assert.equal((await VideoDownloader.fileSink(directory, 'New.mp4')).filename, 'New.mp4');
});

// ---- one MP4 from the two tracks

async function download(sinkFor) {
  const tracks = [await track('video', { scan: true, sink: sinkFor && await sinkFor('Talk.video.mp4') }),
    await track('audio', { scan: true, sink: sinkFor && await sinkFor('Talk.audio.m4a') })];
  const files = await VideoDownloader.downloadTracks(tracks, live(), quiet);
  return { tracks, files, plan: VideoMux.plan(tracks.map(t => t.scan)) };
}

test('kept in the browser: the combined file is the new header plus ranges of the downloaded parts', async () => {
  const { files, plan } = await download();
  const combined = await VideoDownloader.combine(files, plan, 'Talk.mp4', null, live());
  assert.deepEqual([combined.filename, combined.size, combined.blob.type], ['Talk.mp4', plan.size, 'video/mp4']);
  const file = await bytes(combined.blob);
  assert.ok(file.equals(expectedMovie()));
  const movie = mp4.readMovie(file);
  assert.deepEqual(movie.tracks.map(t => [t.handler, t.samples.length]), [['vide', 75], ['soun', 130]]);
  // the two tracks are still there, in case the combined file gives trouble
  assert.ok((await bytes(files[0].blob)).equals(plainTrack('video')));
  assert.ok((await bytes(files[1].blob)).equals(plainTrack('audio')));
});

test('written to a folder: the combined file is written next to the two track files, which stay until removed', async () => {
  const directory = new stream.MemoryDirectory({ 'Talk.mp4': Buffer.from('an older download') });
  const { files, plan } = await download(name => VideoDownloader.fileSink(directory, name));
  assert.deepEqual(directory.names(), ['Talk.audio.m4a', 'Talk.mp4', 'Talk.video.mp4']);
  assert.ok(directory.files.get('Talk.video.mp4').equals(plainTrack('video')));
  const progress = [];
  const combined = await VideoDownloader.combine(files, plan, 'Talk.mp4', directory, live(), (done, total) => progress.push([done, total]));
  assert.deepEqual([combined.filename, combined.size, combined.saved], ['Talk (1).mp4', plan.size, true]);
  // nothing checks that the new file plays, so the tracks it was made from are kept
  assert.deepEqual(directory.names(), ['Talk (1).mp4', 'Talk.audio.m4a', 'Talk.mp4', 'Talk.video.mp4']);
  assert.ok(directory.files.get('Talk (1).mp4').equals(expectedMovie()));
  assert.ok(directory.files.get('Talk.video.mp4').equals(plainTrack('video')));
  assert.ok(directory.files.get('Talk.audio.m4a').equals(plainTrack('audio')));
  assert.equal(directory.files.get('Talk.mp4').toString(), 'an older download');
  assert.deepEqual(progress[progress.length - 1], [plan.size, plan.size]);
  // what the panel's "Remove the two track files" button does
  for (const file of files) assert.equal(await file.remove(), true);
  assert.deepEqual(directory.names(), ['Talk (1).mp4', 'Talk.mp4']);
});

test('when combining fails, the two track files stay and nothing half-written is left', async () => {
  // the folder stops taking data
  let directory = new stream.MemoryDirectory();
  let { files, plan } = await download(name => VideoDownloader.fileSink(directory, name));
  directory.failWrites = true;
  await assert.rejects(VideoDownloader.combine(files, plan, 'Talk.mp4', directory, live()), /the disk is full/);
  assert.deepEqual(directory.names(), ['Talk.audio.m4a', 'Talk.video.mp4']);
  assert.ok(directory.files.get('Talk.video.mp4').equals(plainTrack('video')));

  // a track file was changed by something else in the meantime
  directory = new stream.MemoryDirectory();
  ({ files, plan } = await download(name => VideoDownloader.fileSink(directory, name)));
  directory.files.set('Talk.audio.m4a', Buffer.from('shorter'));
  await assert.rejects(VideoDownloader.combine(files, plan, 'Talk.mp4', directory, live()), /Talk\.audio\.m4a changed after it was written/);
  assert.deepEqual(directory.names(), ['Talk.audio.m4a', 'Talk.video.mp4']);

  // in the browser: a plan that doesn't fit the parts
  ({ files, plan } = await download());
  await assert.rejects(VideoDownloader.combine(files, Object.assign({}, plan, { size: plan.size + 1 }), 'Talk.mp4', null, live()),
    /unexpected size/);
});

test('cancelling while combining leaves nothing behind, like a cancelled download', async () => {
  const directory = new stream.MemoryDirectory();
  const { files, plan } = await download(name => VideoDownloader.fileSink(directory, name));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(VideoDownloader.combine(files, plan, 'Talk.mp4', directory, controller.signal), error => error.name === 'AbortError');
  assert.deepEqual(directory.names(), []);
});

test('parts the muxer can\'t read don\'t stop the download', async () => {
  const video = await track('video', { scan: true });
  const audio = await track('audio', { scan: true });
  // serve the video's header as the audio's first segment: two headers in one track
  audio.segments[0] = origin + '/sea/init-0.mp4';
  const files = await VideoDownloader.downloadTracks([video, audio], live(), quiet);
  assert.equal(files.length, 2);
  assert.throws(() => VideoMux.plan([video.scan, audio.scan]), error => error.name === 'MuxError');
});

test('formatSize', () => {
  assert.equal(VideoDownloader.formatSize(1234567), '1.2 MB');
  assert.equal(VideoDownloader.formatSize(999999999), '1000.0 MB');
  assert.equal(VideoDownloader.formatSize(1500000000), '1.50 GB');
});
