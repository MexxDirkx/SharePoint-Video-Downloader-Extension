// mp4mux.js: combining a fragmented video track and audio track into one ordinary MP4.
//
// The fixture tests compare the result with what ffprobe read from the fragmented tracks
// (test/fixtures/dash/packets.json, written by test/fixtures/packets.js). The combined file
// is read back with test/helpers/mp4.js, and with ffprobe and ffmpeg when they are
// installed. The other tests build small fragmented tracks with whatever layout they need.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const VideoMux = require('../../mp4mux.js');
const mp4 = require('../helpers/mp4.js');
const { probe, trackParts } = require('../fixtures/packets.js');

const ORACLE = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/dash/packets.json'), 'utf8'));
const hasFfprobe = spawnSync('ffprobe', ['-version']).status === 0;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

// Combine tracks, each a list of parts (Buffers), the way the extension does: scan every
// part, plan, then put the header and the byte ranges together.
function combine(tracks, order) {
  const collectors = tracks.map(parts => {
    const collector = VideoMux.collector();
    const indexes = parts.map((part, i) => i);
    for (const i of order ? order(indexes) : indexes) collector.add(i, parts[i]);
    return collector;
  });
  const plan = VideoMux.plan(collectors);
  const file = Buffer.concat([Buffer.from(plan.header)].concat(plan.pieces.map(piece =>
    tracks[piece.track][piece.part].subarray(piece.offset, piece.offset + piece.size))));
  assert.equal(file.length, plan.size, 'the plan knows the size of the file');
  return { plan, file, movie: mp4.readMovie(file) };
}

function isMuxError(pattern) {
  return error => {
    assert.equal(error.name, 'MuxError');
    assert.match(error.message, pattern);
    return true;
  };
}

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

// A track's samples as ffprobe reports packets: times after the edit list
function packets(file, track) {
  const edit = track.edits.find(([, mediaTime]) => mediaTime >= 0);
  const pause = track.edits.filter(([, mediaTime]) => mediaTime < 0).reduce((sum, [duration]) => sum + duration, 0);
  assert.equal(pause, 0, 'no pause before the track');
  const skip = edit ? edit[1] : 0;
  return track.samples.map(s => [s.pts - skip, s.dts - skip, s.size, s.key ? 1 : 0,
    md5(file.subarray(s.offset, s.offset + s.size))]);
}

const fixture = () => [trackParts(0, 3), trackParts(1, 3)];

// ---- the fixture: H.264 with B-frames and AAC

test('the combined file holds exactly the packets of the two tracks', () => {
  const { file, movie } = combine(fixture());
  assert.deepEqual(movie.order, ['ftyp', 'moov', 'mdat'], 'the index comes before the samples');
  assert.equal(movie.mdat.end, file.length);
  assert.deepEqual(movie.tracks.map(t => [t.id, t.handler, t.format, t.enabled]),
    [[1, 'vide', 'avc1', true], [2, 'soun', 'mp4a', true]]);
  const [video, audio] = movie.tracks;
  assert.deepEqual([video.width, video.height], [160, 90]);
  assert.equal(video.timescale, ORACLE.video.timescale);
  assert.equal(audio.timescale, ORACLE.audio.timescale);
  assert.deepEqual(packets(file, video), ORACLE.video.packets);
  assert.deepEqual(packets(file, audio), ORACLE.audio.packets);
  // B-frames: shown in another order than stored, and only some frames are key frames
  assert.ok(video.samples.some((s, i) => i && s.pts < video.samples[i - 1].pts));
  assert.equal(video.hasSyncTable, true);
  assert.equal(video.samples.filter(s => s.key).length, 3);
  assert.equal(audio.hasSyncTable, false, 'every audio frame is a key frame');
  // three seconds
  assert.equal(movie.timescale, 1000);
  assert.ok(Math.abs(movie.duration - 3000) <= 25, 'movie duration ' + movie.duration);
  assert.ok(Math.abs(video.trackDuration - 3000) <= 1, 'video duration ' + video.trackDuration);
  assert.equal(video.duration, 75 * 512);
});

test('video and audio alternate in the file, in order of time', () => {
  const tracks = fixture();
  const { plan } = combine(tracks);
  // each track's parts in order; the audio segments start a few milliseconds before the
  // video segments with the same number, because audio frames don't end on a whole second
  assert.deepEqual(plan.pieces.map(piece => [piece.track, piece.part]),
    [[0, 1], [1, 1], [1, 2], [0, 2], [1, 3], [0, 3]]);
  for (const piece of plan.pieces) {
    assert.ok(piece.offset > 0 && piece.offset + piece.size <= tracks[piece.track][piece.part].length);
  }
  // nothing but the samples is copied: the header parts and the fragment indexes stay out
  const mdats = tracks.map(parts => parts.slice(1).reduce((sum, part) => {
    const box = mp4.boxes(part).find(b => b.type === 'mdat');
    return sum + box.end - box.content;
  }, 0));
  assert.equal(plan.size - plan.header.length, mdats[0] + mdats[1]);
});

test('parts can be scanned in any order', () => {
  const straight = combine(fixture());
  const reversed = combine(fixture(), indexes => indexes.reverse());
  assert.ok(straight.file.equals(reversed.file));
});

test('ffprobe reads the same packets from the combined file', { skip: !hasFfprobe && 'ffprobe is not installed' }, () => {
  const { file } = combine(fixture());
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spvd-'));
  try {
    const output = path.join(directory, 'out.mp4');
    fs.writeFileSync(output, file);
    const json = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=index,codec_name,nb_frames:packet=stream_index,pts,dts,size,flags,data_hash', '-show_data_hash', 'md5',
      '-of', 'json', output], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout);
    assert.deepEqual(json.streams.map(s => [s.codec_name, s.nb_frames]), [['h264', '75'], ['aac', '130']]);
    const of = index => json.packets.filter(p => p.stream_index === index)
      .map(p => [p.pts, p.dts, Number(p.size), p.flags.startsWith('K') ? 1 : 0, p.data_hash.replace(/^MD5:/, '')]);
    assert.deepEqual(of(0), ORACLE.video.packets);
    assert.deepEqual(of(1), ORACLE.audio.packets);
    assert.equal(probe(output).packets.length, 205);
    if (hasFfmpeg) {
      const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(decode.status, 0);
      assert.equal(decode.stderr, '', 'ffmpeg decodes the file without complaints');
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---- sample tables from fragments in every layout

const KEY = 0x2000000;
const NOT_KEY = 0x1010000;

function videoInit(options) {
  return mp4.initSegment(Object.assign({ trackId: 1, timescale: 1000, handler: 'vide' }, options));
}

function audioInit(options) {
  return mp4.initSegment(Object.assign({ trackId: 1, timescale: 48000, handler: 'soun' }, options));
}

// The samples of a combined file as [dts, pts, size, key], and their bytes
function table(result, index) {
  return result.movie.tracks[index].samples.map(s => [s.dts, s.pts, s.size, s.key]);
}

function bytes(result, index) {
  return result.movie.tracks[index].samples.map(s => result.file.toString('latin1', s.offset, s.offset + s.size));
}

function expectedBytes(label, sequence, sizes) {
  return sizes.map((size, i) => mp4.sampleBytes(label + ' ' + sequence + '/' + i, size).toString('latin1'));
}

test('sample sizes, durations and flags come from the run, the fragment or the file, in that order', () => {
  const init = videoInit({ trex: { duration: 40, size: 10, flags: NOT_KEY } });
  const parts = [init,
    // everything from the file's defaults, except that the first sample is a key frame
    mp4.fragment({ sequence: 1, time: 0, defaultSize: 10, label: 'v', runs: [{ firstFlags: KEY, samples: [{}, {}, {}] }] }),
    // the fragment's own defaults
    mp4.fragment({ sequence: 2, time: 120, label: 'v', tfhd: { duration: 20, size: 7, flags: KEY }, runs: [{ samples: [{}, {}] }] }),
    // everything per sample
    mp4.fragment({ sequence: 3, time: 160, label: 'v', runs: [{ samples: [
      { duration: 50, size: 5, flags: KEY, offset: 100 },
      { duration: 30, size: 6, flags: NOT_KEY, offset: 0 }] }] })
  ];
  const result = combine([parts]);
  assert.deepEqual(table(result, 0), [
    [0, 0, 10, true], [40, 40, 10, false], [80, 80, 10, false],
    [120, 120, 7, true], [140, 140, 7, true],
    [160, 260, 5, true], [210, 210, 6, false]
  ]);
  assert.deepEqual(bytes(result, 0), [].concat(expectedBytes('v', 1, [10, 10, 10]), expectedBytes('v', 2, [7, 7]), expectedBytes('v', 3, [5, 6])));
  assert.equal(result.movie.tracks[0].duration, 240);
  // the last frame shown ends at 260 + 50
  assert.equal(result.movie.tracks[0].trackDuration, 310);
});

test('several runs in a fragment, several fragments in a part, boxes in between', () => {
  const sample = size => ({ size, duration: 10 });
  const first = mp4.fragment({ sequence: 1, time: 0, label: 'a', before: mp4.box('styp', Buffer.from('msdhmsdh')), runs: [
    { samples: [sample(3), sample(4)] },
    { dataOffset: null, samples: [sample(5)] }, // continues after the run before
    { samples: [sample(6)] }] });
  const second = mp4.fragment({ sequence: 2, time: 40, label: 'a', before: mp4.full('sidx', 0, 0, Buffer.alloc(24)),
    after: mp4.box('free', Buffer.alloc(9)), runs: [{ samples: [sample(8)] }] });
  const result = combine([[audioInit(), Buffer.concat([first, second])]]);
  assert.deepEqual(table(result, 0).map(row => row.slice(0, 3)), [[0, 0, 3], [10, 10, 4], [20, 20, 5], [30, 30, 6], [40, 40, 8]]);
  assert.deepEqual(bytes(result, 0), [].concat(expectedBytes('a', 1, [3, 4, 5, 6]), expectedBytes('a', 2, [8])));
  // one chunk per run, each run copied as one piece
  assert.equal(result.movie.tracks[0].chunks, 4);
  assert.equal(result.plan.pieces.length, 4);
});

test('a header and its fragments may come in one part', () => {
  const whole = Buffer.concat([videoInit(),
    mp4.fragment({ sequence: 1, time: 0, label: 'v', runs: [{ samples: [{ size: 9, duration: 40 }] }] }),
    mp4.fragment({ sequence: 2, time: 40, label: 'v', runs: [{ samples: [{ size: 4, duration: 40 }] }] })]);
  const result = combine([[whole]]);
  assert.deepEqual(table(result, 0).map(row => row.slice(0, 3)), [[0, 0, 9], [40, 40, 4]]);
  assert.deepEqual(bytes(result, 0), [].concat(expectedBytes('v', 1, [9]), expectedBytes('v', 2, [4])));
});

test('64-bit headers and times: a ten-minute track counted in units of 100 ns', () => {
  // 2^32 units of 100 ns are just over seven minutes
  const second = 10000000;
  const init = videoInit({ timescale: second, wide: true, edits: [[600000, 2 * second]] });
  const parts = [init];
  for (let i = 0; i < 10; i++) {
    parts.push(mp4.fragment({ sequence: i + 1, time: 5000000000 + i * 60 * second, wideTime: true, label: 'v', runs: [{ samples: [
      { size: 4, duration: 30 * second, flags: KEY, offset: 2 * second },
      { size: 4, duration: 30 * second, flags: NOT_KEY, offset: 2 * second }] }] }));
  }
  const result = combine([parts]);
  const track = result.movie.tracks[0];
  assert.equal(track.samples.length, 20);
  assert.equal(track.duration, 600 * second);
  assert.equal(track.timescale, second);
  assert.equal(track.trackDuration, 600000);
  assert.equal(result.movie.duration, 600000);
  // the stream started at 500 s; in the new file it starts at 0, the edit list still
  // skips the two seconds by which every frame is shown late
  assert.deepEqual(track.samples.slice(0, 2).map(s => [s.dts, s.pts]), [[0, 2 * second], [30 * second, 32 * second]]);
  assert.deepEqual(track.edits, [[600000, 2 * second]]);
});

test('a fragment that starts later or earlier than the one before ended moves the samples after it', () => {
  const run = [{ samples: [{ size: 2, duration: 100 }, { size: 2, duration: 100 }] }];
  const parts = [videoInit(),
    mp4.fragment({ sequence: 1, time: 1000, runs: run }),
    mp4.fragment({ sequence: 2, time: 1250, runs: run }), // 50 late
    mp4.fragment({ sequence: 3, time: 1440, runs: run }), // 10 early
    mp4.fragment({ sequence: 4, time: null, runs: run })]; // no time: follows on
  const result = combine([parts]);
  assert.deepEqual(table(result, 0).map(row => row[0]), [0, 100, 250, 350, 440, 540, 640, 740]);
  assert.equal(result.movie.tracks[0].duration, 840);

  // a fragment from before the last sample can't be placed
  const backwards = [videoInit(), mp4.fragment({ sequence: 1, time: 1000, runs: run }), mp4.fragment({ sequence: 2, time: 1050, runs: run })];
  assert.throws(() => combine([backwards]), isMuxError(/not in order of time/));
});

test('a track that starts later than the other gets a pause in front; what both wait for is dropped', () => {
  const video = [videoInit(), mp4.fragment({ sequence: 1, time: 10000, label: 'v', runs: [{ samples: [{ size: 3, duration: 2000 }] }] })];
  const audio = [audioInit(), mp4.fragment({ sequence: 1, time: 10.5 * 48000, label: 'a', runs: [{ samples: [{ size: 3, duration: 48000 }] }] })];
  const result = combine([video, audio]);
  const [v, a] = result.movie.tracks;
  assert.deepEqual(v.edits, []);
  assert.deepEqual(a.edits, [[500, -1], [1000, 0]]);
  assert.equal(v.trackDuration, 2000);
  assert.equal(a.trackDuration, 1500);
  assert.equal(result.movie.duration, 2000);
  assert.deepEqual([v.samples[0].dts, a.samples[0].dts], [0, 0]);
});

test('a film starts with its first frame: what no track shows is not kept as an empty start', () => {
  const frames = { sequence: 1, label: 'v', runs: [{ samples: [
    { size: 3, duration: 40, offset: 80 }, { size: 3, duration: 40, offset: 120 }, { size: 3, duration: 40, offset: 40 }] }] };
  const sound = (time, duration) => [audioInit(), mp4.fragment({ sequence: 1, time, label: 'a', runs: [{ samples: [{ size: 3, duration }] }] })];

  // Frames are shown 80 late and no edit list takes that off. With sound from the start,
  // the picture stays 80 late, as in the stream: a pause of 80, then the track from the
  // point where its first frame is shown.
  let [v, a] = combine([[videoInit(), mp4.fragment(Object.assign({ time: 0 }, frames))], sound(0, 9600)]).movie.tracks;
  assert.deepEqual([v.edits, a.edits], [[[80, -1], [120, 80]], []]);
  assert.equal(v.samples[0].pts, 80);

  // The sound starts 80 in as well: nothing is shown before, so both start at once
  [v, a] = combine([[videoInit(), mp4.fragment(Object.assign({ time: 0 }, frames))], sound(0.08 * 48000, 9600)]).movie.tracks;
  assert.deepEqual([v.edits, a.edits], [[[120, 80]], []]);

  // A stream cut from the middle of a recording, with an edit list made for its start
  [v, a] = combine([[videoInit({ edits: [[0, 80]] }), mp4.fragment(Object.assign({ time: 500000 }, frames))], sound(500 * 48000, 9600)]).movie.tracks;
  assert.deepEqual([v.edits, a.edits], [[[120, 80]], []]);
  assert.deepEqual([v.samples[0].dts, a.samples[0].dts], [0, 0]);
});

test('a later track with frames shown late: the pause ends where its first frame is shown', () => {
  // The picture starts half a second after the sound, and its frames are shown 80 later
  // than they are stored. ffmpeg's reader puts a track's first frame at the end of the
  // pause, so the track has to begin at that frame (80), not at what is stored first (0).
  const frames = { sequence: 1, label: 'v', runs: [{ samples: [
    { size: 3, duration: 40, offset: 80 }, { size: 3, duration: 40, offset: 120 }, { size: 3, duration: 40, offset: 40 }] }] };
  const sound = [audioInit(), mp4.fragment({ sequence: 1, time: 500 * 48000, label: 'a', runs: [{ samples: [{ size: 3, duration: 48000 }] }] })];

  // the header's edit list was made for the start of the recording
  let [v, a] = combine([[videoInit({ edits: [[0, 80]] }), mp4.fragment(Object.assign({ time: 500500 }, frames))], sound]).movie.tracks;
  assert.deepEqual([v.edits, a.edits], [[[500, -1], [120, 80]], []]);
  // no edit list in the header: the frames are another 80 late
  [v, a] = combine([[videoInit(), mp4.fragment(Object.assign({ time: 500500 }, frames))], sound]).movie.tracks;
  assert.deepEqual([v.edits, a.edits], [[[580, -1], [120, 80]], []]);
});

test('ffprobe keeps picture and sound in step for a stream cut from the middle', { skip: !hasFfprobe && 'ffprobe is not installed' }, () => {
  // The fixture from its second segment on: the sound then starts a few milliseconds
  // before the picture, whose frames (B-frames) are shown later than they are stored
  const { file, movie } = combine([trackParts(0, 3).filter((part, i) => i !== 1), trackParts(1, 3).filter((part, i) => i !== 1)]);
  assert.equal(movie.tracks[0].edits.length, 2, 'the video waits for the audio');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spvd-'));
  try {
    const output = path.join(directory, 'out.mp4');
    fs.writeFileSync(output, file);
    const json = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=index:packet=stream_index,pts,data_hash', '-show_data_hash', 'md5',
      '-of', 'json', output], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout);
    // How much earlier each packet is than in the whole stream, in seconds
    const shifts = ['video', 'audio'].map((type, index) => {
      const whole = new Map(ORACLE[type].packets.map(packet => [packet[4], packet[0]]));
      const found = json.packets.filter(p => p.stream_index === index).map(p => [p.pts, whole.get(p.data_hash.replace(/^MD5:/, ''))])
        .filter(([, pts]) => pts !== undefined).map(([pts, before]) => (before - pts) / ORACLE[type].timescale);
      assert.ok(found.length > 40, type + ' packets found in the whole stream');
      assert.ok(Math.max(...found) - Math.min(...found) < 1e-9, 'all ' + type + ' packets moved by the same time');
      return found[0];
    });
    assert.ok(shifts[0] > 0.9, 'a second was cut off');
    assert.ok(Math.abs(shifts[0] - shifts[1]) < 0.001, 'video moved by ' + shifts[0] + ' s, audio by ' + shifts[1] + ' s');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('edit lists of the tracks are kept: frames shown late, and a pause before a track', () => {
  // video: every frame is shown 80 late, which the edit list takes off again
  const video = [videoInit({ edits: [[0, 80]] }),
    mp4.fragment({ sequence: 1, time: 0, label: 'v', runs: [{ samples: [
      { size: 3, duration: 40, offset: 80 }, { size: 3, duration: 40, offset: 120 }, { size: 3, duration: 40, offset: 40 }] }] })];
  // audio: starts a quarter of a second into the film
  const audio = [audioInit({ edits: [[250, -1], [0, 0]] }),
    mp4.fragment({ sequence: 1, time: 0, label: 'a', runs: [{ samples: [{ size: 3, duration: 24000 }] }] })];
  const result = combine([video, audio]);
  const [v, a] = result.movie.tracks;
  assert.deepEqual(v.edits, [[120, 80]]);
  assert.deepEqual(a.edits, [[250, -1], [500, 0]]);
  assert.deepEqual(v.samples.map(s => s.pts - 80), [0, 80, 40]);

  const twoPieces = [videoInit({ edits: [[100, 0], [100, 500]] }), video[1]];
  assert.throws(() => combine([twoPieces]), isMuxError(/cut into several pieces/));
  const pauseInside = [videoInit({ edits: [[100, 0], [100, -1]] }), video[1]];
  assert.throws(() => combine([pauseInside]), isMuxError(/pause in the middle/));
});

test('frames shown earlier than stored (negative offsets) are written as such', () => {
  const parts = [videoInit(), mp4.fragment({ sequence: 1, time: 0, runs: [{ version: 1, samples: [
    { size: 2, duration: 40, offset: 0 }, { size: 2, duration: 40, offset: 40 }, { size: 2, duration: 40, offset: -40 >>> 0 }] }] })];
  assert.deepEqual(table(combine([parts]), 0).map(row => row.slice(0, 2)), [[0, 0], [40, 80], [80, 40]]);
});

test('fragments that don\'t say where their samples are: taken as filling the box after the index', () => {
  const samples = [{ size: 5, duration: 10 }, { size: 6, duration: 10 }];
  const expected = [].concat(expectedBytes('a', 1, [5, 6]), expectedBytes('a', 2, [5, 6]));
  const check = (describe, options) => {
    const parts = [audioInit(),
      mp4.fragment(Object.assign({ sequence: 1, time: 0, label: 'a' }, options(1))),
      mp4.fragment(Object.assign({ sequence: 2, time: 20, label: 'a' }, options(2)))];
    assert.deepEqual(bytes(combine([parts]), 0), expected, describe);
  };
  check('offsets into the file the fragment was cut from', n => ({ tfhd: { baseDataOffset: 1000000 * n }, runs: [{ samples }] }));
  check('offsets into that file, counted from the sample data', n => ({ tfhd: { baseDataOffset: 1000000 * n }, runs: [{ dataOffset: 0, samples }] }));
  check('no offsets at all', () => ({ runs: [{ dataOffset: null, samples }] }));
  check('offsets that point outside the sample data', () => ({ runs: [{ dataOffset: 3, samples }] }));
  check('two runs without offsets', () => ({ runs: [{ dataOffset: null, samples: [samples[0]] }, { dataOffset: null, samples: [samples[1]] }] }));

  // ...but only when the sizes add up to exactly that box
  const padded = n => [audioInit(), mp4.fragment(Object.assign({ sequence: 1, time: 0, gap: 4 }, n))];
  assert.throws(() => combine([padded({ runs: [{ dataOffset: null, samples }] })]), isMuxError(/doesn't say where its data is/));
  assert.throws(() => combine([padded({ tfhd: { baseDataOffset: 500 }, runs: [{ samples }] })]), isMuxError(/not where its index says/));
  assert.throws(() => combine([padded({ runs: [{ dataOffset: 100000, samples }] })]), isMuxError(/not where its index says/));
  // with correct offsets, padding in the box is no problem
  assert.deepEqual(bytes(combine([padded({ label: 'a', runs: [{ samples }] })]), 0), expectedBytes('a', 1, [5, 6]));
});

test('files over 4 GB get 64-bit positions', () => {
  const GB = 1024 * 1024 * 1024;
  const moov = bytes => {
    const all = mp4.boxes(bytes);
    const box = all.find(b => b.type === 'moov');
    return bytes.subarray(box.start, box.end);
  };
  const track = (init, sizes, timescale) => ({
    init: VideoMux.parseInit(moov(init)),
    count: sizes.length,
    first: 0,
    sizes: Uint32Array.from(sizes),
    durations: Uint32Array.from(sizes.map(() => timescale)),
    offsets: null,
    sync: Uint8Array.from(sizes.map(() => 1)),
    chunks: sizes.map((size, i) => ({ part: i + 1, offset: 100, size, samples: 1, description: 1, time: i })),
    start: 0,
    duration: sizes.length * timescale,
    end: sizes.length * timescale
  });
  const small = VideoMux.buildFlat([track(videoInit(), [GB, GB], 1000), track(audioInit(), [GB], 48000)]);
  const large = VideoMux.buildFlat([track(videoInit(), [2 * GB - 1, 2 * GB - 1], 1000), track(audioInit(), [GB, GB], 48000)]);

  // 3 GB: 32-bit positions
  let movie = mp4.readMovie(Buffer.from(small.header));
  assert.equal(small.size, small.header.length + 3 * GB);
  assert.deepEqual(movie.tracks.map(t => t.wideOffsets), [false, false]);
  assert.equal(movie.mdat.end, small.size);
  assert.deepEqual(movie.tracks[0].samples.map(s => s.offset - small.header.length), [0, 2 * GB]);
  assert.deepEqual(movie.tracks[1].samples.map(s => s.offset - small.header.length), [GB]);

  // 6 GB: 64-bit positions and a 64-bit size on the sample data box
  movie = mp4.readMovie(Buffer.from(large.header));
  assert.equal(large.size, large.header.length + 6 * GB - 2);
  assert.deepEqual(movie.tracks.map(t => t.wideOffsets), [true, true]);
  assert.equal(movie.mdat.end, large.size);
  assert.equal(movie.mdat.content, large.header.length);
  assert.deepEqual(movie.tracks[0].samples.map(s => s.offset - large.header.length), [0, 3 * GB - 1]);
  assert.deepEqual(movie.tracks[1].samples.map(s => s.offset - large.header.length), [2 * GB - 1, 5 * GB - 2]);
  assert.deepEqual(large.pieces.map(p => [p.track, p.part, p.size]),
    [[0, 1, 2 * GB - 1], [1, 1, GB], [0, 2, 2 * GB - 1], [1, 2, GB]]);
});

// ---- what can't be combined is refused, so the caller keeps the two files

test('input the muxer does not understand is refused with a MuxError', () => {
  const samples = [{ size: 4, duration: 10 }];
  const good = () => mp4.fragment({ sequence: 1, time: 0, runs: [{ samples }] });
  const refuses = (parts, pattern) => assert.throws(() => combine([parts]), isMuxError(pattern));

  refuses([good()], /0 headers instead of one/);
  refuses([videoInit(), videoInit(), good()], /2 headers instead of one/);
  refuses([videoInit()], /no samples/);
  refuses([videoInit({ extraTrak: true }), good()], /holds 2 tracks instead of one/);
  refuses([videoInit(), mp4.fragment({ sequence: 1, time: 0, trafs: 2, runs: [{ samples }] })], /holds 2 tracks instead of one/);
  refuses([videoInit(), mp4.fragment({ trackId: 2, sequence: 1, time: 0, runs: [{ samples }] })], /belongs to another track/);
  refuses([videoInit({ format: 'encv' }), good()], /samples are encrypted \(encv\)/);
  refuses([audioInit({ format: 'enca' }), good()], /samples are encrypted \(enca\)/);
  refuses([videoInit({ stsz: 3 }), good()], /not fragmented/);
  refuses([videoInit({ timescale: 0 }), good()], /no timescale/);
  refuses([videoInit(), mp4.fragment({ sequence: 1, time: 0, runs: [{ samples: [{ size: 4, duration: 0 }] }] })], /no sample durations/);
  // damaged parts
  refuses([videoInit(), good().subarray(0, 60)], /larger than what holds it|cut off/);
  refuses([videoInit().subarray(0, 300), good()], /larger than what holds it|cut off/);
  refuses([videoInit(), Buffer.concat([good(), Buffer.from([0, 0, 0])])], /box header is cut off/);
  const absurd = good();
  absurd.writeUInt32BE(0x7fffffff, absurd.indexOf('trun') + 8); // the sample count
  refuses([videoInit(), absurd], /more samples than it can hold|cut off/);
  assert.throws(() => VideoMux.plan([]), isMuxError(/no tracks/));
});

test('a part that was never scanned, or could not be read, fails the plan and not the download', () => {
  const samples = [{ size: 4, duration: 10 }];
  const collector = VideoMux.collector();
  collector.add(0, videoInit());
  collector.add(2, mp4.fragment({ sequence: 2, time: 10, runs: [{ samples }] }));
  assert.throws(() => VideoMux.plan([collector]), isMuxError(/a part was not scanned/));

  const damaged = VideoMux.collector();
  damaged.add(0, videoInit());
  assert.doesNotThrow(() => damaged.add(1, Buffer.from('<html>An error page</html>')));
  damaged.add(2, mp4.fragment({ sequence: 2, time: 10, runs: [{ samples }] }));
  assert.throws(() => VideoMux.plan([damaged]), isMuxError(/./));
});

test('scanning a part keeps nothing of the part itself', () => {
  const part = mp4.fragment({ sequence: 1, time: 0, runs: [{ samples: [{ size: 4, duration: 10, flags: KEY, offset: 0 }] }] });
  const scan = VideoMux.scanPart(new Uint8Array(part).buffer);
  const held = [];
  const walk = value => {
    if (ArrayBuffer.isView(value)) held.push(value.buffer);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(scan);
  assert.ok(held.length > 0);
  assert.ok(held.every(buffer => buffer.byteLength < part.length), 'only small tables are kept');
});
