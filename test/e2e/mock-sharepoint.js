// A stand-in for SharePoint and Microsoft's media service, for the end-to-end test. One
// HTTPS server plays both hosts (the browser is told to resolve them to it):
//
//   contoso.sharepoint.com        the video page with a strict Content-Security-Policy, the
//                                 file info and "player" script, video parts that need the
//                                 sign-in cookie, the transcript API, the original file
//   westeurope1-mediap.svc.ms     the video manifest, keys and parts that need the player's
//                                 X-SPOPacToken header
//
//   teams.microsoft.com           a page that shows a SharePoint video page in a frame
//
// It serves the synthetic stream of test/fixtures/dash in the ways SharePoint delivers
// video (see the cases below), and can make up a stream of any size for memory tests.
// The request shapes follow what the extension expects, which comes from public research,
// not from a real tenant.
'use strict';

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const stream = require('../helpers/stream.js');
const mp4 = require('../helpers/mp4.js');

const TENANT = 'contoso.sharepoint.com';
const MEDIA = 'westeurope1-mediap.svc.ms';
const TEAMS = 'teams.microsoft.com';
const TOKEN = 'eyJ0eXAiOiJKV1QifQ.eyJhdWQiOiJtZWRpYSJ9.c2lnbmF0dXJl-_';
const COOKIE = 'FedAuth=signed-in';
const SITE = '/sites/team';
const DRIVE = 'b!drive';

// Keys: one per track for DASH-SEA (from the media service), one for the page (transcode)
const KEYS = {
  video: { key: Buffer.from('101112131415161718191a1b1c1d1e1f', 'hex'), iv: Buffer.from('202122232425262728292a2b2c2d2e2f', 'hex') },
  audio: { key: Buffer.from('303132333435363738393a3b3c3d3e3f', 'hex'), iv: Buffer.from('404142434445464748494a4b4c4d4e4f', 'hex') },
  page: { key: stream.KEY, iv: stream.IV }
};

// The videos on the site. kind says how the player gets the stream:
//   sea        manifest with a token; encrypted parts on SharePoint, keys from the media service
//   plain      manifest with a token; unencrypted parts on the media service
//   transcode  no manifest: oneDrive.transcode parts fetched by a Web Worker, key in the page
//   drm        manifest that declares Widevine
//   none       the player never starts
// odd: the audio fragments carry another track id, which the muxer refuses.
// downloadable: the owner allows downloading the original file.
const CASES = {
  'Encrypted.mp4': { item: '01SEA', kind: 'sea', title: 'Encrypted: weekly sync', transcript: true },
  'Plain.mp4': { item: '01PLAIN', kind: 'plain', title: 'Plain' },
  'Transcode.mp4': { item: '01TRANSCODE', kind: 'transcode', title: 'Transcode' },
  'Odd.mp4': { item: '01ODD', kind: 'sea', title: 'Odd', odd: true },
  'Drm.mp4': { item: '01DRM', kind: 'drm', title: 'Drm' },
  'Downloadable.mp4': { item: '01FILE', kind: 'none', title: 'Downloadable', downloadable: true },
  'Big.mp4': { item: '01BIG', kind: 'sea', title: 'Big', big: true }
};

const TRANSCRIPT = {
  entries: [
    { startOffset: '00:00:00.5000000', endOffset: '00:00:01.7500000', speakerDisplayName: 'Ada Lovelace', text: 'Can everyone see the test pattern?' },
    { startOffset: '00:00:01.9000000', endOffset: '00:00:02.9000000', speakerDisplayName: 'Grace Hopper', text: 'Yes, and we hear the tone.' }
  ]
};

function pageUrl(name) {
  return 'https://' + TENANT + SITE + '/_layouts/15/stream.aspx?id=' +
    encodeURIComponent(SITE + '/Shared Documents/' + name) + '&referrer=StreamWebApp';
}

// The same video page inside Teams
function teamsUrl(name) {
  return 'https://' + TEAMS + '/v2/?video=' + encodeURIComponent(name);
}

function itemUrl(item) {
  return 'https://' + TENANT + SITE + '/_api/v2.0/drives/' + DRIVE + '/items/' + item;
}

function manifestUrl(item) {
  return 'https://' + MEDIA + '/transform/videomanifest?provider=spo&inputFormat=mp4&cs=fFNQTw&docid=' +
    encodeURIComponent(itemUrl(item)) + '&part=index&format=dash';
}

// ---- a made-up stream of any size (Big.mp4)
//
// Two tracks of `segments` one-second segments each. The sample data is a repeating
// pattern that depends on the track, the segment and the position, so a test can check any
// byte of the downloaded file without keeping the stream.

function bigLayout(megabytes) {
  const segments = Math.max(2, Math.round(megabytes / 4));
  return {
    segments,
    video: { samples: 25, size: Math.floor(megabytes * 1024 * 1024 * 0.94 / segments / 25), duration: 40, timescale: 1000 },
    audio: { samples: 50, size: Math.floor(megabytes * 1024 * 1024 * 0.06 / segments / 50), duration: 960, timescale: 48000 }
  };
}

function bigSampleData(type, segment, bytes) {
  const data = Buffer.allocUnsafe(bytes);
  const seed = crypto.createHash('sha256').update(type + ':' + segment).digest();
  for (let position = 0; position < bytes; position += seed.length) seed.copy(data, position);
  return data;
}

// Segment `number` (from 1) of a track of the made-up stream
function bigSegment(type, number, layout) {
  const track = layout[type];
  const samples = [];
  for (let i = 0; i < track.samples; i++) {
    samples.push({ size: track.size, duration: track.duration, flags: i === 0 ? 0x2000000 : 0x1010000 });
  }
  const part = mp4.fragment({ sequence: number, time: (number - 1) * track.samples * track.duration,
    before: mp4.box('styp', Buffer.from('msdhmsdhmsix')), runs: [{ samples }] });
  // put the pattern in place of the helper's sample bytes
  const mdat = mp4.boxes(part).find(b => b.type === 'mdat');
  bigSampleData(type, number, mdat.end - mdat.content).copy(part, mdat.content);
  return part;
}

function bigInit(type, layout) {
  return mp4.initSegment({ handler: type === 'video' ? 'vide' : 'soun', timescale: layout[type].timescale });
}

// ---- the server

function certificate(directory) {
  const key = path.join(directory, 'key.pem');
  const cert = path.join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2',
    '-subj', '/CN=' + TENANT, '-addext', 'subjectAltName=DNS:*.sharepoint.com,DNS:*.svc.ms'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

// options: { bigMegabytes, extensionFiles (folder with the extension, for /ext/ on the tenant) }
// Returns { port, close(), requests: [...], failures: [...], drops: [...] }
// drops: push { pattern, times } to make the server cut the connection halfway through the
// body of the next `times` video parts whose path matches the pattern.
async function start(options) {
  const o = Object.assign({ bigMegabytes: 8 }, options);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spvd-mock-'));
  const layout = bigLayout(o.bigMegabytes);
  const requests = [];
  const failures = [];
  const drops = [];

  const byItem = item => Object.keys(CASES).map(name => Object.assign({ name }, CASES[name])).find(c => c.item === item);

  // A part of a video: track 0 or 1, part 0 (header) to 3
  function part(video, type, index) {
    if (video.big) return index === 0 ? bigInit(type, layout) : bigSegment(type, index, layout);
    let data = stream.read(stream.partNames(type === 'video' ? 0 : 1)[index]);
    if (video.odd && type === 'audio' && index > 0) {
      data = Buffer.from(data);
      data.writeUInt32BE(7, data.indexOf('tfhd') + 8); // the fragment's track id
    }
    return data;
  }

  function manifest(video) {
    const count = video.big ? layout.segments : 3;
    const base = video.kind === 'plain' ? 'https://' + MEDIA + '/transform/media/' + video.item + '/' :
      'https://' + TENANT + '/_api_cached/v2.1/drives/' + DRIVE + '/items/' + video.item + '/dash/';
    const protection = type => video.kind === 'drm' ?
      '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>' +
      '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>' :
      video.kind === 'sea' ?
        '<ContentProtection schemeIdUri="urn:mpeg:dash:sea:2012" xmlns:sea="urn:mpeg:dash:schema:sea:2012">' +
        '<sea:SegmentEncryption schemeIdUri="urn:mpeg:dash:sea:aes128-cbc:2013"/>' +
        '<sea:CryptoPeriod IV="0x' + KEYS[type].iv.toString('hex').toUpperCase() + '" keyUriTemplate="https://' + MEDIA +
        '/transform/key?item=' + video.item + '&amp;track=' + type + '"/></ContentProtection>' : '';
    const template = '<SegmentTemplate timescale="1000" duration="1000" startNumber="1" ' +
      'initialization="$RepresentationID$/init.mp4?sig=a%2Bb" media="$RepresentationID$/$Number$.m4s?sig=a%2Bb"/>';
    // The best streams are not the first ones; the others don't exist on the server
    return '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT' + count + 'S" minBufferTime="PT2S">' +
      '<BaseURL>' + base + '</BaseURL><Period>' +
      '<AdaptationSet contentType="video" mimeType="video/mp4">' + protection('video') + template +
      '<Representation id="video-low" codecs="avc1.64000c" bandwidth="9000" width="80" height="45"/>' +
      '<Representation id="video" codecs="avc1.64000c" bandwidth="38112" width="160" height="90"/>' +
      '</AdaptationSet>' +
      '<AdaptationSet contentType="audio" mimeType="audio/mp4">' + protection('audio') + template +
      '<Representation id="audio-low" codecs="mp4a.40.2" bandwidth="8000"/>' +
      '<Representation id="audio" codecs="mp4a.40.2" bandwidth="24000"/>' +
      '</AdaptationSet></Period></MPD>';
  }

  // What the page does once it has loaded: stand-ins for the player's requests
  function playerScript(video) {
    if (video.kind === 'none') return '';
    if (video.kind === 'transcode') {
      return 'new Worker("/player-worker.js?item=' + video.item + '");\n' +
        'setTimeout(function () { window.g_streamBootstrapContent = { dashConfig: { cdnDecryptionKey: { valid: true, ' +
        'keyBuffer: new Uint8Array(' + JSON.stringify(Array.from(KEYS.page.key)) + '), ' +
        'iv: new Uint8Array(' + JSON.stringify(Array.from(KEYS.page.iv)) + ') } } }; }, 300);\n';
    }
    return 'fetch(' + JSON.stringify(manifestUrl(video.item) + '&altManifestMetadata=x&pretranscode=0') +
      ', { headers: { "X-SPOPacToken": ' + JSON.stringify(TOKEN) + ' } }).then(function (r) { return r.text(); });\n';
  }

  function transcodeUrl(video, type, parameters) {
    return 'https://' + TENANT + '/_api_cached/v2.1/drives/' + DRIVE + '/items/' + video.item + '/oneDrive.transcode?sig=a%2Bb&track=' + type +
      '&quality=' + (type === 'video' ? 'vcopy' : 'audcopy') + '&wsd=1&ppd=3&ppst=0&' + parameters;
  }

  function workerScript(video) {
    const urls = [];
    for (const type of ['video', 'audio']) {
      urls.push(transcodeUrl(video, type, 'part=initsegment'), transcodeUrl(video, type, 'part=mediasegment&segmentTime=0'));
    }
    return 'var urls = ' + JSON.stringify(urls) + ';\n' +
      '(function next(i) { if (i < urls.length) fetch(urls[i], { credentials: "include" }).then(function (r) { return r.arrayBuffer(); })' +
      '.then(function () { next(i + 1); }); })(0);\n';
  }

  function page(video) {
    const nonce = crypto.randomBytes(12).toString('base64');
    const fileInfo = {
      '.spItemUrl': itemUrl(video.item) + '?version=Published',
      name: video.name,
      displayName: video.title,
      hasTranscripts: !!video.transcript
    };
    const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + video.name + ' - Stream</title>' +
      '<script nonce="' + nonce + '">window.g_fileInfo = ' + JSON.stringify(fileInfo) + ';</script></head>' +
      '<body><h1>' + video.title + '</h1><video></video>' +
      '<script nonce="' + nonce + '">' + playerScript(video) + '</script></body></html>';
    return { html, csp: 'default-src \'self\'; script-src \'nonce-' + nonce + '\'; style-src \'self\'; ' +
      'connect-src \'self\' https://*.svc.ms; worker-src \'self\'; frame-ancestors \'self\' https://teams.microsoft.com' };
  }

  function handle(request, response) {
    const host = (request.headers.host || '').split(':')[0];
    const url = new URL(request.url, 'https://' + host);
    const query = url.searchParams;
    const pathname = decodeURIComponent(url.pathname);
    requests.push(request.method + ' ' + host + url.pathname + url.search);

    const send = (status, body, headers) => {
      const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      response.writeHead(status, Object.assign({ 'Content-Length': data.length, 'Cache-Control': 'no-store' }, headers));
      response.end(data);
    };
    const refuse = (status, why) => {
      failures.push(status + ' ' + why + ': ' + request.method + ' ' + host + request.url);
      send(status, JSON.stringify({ error: { code: why } }), { 'Content-Type': 'application/json' });
    };
    const video = (data, extra) => {
      const drop = drops.find(candidate => candidate.times > 0 && candidate.pattern.test(pathname));
      if (!drop) return send(200, data, Object.assign({ 'Content-Type': 'video/mp4' }, extra));
      // a connection that is lost while the part is on its way
      drop.times--;
      response.writeHead(200, Object.assign({ 'Content-Type': 'video/mp4', 'Content-Length': data.length, 'Cache-Control': 'no-store' }, extra));
      response.write(data.subarray(0, data.length >> 1));
      setTimeout(() => response.socket.destroy(), 50);
    };
    const signedIn = (request.headers.cookie || '').includes(COOKIE);

    if (host === MEDIA) {
      // The page's own requests come with an Origin and need CORS, as on the real service
      const cors = { 'Access-Control-Allow-Origin': request.headers.origin || '*', 'Access-Control-Allow-Headers': 'x-spopactoken',
        'Access-Control-Expose-Headers': 'Retry-After', Vary: 'Origin' };
      if (request.method === 'OPTIONS') return send(204, '', cors);
      if (request.headers['x-spopactoken'] !== TOKEN) return refuse(401, 'NoAccessToken');
      if (request.headers.cookie) return refuse(400, 'CookiesSentToMediaService');
      if (pathname === '/transform/videomanifest') {
        const item = byItem((query.get('docid') || '').split('/items/')[1]);
        if (!item || !['sea', 'plain', 'drm'].includes(item.kind)) return refuse(404, 'NoSuchItem');
        return send(200, manifest(item), Object.assign({ 'Content-Type': 'application/dash+xml' }, cors));
      }
      if (pathname === '/transform/key') {
        const item = byItem(query.get('item'));
        if (!item || !KEYS[query.get('track')]) return refuse(404, 'NoSuchKey');
        return send(200, KEYS[query.get('track')].key, Object.assign({ 'Content-Type': 'application/octet-stream' }, cors));
      }
      const media = /^\/transform\/media\/([^/]+)\/(video|audio)\/(init\.mp4|(\d+)\.m4s)$/.exec(pathname);
      if (media && byItem(media[1])) return video(part(byItem(media[1]), media[2], media[4] ? Number(media[4]) : 0), cors);
      return refuse(404, 'NotFound');
    }

    if (host === TEAMS) {
      if (pathname !== '/v2/' || !CASES[query.get('video')]) return refuse(404, 'NotFound');
      return send(200, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Recap | Microsoft Teams</title></head>' +
        '<body style="margin:0"><h1 style="margin:0;height:60px">Teams</h1>' +
        '<iframe style="border:0;margin-left:40px;width:900px;height:500px" src="' + pageUrl(query.get('video')).replace(/&/g, '&amp;') +
        '"></iframe></body></html>',
      { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': 'default-src \'none\'; style-src \'unsafe-inline\'; frame-src https://*.sharepoint.com' });
    }
    if (host !== TENANT) return refuse(404, 'UnknownHost');

    // The extension's own files, for the page that tests writing to a folder
    if (pathname.startsWith('/ext/') && o.extensionFiles) {
      const file = path.join(o.extensionFiles, path.basename(pathname));
      if (fs.existsSync(file)) return send(200, fs.readFileSync(file), { 'Content-Type': 'text/javascript' });
    }
    if (pathname === '/folder-test.html') {
      return send(200, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Folder test</title></head><body>' +
        ['commands', 'media', 'mp4mux', 'downloader'].map(name => '<script src="/ext/' + name + '.js"></script>').join('') +
        '</body></html>', { 'Content-Type': 'text/html', 'Set-Cookie': COOKIE + '; Path=/; Secure; HttpOnly' });
    }

    if (pathname === SITE + '/_layouts/15/stream.aspx') {
      const name = path.posix.basename(query.get('id') || '');
      if (!CASES[name]) return refuse(404, 'NoSuchFile');
      const result = page(Object.assign({ name }, CASES[name]));
      return send(200, result.html, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': result.csp,
        'Set-Cookie': COOKIE + '; Path=/; Secure; HttpOnly; SameSite=None' });
    }
    if (pathname === '/player-worker.js') {
      return send(200, workerScript(byItem(query.get('item'))), { 'Content-Type': 'text/javascript' });
    }
    if (!signedIn) return refuse(401, 'NotSignedIn');

    // The original file: only when the owner allows downloading
    const file = CASES[path.posix.basename(pathname)];
    if (pathname.startsWith(SITE + '/Shared Documents/') && file) {
      if (!file.downloadable) {
        return send(403, '<!DOCTYPE html><html><body>Sorry, you don\'t have access.</body></html>', { 'Content-Type': 'text/html' });
      }
      return video(originalFile(), { 'Content-Disposition': 'attachment; filename="' + path.posix.basename(pathname) + '"' });
    }

    // DASH parts on SharePoint (encrypted)
    const dash = /^\/_api_cached\/v2\.1\/drives\/b!drive\/items\/([^/]+)\/dash\/(video|audio)\/(init\.mp4|(\d+)\.m4s)$/.exec(pathname);
    if (dash && byItem(dash[1])) {
      const item = byItem(dash[1]);
      const index = dash[4] ? Number(dash[4]) : 0;
      if (index > (item.big ? layout.segments : 3)) return refuse(500, 'PastTheEnd');
      const key = KEYS[dash[2]];
      return video(stream.encrypt(part(item, dash[2], index), key.key, key.iv));
    }

    // oneDrive.transcode parts (encrypted with the page's key)
    const transcode = /^\/_api_cached\/v2\.1\/drives\/b!drive\/items\/([^/]+)\/oneDrive\.transcode$/.exec(pathname);
    if (transcode && byItem(transcode[1])) {
      const type = query.get('track');
      const time = Number(query.get('segmentTime'));
      if (query.get('sig') !== 'a+b' || !['video', 'audio'].includes(type)) return refuse(403, 'BadSignature');
      if (query.get('part') === 'initsegment') return video(stream.encrypt(part(byItem(transcode[1]), type, 0), KEYS.page.key, KEYS.page.iv));
      if (query.get('part') !== 'mediasegment' || !(time >= 0 && time < 3) || time % 1) return refuse(500, 'PastTheEnd');
      return video(stream.encrypt(part(byItem(transcode[1]), type, time + 1), KEYS.page.key, KEYS.page.iv));
    }

    // Transcript API
    const api = new RegExp('^' + SITE + '/_api/v2\\.1/drives/b!drive/items/([^/]+)(/media/transcripts(/t1/content)?)?$').exec(pathname);
    if (api && byItem(api[1])) {
      const item = byItem(api[1]);
      const transcripts = item.transcript ? [{ id: 't1', isDefault: true, displayName: 'English', languageTag: 'en-us',
        temporaryDownloadUrl: 'https://' + TENANT + SITE + '/_api/v2.1/drives/' + DRIVE + '/items/' + item.item + '/media/transcripts/t1/content?tempauth=abc' }] : [];
      const json = data => send(200, JSON.stringify(data), { 'Content-Type': 'application/json' });
      if (api[3]) return query.get('format') === 'json' && query.get('tempauth') === 'abc' ? json(TRANSCRIPT) : refuse(400, 'NotJson');
      return json(api[2] ? { value: transcripts } : { id: item.item, media: { transcripts } });
    }
    return refuse(404, 'NotFound');
  }

  const server = https.createServer(certificate(directory), handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    requests,
    failures,
    drops,
    layout,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

// The "original file" a downloadable video has: the video track as one fragmented MP4
function originalFile() {
  return Buffer.concat(stream.parts(0));
}

module.exports = { start, pageUrl, teamsUrl, manifestUrl, originalFile, bigLayout, bigSampleData, CASES, TRANSCRIPT, TENANT, MEDIA, TOKEN, KEYS };
