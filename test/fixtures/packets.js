// Writes dash/packets.json: what ffprobe reads from the fixture's tracks as they are served
// (the fragmented files), for the tests to compare the combined MP4 with.
//   node test/fixtures/packets.js      (needs ffprobe)
// Each packet is [pts, dts, size, key frame (1 or 0), MD5 of its data], times in the
// track's timescale.
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dash = path.join(__dirname, 'dash');

// What ffprobe reads from an MP4 file: { timescale, packets }
function probe(file) {
  const output = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=time_base:packet=pts,dts,size,flags,data_hash', '-show_data_hash', 'md5', '-of', 'json', file],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  return {
    timescale: Number(output.streams[0].time_base.split('/')[1]),
    packets: output.packets.map(p => [p.pts, p.dts, Number(p.size), p.flags.startsWith('K') ? 1 : 0, p.data_hash.replace(/^MD5:/, '')])
  };
}

// The parts of a track, as the extension downloads them: header, then the segments the
// manifest counts
function trackParts(id, segments) {
  const names = ['init-' + id + '.mp4'];
  for (let i = 1; i <= segments; i++) names.push('seg-' + id + '-' + i + '.m4s');
  return names.map(name => fs.readFileSync(path.join(dash, name)));
}

function probeParts(parts) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'spvd-')), 'track.mp4');
  try {
    fs.writeFileSync(file, Buffer.concat(parts));
    return probe(file);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

if (require.main === module) {
  const result = { video: probeParts(trackParts(0, 3)), audio: probeParts(trackParts(1, 3)) };
  const text = JSON.stringify(result).replace(/\],\[/g, '],\n[').replace(/"packets":\[/g, '"packets":[\n');
  fs.writeFileSync(path.join(dash, 'packets.json'), text + '\n');
  console.log('video: ' + result.video.packets.length + ' packets, audio: ' + result.audio.packets.length + ' packets');
}

module.exports = { probe, trackParts };
