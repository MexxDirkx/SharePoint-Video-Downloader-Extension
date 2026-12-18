// mp4mux.js
// Combines the downloaded video track and audio track into one ordinary MP4 file.
//
// SharePoint streams each track as a "fragmented" MP4: a header (moov) followed by many
// short fragments, each a small index (moof) plus the samples it describes (mdat). This
// file reads those small indexes while the parts are downloaded, and at the end writes one
// index for the whole file (a new moov with sample tables for both tracks). The samples
// themselves are never read or copied here: the result is the new header plus a list of
// byte ranges of the downloaded parts, which the caller puts together with Blob.slice()
// or streams to disk. Memory use is a few bytes per frame, whatever the size of the video.
//
// Anything unexpected in the input throws an error named "MuxError"; the caller then keeps
// the two separate files. Pure functions only (no chrome.*, DOM or network), so the logic
// can be tested with node: `require('./mp4mux.js')`.
(function (root) {
  'use strict';

  const MAX_U32 = 0xffffffff;
  const TWO_32 = 4294967296;
  // Timescale of the new file's movie header: edit and track durations are in milliseconds
  const MOVIE_TIMESCALE = 1000;
  const SAMPLE_IS_NON_SYNC = 0x10000;

  function muxError(message) {
    return Object.assign(new Error(message), { name: 'MuxError' });
  }

  // ---------------------------------------------------------------------------------------
  // Reading

  function viewOf(data) {
    return ArrayBuffer.isView(data) ?
      new DataView(data.buffer, data.byteOffset, data.byteLength) : new DataView(data);
  }

  function fourcc(view, position) {
    return String.fromCharCode(view.getUint8(position), view.getUint8(position + 1),
      view.getUint8(position + 2), view.getUint8(position + 3));
  }

  function u64(view, position) {
    const value = view.getUint32(position) * TWO_32 + view.getUint32(position + 4);
    if (!Number.isSafeInteger(value)) throw muxError('a number in the file is too large');
    return value;
  }

  function i64(view, position) {
    const value = view.getInt32(position) * TWO_32 + view.getUint32(position + 4);
    if (!Number.isSafeInteger(value)) throw muxError('a number in the file is too large');
    return value;
  }

  // The boxes in view[start, end): [{ type, start, content, end }]
  function boxes(view, start, end) {
    const list = [];
    let position = start;
    while (position < end) {
      if (position + 8 > end) throw muxError('a box header is cut off');
      let size = view.getUint32(position);
      let header = 8;
      if (size === 1) {
        if (position + 16 > end) throw muxError('a box header is cut off');
        size = u64(view, position + 8);
        header = 16;
      } else if (size === 0) {
        size = end - position; // "up to the end of the file"
      }
      if (size < header || position + size > end) throw muxError('a box is larger than what holds it');
      list.push({ type: fourcc(view, position + 4), start: position, content: position + header, end: position + size });
      position += size;
    }
    return list;
  }

  function children(view, box) {
    return boxes(view, box.content, box.end);
  }

  function required(list, type, where) {
    const box = list.find(b => b.type === type);
    if (!box) throw muxError('no ' + type + ' box in ' + where);
    return box;
  }

  function need(box, bytes) {
    if (box.content + bytes > box.end) throw muxError('the ' + box.type + ' box is cut off');
  }

  function copy(view, start, end) {
    return new Uint8Array(view.buffer.slice(view.byteOffset + start, view.byteOffset + end));
  }

  // The sample runs of one fragment index (moof). Values the fragment leaves to the
  // file-wide defaults stay null here, because the header may arrive later than the part.
  function parseMoof(view, moof) {
    const trafs = children(view, moof).filter(b => b.type === 'traf');
    if (trafs.length !== 1) throw muxError('a fragment holds ' + trafs.length + ' tracks instead of one');
    const inner = children(view, trafs[0]);

    const tfhd = required(inner, 'tfhd', 'a fragment');
    need(tfhd, 8);
    const tfhdFlags = view.getUint32(tfhd.content) & 0xffffff;
    // absolute: the fragment gives a base-data-offset, a position in the file it was cut
    // from. That file is not what was downloaded, so the offsets can't be used; see place().
    // mdat is filled in by scanPart: the sample data box that follows this index.
    const header = { trackId: view.getUint32(tfhd.content + 4), description: null, duration: null, size: null, flags: null,
      absolute: !!(tfhdFlags & 0x1), mdat: null };
    let position = tfhd.content + 8 + (header.absolute ? 8 : 0);
    for (const [flag, name] of [[0x2, 'description'], [0x8, 'duration'], [0x10, 'size'], [0x20, 'flags']]) {
      if (!(tfhdFlags & flag)) continue;
      if (position + 4 > tfhd.end) throw muxError('the tfhd box is cut off');
      header[name] = view.getUint32(position);
      position += 4;
    }

    let time = null;
    const tfdt = inner.find(b => b.type === 'tfdt');
    if (tfdt) {
      const wide = view.getUint8(tfdt.content) === 1;
      need(tfdt, wide ? 12 : 8);
      time = wide ? u64(view, tfdt.content + 4) : view.getUint32(tfdt.content + 4);
    }

    const runs = [];
    for (const trun of inner.filter(b => b.type === 'trun')) {
      need(trun, 8);
      const flags = view.getUint32(trun.content) & 0xffffff;
      const count = view.getUint32(trun.content + 4);
      // Every sample is at least a byte of the part; this also keeps a damaged count from
      // asking for gigabytes of tables
      if (count > view.byteLength) throw muxError('a fragment lists more samples than it can hold');
      position = trun.content + 8;
      const run = { header, time: runs.length ? null : time, count, dataOffset: null, firstFlags: null,
        durations: null, sizes: null, flags: null, offsets: null };
      const fields = [0x100, 0x200, 0x400, 0x800].filter(flag => flags & flag).length;
      const fixed = (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
      if (position + fixed + count * fields * 4 > trun.end) throw muxError('the trun box is cut off');
      if (flags & 0x1) {
        // Relative to the start of the moof, which is why moof and mdat must stay together
        run.dataOffset = moof.start + view.getInt32(position);
        position += 4;
      }
      if (flags & 0x4) {
        run.firstFlags = view.getUint32(position);
        position += 4;
      }
      if (flags & 0x100) run.durations = new Uint32Array(count);
      if (flags & 0x200) run.sizes = new Uint32Array(count);
      if (flags & 0x400) run.flags = new Uint32Array(count);
      if (flags & 0x800) run.offsets = new Int32Array(count);
      for (let i = 0; i < count; i++) {
        if (run.durations) {
          run.durations[i] = view.getUint32(position);
          position += 4;
        }
        if (run.sizes) {
          run.sizes[i] = view.getUint32(position);
          position += 4;
        }
        if (run.flags) {
          run.flags[i] = view.getUint32(position);
          position += 4;
        }
        if (run.offsets) {
          // Unsigned in version 0 of the box, but writers put negative values there too
          run.offsets[i] = view.getInt32(position);
          position += 4;
        }
      }
      runs.push(run);
    }
    return runs;
  }

  // What one downloaded part (an ArrayBuffer or typed array) holds:
  //   { size, moov: Uint8Array | null, runs: [...], mdats: [[start, end], ...] }
  // moov is a copy of the track's header box if the part has one. Positions are relative
  // to the start of the part.
  function scanPart(data) {
    const view = viewOf(data);
    const part = { size: view.byteLength, moov: null, runs: [], mdats: [] };
    let index = null; // the header of the last moof, until its mdat is found
    for (const box of boxes(view, 0, view.byteLength)) {
      if (box.type === 'moov') {
        if (part.moov) throw muxError('a part has two headers');
        part.moov = copy(view, box.start, box.end);
      } else if (box.type === 'moof') {
        const runs = parseMoof(view, box);
        part.runs.push(...runs);
        index = runs.length ? runs[0].header : null;
      } else if (box.type === 'mdat') {
        part.mdats.push([box.content, box.end]);
        if (index) index.mdat = [box.content, box.end];
        index = null;
      }
    }
    return part;
  }

  // What is needed from a track's header (a copy of its moov box) to write the new one.
  function parseInit(bytes) {
    const view = viewOf(bytes);
    const moov = boxes(view, 0, view.byteLength)[0];
    const top = children(view, moov);
    const traks = top.filter(b => b.type === 'trak');
    if (traks.length !== 1) throw muxError('a file holds ' + traks.length + ' tracks instead of one');

    const mvhd = required(top, 'mvhd', 'the header');
    need(mvhd, 32);
    const movieTimescale = view.getUint32(mvhd.content + (view.getUint8(mvhd.content) === 1 ? 20 : 12));

    const trak = children(view, traks[0]);
    const tkhd = required(trak, 'tkhd', 'the track');
    const tkhdWide = view.getUint8(tkhd.content) === 1;
    const idAt = tkhd.content + (tkhdWide ? 20 : 12);
    const tailAt = idAt + (tkhdWide ? 16 : 12);
    if (tailAt + 60 > tkhd.end) throw muxError('the tkhd box is cut off');
    const trackId = view.getUint32(idAt);

    const mdia = children(view, required(trak, 'mdia', 'the track'));
    const mdhd = required(mdia, 'mdhd', 'the track');
    const mdhdWide = view.getUint8(mdhd.content) === 1;
    need(mdhd, mdhdWide ? 36 : 24);
    const timescale = view.getUint32(mdhd.content + (mdhdWide ? 20 : 12));
    if (!timescale) throw muxError('a track has no timescale');
    const languageAt = mdhd.content + (mdhdWide ? 32 : 20);
    const hdlr = required(mdia, 'hdlr', 'the track');
    need(hdlr, 12);

    const minf = children(view, required(mdia, 'minf', 'the track'));
    const stbl = children(view, required(minf, 'stbl', 'the track'));
    const stsd = required(stbl, 'stsd', 'the track');
    need(stsd, 16);
    const format = fourcc(view, stsd.content + 12);
    if (/^enc/.test(format)) throw muxError('the samples are encrypted (' + format + ')');
    const stsz = stbl.find(b => b.type === 'stsz');
    if (stsz && stsz.content + 12 <= stsz.end && view.getUint32(stsz.content + 8) > 0) {
      throw muxError('the file is not fragmented');
    }

    // Edit list: an optional pause before the track starts ("empty" edits), then the point
    // in the track's own time where playback begins.
    const edits = { empty: 0, mediaTime: 0 };
    const edts = trak.find(b => b.type === 'edts');
    const elst = edts && children(view, edts).find(b => b.type === 'elst');
    if (elst) {
      need(elst, 8);
      const wide = view.getUint8(elst.content) === 1;
      const count = view.getUint32(elst.content + 4);
      const entry = wide ? 20 : 12;
      if (elst.content + 8 + count * entry > elst.end) throw muxError('the elst box is cut off');
      let playing = 0;
      for (let i = 0; i < count; i++) {
        const at = elst.content + 8 + i * entry;
        const duration = wide ? u64(view, at) : view.getUint32(at);
        const mediaTime = wide ? i64(view, at + 8) : view.getInt32(at + 4);
        if (mediaTime < 0) {
          if (playing) throw muxError('the track has a pause in the middle');
          edits.empty += movieTimescale ? duration / movieTimescale : 0;
        } else {
          if (playing++) throw muxError('the track is cut into several pieces');
          edits.mediaTime = mediaTime;
        }
      }
    }

    // File-wide defaults for the fragments
    const defaults = { description: 1, duration: 0, size: 0, flags: 0 };
    const mvex = top.find(b => b.type === 'mvex');
    const trexes = mvex ? children(view, mvex).filter(b => b.type === 'trex') : [];
    const trex = trexes.find(b => b.content + 24 <= b.end && view.getUint32(b.content + 4) === trackId);
    if (trex) {
      defaults.description = view.getUint32(trex.content + 8);
      defaults.duration = view.getUint32(trex.content + 12);
      defaults.size = view.getUint32(trex.content + 16);
      defaults.flags = view.getUint32(trex.content + 20);
    }

    return {
      trackId,
      timescale,
      handler: fourcc(view, hdlr.content + 8),
      tkhdFlags: view.getUint32(tkhd.content) & 0xffffff,
      tkhdTail: copy(view, tailAt, tailAt + 60), // layer, volume, matrix, width and height
      language: copy(view, languageAt, languageAt + 4),
      hdlr: copy(view, hdlr.start, hdlr.end),
      mediaHeaders: minf.filter(b => b.type !== 'stbl').map(b => copy(view, b.start, b.end)),
      stsd: copy(view, stsd.start, stsd.end),
      edits,
      defaults
    };
  }

  // Work out where in its part the data of each sample run of one fragment is. chunks are
  // the runs, with offset still as the index gave it (null when it gave none).
  function place(part, header, chunks) {
    const inside = chunk => part.mdats.some(([from, to]) => chunk.offset >= from && chunk.offset + chunk.size <= to);
    // As the index says: at the run's data offset, or else right after the run before
    let at = null;
    let found = !header.absolute;
    const given = chunks.map(chunk => chunk.offset);
    for (const chunk of chunks) {
      if (chunk.offset === null) chunk.offset = at;
      found = found && chunk.offset !== null && inside(chunk);
      at = chunk.offset === null ? null : chunk.offset + chunk.size;
    }
    if (found) return;
    // The index doesn't say (it has no offsets, offsets into the file the fragment was cut
    // from, or offsets that point outside the sample data). Fragments are normally written
    // as an index followed by a box with just its samples, one after the other; take it
    // that way if the sizes add up to exactly that box, and give up otherwise.
    const total = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
    if (!header.mdat || header.mdat[1] - header.mdat[0] !== total) {
      throw muxError(given.some(offset => offset === null) && !header.absolute ?
        'a fragment doesn\'t say where its data is' : 'a fragment\'s samples are not where its index says');
    }
    at = header.mdat[0];
    for (const chunk of chunks) {
      chunk.offset = at;
      at += chunk.size;
    }
  }

  // The sample tables of one track, from the scanned parts of its file in order:
  //   { init, count, sizes, durations, offsets, sync, chunks, start, duration, first, end }
  // start is the decode time of the first sample and duration the sum of the sample
  // durations. first is when the earliest shown sample starts and end when the last shown
  // sample ends, both counted from start (frames can be shown later than they are decoded).
  // All in the track's timescale.
  // chunks: [{ part, offset, size, samples, description, time }], one per sample run, with
  // offset relative to the start of the part and time in seconds from the track's start.
  function trackTables(parts) {
    if (!parts.length || parts.some(part => !part)) throw muxError('a part was not scanned');
    const headers = parts.filter(part => part.moov);
    if (headers.length !== 1) throw muxError('a track has ' + headers.length + ' headers instead of one');
    const init = parseInit(headers[0].moov);

    let count = 0;
    let hasOffsets = false;
    for (const part of parts) {
      for (const run of part.runs) {
        count += run.count;
        hasOffsets = hasOffsets || !!run.offsets;
      }
    }
    if (!count) throw muxError('a track has no samples');

    const sizes = new Uint32Array(count);
    const durations = new Uint32Array(count);
    const offsets = hasOffsets ? new Int32Array(count) : null;
    const sync = new Uint8Array(count);
    const chunks = [];
    let n = 0;
    let start = 0;
    let first = Infinity;
    let end = 0;
    let next = null; // decode time of the next sample, in the track's timescale

    parts.forEach((part, partIndex) => {
      for (let r = 0; r < part.runs.length;) {
        // The runs of one fragment share their header
        const header = part.runs[r].header;
        if (header.trackId !== init.trackId) throw muxError('a fragment belongs to another track');
        const fragment = [];
        for (; r < part.runs.length && part.runs[r].header === header; r++) {
          const run = part.runs[r];
          if (!run.count) continue;

          if (next === null) {
            next = start = run.time === null ? 0 : run.time;
          } else if (run.time !== null && run.time !== next) {
            // The fragment doesn't start where the one before ended: stretch or shorten the
            // last sample, so later samples keep their place and stay in step with the audio.
            const last = durations[n - 1] + (run.time - next);
            if (last < 1 || last > MAX_U32) throw muxError('the fragments are not in order of time');
            durations[n - 1] = last;
            next = run.time;
          }

          const begin = next;
          let bytes = 0;
          for (let i = 0; i < run.count; i++, n++) {
            const size = run.sizes ? run.sizes[i] : header.size !== null ? header.size : init.defaults.size;
            const duration = run.durations ? run.durations[i] : header.duration !== null ? header.duration : init.defaults.duration;
            const flags = run.flags ? run.flags[i] : i === 0 && run.firstFlags !== null ? run.firstFlags :
              header.flags !== null ? header.flags : init.defaults.flags;
            sizes[n] = size;
            durations[n] = duration;
            sync[n] = flags & SAMPLE_IS_NON_SYNC ? 0 : 1;
            if (run.offsets) offsets[n] = run.offsets[i];
            bytes += size;
            const shown = next - start + (run.offsets ? run.offsets[i] : 0);
            first = Math.min(first, shown);
            next += duration;
            end = Math.max(end, shown + duration);
          }
          fragment.push({
            part: partIndex,
            offset: run.dataOffset,
            size: bytes,
            samples: run.count,
            description: header.description !== null ? header.description : init.defaults.description,
            time: (begin - start) / init.timescale
          });
        }
        place(part, header, fragment);
        chunks.push(...fragment);
      }
    });

    const duration = next - start;
    if (!(duration > 0)) throw muxError('a track has no sample durations');
    return { init, count, sizes, durations, offsets, sync, chunks, start, duration, first, end };
  }

  // ---------------------------------------------------------------------------------------
  // Writing

  function writer() {
    let bytes = new Uint8Array(4096);
    let view = new DataView(bytes.buffer);
    let length = 0;
    function room(extra) {
      if (length + extra <= bytes.length) return;
      const larger = new Uint8Array(Math.max(bytes.length * 2, length + extra));
      larger.set(bytes.subarray(0, length));
      bytes = larger;
      view = new DataView(bytes.buffer);
    }
    const w = {
      u16(value) {
        room(2);
        view.setUint16(length, value);
        length += 2;
      },
      u32(value) {
        room(4);
        view.setUint32(length, value);
        length += 4;
      },
      i32(value) {
        room(4);
        view.setInt32(length, value);
        length += 4;
      },
      // 64 bits, also for negative numbers (two's complement)
      i64(value) {
        room(8);
        const high = Math.floor(value / TWO_32);
        view.setInt32(length, high);
        view.setUint32(length + 4, value - high * TWO_32);
        length += 8;
      },
      zeros(count) {
        room(count);
        bytes.fill(0, length, length + count); // the buffer may have been used before growing
        length += count;
      },
      raw(array) {
        room(array.length);
        bytes.set(array, length);
        length += array.length;
      },
      text(value) {
        for (let i = 0; i < value.length; i++) {
          room(1);
          bytes[length++] = value.charCodeAt(i);
        }
      },
      // Start a box; end(start) fills in its size
      begin(type, version, flags) {
        const at = length;
        w.u32(0);
        w.text(type);
        if (version !== undefined) w.u32(version * 0x1000000 + (flags || 0));
        return at;
      },
      end(at) {
        view.setUint32(at, length - at);
      },
      // Overwrite a value written earlier
      set(at, value) {
        view.setUint32(at, value);
      },
      get length() {
        return length;
      },
      result() {
        return bytes.slice(0, length);
      }
    };
    return w;
  }

  // Write a table of (count, value) pairs for runs of equal values: stts and ctts.
  function runLengthBox(w, type, version, values, count) {
    const at = w.begin(type, version, 0);
    const countAt = w.length;
    w.u32(0);
    let entries = 0;
    for (let i = 0; i < count;) {
      let j = i + 1;
      while (j < count && values[j] === values[i]) j++;
      w.u32(j - i);
      w.i32(values[i]); // same bits as an unsigned value for stts
      entries++;
      i = j;
    }
    w.set(countAt, entries);
    w.end(at);
  }

  function writeTrack(w, track, trackId, layout, wide, dataStart) {
    const init = track.init;
    const trak = w.begin('trak');

    // tkhd. Track enabled and in the movie: some fragmented files leave those flags off.
    const long = layout.duration > MAX_U32;
    let box = w.begin('tkhd', long ? 1 : 0, init.tkhdFlags | 0x3);
    w.zeros(long ? 16 : 8); // creation and modification time
    w.u32(trackId);
    w.u32(0);
    if (long) w.i64(layout.duration); else w.u32(layout.duration);
    w.raw(init.tkhdTail);
    w.end(box);

    if (layout.delay || layout.skip) {
      const edts = w.begin('edts');
      const longEdit = layout.delay > MAX_U32 || layout.shown > MAX_U32 || layout.skip > 0x7fffffff;
      box = w.begin('elst', longEdit ? 1 : 0, 0);
      w.u32(layout.delay ? 2 : 1);
      for (const [duration, mediaTime] of (layout.delay ? [[layout.delay, -1]] : []).concat([[layout.shown, layout.skip]])) {
        if (longEdit) {
          w.i64(duration);
          w.i64(mediaTime);
        } else {
          w.u32(duration);
          w.i32(mediaTime);
        }
        w.u16(1); // normal speed
        w.u16(0);
      }
      w.end(box);
      w.end(edts);
    }

    const mdia = w.begin('mdia');
    const longMedia = track.duration > MAX_U32;
    box = w.begin('mdhd', longMedia ? 1 : 0, 0);
    w.zeros(longMedia ? 16 : 8);
    w.u32(init.timescale);
    if (longMedia) w.i64(track.duration); else w.u32(track.duration);
    w.raw(init.language);
    w.end(box);
    w.raw(init.hdlr);

    const minf = w.begin('minf');
    for (const header of init.mediaHeaders) w.raw(header);
    const stbl = w.begin('stbl');
    w.raw(init.stsd);

    // stts: how long each sample lasts
    runLengthBox(w, 'stts', 0, track.durations, track.count);

    // ctts: how much later than its decode time each sample is shown (B-frames)
    if (track.offsets && track.offsets.some(offset => offset !== 0)) {
      runLengthBox(w, 'ctts', track.offsets.some(offset => offset < 0) ? 1 : 0, track.offsets, track.count);
    }

    // stss: the samples playback can start from; left out when that is every sample
    let keyframes = 0;
    for (let i = 0; i < track.count; i++) keyframes += track.sync[i];
    if (keyframes < track.count) {
      box = w.begin('stss', 0, 0);
      w.u32(keyframes);
      for (let i = 0; i < track.count; i++) {
        if (track.sync[i]) w.u32(i + 1);
      }
      w.end(box);
    }

    // stsc: how many samples each chunk has
    box = w.begin('stsc', 0, 0);
    const entriesAt = w.length;
    w.u32(0);
    let entries = 0;
    track.chunks.forEach((chunk, i) => {
      const before = track.chunks[i - 1];
      if (before && before.samples === chunk.samples && before.description === chunk.description) return;
      w.u32(i + 1);
      w.u32(chunk.samples);
      w.u32(chunk.description);
      entries++;
    });
    w.set(entriesAt, entries);
    w.end(box);

    // stsz: the size of each sample
    box = w.begin('stsz', 0, 0);
    w.u32(0);
    w.u32(track.count);
    for (let i = 0; i < track.count; i++) w.u32(track.sizes[i]);
    w.end(box);

    // stco / co64: where each chunk starts in the file
    box = w.begin(wide ? 'co64' : 'stco', 0, 0);
    w.u32(track.chunks.length);
    for (const position of layout.positions) {
      if (wide) w.i64(dataStart + position); else w.u32(dataStart + position);
    }
    w.end(box);

    w.end(stbl);
    w.end(minf);
    w.end(mdia);
    w.end(trak);
  }

  function writeHeader(tracks, layouts, movieDuration, wide, dataStart, dataSize) {
    const w = writer();
    let box = w.begin('ftyp');
    w.text('isom');
    w.u32(0x200);
    w.text('isomiso2mp41');
    w.end(box);

    const moov = w.begin('moov');
    const long = movieDuration > MAX_U32;
    box = w.begin('mvhd', long ? 1 : 0, 0);
    w.zeros(long ? 16 : 8);
    w.u32(MOVIE_TIMESCALE);
    if (long) w.i64(movieDuration); else w.u32(movieDuration);
    w.u32(0x10000); // normal speed
    w.u16(0x100); // full volume
    w.zeros(10);
    for (const value of [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]) w.u32(value); // no rotation
    w.zeros(24);
    w.u32(tracks.length + 1); // next track id
    w.end(box);
    tracks.forEach((track, i) => writeTrack(w, track, i + 1, layouts[i], wide, dataStart));
    w.end(moov);

    // mdat: the samples follow this header
    if (wide) {
      w.u32(1);
      w.text('mdat');
      w.i64(16 + dataSize);
    } else {
      w.u32(8 + dataSize);
      w.text('mdat');
    }
    return w.result();
  }

  // Lay out one MP4 file from the tables of its tracks (see trackTables):
  //   { header: Uint8Array, pieces: [{ track, part, offset, size }], size }
  // The file is the header followed by the pieces: byte ranges of the tracks' parts, video
  // and audio alternating in order of time. size is the size of the whole file.
  function buildFlat(tracks) {
    if (!tracks.length) throw muxError('there are no tracks');

    // Chunks of all tracks in order of time
    const pieces = [];
    const layouts = tracks.map(track => ({ positions: new Array(track.chunks.length) }));
    const cursor = tracks.map(() => 0);
    let dataSize = 0;
    for (;;) {
      let pick = -1;
      for (let t = 0; t < tracks.length; t++) {
        if (cursor[t] >= tracks[t].chunks.length) continue;
        if (pick < 0 || tracks[t].chunks[cursor[t]].time < tracks[pick].chunks[cursor[pick]].time) pick = t;
      }
      if (pick < 0) break;
      const chunk = tracks[pick].chunks[cursor[pick]];
      layouts[pick].positions[cursor[pick]++] = dataSize;
      if (chunk.size) pieces.push({ track: pick, part: chunk.part, offset: chunk.offset, size: chunk.size });
      dataSize += chunk.size;
    }

    // When each track starts. A track's own header says what to leave out at its start
    // (skip) and how long to wait before it (lead). What all tracks wait for is dropped;
    // a track that starts later than another gets a pause (an "empty edit") in front.
    const skips = tracks.map(track => Math.max(0, track.init.edits.mediaTime - track.start));
    const leads = tracks.map(track => Math.max(0, track.start - track.init.edits.mediaTime) / track.init.timescale +
      track.init.edits.empty);
    // The moment the first sample of each track is shown, and the earliest of those
    const shownAt = tracks.map((track, i) => leads[i] + Math.max(0, (track.first || 0) - skips[i]) / track.init.timescale);
    const common = Math.min(...shownAt);
    let movieDuration = 0;
    tracks.forEach((track, i) => {
      const layout = layouts[i];
      // Playback of a track begins at the point where its first shown frame starts (or
      // further on, if its header leaves more out), after a pause for as long as that is
      // later than the earliest track. Beginning before the first shown frame would say the
      // same by the rules of the format, but players built on ffmpeg's reader show a
      // track's first frame at the end of the pause whatever comes before it, and would
      // then run that track early (by two frames for video with B-frames).
      layout.skip = Math.max(skips[i], track.first || 0);
      if (layout.skip >= track.end) throw muxError('a track starts after its own end');
      layout.delay = Math.max(0, Math.round((shownAt[i] - common) * MOVIE_TIMESCALE));
      layout.shown = Math.round((track.end - layout.skip) / track.init.timescale * MOVIE_TIMESCALE);
      layout.duration = layout.delay + layout.shown;
      movieDuration = Math.max(movieDuration, layout.duration);
    });

    // Chunk positions count from the start of the file, so the header's size has to be
    // known first; it doesn't depend on the positions themselves. Files over 4 GB need
    // 64-bit positions.
    let wide = false;
    let header = writeHeader(tracks, layouts, movieDuration, wide, 0, dataSize);
    if (header.length + dataSize > MAX_U32) {
      wide = true;
      header = writeHeader(tracks, layouts, movieDuration, wide, 0, dataSize);
    }
    header = writeHeader(tracks, layouts, movieDuration, wide, header.length, dataSize);
    return { header, pieces, size: header.length + dataSize };
  }

  // Collects the scans of one track's parts while they are downloaded, in any order.
  // A part that can't be read doesn't stop the download: the error is kept for plan().
  function collector() {
    const state = {
      parts: [],
      error: null,
      add(index, data) {
        if (state.error) return;
        try {
          state.parts[index] = scanPart(data);
        } catch (e) {
          state.error = e;
        }
      }
    };
    return state;
  }

  // The combined file for the collectors of the tracks, or a MuxError.
  function plan(collectors) {
    const tables = collectors.map(state => {
      if (state.error) throw state.error.name === 'MuxError' ? state.error : muxError(state.error.message);
      return trackTables(Array.from(state.parts));
    });
    return buildFlat(tables);
  }

  const api = { scanPart, parseInit, trackTables, buildFlat, collector, plan };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.VideoMux = api;
  }
})(this);
