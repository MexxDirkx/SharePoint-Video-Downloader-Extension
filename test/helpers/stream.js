// The synthetic stream in test/fixtures/dash for the tests: its parts, the same parts
// encrypted the way SharePoint serves them, and a folder that only exists in memory.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DASH = path.join(__dirname, '../fixtures/dash');

// A made-up key and IV. SharePoint encrypts each part as a whole with AES-128 in CBC mode,
// with the same key and IV for every part of a track.
const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const IV = Buffer.from('f0e0d0c0b0a090807060504030201000', 'hex');

function encrypt(data, key, iv) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key || KEY, iv || IV);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function read(name) {
  return fs.readFileSync(path.join(DASH, name));
}

// File names of a track's parts: the header, then the segments the manifest counts
// (track 0 is the video, 1 the audio)
function partNames(track, segments) {
  const names = ['init-' + track + '.mp4'];
  for (let i = 1; i <= (segments || 3); i++) names.push('seg-' + track + '-' + i + '.m4s');
  return names;
}

function parts(track, segments) {
  return partNames(track, segments).map(read);
}

// Stands in for the folder handle of the File System Access API (showDirectoryPicker).
// Like Chrome, a file only gets its content when the writable is closed.
class MemoryDirectory {
  constructor(files) {
    this.files = new Map(Object.entries(files || {}));
    this.writes = 0;
  }

  names() {
    return Array.from(this.files.keys()).sort();
  }

  async getFileHandle(name, options) {
    if (!this.files.has(name)) {
      if (!options || !options.create) throw Object.assign(new Error('not found: ' + name), { name: 'NotFoundError' });
      this.files.set(name, Buffer.alloc(0));
    }
    const directory = this;
    return {
      name,
      async getFile() {
        if (!directory.files.has(name)) throw Object.assign(new Error('not found: ' + name), { name: 'NotFoundError' });
        return new Blob([directory.files.get(name)]);
      },
      async createWritable() {
        const chunks = [];
        let open = true;
        return {
          async write(data) {
            if (!open) throw new TypeError('the stream is closed');
            if (directory.failWrites) throw new Error('the disk is full');
            directory.writes++;
            chunks.push(data instanceof Blob ? Buffer.from(await data.arrayBuffer()) :
              ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data));
          },
          async close() {
            open = false;
            directory.files.set(name, Buffer.concat(chunks));
          },
          async abort() {
            open = false;
          }
        };
      }
    };
  }

  async removeEntry(name) {
    if (!this.files.delete(name)) throw Object.assign(new Error('not found: ' + name), { name: 'NotFoundError' });
  }
}

module.exports = { DASH, KEY, IV, encrypt, read, partNames, parts, MemoryDirectory };
