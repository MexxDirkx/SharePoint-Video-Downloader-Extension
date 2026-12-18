// MP4 helpers for the tests, written separately from mp4mux.js so that one can check the
// other:
//  - build small fragmented MP4 parts (a track header, fragments) with any layout a test
//    needs;
//  - read an ordinary (not fragmented) MP4 back into a list of samples per track.
'use strict';

// ---- writing

function u8(...values) {
  return Buffer.from(values);
}

function u16(...values) {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => buffer.writeUInt16BE(value, i * 2));
  return buffer;
}

function u32(...values) {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeUInt32BE(value >>> 0, i * 4));
  return buffer;
}

function u64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt.asUintN(64, BigInt(value)));
  return buffer;
}

function box(type, ...contents) {
  const body = Buffer.concat(contents.map(content => Buffer.from(content)));
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]);
}

function full(type, version, flags, ...contents) {
  return box(type, u32(version * 0x1000000 + flags), ...contents);
}

const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// The header of one track ("init segment"): ftyp + moov with one trak and its trex.
//   options: { trackId, timescale, handler: 'vide' | 'soun', format, movieTimescale,
//     edits: [[duration, mediaTime], ...] (duration in the movie timescale, mediaTime -1
//     for a pause), trex: { description, duration, size, flags }, wide (64-bit headers),
//     extraTrak (a second trak), noTrex, stsz (sample count, to look like an ordinary MP4) }
function initSegment(options) {
  const o = Object.assign({ trackId: 1, timescale: 1000, handler: 'vide', movieTimescale: 1000, edits: null,
    trex: {}, wide: false }, options);
  const format = o.format || (o.handler === 'vide' ? 'avc1' : 'mp4a');
  const trex = Object.assign({ description: 1, duration: 0, size: 0, flags: 0 }, o.trex);
  const times = o.wide ? [u64(0), u64(0)] : [u32(0, 0)];
  const duration = o.wide ? u64(0) : u32(0);

  const trak = id => box('trak',
    full('tkhd', o.wide ? 1 : 0, 0x7, ...times, u32(id, 0), duration,
      u32(0, 0), u16(0, 0, o.handler === 'soun' ? 0x100 : 0, 0), MATRIX,
      u32(o.handler === 'vide' ? 160 << 16 : 0, o.handler === 'vide' ? 90 << 16 : 0)),
    ...(o.edits ? [box('edts', full('elst', o.wide ? 1 : 0, 0, u32(o.edits.length),
      ...o.edits.map(([length, mediaTime]) => Buffer.concat(o.wide ?
        [u64(length), u64(mediaTime), u16(1, 0)] : [u32(length, mediaTime), u16(1, 0)]))))] : []),
    box('mdia',
      full('mdhd', o.wide ? 1 : 0, 0, ...times, u32(o.timescale), duration, u16(0x55c4, 0)),
      full('hdlr', 0, 0, u32(0), Buffer.from(o.handler, 'latin1'), u32(0, 0, 0), Buffer.from('Handler\0', 'latin1')),
      box('minf',
        o.handler === 'vide' ? full('vmhd', 0, 1, u16(0, 0, 0, 0)) : full('smhd', 0, 0, u16(0, 0)),
        box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
        box('stbl',
          full('stsd', 0, 0, u32(1), box(format, u8(0, 0, 0, 0, 0, 0), u16(1), Buffer.from('sample entry of ' + o.handler, 'latin1'))),
          full('stts', 0, 0, u32(0)),
          full('stsc', 0, 0, u32(0)),
          full('stsz', 0, 0, u32(0, o.stsz || 0), ...(o.stsz ? [Buffer.alloc(4 * o.stsz)] : [])),
          full('stco', 0, 0, u32(0))))));

  return Buffer.concat([
    box('ftyp', Buffer.from('iso5', 'latin1'), u32(0), Buffer.from('iso5iso6mp41', 'latin1')),
    box('moov',
      full('mvhd', o.wide ? 1 : 0, 0, ...times, u32(o.movieTimescale), duration, u32(0x10000), u16(0x100, 0), u32(0, 0),
        MATRIX, Buffer.alloc(24), u32(o.trackId + 1)),
      trak(o.trackId),
      ...(o.extraTrak ? [trak(o.trackId + 1)] : []),
      ...(o.noTrex ? [] : [box('mvex', full('trex', 0, 0, u32(o.trackId, trex.description, trex.duration, trex.size, trex.flags)))]))
  ]);
}

// Payload of `size` bytes that says which sample it is: tests compare bytes, not meaning.
function sampleBytes(label, size) {
  const buffer = Buffer.alloc(size);
  const text = Buffer.from(label + ' ', 'latin1');
  for (let i = 0; i < size; i++) buffer[i] = text[i % text.length];
  return buffer;
}

// One fragment: moof + mdat (and whatever else a test wants around them).
//   options: { trackId, sequence, time (tfdt; null for none), wideTime,
//     tfhd: { baseDataOffset, description, duration, size, flags } (each optional),
//     runs: [{ samples: [{ size, duration, flags, offset }], dataOffset, firstFlags }],
//     label (for the sample bytes), before / between / after (extra boxes),
//     gap (bytes of padding at the start of the mdat), trafs (repeat the traf) }
// A sample field is written per sample when the first sample of the run has it. dataOffset:
// undefined puts the correct offset in, null leaves it out, a number is written as it is.
function fragment(options) {
  const o = Object.assign({ trackId: 1, sequence: 1, time: 0, tfhd: {}, label: 'sample', gap: 0, trafs: 1 }, options);
  const payloads = [];
  let counter = 0;
  for (const run of o.runs) {
    for (const sample of run.samples) {
      const size = sample.size !== undefined ? sample.size : o.tfhd.size !== undefined ? o.tfhd.size : o.defaultSize;
      payloads.push(sampleBytes(o.label + ' ' + o.sequence + '/' + counter++, size));
    }
  }
  const data = Buffer.concat(payloads);

  const build = dataStart => {
    const h = o.tfhd;
    let flags = 0;
    const fields = [];
    if (h.baseDataOffset !== undefined) {
      flags |= 0x1;
      fields.push(u64(h.baseDataOffset));
    }
    for (const [name, bit] of [['description', 0x2], ['duration', 0x8], ['size', 0x10], ['flags', 0x20]]) {
      if (h[name] === undefined) continue;
      flags |= bit;
      fields.push(u32(h[name]));
    }
    if (h.baseIsMoof) flags |= 0x20000;
    const children = [full('tfhd', 0, flags, u32(o.trackId), ...fields)];
    if (o.time !== null) {
      children.push(o.wideTime ? full('tfdt', 1, 0, u64(o.time)) : full('tfdt', 0, 0, u32(o.time)));
    }
    let position = dataStart;
    for (const run of o.runs) {
      const first = run.samples[0] || {};
      let runFlags = 0;
      const head = [];
      if (run.dataOffset !== null) {
        runFlags |= 0x1;
        head.push(u32(run.dataOffset !== undefined ? run.dataOffset : position));
      }
      if (run.firstFlags !== undefined) {
        runFlags |= 0x4;
        head.push(u32(run.firstFlags));
      }
      const names = [['duration', 0x100], ['size', 0x200], ['flags', 0x400], ['offset', 0x800]]
        .filter(([name]) => first[name] !== undefined);
      names.forEach(([, bit]) => (runFlags |= bit));
      const rows = run.samples.map(sample => u32(...names.map(([name]) => sample[name])));
      children.push(full('trun', run.version || 0, runFlags, u32(run.samples.length), ...head, ...rows));
      for (const sample of run.samples) {
        position += sample.size !== undefined ? sample.size : h.size !== undefined ? h.size : o.defaultSize;
      }
    }
    const traf = box('traf', ...children);
    return box('moof', full('mfhd', 0, 0, u32(o.sequence)), ...new Array(o.trafs).fill(traf));
  };

  // Data offsets count from the start of the moof, and the moof's size doesn't depend on them
  const between = o.between || Buffer.alloc(0);
  const moof = build(build(0).length + between.length + 8 + o.gap);
  return Buffer.concat([o.before || Buffer.alloc(0), moof, between, box('mdat', Buffer.alloc(o.gap), data),
    o.after || Buffer.alloc(0)]);
}

// ---- reading

function boxes(buffer, start, end) {
  const list = [];
  let position = start === undefined ? 0 : start;
  const limit = end === undefined ? buffer.length : end;
  while (position < limit) {
    let size = buffer.readUInt32BE(position);
    let header = 8;
    if (size === 1) {
      size = Number(buffer.readBigUInt64BE(position + 8));
      header = 16;
    } else if (size === 0) {
      size = limit - position;
    }
    if (size < header) throw new Error('bad box size at ' + position);
    list.push({ type: buffer.toString('latin1', position + 4, position + 8), start: position,
      content: position + header, end: position + size });
    position += size;
  }
  return list;
}

function child(buffer, parent, type) {
  return boxes(buffer, parent.content, parent.end).find(b => b.type === type) || null;
}

function path(buffer, parent, names) {
  let current = parent;
  for (const name of names) {
    current = current && child(buffer, current, name);
  }
  return current;
}

// An ordinary MP4 as { brand, timescale, duration, mdat: { content, end }, order, tracks }.
// order lists the top-level box types. Each track: { id, handler, format, timescale,
// duration (media), trackDuration (movie timescale), enabled, edits: [[duration,
// mediaTime]], width, height, hasSyncTable, samples: [{ offset, size, dts, pts, key }] },
// with dts and pts as stored (before any edit list), in the track's timescale.
// With a file larger than the buffer (see truncated), sample offsets are still reported.
function readMovie(buffer) {
  const top = boxes(buffer.subarray(0, topLength(buffer)));
  const order = top.map(b => b.type);
  const ftyp = top.find(b => b.type === 'ftyp');
  const moov = top.find(b => b.type === 'moov');
  const mdatAt = top.find(b => b.type === 'mdat') || tailBox(buffer, top);
  const mvhd = child(buffer, moov, 'mvhd');
  const wideMovie = buffer[mvhd.content] === 1;
  const movie = {
    brand: buffer.toString('latin1', ftyp.content, ftyp.content + 4),
    order: order.concat(mdatAt && !top.includes(mdatAt) ? ['mdat'] : []),
    timescale: buffer.readUInt32BE(mvhd.content + (wideMovie ? 20 : 12)),
    duration: wideMovie ? Number(buffer.readBigUInt64BE(mvhd.content + 24)) : buffer.readUInt32BE(mvhd.content + 16),
    mdat: mdatAt,
    tracks: []
  };

  for (const trak of boxes(buffer, moov.content, moov.end).filter(b => b.type === 'trak')) {
    const tkhd = child(buffer, trak, 'tkhd');
    const wideTrack = buffer[tkhd.content] === 1;
    const mdhd = path(buffer, trak, ['mdia', 'mdhd']);
    const wideMedia = buffer[mdhd.content] === 1;
    const hdlr = path(buffer, trak, ['mdia', 'hdlr']);
    const stbl = path(buffer, trak, ['mdia', 'minf', 'stbl']);
    const table = name => child(buffer, stbl, name);
    const stsd = table('stsd');
    const track = {
      id: buffer.readUInt32BE(tkhd.content + (wideTrack ? 20 : 12)),
      enabled: (buffer.readUInt32BE(tkhd.content) & 0x3) === 0x3,
      trackDuration: wideTrack ? Number(buffer.readBigUInt64BE(tkhd.content + 28)) : buffer.readUInt32BE(tkhd.content + 20),
      width: buffer.readUInt32BE(tkhd.end - 8) >>> 16,
      height: buffer.readUInt32BE(tkhd.end - 4) >>> 16,
      handler: buffer.toString('latin1', hdlr.content + 8, hdlr.content + 12),
      format: buffer.toString('latin1', stsd.content + 12, stsd.content + 16),
      stsd: buffer.subarray(stsd.start, stsd.end),
      timescale: buffer.readUInt32BE(mdhd.content + (wideMedia ? 20 : 12)),
      duration: wideMedia ? Number(buffer.readBigUInt64BE(mdhd.content + 24)) : buffer.readUInt32BE(mdhd.content + 16),
      edits: [],
      samples: []
    };

    const elst = path(buffer, trak, ['edts', 'elst']);
    if (elst) {
      const wide = buffer[elst.content] === 1;
      const count = buffer.readUInt32BE(elst.content + 4);
      for (let i = 0; i < count; i++) {
        const at = elst.content + 8 + i * (wide ? 20 : 12);
        track.edits.push(wide ?
          [Number(buffer.readBigUInt64BE(at)), Number(buffer.readBigInt64BE(at + 8))] :
          [buffer.readUInt32BE(at), buffer.readInt32BE(at + 4)]);
      }
    }

    const stsz = table('stsz');
    const count = buffer.readUInt32BE(stsz.content + 8);
    const fixedSize = buffer.readUInt32BE(stsz.content + 4);
    const sizes = [];
    for (let i = 0; i < count; i++) sizes.push(fixedSize || buffer.readUInt32BE(stsz.content + 12 + i * 4));

    const expand = (name, signed) => {
      const b = table(name);
      const values = [];
      if (!b) return null;
      const entries = buffer.readUInt32BE(b.content + 4);
      for (let i = 0; i < entries; i++) {
        const repeat = buffer.readUInt32BE(b.content + 8 + i * 8);
        const value = signed ? buffer.readInt32BE(b.content + 12 + i * 8) : buffer.readUInt32BE(b.content + 12 + i * 8);
        for (let j = 0; j < repeat; j++) values.push(value);
      }
      return values;
    };
    const durations = expand('stts', false);
    const offsets = expand('ctts', true);
    if (durations.length !== count || (offsets && offsets.length !== count)) throw new Error('stts or ctts does not cover every sample');

    const stss = table('stss');
    track.hasSyncTable = !!stss;
    const keys = new Set();
    if (stss) {
      const entries = buffer.readUInt32BE(stss.content + 4);
      for (let i = 0; i < entries; i++) keys.add(buffer.readUInt32BE(stss.content + 8 + i * 4));
    }

    const stco = table('stco');
    const co64 = table('co64');
    track.wideOffsets = !!co64;
    const chunkTable = stco || co64;
    const chunkCount = buffer.readUInt32BE(chunkTable.content + 4);
    const chunkOffsets = [];
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets.push(co64 ? Number(buffer.readBigUInt64BE(co64.content + 8 + i * 8)) : buffer.readUInt32BE(stco.content + 8 + i * 4));
    }
    const stsc = table('stsc');
    const stscEntries = [];
    for (let i = 0; i < buffer.readUInt32BE(stsc.content + 4); i++) {
      stscEntries.push({ first: buffer.readUInt32BE(stsc.content + 8 + i * 12),
        samples: buffer.readUInt32BE(stsc.content + 12 + i * 12),
        description: buffer.readUInt32BE(stsc.content + 16 + i * 12) });
    }
    track.chunks = chunkCount;

    let sample = 0;
    let dts = 0;
    for (let chunk = 1; chunk <= chunkCount; chunk++) {
      const entry = stscEntries.filter(e => e.first <= chunk).pop();
      let offset = chunkOffsets[chunk - 1];
      for (let i = 0; i < entry.samples; i++, sample++) {
        track.samples.push({ offset, size: sizes[sample], dts, pts: dts + (offsets ? offsets[sample] : 0),
          key: stss ? keys.has(sample + 1) : true, description: entry.description });
        offset += sizes[sample];
        dts += durations[sample];
      }
    }
    if (sample !== count) throw new Error('the chunks hold ' + sample + ' samples, stsz lists ' + count);
    movie.tracks.push(track);
  }
  return movie;
}

// How much of the buffer holds whole top-level boxes (a test may pass only the header of
// a file whose sample data would be gigabytes)
function topLength(buffer) {
  let position = 0;
  while (position + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(position);
    if (size === 1) size = position + 16 <= buffer.length ? Number(buffer.readBigUInt64BE(position + 8)) : Infinity;
    if (size === 0 || position + size > buffer.length) break;
    position += size;
  }
  return position;
}

// The box that starts after the whole boxes and runs past the end of the buffer
function tailBox(buffer, top) {
  const position = top.length ? top[top.length - 1].end : 0;
  if (position + 8 > buffer.length) return null;
  let size = buffer.readUInt32BE(position);
  let header = 8;
  if (size === 1) {
    size = Number(buffer.readBigUInt64BE(position + 8));
    header = 16;
  }
  return { type: buffer.toString('latin1', position + 4, position + 8), start: position, content: position + header, end: position + size };
}

module.exports = { u8, u16, u32, u64, box, full, initSegment, fragment, sampleBytes, boxes, child, path, readMovie };
