// media.js: DASH download plans (segments, DASH-SEA encryption, DRM), oneDrive.transcode
// sessions, transcripts and their SRT / WebVTT output, retry timing, the original-file
// lookup and the per-tab summary.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const VideoMedia = require('../../media.js');
const { DOMParser } = require('../helpers/xml.js');

const MANIFEST_URL = 'https://westeurope1-mediap.svc.ms/transform/videomanifest?provider=spo&docid=' +
  'https%3A%2F%2Fcontoso.sharepoint.com%2Fsites%2Fteam%2F_api%2Fv2.0%2Fdrives%2Fb!drive%2Fitems%2F01ITEM&part=index&format=dash';

function parse(xml) {
  const doc = new DOMParser().parseFromString(xml);
  assert.equal(doc.getElementsByTagName('parsererror').length, 0, 'test manifest is well-formed');
  return doc;
}

function mpd(body, attributes) {
  return '<?xml version="1.0" encoding="utf-8"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ' +
    (attributes || 'mediaPresentationDuration="PT10S"') + '>' + body + '</MPD>';
}

function plan(xml, url) {
  return VideoMedia.dashDownloadPlan(parse(xml), url || MANIFEST_URL);
}

const SEA = `<ContentProtection schemeIdUri="urn:mpeg:dash:sea:2012" xmlns:sea="urn:mpeg:dash:schema:sea:2012">
  <sea:SegmentEncryption schemeIdUri="urn:mpeg:dash:sea:aes128-cbc:2013"/>
  <sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="https://westeurope1-mediap.svc.ms/transform/key?id=1"/>
</ContentProtection>`;

// ---- protection

test('manifestProtection tells plain, DASH-SEA, hard DRM and unknown schemes apart', () => {
  const protection = body => VideoMedia.manifestProtection(parse(mpd('<Period><AdaptationSet>' + body + '</AdaptationSet></Period>')));
  assert.deepEqual(protection(''), { kind: 'none', name: '' });
  assert.equal(protection(SEA).kind, 'sea');
  assert.deepEqual(protection('<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>'),
    { kind: 'drm', name: 'Widevine' });
  assert.deepEqual(protection('<ContentProtection schemeIdUri="urn:uuid:9A04F079-9840-4286-AB92-E65BE0885F95"/>'),
    { kind: 'drm', name: 'PlayReady' });
  assert.deepEqual(protection('<ContentProtection schemeIdUri="urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2"/>'),
    { kind: 'drm', name: 'FairPlay' });
  assert.deepEqual(protection('<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>'),
    { kind: 'unknown', name: 'urn:mpeg:dash:mp4protection:2011' });
});

test('hard DRM wins when a manifest declares several schemes', () => {
  const doc = parse(mpd('<Period><AdaptationSet>' + SEA +
    '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>' +
    '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>' +
    '</AdaptationSet></Period>'));
  assert.deepEqual(VideoMedia.manifestProtection(doc), { kind: 'drm', name: 'Widevine' });
});

test('the download plan reports DRM so the download can be refused', () => {
  const result = plan(mpd(`<Period><AdaptationSet contentType="video">
    <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"/>
    <SegmentTemplate timescale="1" duration="5" media="v-$Number$.m4s" initialization="v-init.mp4"/>
    <Representation id="v" width="640" height="360" bandwidth="1"/>
  </AdaptationSet></Period>`));
  assert.deepEqual(result.protection, { kind: 'drm', name: 'PlayReady' });
});

// ---- small helpers

test('parseDuration', () => {
  assert.equal(VideoMedia.parseDuration('PT10S'), 10);
  assert.equal(VideoMedia.parseDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(VideoMedia.parseDuration('P1DT1S'), 86401);
  assert.equal(VideoMedia.parseDuration('PT0.040S'), 0.04);
  assert.equal(VideoMedia.parseDuration(''), 0);
  assert.equal(VideoMedia.parseDuration(null), 0);
  assert.equal(VideoMedia.parseDuration('ten seconds'), 0);
});

test('expandTemplate', () => {
  const values = { RepresentationID: 'v1', Number: 7, Bandwidth: 500000, Time: 90000 };
  assert.equal(VideoMedia.expandTemplate('seg-$RepresentationID$-$Number$.m4s', values), 'seg-v1-7.m4s');
  assert.equal(VideoMedia.expandTemplate('$Number%05d$.m4s', values), '00007.m4s');
  assert.equal(VideoMedia.expandTemplate('q$Bandwidth$/t$Time$', values), 'q500000/t90000');
  assert.equal(VideoMedia.expandTemplate('cost$$-$Number$', values), 'cost$-7');
});

test('segmentCount is exact when the duration divides evenly', () => {
  assert.equal(VideoMedia.segmentCount(10, 1, 5), 2);
  assert.equal(VideoMedia.segmentCount(10.01, 1, 5), 3);
  assert.equal(VideoMedia.segmentCount(0.3, 10, 1), 3); // 0.3 * 10 is 3.0000000000000004
  assert.equal(VideoMedia.segmentCount(3, 1000000, 1000000), 3);
  assert.equal(VideoMedia.segmentCount(3600.5, 10000000, 20000000), 1801);
});

// ---- download plans

test('dashDownloadPlan: SegmentTemplate with a duration', () => {
  const result = plan(mpd(`<Period>
    <AdaptationSet contentType="video">
      <Representation id="low" width="320" height="180" bandwidth="100"/>
      <Representation id="high" width="1280" height="720" bandwidth="900">
        <SegmentTemplate timescale="1000" duration="4000" startNumber="5" media="$RepresentationID$/seg-$Number%03d$.m4s" initialization="$RepresentationID$/init.mp4"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio">
      <SegmentTemplate timescale="1" duration="5" media="audio-$Bandwidth$-$Number$.m4s" initialization="audio-init.mp4"/>
      <Representation id="a1" bandwidth="64000"/>
      <Representation id="a2" bandwidth="128000"/>
    </AdaptationSet>
  </Period>`));
  assert.deepEqual(result.protection, { kind: 'none', name: '' });
  assert.equal(result.tracks.length, 2);
  const [video, audio] = result.tracks;
  assert.equal(video.type, 'video');
  assert.deepEqual([video.width, video.height, video.bandwidth], [1280, 720, 900]);
  assert.equal(video.initUrl, 'https://westeurope1-mediap.svc.ms/transform/high/init.mp4');
  // 10 s in 4 s segments: 3, numbered from startNumber
  assert.deepEqual(video.segments, [5, 6, 7].map(n => 'https://westeurope1-mediap.svc.ms/transform/high/seg-00' + n + '.m4s'));
  assert.equal(video.encryption, null);
  assert.equal(audio.type, 'audio');
  assert.equal(audio.initUrl, 'https://westeurope1-mediap.svc.ms/transform/audio-init.mp4');
  assert.deepEqual(audio.segments, [1, 2].map(n => 'https://westeurope1-mediap.svc.ms/transform/audio-128000-' + n + '.m4s'));
});

test('dashDownloadPlan: SegmentTimeline with $Time$, repeats and a repeat to the end', () => {
  const result = plan(mpd(`<Period duration="PT12S">
    <AdaptationSet contentType="video">
      <SegmentTemplate timescale="10" media="v-$Time$.m4s" initialization="v-init.mp4">
        <SegmentTimeline><S t="100" d="20" r="1"/><S d="30"/><S d="10" r="-1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v" width="640" height="360" bandwidth="1"/>
    </AdaptationSet>
  </Period>`));
  // 100 and 120 (one repeat), 140 (30 long). The open-ended repeat adds nothing here: the
  // period (12 s, tick 120) ends before tick 170, where it would start.
  const times = result.tracks[0].segments.map(url => Number(/v-(\d+)\.m4s/.exec(url)[1]));
  assert.deepEqual(times, [100, 120, 140]);
  assert.equal(result.tracks[0].initUrl, 'https://westeurope1-mediap.svc.ms/transform/v-init.mp4');

  const open = plan(mpd(`<Period duration="PT5S">
    <AdaptationSet contentType="video">
      <SegmentTemplate timescale="10" startNumber="1" media="v-$Number$-$Time$.m4s">
        <SegmentTimeline><S t="0" d="20"/><S d="10" r="-1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v" width="640" height="360" bandwidth="1"/>
    </AdaptationSet>
  </Period>`));
  assert.equal(open.tracks[0].initUrl, null);
  assert.deepEqual(open.tracks[0].segments.map(url => /v-(\d+-\d+)\.m4s/.exec(url)[1]), ['1-0', '2-20', '3-30', '4-40']);
});

test('dashDownloadPlan: BaseURL at every level, absolute and relative', () => {
  const result = plan(mpd(`<BaseURL>https://contoso.sharepoint.com/_api_cached/v2.1/</BaseURL><Period>
    <BaseURL>drives/b!drive/</BaseURL>
    <AdaptationSet contentType="video">
      <BaseURL>items/01ITEM/</BaseURL>
      <Representation id="v" width="640" height="360" bandwidth="1">
        <BaseURL>video/</BaseURL>
        <SegmentTemplate timescale="1" duration="10" media="s$Number$.m4s?x=1&amp;y=2" initialization="init.mp4"/>
      </Representation>
    </AdaptationSet>
  </Period>`));
  assert.equal(result.tracks[0].initUrl, 'https://contoso.sharepoint.com/_api_cached/v2.1/drives/b!drive/items/01ITEM/video/init.mp4');
  assert.deepEqual(result.tracks[0].segments,
    ['https://contoso.sharepoint.com/_api_cached/v2.1/drives/b!drive/items/01ITEM/video/s1.m4s?x=1&y=2']);
});

test('dashDownloadPlan: a Representation that is one file', () => {
  const result = plan(mpd(`<Period><AdaptationSet contentType="video">
    <Representation id="v" width="640" height="360" bandwidth="1"><BaseURL>whole.mp4</BaseURL></Representation>
  </AdaptationSet></Period>`));
  assert.equal(result.tracks[0].initUrl, null);
  assert.deepEqual(result.tracks[0].segments, ['https://westeurope1-mediap.svc.ms/transform/whole.mp4']);
});

test('dashDownloadPlan: DASH-SEA key URL and IV', () => {
  const result = plan(mpd(`<Period><AdaptationSet contentType="video">${SEA}
    <SegmentTemplate timescale="1" duration="10" media="s$Number$.m4s" initialization="init.mp4"/>
    <Representation id="v" width="640" height="360" bandwidth="1"/>
  </AdaptationSet>
  <AdaptationSet contentType="audio">
    <SegmentTemplate timescale="1" duration="10" media="a$Number$.m4s" initialization="a-init.mp4"/>
    <Representation id="a" bandwidth="1"/>
  </AdaptationSet></Period>`));
  assert.equal(result.protection.kind, 'sea');
  assert.deepEqual(result.tracks[0].encryption, {
    keyUrl: 'https://westeurope1-mediap.svc.ms/transform/key?id=1',
    iv: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
  });
  // the audio AdaptationSet declares no encryption
  assert.equal(result.tracks[1].encryption, null);
});

test('dashDownloadPlan refuses encryption layouts it does not know', () => {
  const withProtection = protection => mpd(`<Period><AdaptationSet contentType="video">${protection}
    <SegmentTemplate timescale="1" duration="10" media="s$Number$.m4s"/>
    <Representation id="v" width="640" height="360" bandwidth="1"/></AdaptationSet></Period>`);
  const sea = inner => '<ContentProtection schemeIdUri="urn:mpeg:dash:sea:2012" xmlns:sea="urn:mpeg:dash:schema:sea:2012">' + inner + '</ContentProtection>';
  const cbc = '<sea:SegmentEncryption schemeIdUri="urn:mpeg:dash:sea:aes128-cbc:2013"/>';
  const unsupported = /encryption layout the extension does not support/;
  // another cipher
  assert.throws(() => plan(withProtection(sea('<sea:SegmentEncryption schemeIdUri="urn:mpeg:dash:sea:aes128-ctr:2013"/>' +
    '<sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="https://a.svc.ms/key"/>'))), unsupported);
  // IV of the wrong length
  assert.throws(() => plan(withProtection(sea(cbc + '<sea:CryptoPeriod IV="0x0001" keyUriTemplate="https://a.svc.ms/key"/>'))), unsupported);
  // a key per segment
  assert.throws(() => plan(withProtection(sea(cbc +
    '<sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="https://a.svc.ms/key?n=$Number$"/>'))), unsupported);
  // key rotation
  assert.throws(() => plan(withProtection(sea(cbc +
    '<sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="https://a.svc.ms/key1"/>' +
    '<sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="https://a.svc.ms/key2"/>'))), unsupported);
  // a key that is not fetched over https
  assert.throws(() => plan(withProtection(sea(cbc +
    '<sea:CryptoPeriod IV="0x000102030405060708090A0B0C0D0E0F" keyUriTemplate="http://a.svc.ms/key"/>'))), /Unexpected URL in manifest/);
});

test('dashDownloadPlan refuses what it cannot download', () => {
  assert.throws(() => plan(mpd('<Period><AdaptationSet contentType="audio"><Representation id="a"/></AdaptationSet></Period>')),
    /No video stream found/);
  assert.throws(() => plan(mpd(`<Period><AdaptationSet contentType="video">
    <SegmentList><SegmentURL media="a.m4s"/></SegmentList>
    <Representation id="v" width="1" height="1"/></AdaptationSet></Period>`)), /segment list/);
  assert.throws(() => plan(mpd(`<Period><AdaptationSet contentType="video">
    <SegmentTemplate timescale="1" duration="10" initialization="init.mp4"/>
    <Representation id="v" width="1" height="1"/></AdaptationSet></Period>`)), /no segment URL template/);
  // no duration anywhere: the number of segments is unknown
  assert.throws(() => plan(mpd(`<Period><AdaptationSet contentType="video">
    <SegmentTemplate timescale="1" duration="10" media="s$Number$.m4s"/>
    <Representation id="v" width="1" height="1"/></AdaptationSet></Period>`, 'type="static"')), /Cannot work out the segments/);
  assert.throws(() => plan(mpd(`<Period><AdaptationSet contentType="video">
    <SegmentTemplate timescale="1" duration="10" media="http://plain.example/s$Number$.m4s"/>
    <Representation id="v" width="1" height="1"/></AdaptationSet></Period>`)), /Unexpected URL in manifest/);
});

// ---- oneDrive.transcode sessions

const ITEM = 'https://contoso.sharepoint.com/_api_cached/v2.1/drives/b!drive/items/01ITEM/oneDrive.transcode';
function transcodeUrl(parameters) {
  return ITEM + '?sig=abc%2Bdef&' + Object.keys(parameters).map(key => key + '=' + parameters[key]).join('&');
}

test('isTranscodeUrl', () => {
  assert.equal(VideoMedia.isTranscodeUrl(transcodeUrl({ part: 'initsegment' })), true);
  assert.equal(VideoMedia.isTranscodeUrl('https://contoso.sharepoint.com/sites/x/video.mp4?oneDrive.transcode'), false);
  assert.equal(VideoMedia.isTranscodeUrl('not a url'), false);
});

test('addTranscodeUrl collects init and sample URLs per track and prefers the original-quality copy', () => {
  let session = null;
  const add = parameters => {
    session = VideoMedia.addTranscodeUrl(session, transcodeUrl(parameters));
  };
  add({ part: 'initsegment', track: 'video', quality: 'v720', wsd: '4', ppd: '10', ppst: '0' });
  add({ part: 'mediasegment', track: 'video', quality: 'v720', segmentTime: '0', wsd: '4', ppd: '10', ppst: '0' });
  assert.equal(VideoMedia.transcodeTrackReady(session, 'video'), true);
  assert.equal(VideoMedia.transcodeTrackReady(session, 'audio'), false);
  // the copy quality replaces the rendition...
  add({ part: 'mediasegment', track: 'video', quality: 'vcopy', segmentTime: '8', wsd: '4', ppd: '10', ppst: '0' });
  assert.equal(session.tracks.video.quality, 'vcopy');
  assert.equal(VideoMedia.transcodeTrackReady(session, 'video'), false, 'no init segment of the copy yet');
  add({ part: 'initsegment', track: 'video', quality: 'vcopy', wsd: '4', ppd: '10', ppst: '0' });
  // ...and is not replaced back
  add({ part: 'initsegment', track: 'video', quality: 'v720' });
  assert.equal(session.tracks.video.quality, 'vcopy');
  add({ part: 'initsegment', track: 'audio', quality: 'audcopy', wsd: '4', ppd: '10' });
  add({ part: 'mediasegment', track: 'audio', quality: 'audcopy', segmentTime: '4', wsd: '4', ppd: '10' });
  assert.equal(VideoMedia.transcodeTrackReady(session, 'audio'), true);
  // other parts and other URLs change nothing
  const before = JSON.stringify(session);
  add({ part: 'thumbnail' });
  session = VideoMedia.addTranscodeUrl(session, 'https://contoso.sharepoint.com/other');
  assert.equal(JSON.stringify(session), before);
  // another file starts a new session
  const other = VideoMedia.addTranscodeUrl(session, ITEM.replace('01ITEM', '01OTHER') + '?part=initsegment&track=video&quality=vcopy');
  assert.notEqual(other.item, session.item);
  assert.deepEqual(Object.keys(other.tracks), ['video']);
});

test('transcodeTracks lists exactly the segments, changing only segmentTime', () => {
  let session = null;
  for (const parameters of [
    { part: 'initsegment', track: 'video', quality: 'vcopy', wsd: '4.004', ppd: '10', ppst: '0' },
    { part: 'mediasegment', track: 'video', quality: 'vcopy', segmentTime: '4.004', wsd: '4.004', ppd: '10', ppst: '0', tail: 'z' },
    { part: 'initsegment', track: 'audio', quality: 'audcopy', wsd: '5', ppd: '10', ppst: '0' },
    { part: 'mediasegment', track: 'audio', quality: 'audcopy', segmentTime: '5', wsd: '5', ppd: '10', ppst: '0' }
  ]) {
    session = VideoMedia.addTranscodeUrl(session, transcodeUrl(parameters));
  }
  const [video, audio] = VideoMedia.transcodeTracks(session);
  assert.equal(video.type, 'video');
  assert.match(video.initUrl, /part=initsegment&track=video/);
  // 10 / 4.004 = 2.5: three segments, times with the precision of wsd
  assert.deepEqual(video.segments.map(url => /segmentTime=([^&]*)/.exec(url)[1]), ['0.000', '4.004', '8.008']);
  // everything else in the signed URL stays byte for byte the same
  const sample = session.tracks.video.sampleUrl;
  for (const url of video.segments) assert.equal(url.replace(/segmentTime=[^&]*/, 'segmentTime=4.004'), sample);
  // 10 / 5 is exactly 2: one more would be past the end, which the server answers with HTTP 500
  assert.deepEqual(audio.segments.map(url => /segmentTime=([^&]*)/.exec(url)[1]), ['0', '5']);
});

test('transcodeTracks leaves out a track that is not complete', () => {
  let session = VideoMedia.addTranscodeUrl(null, transcodeUrl({ part: 'initsegment', track: 'video', quality: 'vcopy', wsd: '4', ppd: '8' }));
  assert.deepEqual(VideoMedia.transcodeTracks(session), []);
  session = VideoMedia.addTranscodeUrl(session, transcodeUrl({ part: 'mediasegment', track: 'video', quality: 'vcopy', segmentTime: '0', wsd: '4', ppd: '8' }));
  assert.deepEqual(VideoMedia.transcodeTracks(session).map(track => [track.type, track.segments.length]), [['video', 2]]);
});

// ---- transcripts

test('transcriptContext finds site, drive and item', () => {
  const spItemUrl = 'https://contoso.sharepoint.com/sites/team/_api/v2.0/drives/b!drive/items/01ITEM?version=Published';
  assert.deepEqual(VideoMedia.transcriptContext({ spItemUrl, pathname: '/sites/team/Shared%20Documents/x.mp4' }),
    { sitePath: '/sites/team', driveId: 'b!drive', itemId: '01ITEM' });
  // from the manifest's docid
  assert.deepEqual(VideoMedia.transcriptContext({ manifestUrl: MANIFEST_URL, pathname: '/' }),
    { sitePath: '/sites/team', driveId: 'b!drive', itemId: '01ITEM' });
  // from a transcode URL the site comes from the page
  assert.deepEqual(VideoMedia.transcriptContext({ transcodeUrl: ITEM + '?part=initsegment', pathname: '/personal/jo_contoso_com/_layouts/15/stream.aspx' }),
    { sitePath: '/personal/jo_contoso_com', driveId: 'b!drive', itemId: '01ITEM' });
  // the popup names the video it means; a frame opened for another file must not answer for its own
  assert.deepEqual(VideoMedia.transcriptContext({ item: 'b!other/01OTHER', spItemUrl, pathname: '/sites/elsewhere/x' }),
    { sitePath: '/sites/elsewhere', driveId: 'b!other', itemId: '01OTHER' });
  assert.equal(VideoMedia.transcriptContext({ pathname: '/sites/team' }), null);
});

test('transcriptMetadataUrls', () => {
  const urls = VideoMedia.transcriptMetadataUrls('https://contoso.sharepoint.com', { sitePath: '/sites/team', driveId: 'b!drive', itemId: '01ITEM' });
  assert.deepEqual(urls, [
    'https://contoso.sharepoint.com/sites/team/_api/v2.1/drives/b!drive/items/01ITEM?select=media%2Ftranscripts%2CaudioTracks&%24expand=media%2Ftranscripts%2Cmedia%2FaudioTracks',
    'https://contoso.sharepoint.com/sites/team/_api/v2.1/drives/b!drive/items/01ITEM/media/transcripts'
  ]);
});

test('transcriptFromMetadata reads every response shape', () => {
  const a = { id: 'a', temporaryDownloadUrl: 'https://x/a' };
  const b = { id: 'b', temporaryDownloadUrl: 'https://x/b', isDefault: true };
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ media: { transcripts: [a, b] } }), { transcript: b, none: false });
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ media: { transcripts: [a] } }), { transcript: a, none: false });
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ value: [a, b] }), { transcript: b, none: false });
  assert.deepEqual(VideoMedia.transcriptFromMetadata(a), { transcript: a, none: false });
  // "there is no transcript" is different from "this answer says nothing"
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ media: { transcripts: [] } }), { transcript: null, none: true });
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ media: {} }), { transcript: null, none: true });
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ value: [] }), { transcript: null, none: true });
  assert.deepEqual(VideoMedia.transcriptFromMetadata({ error: { code: 'accessDenied' } }), { transcript: null, none: false });
  assert.deepEqual(VideoMedia.transcriptFromMetadata(null), { transcript: null, none: false });
});

test('transcriptJsonUrl asks for JSON and goes through the MCAS proxy when the page does', () => {
  assert.equal(VideoMedia.transcriptJsonUrl('https://contoso.sharepoint.com/t/content?token=1', 'contoso.sharepoint.com'),
    'https://contoso.sharepoint.com/t/content?token=1&format=json');
  assert.equal(VideoMedia.transcriptJsonUrl('https://contoso.sharepoint.com/t/content', 'contoso.sharepoint.com'),
    'https://contoso.sharepoint.com/t/content?format=json');
  assert.equal(VideoMedia.transcriptJsonUrl('https://contoso.sharepoint.com/t/content?token=1', 'contoso.sharepoint.com.mcas.ms'),
    'https://contoso.sharepoint.com.mcas.ms/t/content?token=1&format=json');
  assert.equal(VideoMedia.transcriptJsonUrl('https://contoso.sharepoint.com.mcas.ms/t/content', 'contoso.sharepoint.com.mcas.ms'),
    'https://contoso.sharepoint.com.mcas.ms/t/content?format=json');
});

test('offsetMs reads SharePoint\'s time offsets', () => {
  assert.equal(VideoMedia.offsetMs('00:00:00'), 0);
  assert.equal(VideoMedia.offsetMs('00:00:01.5000000'), 1500);
  assert.equal(VideoMedia.offsetMs('01:02:03.0450000'), 3723045);
  assert.equal(VideoMedia.offsetMs('00:00:00.0006'), 1); // rounds to the millisecond
  assert.equal(VideoMedia.offsetMs('1.00:00:00'), 86400000);
  assert.equal(VideoMedia.offsetMs(' 00:01:00 '), 60000);
  assert.equal(VideoMedia.offsetMs('soon'), 0);
  assert.equal(VideoMedia.offsetMs(undefined), 0);
});

const TRANSCRIPT = {
  entries: [
    { startOffset: '00:00:01.2000000', endOffset: '00:00:03.4560000', speakerDisplayName: 'Ada Lovelace', text: 'Good morning, everyone.' },
    { startOffset: '00:00:03.5000000', endOffset: '00:00:04', text: '' }, // empty lines are dropped
    null,
    { startOffset: '00:59:59.9990000', endOffset: '01:00:02.0000000', speakerDisplayName: 'R&D <team>', text: 'if a < b && b > c\nthen <stop>' },
    { startOffset: '10:00:00', endOffset: '10:00:01.5', text: 'No speaker here' }
  ]
};

test('toSrt', () => {
  assert.equal(VideoMedia.toSrt(TRANSCRIPT), [
    '1', '00:00:01,200 --> 00:00:03,456', 'Good morning, everyone.', '',
    '2', '00:59:59,999 --> 01:00:02,000', 'if a < b && b > c\nthen <stop>', '',
    '3', '10:00:00,000 --> 10:00:01,500', 'No speaker here', ''
  ].join('\n'));
  assert.equal(VideoMedia.toSrt({ entries: [] }), '');
  assert.equal(VideoMedia.toSrt(null), '');
});

test('toVtt keeps speaker names and escapes markup', () => {
  assert.equal(VideoMedia.toVtt(TRANSCRIPT), [
    'WEBVTT', '',
    '1', '00:00:01.200 --> 00:00:03.456', '<v Ada Lovelace>Good morning, everyone.', '',
    '2', '00:59:59.999 --> 01:00:02.000', '<v R&amp;D &lt;team&gt;>if a &lt; b &amp;&amp; b &gt; c\nthen &lt;stop&gt;', '',
    '3', '10:00:00.000 --> 10:00:01.500', 'No speaker here', ''
  ].join('\n'));
  assert.equal(VideoMedia.toVtt({}), 'WEBVTT\n\n');
});

// ---- downloads

test('isRetriableStatus and retryDelayMs', () => {
  for (const status of [408, 409, 429, 500, 502, 503, 504, 599]) assert.equal(VideoMedia.isRetriableStatus(status), true, String(status));
  for (const status of [200, 206, 301, 400, 401, 403, 404, 410, 600]) assert.equal(VideoMedia.isRetriableStatus(status), false, String(status));
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(attempt => VideoMedia.retryDelayMs(attempt, null)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(VideoMedia.retryDelayMs(1, '7'), 7000);
  assert.equal(VideoMedia.retryDelayMs(1, '120'), 30000);
  assert.equal(VideoMedia.retryDelayMs(3, 'Wed, 21 Oct 2026 07:28:00 GMT'), 4000);
  assert.equal(VideoMedia.retryDelayMs(2, '0'), 2000);
});

test('originalFileUrls only returns same-origin candidates', () => {
  const page = 'https://contoso.sharepoint.com/sites/team/_layouts/15/stream.aspx?id=%2Fsites%2Fteam%2FShared%20Documents%2FMy%20talk%20%231.mp4&referrer=x';
  assert.deepEqual(VideoMedia.originalFileUrls(null, page),
    ['https://contoso.sharepoint.com/sites/team/Shared%20Documents/My%20talk%20%231.mp4?download=1']);
  assert.deepEqual(VideoMedia.originalFileUrls({ downloadUrl: '/sites/team/_layouts/15/download.aspx?UniqueId=1' }, page), [
    'https://contoso.sharepoint.com/sites/team/_layouts/15/download.aspx?UniqueId=1',
    'https://contoso.sharepoint.com/sites/team/Shared%20Documents/My%20talk%20%231.mp4?download=1'
  ]);
  // a download URL on another host would get the request's cookies and bytes: not used
  assert.deepEqual(VideoMedia.originalFileUrls({ downloadUrl: 'https://evil.example/x.mp4' }, 'https://contoso.sharepoint.com/sites/team/x.aspx'), []);
  assert.deepEqual(VideoMedia.originalFileUrls({ downloadUrl: 'https://contoso.sharepoint.com/a.mp4' }, 'https://contoso.sharepoint.com/a.aspx?id=relative.mp4'),
    ['https://contoso.sharepoint.com/a.mp4']);
  assert.deepEqual(VideoMedia.originalFileUrls({}, 'https://contoso.sharepoint.com/sites/team/page.aspx?id=%2Fx.mp4'), []);
});

test('looksLikeVideo tells a video from an error or sign-in page', () => {
  const bytes = text => Array.from(Buffer.from(text, 'latin1'));
  assert.equal(VideoMedia.looksLikeVideo('video/mp4', bytes('\0\0\0\u0018ftypmp42')), true);
  assert.equal(VideoMedia.looksLikeVideo('application/octet-stream', bytes('\0\0\0\u0018ftypisom')), true);
  assert.equal(VideoMedia.looksLikeVideo('application/octet-stream', [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]), true); // webm / mkv
  assert.equal(VideoMedia.looksLikeVideo('video/quicktime', bytes('\0\0\0\u0008wide')), true);
  assert.equal(VideoMedia.looksLikeVideo('text/html; charset=utf-8', bytes('<!DOCTYPE html>')), false);
  assert.equal(VideoMedia.looksLikeVideo('application/json', bytes('{"error":{}}')), false);
  assert.equal(VideoMedia.looksLikeVideo('text/html', bytes('\0\0\0\u0018ftypmp42')), false);
  assert.equal(VideoMedia.looksLikeVideo('application/octet-stream', bytes('<html><body>')), false);
  assert.equal(VideoMedia.looksLikeVideo(null, []), false);
});

test('fileBaseName', () => {
  assert.equal(VideoMedia.fileBaseName('Weekly sync.mp4'), 'Weekly sync');
  assert.equal(VideoMedia.fileBaseName('Recording.MOV'), 'Recording');
  assert.equal(VideoMedia.fileBaseName('Q3: results / plans?'), 'Q3_ results _ plans_');
  assert.equal(VideoMedia.fileBaseName(''), 'video');
  assert.equal(VideoMedia.fileBaseName(null), 'video');
  assert.equal(VideoMedia.fileBaseName('notes.v2'), 'notes.v2');
  assert.equal(VideoMedia.fileBaseName('.mp4'), 'video');
  assert.equal(VideoMedia.fileBaseName('\u202e'), 'video', 'nothing visible is no name');
  assert.equal(VideoMedia.fileBaseName('a'.repeat(300)).length, 180);
  assert.equal(VideoMedia.fileBaseName('CON'), '_CON');
});

// ---- tab state

test('itemKey', () => {
  assert.equal(VideoMedia.itemKey('https://contoso.sharepoint.com/sites/team/_api/v2.0/drives/b!drive/items/01ITEM?x=1'), 'b!drive/01ITEM');
  assert.equal(VideoMedia.itemKey(ITEM + '?part=initsegment'), 'b!drive/01ITEM');
  assert.equal(VideoMedia.itemKey(MANIFEST_URL), 'b!drive/01ITEM');
  assert.equal(VideoMedia.itemKey('https://contoso.sharepoint.com/_api/v2.0/drives/b%21drive/items/01ITEM'), 'b!drive/01ITEM');
  assert.equal(VideoMedia.itemKey('https://contoso.sharepoint.com/sites/team/video.mp4'), null);
  assert.equal(VideoMedia.itemKey('nonsense'), null);
});

test('cleanFrame drops manifest captures a page could have faked', () => {
  const good = { url: 'https://contoso.sharepoint.com/x', manifest: { url: MANIFEST_URL, token: 'abc.def', at: 5 } };
  assert.deepEqual(VideoMedia.cleanFrame(good).manifest, { url: MANIFEST_URL, token: 'abc.def', at: 5 });
  assert.equal(VideoMedia.cleanFrame({ manifest: { url: 'https://evil.example/videomanifest?x', token: 'abc' } }).manifest, null);
  assert.equal(VideoMedia.cleanFrame({ manifest: { url: MANIFEST_URL, token: 'x\'; rm -rf ~; \'' } }).manifest.token, null);
  assert.equal(VideoMedia.cleanFrame({}).manifest, null);
});

function frame(overrides) {
  return Object.assign({ url: 'https://contoso.sharepoint.com/sites/team/_layouts/15/stream.aspx', startedAt: 100 }, overrides);
}

test('isSharePointHost: where the sign-in token may go', () => {
  for (const host of ['contoso.sharepoint.com', 'contoso-my.sharepoint.com', 'contoso.sharepoint.com.mcas.ms', 'agency.sharepoint.us', 'unit.sharepoint-mil.us', 'CONTOSO.SharePoint.com']) {
    assert.equal(VideoMedia.isSharePointHost(host), true, host);
  }
  for (const host of ['teams.microsoft.com', 'teams.cloud.microsoft', 'westeurope1-mediap.svc.ms', 'sharepoint.com', 'contoso.sharepoint.com.example.org', 'notsharepoint.com', '', undefined]) {
    assert.equal(VideoMedia.isSharePointHost(host), false, String(host));
  }
});

test('summarizeTab: nothing captured', () => {
  assert.deepEqual(VideoMedia.summarizeTab(null), { video: null, item: null, pageFrameId: null, transcriptFrameId: null, hasTranscripts: undefined, title: null });
  const summary = VideoMedia.summarizeTab({ frames: { 0: frame({ fileInfo: { displayName: 'Talk', name: 'talk.mp4', hasTranscripts: false } }) }, net: {} });
  assert.equal(summary.video, null);
  assert.equal(summary.pageFrameId, 0);
  assert.equal(summary.title, 'Talk');
  assert.equal(summary.hasTranscripts, false);
});

test('summarizeTab: a manifest seen on the network, with the token from the page', () => {
  const summary = VideoMedia.summarizeTab({
    frames: { 0: frame({ manifest: { url: MANIFEST_URL, token: 'page.token', at: 10 },
      fileInfo: { spItemUrl: 'https://contoso.sharepoint.com/sites/team/_api/v2.0/drives/b!drive/items/01ITEM', name: 'talk.mp4', hasTranscripts: true } }) },
    net: { manifest: { url: MANIFEST_URL, token: null, frameId: 0, at: 20 } }
  });
  assert.deepEqual(summary.video, { kind: 'manifest', frameId: 0, manifestUrl: MANIFEST_URL, token: 'page.token' });
  assert.equal(summary.item, 'b!drive/01ITEM');
  assert.equal(summary.title, 'talk.mp4');
  assert.equal(summary.hasTranscripts, true);
  assert.equal(summary.transcriptFrameId, 0);
});

test('summarizeTab: a transcode stream in a Teams iframe belongs to the frame on its origin', () => {
  let transcode = null;
  for (const parameters of [
    { part: 'initsegment', track: 'video', quality: 'vcopy', wsd: '4', ppd: '8' },
    { part: 'mediasegment', track: 'video', quality: 'vcopy', segmentTime: '0', wsd: '4', ppd: '8' }
  ]) {
    transcode = VideoMedia.addTranscodeUrl(transcode, transcodeUrl(parameters));
  }
  transcode.at = 50;
  const state = {
    frames: {
      0: { url: 'https://teams.microsoft.com/v2/', startedAt: 1 },
      7: frame({ url: 'https://contoso.sharepoint.com/sites/team/_layouts/15/embed.aspx', startedAt: 30, hasKey: true,
        fileInfo: { spItemUrl: 'https://contoso.sharepoint.com/sites/team/_api/v2.0/drives/b!drive/items/01ITEM', displayName: 'Standup' } }),
      9: frame({ url: 'https://contoso.sharepoint.com/sites/team/_layouts/15/embed.aspx', startedAt: 20, hasKey: true,
        fileInfo: { spItemUrl: 'https://contoso.sharepoint.com/sites/team/_api/v2.0/drives/b!drive/items/01EARLIER', displayName: 'Earlier recording' } })
    },
    net: { transcode }
  };
  const summary = VideoMedia.summarizeTab(state);
  assert.equal(summary.video.kind, 'transcode');
  assert.equal(summary.video.frameId, 7);
  assert.equal(summary.video.hasKey, true);
  assert.equal(summary.video.hasAudio, false);
  assert.equal(summary.item, 'b!drive/01ITEM');
  // title and transcript come from the frame showing this video, not the earlier recording
  assert.equal(summary.title, 'Standup');
  assert.equal(summary.transcriptFrameId, 7);
});

test('summarizeTab: the stream that started last wins', () => {
  let transcode = null;
  for (const parameters of [
    { part: 'initsegment', track: 'video', quality: 'vcopy', wsd: '4', ppd: '8' },
    { part: 'mediasegment', track: 'video', quality: 'vcopy', segmentTime: '0', wsd: '4', ppd: '8' }
  ]) {
    transcode = VideoMedia.addTranscodeUrl(transcode, transcodeUrl(parameters));
  }
  const frames = { 0: frame({}) };
  const manifest = { url: MANIFEST_URL, token: 't', frameId: 0 };
  assert.equal(VideoMedia.summarizeTab({ frames, net: { manifest: Object.assign({ at: 10 }, manifest), transcode: Object.assign({ at: 20 }, transcode) } }).video.kind, 'transcode');
  assert.equal(VideoMedia.summarizeTab({ frames, net: { manifest: Object.assign({ at: 30 }, manifest), transcode: Object.assign({ at: 20 }, transcode) } }).video.kind, 'manifest');
});
