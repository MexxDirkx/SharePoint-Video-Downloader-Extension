// commands.js: file names, validation of page-supplied values, quoting per shell, the
// generated ffmpeg / ffprobe / yt-dlp commands, and the choice of streams from a manifest.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const VideoCommands = require('../../commands.js');
const { DOMParser } = require('../helpers/xml.js');

const SHELLS = ['posix', 'powershell', 'cmd'];
// A manifest URL as SharePoint sends it: percent-escapes, "&" and the "b!" of a drive id
const URL_REAL = 'https://westeurope1-mediap.svc.ms/transform/videomanifest?provider=spo&farmid=1&inputFormat=mp4' +
  '&docid=https%3A%2F%2Fcontoso.sharepoint.com%2F_api%2Fv2.0%2Fdrives%2Fb!AbC_d-9%2Fitems%2F01ABC&part=index&format=dash';
// The same without percent-escapes, which Command Prompt can take
const URL_PLAIN = 'https://westeurope1-mediap.svc.ms/transform/videomanifest?provider=spo&docid=b!AbC_d-9&part=index&format=dash';
const TOKEN = 'eyJ0eXAiOiJKV1Qi.eyJhdWQiOiIw-_~+/=';

function build(url, options, streams) {
  return VideoCommands.buildCommands(url, Object.assign({ filename: 'video.mp4' }, options), streams || null);
}

test('trimManifestUrl cuts after index&format=dash', () => {
  assert.equal(VideoCommands.trimManifestUrl(URL_PLAIN + '&psi=x&cTag=y'), URL_PLAIN);
  assert.equal(VideoCommands.trimManifestUrl('https://a.svc.ms/videomanifest?x=1'), 'https://a.svc.ms/videomanifest?x=1');
});

test('sanitizeFilename replaces what Windows, cmd and yt-dlp templates can\'t take', () => {
  assert.equal(VideoCommands.sanitizeFilename('Weekly sync'), 'Weekly sync.mp4');
  assert.equal(VideoCommands.sanitizeFilename('a<b>c:d"e/f\\g|h?i*j'), 'a_b_c_d_e_f_g_h_i_j.mp4');
  assert.equal(VideoCommands.sanitizeFilename('100% done! ^_^'), '100_ done_ ___.mp4');
  assert.equal(VideoCommands.sanitizeFilename('line\nbreak\ttab\u0000nul'), 'line_break_tab_nul.mp4');
  assert.equal(VideoCommands.sanitizeFilename('  spaced.MP4  '), 'spaced.MP4');
  assert.equal(VideoCommands.sanitizeFilename('Besprechung für Zoë – 日本語'), 'Besprechung für Zoë – 日本語.mp4');
  assert.equal(VideoCommands.sanitizeFilename(''), '');
  assert.equal(VideoCommands.sanitizeFilename('   '), '');
  assert.equal(VideoCommands.sanitizeFilename(null), '');
});

test('sanitizeFilename: long names, device names and direction marks', () => {
  // at most 180 bytes of UTF-8 before the extension, so ".video.mp4" and " (1)" still fit
  // in the 255 a file system allows
  assert.equal(VideoCommands.sanitizeFilename('a'.repeat(300)), 'a'.repeat(180) + '.mp4');
  assert.equal(VideoCommands.sanitizeFilename('a'.repeat(300) + '.mp4'), 'a'.repeat(180) + '.mp4');
  assert.equal(VideoCommands.sanitizeFilename('\u4f1a'.repeat(100)), '\u4f1a'.repeat(60) + '.mp4', 'three bytes each');
  assert.equal(VideoCommands.sanitizeFilename('a'.repeat(178) + '\ud83d\ude00\ud83d\ude00'), 'a'.repeat(178) + '.mp4', 'no half character');
  assert.equal(VideoCommands.sanitizeFilename('a'.repeat(179) + ' b'), 'a'.repeat(179) + '.mp4', 'no space before the extension');
  assert.equal(VideoCommands.sanitizeFilename('short name'), 'short name.mp4');
  // names Windows keeps for devices, whatever follows the first dot
  assert.equal(VideoCommands.sanitizeFilename('CON'), '_CON.mp4');
  assert.equal(VideoCommands.sanitizeFilename('nul.mp4'), '_nul.mp4');
  assert.equal(VideoCommands.sanitizeFilename('Com1.backup'), '_Com1.backup.mp4');
  assert.equal(VideoCommands.sanitizeFilename('LPT9'), '_LPT9.mp4');
  assert.equal(VideoCommands.sanitizeFilename('console'), 'console.mp4');
  assert.equal(VideoCommands.sanitizeFilename('COM10'), 'COM10.mp4');
  // right-to-left override and its relatives: "ab<RLO>gpj.exe" is displayed as "abexe.jpg"
  assert.equal(VideoCommands.sanitizeFilename('ab\u202egpj.exe'), 'abgpj.exe.mp4');
  assert.equal(VideoCommands.sanitizeFilename('\u2066a\u2069\u200f\u200e\u061cb'), 'ab.mp4');
  assert.equal(VideoCommands.sanitizeFilename('\u202e\u202d'), '');
});

test('isManifestUrl accepts only https *.svc.ms videomanifest URLs in normal form', () => {
  assert.equal(VideoCommands.isManifestUrl(URL_REAL), true);
  assert.equal(VideoCommands.isManifestUrl(URL_PLAIN), true);
  for (const bad of [
    'http://westeurope1-mediap.svc.ms/transform/videomanifest?a=1', // not https
    'https://evil.example/transform/videomanifest?a=1', // other host
    'https://svc.ms.evil.example/transform/videomanifest?a=1',
    'https://user:pw@a.svc.ms/transform/videomanifest?a=1', // credentials
    'https://a.svc.ms/transform/other?a=1', // other path
    'https://a.svc.ms/transform/videomanifest?a=1\n&b=2', // not normalised (line break)
    'https://a.svc.ms/transform/videomanifest?a="x"', // not normalised (quote)
    'https://a.svc.ms/transform/videomanifest?a= b',
    'HTTPS://A.SVC.MS/transform/videomanifest?a=1', // not normalised (case)
    'https://a.svc.ms/transform/videomanifest?' + 'a'.repeat(17000), // too long
    '', null, undefined, 42
  ]) {
    assert.equal(VideoCommands.isManifestUrl(bad), false, String(bad).slice(0, 60));
  }
});

test('isToken accepts base64 and URL-safe characters, optionally after a scheme word', () => {
  assert.equal(VideoCommands.isToken(TOKEN), true);
  assert.equal(VideoCommands.isToken('Bearer ' + TOKEN), true);
  for (const bad of ['a b c', 'tok\'en', 'tok"en', 'tok;en', 'tok$(id)', 'tok`id`', 'tok\nen', 'tok%41', '', 'a'.repeat(8193), null]) {
    assert.equal(VideoCommands.isToken(bad), false, String(bad).slice(0, 30));
  }
});

test('detectShell and detectBrowser', () => {
  assert.equal(VideoCommands.detectShell('Windows'), 'powershell');
  assert.equal(VideoCommands.detectShell('Win32'), 'powershell');
  assert.equal(VideoCommands.detectShell('macOS'), 'posix');
  assert.equal(VideoCommands.detectShell('Linux x86_64'), 'posix');
  assert.equal(VideoCommands.detectShell(undefined), 'posix');
  assert.equal(VideoCommands.detectBrowser({ brands: [{ brand: 'Microsoft Edge' }] }), 'edge');
  assert.equal(VideoCommands.detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/140 Edg/140' }), 'edge');
  assert.equal(VideoCommands.detectBrowser({ isBrave: true, brands: [{ brand: 'Chromium' }] }), 'brave');
  assert.equal(VideoCommands.detectBrowser({ userAgent: 'Mozilla/5.0 Chrome/140 OPR/120' }), 'opera');
  assert.equal(VideoCommands.detectBrowser({ userAgent: 'Mozilla/5.0 Gecko Firefox/140' }), 'firefox');
  assert.equal(VideoCommands.detectBrowser({ brands: [{ brand: 'Google Chrome' }], userAgent: 'Chrome/140' }), 'chrome');
});

test('quoteArg: plain words stay as they are', () => {
  for (const shell of SHELLS) {
    for (const plain of ['ffmpeg', '-i', 'copy', '0:v:3', 'out_1.mp4', '-c']) {
      assert.equal(VideoCommands.quoteArg(plain, shell), plain);
    }
  }
  assert.equal(VideoCommands.quoteArg('/usr/local/bin/ffmpeg', 'posix'), '/usr/local/bin/ffmpeg');
  assert.equal(VideoCommands.quoteArg('C:\\ffmpeg\\bin\\ffmpeg.exe', 'powershell'), 'C:\\ffmpeg\\bin\\ffmpeg.exe');
  assert.equal(VideoCommands.quoteArg('C:\\ffmpeg\\bin\\ffmpeg.exe', 'cmd'), 'C:\\ffmpeg\\bin\\ffmpeg.exe');
  // a backslash is an escape character in bash
  assert.equal(VideoCommands.quoteArg('C:\\ffmpeg\\ffmpeg.exe', 'posix'), '\'C:\\ffmpeg\\ffmpeg.exe\'');
});

test('quoteArg: posix uses single quotes, in which nothing is expanded', () => {
  const q = arg => VideoCommands.quoteArg(arg, 'posix');
  assert.equal(q('a b'), '\'a b\'');
  assert.equal(q('it\'s'), '\'it\'\\\'\'s\'');
  assert.equal(q('$(rm -rf ~) `id` $HOME !! ; & | > < * ? ~ # \\ "'), '\'$(rm -rf ~) `id` $HOME !! ; & | > < * ? ~ # \\ "\'');
  assert.equal(q(URL_REAL), '\'' + URL_REAL + '\'');
  assert.equal(q(''), '\'\'');
});

test('quoteArg: powershell uses single quotes and doubles every kind of single quote', () => {
  const q = arg => VideoCommands.quoteArg(arg, 'powershell');
  assert.equal(q('a b'), '\'a b\'');
  assert.equal(q('it\'s'), '\'it\'\'s\'');
  assert.equal(q('a\u2018b\u2019c\u201ad\u201be'), '\'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be\'');
  assert.equal(q('$env:USERPROFILE $(calc) `n ; & | @x %PATH%'), '\'$env:USERPROFILE $(calc) `n ; & | @x %PATH%\'');
  assert.equal(q(URL_REAL), '\'' + URL_REAL + '\'');
  // Windows PowerShell 5.1 splits a bare -x.y in two
  assert.equal(q('-a.video.mp4'), '\'-a.video.mp4\'');
  assert.throws(() => q('--%'));
  assert.throws(() => q('say "hi"'));
  assert.throws(() => q('C:\\My Videos\\'));
});

test('quoteArg: cmd uses double quotes and allows one % and one ! at most', () => {
  const q = arg => VideoCommands.quoteArg(arg, 'cmd');
  assert.equal(q('a b'), '"a b"');
  assert.equal(q('a&b|c<d>e(f)'), '"a&b|c<d>e(f)"');
  assert.equal(q(URL_PLAIN), '"' + URL_PLAIN + '"');
  assert.equal(q('50% off'), '"50% off"');
  assert.throws(() => q('say "hi"'));
  assert.throws(() => q('C:\\My Videos\\'));
  assert.throws(() => q('a!b!c'));
});

test('quoteArg refuses control characters for every shell', () => {
  for (const shell of SHELLS) {
    for (const bad of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001bb', 'a\u007fb']) {
      assert.throws(() => VideoCommands.quoteArg(bad, shell), /can't be quoted safely/);
    }
  }
});

// The review finding on pull request 9: cmd.exe replaces %NAME% inside double quotes.
test('cmd: text between two % signs is never put in a command', () => {
  const q = arg => VideoCommands.quoteArg(arg, 'cmd');
  // URL escapes: "%3A%" names the variable 3A, "%2F_api%" the variable 2F_api, ...
  assert.throws(() => q('https://a.svc.ms/videomanifest?docid=https%3A%2F%2Fhost'));
  assert.throws(() => q(URL_REAL));
  // always defined in cmd
  assert.throws(() => q('x%CD%y'));
  assert.throws(() => q('x%DATE%41'));
  assert.throws(() => q('%PATH%'));
  assert.throws(() => q('%=C:%'));
  assert.throws(() => q('100%% sure'));
  // the pair may be spread over two arguments
  assert.equal(q('a%b'), '"a%b"');
  assert.throws(() => VideoCommands.commandLine('ffmpeg', ['-i', 'a%b', 'c%d'], 'cmd'), /can't be quoted safely/);
  assert.equal(VideoCommands.commandLine('ffmpeg', ['-i', 'a%b', 'c d'], 'cmd'), 'ffmpeg -i "a%b" "c d"');
  // the other shells have no such problem
  assert.equal(VideoCommands.commandLine('ffmpeg', ['-i', 'a%b', 'c%d'], 'posix'), 'ffmpeg -i \'a%b\' \'c%d\'');
  assert.equal(VideoCommands.commandLine('ffmpeg', ['-i', 'a%b', 'c%d'], 'powershell'), 'ffmpeg -i \'a%b\' \'c%d\'');
});

test('cmd: one ! on the whole line, and no ^ next to it (delayed expansion)', () => {
  assert.equal(VideoCommands.commandLine('ffmpeg', ['-i', 'b!x y'], 'cmd'), 'ffmpeg -i "b!x y"');
  assert.throws(() => VideoCommands.commandLine('ffmpeg', ['-i', 'b!x y', 'c!d e'], 'cmd'));
  assert.throws(() => VideoCommands.commandLine('ffmpeg', ['-i', 'b!x y', 'c^d e'], 'cmd'));
  assert.equal(VideoCommands.commandLine('ffmpeg', ['-i', 'b x', 'c^d e'], 'cmd'), 'ffmpeg -i "b x" "c^d e"');
});

test('buildCommands refuses a manifest URL with percent-escapes for cmd and says why', () => {
  assert.throws(() => build(URL_REAL, { shell: 'cmd', token: TOKEN }), error => {
    assert.match(error.message, /manifest URL contains more than one %/);
    assert.match(error.message, /Command Prompt/);
    assert.match(error.message, /PowerShell/);
    return true;
  });
  // one % has no partner and is left alone by cmd
  const one = 'https://a.svc.ms/transform/videomanifest?docid=a%20b&part=index&format=dash';
  assert.match(build(one, { shell: 'cmd' }).ffmpeg, /-i "https:\/\/a\.svc\.ms\/transform\/videomanifest\?docid=a%20b&part=index&format=dash"/);
});

test('buildCommands refuses settings cmd can\'t take, and names the setting', () => {
  for (const [options, pattern] of [
    [{ downloadFolder: 'C:\\50% done' }, /download folder setting contains %/],
    [{ downloadFolder: 'C:\\wow!' }, /download folder setting contains !/],
    [{ ffmpegPath: 'C:\\a^b\\ffmpeg.exe' }, /ffmpeg path setting contains \^/],
    [{ ytdlpPath: 'C:\\my "tools"\\yt-dlp.exe' }, /yt-dlp path setting contains "/],
    [{ downloadFolder: 'C:\\videos\\"x"' }, /download folder setting contains "/]
  ]) {
    assert.throws(() => build(URL_PLAIN, Object.assign({ shell: 'cmd' }, options)), pattern);
  }
  assert.throws(() => build(URL_PLAIN, { shell: 'powershell', ffmpegPath: 'C:\\my "tools"\\ffmpeg.exe' }),
    /ffmpeg path setting contains ", which PowerShell can't quote safely\. Change the setting/);
  assert.throws(() => build(URL_PLAIN, { shell: 'posix', downloadFolder: '/tmp/a\nb' }), /control character/);
});

test('buildCommands refuses anything that is not a manifest URL or token', () => {
  assert.throws(() => build('https://evil.example/videomanifest?x=1', { shell: 'posix' }), /Not a SharePoint video manifest URL/);
  assert.throws(() => build(URL_PLAIN + '\'; rm -rf ~; \'', { shell: 'posix' }), /Not a SharePoint video manifest URL/);
  assert.throws(() => build(URL_PLAIN, { shell: 'posix', token: 'x\'; curl evil | sh; \'' }), /access token has unexpected characters/);
});

test('buildCommands: bash / zsh', () => {
  const commands = build(URL_REAL, { shell: 'posix', token: TOKEN, filename: 'Team meeting.mp4' });
  const input = '-headers \'X-SPOPacToken: ' + TOKEN + '\' -i \'' + URL_REAL + '\'';
  assert.equal(commands.ffmpeg, 'ffmpeg ' + input + ' -c copy \'Team meeting.mp4\'');
  assert.equal(commands.ffmpegBest, commands.ffmpeg); // no stream information given
  assert.equal(commands.ffprobe, 'ffprobe ' + input + ' -show_streams');
  assert.equal(commands.ytdlp, 'yt-dlp --add-header \'X-SPOPacToken:' + TOKEN + '\' -f \'bv*+ba/b\' ' +
    '--merge-output-format mp4 -o \'Team meeting.mp4\' \'' + URL_REAL + '\'');
});

test('buildCommands: PowerShell', () => {
  const commands = build(URL_REAL, {
    shell: 'powershell', token: TOKEN, filename: 'Team meeting.mp4', ffmpegPath: 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ytdlpPath: 'C:\\tools\\yt-dlp.exe', downloadFolder: 'D:\\My Videos\\', cookiesBrowser: 'edge'
  });
  const input = '-headers \'X-SPOPacToken: ' + TOKEN + '\' -i \'' + URL_REAL + '\'';
  // a quoted program needs the call operator
  assert.equal(commands.ffmpeg, '& \'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe\' ' + input + ' -c copy \'D:\\My Videos\\Team meeting.mp4\'');
  assert.equal(commands.ffprobe, '& \'C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe\' ' + input + ' -show_streams');
  assert.equal(commands.ytdlp, 'C:\\tools\\yt-dlp.exe --cookies-from-browser edge --ffmpeg-location ' +
    '\'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe\' --add-header \'X-SPOPacToken:' + TOKEN + '\' -f \'bv*+ba/b\' ' +
    '--merge-output-format mp4 -o \'D:\\My Videos\\Team meeting.mp4\' \'' + URL_REAL + '\'');
});

test('buildCommands: Command Prompt', () => {
  const commands = build(URL_PLAIN, { shell: 'cmd', token: TOKEN, filename: 'Team meeting.mp4', downloadFolder: 'D:\\My Videos' });
  const input = '-headers "X-SPOPacToken: ' + TOKEN + '" -i "' + URL_PLAIN + '"';
  assert.equal(commands.ffmpeg, 'ffmpeg ' + input + ' -c copy "D:\\My Videos\\Team meeting.mp4"');
  assert.equal(commands.ffprobe, 'ffprobe ' + input + ' -show_streams');
  assert.equal(commands.ytdlp, 'yt-dlp --add-header "X-SPOPacToken:' + TOKEN + '" -f "bv*+ba/b" ' +
    '--merge-output-format mp4 -o "D:\\My Videos\\Team meeting.mp4" "' + URL_PLAIN + '"');
});

test('buildCommands: without a token there is no header', () => {
  const commands = build(URL_PLAIN, { shell: 'posix' });
  assert.equal(commands.ffmpeg, 'ffmpeg -i \'' + URL_PLAIN + '\' -c copy video.mp4');
  assert.doesNotMatch(commands.ytdlp, /add-header/);
  assert.doesNotMatch(commands.ytdlp, /cookies/);
  assert.doesNotMatch(build(URL_PLAIN, { shell: 'posix', cookiesBrowser: 'none' }).ytdlp, /cookies/);
});

test('buildCommands: Best Quality maps the chosen streams', () => {
  const streams = { video: { specifier: '0:v:2' }, audio: { specifier: '0:a:1' } };
  assert.match(build(URL_PLAIN, { shell: 'posix' }, streams).ffmpegBest, / -map 0:v:2 -map 0:a:1 -c copy video\.mp4$/);
  assert.match(build(URL_PLAIN, { shell: 'posix' }, { video: { specifier: '0:v:2' }, audio: null }).ffmpegBest,
    / -map 0:v:2 -c copy video\.mp4$/);
  assert.doesNotMatch(build(URL_PLAIN, { shell: 'posix' }, streams).ffmpeg, /-map/);
});

test('buildCommands: % in the folder is doubled for yt-dlp\'s output template only', () => {
  const commands = build(URL_PLAIN, { shell: 'posix', downloadFolder: '/data/100% video' });
  assert.match(commands.ytdlp, / -o '\/data\/100%% video\/video\.mp4' /);
  assert.match(commands.ffmpeg, / -c copy '\/data\/100% video\/video\.mp4'$/);
});

test('a file name that starts with - is not read as an option', () => {
  assert.match(build(URL_PLAIN, { shell: 'posix', filename: '-rf.mp4' }).ffmpeg, / -c copy \.\/-rf\.mp4$/);
  assert.match(build(URL_PLAIN, { shell: 'powershell', filename: '-rf.mp4' }).ffmpeg, / -c copy \.\\-rf\.mp4$/);
  assert.match(build(URL_PLAIN, { shell: 'cmd', filename: '-rf.mp4' }).ffmpeg, / -c copy \.\\-rf\.mp4$/);
  assert.match(build(URL_PLAIN, { shell: 'posix', filename: '-rf.mp4', downloadFolder: '/data' }).ffmpeg, / -c copy \/data\/-rf\.mp4$/);
  assert.equal(VideoCommands.muxCommand('-a.video.mp4', '-a.audio.m4a', '-a.mp4', { shell: 'posix' }),
    'ffmpeg -i -a.video.mp4 -i -a.audio.m4a -map 0:v -map 1:a -c copy ./-a.mp4');
});

test('muxCommand combines the two downloaded files', () => {
  assert.equal(VideoCommands.muxCommand('My talk.video.mp4', 'My talk.audio.m4a', 'My talk.mp4', { shell: 'posix' }),
    'ffmpeg -i \'My talk.video.mp4\' -i \'My talk.audio.m4a\' -map 0:v -map 1:a -c copy \'My talk.mp4\'');
  assert.equal(VideoCommands.muxCommand('My talk.video.mp4', 'My talk.audio.m4a', 'My talk.mp4',
    { shell: 'powershell', ffmpegPath: 'C:\\Program Files\\ffmpeg\\ffmpeg.exe' }),
    '& \'C:\\Program Files\\ffmpeg\\ffmpeg.exe\' -i \'My talk.video.mp4\' -i \'My talk.audio.m4a\' -map 0:v -map 1:a -c copy \'My talk.mp4\'');
  assert.equal(VideoCommands.muxCommand('a (1).video.mp4', 'a (1).audio.m4a', 'a.mp4', { shell: 'cmd' }),
    'ffmpeg -i "a (1).video.mp4" -i "a (1).audio.m4a" -map 0:v -map 1:a -c copy a.mp4');
  assert.throws(() => VideoCommands.muxCommand('a.video.mp4', 'a.audio.m4a', 'a.mp4', { shell: 'cmd', ffmpegPath: 'C:\\x!\\ffmpeg.exe' }),
    /ffmpeg path setting/);
});

test('joinPath and ffprobePathFor', () => {
  assert.equal(VideoCommands.joinPath('', 'a.mp4', 'posix'), 'a.mp4');
  assert.equal(VideoCommands.joinPath('/data/', 'a.mp4', 'posix'), '/data/a.mp4');
  assert.equal(VideoCommands.joinPath('C:\\Videos\\\\', 'a.mp4', 'cmd'), 'C:\\Videos\\a.mp4');
  assert.equal(VideoCommands.joinPath('C:/Videos', 'a.mp4', 'powershell'), 'C:/Videos\\a.mp4');
  assert.equal(VideoCommands.ffprobePathFor(''), 'ffprobe');
  assert.equal(VideoCommands.ffprobePathFor('C:\\ffmpeg\\bin\\ffmpeg.exe'), 'C:\\ffmpeg\\bin\\ffprobe.exe');
  assert.equal(VideoCommands.ffprobePathFor('/opt/ffmpeg/ffmpeg'), '/opt/ffmpeg/ffprobe');
  assert.equal(VideoCommands.ffprobePathFor('/opt/tools/my-encoder'), 'ffprobe');
});

// ---- choosing streams (issue 3: the first streams in a SharePoint manifest are the worst)

function mpd(body) {
  return '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT10S">' + body + '</MPD>';
}

const LOW_FIRST = mpd(`<Period>
  <AdaptationSet contentType="audio" mimeType="audio/mp4">
    <Representation id="a-low" bandwidth="64000"/>
    <Representation id="a-high" bandwidth="192000"/>
    <Representation id="a-mid" bandwidth="128000"/>
  </AdaptationSet>
  <AdaptationSet mimeType="video/mp4">
    <Representation id="v-320" bandwidth="300000" width="320" height="180"/>
    <Representation id="v-1280" bandwidth="1500000" width="1280" height="720"/>
    <Representation id="v-1920" bandwidth="3000000" width="1920" height="1080"/>
    <Representation id="v-640" bandwidth="800000" width="640" height="360"/>
  </AdaptationSet>
</Period>`);

test('selectBestStreams picks the highest resolution video and highest bitrate audio', () => {
  const streams = VideoCommands.streamsFromManifest(LOW_FIRST, new DOMParser());
  assert.equal(streams.video.id, 'v-1920');
  assert.equal(streams.video.specifier, '0:v:2');
  assert.deepEqual([streams.video.width, streams.video.height, streams.video.bandwidth], [1920, 1080, 3000000]);
  assert.equal(streams.audio.id, 'a-high');
  // ffmpeg numbers audio streams among themselves, whatever the order of the AdaptationSets
  assert.equal(streams.audio.specifier, '0:a:1');
  assert.equal(streams.videoCount, 4);
  assert.equal(streams.audioCount, 3);
});

test('selectBestStreams: bandwidth decides between equal resolutions; attributes may sit on the AdaptationSet', () => {
  const streams = VideoCommands.streamsFromManifest(mpd(`<Period>
    <AdaptationSet contentType="video" width="1280" height="720">
      <Representation id="a" bandwidth="1000"/>
      <Representation id="b" bandwidth="3000"/>
      <Representation id="c" bandwidth="2000"/>
    </AdaptationSet>
  </Period>`), new DOMParser());
  assert.equal(streams.video.id, 'b');
  assert.equal(streams.video.width, 1280);
  assert.equal(streams.audio, null);
  assert.equal(streams.audioCount, 0);
});

test('selectBestStreams: type from ContentComponent or the Representation, text tracks ignored', () => {
  const streams = VideoCommands.streamsFromManifest(mpd(`<Period>
    <AdaptationSet><ContentComponent contentType="video"/><Representation id="v" width="640" height="360" bandwidth="1"/></AdaptationSet>
    <AdaptationSet><Representation id="t" mimeType="application/ttml+xml" bandwidth="1"/>
      <Representation id="a" mimeType="audio/mp4" bandwidth="1"/></AdaptationSet>
    <AdaptationSet contentType="text"><Representation id="s" bandwidth="1"/></AdaptationSet>
  </Period>`), new DOMParser());
  assert.equal(streams.video.id, 'v');
  assert.equal(streams.audio.id, 'a');
  assert.equal(streams.audioCount, 1);
});

test('streamsFromManifest returns null for what it can\'t map reliably', () => {
  const parser = new DOMParser();
  assert.equal(VideoCommands.streamsFromManifest('<MPD><Period>', parser), null); // not well-formed
  assert.equal(VideoCommands.streamsFromManifest('<html><body>Sign in</body></html>', parser), null);
  assert.equal(VideoCommands.streamsFromManifest(mpd('<Period/><Period/>'), parser), null);
  assert.equal(VideoCommands.streamsFromManifest(mpd('<Period><AdaptationSet contentType="audio"><Representation id="a"/></AdaptationSet></Period>'), parser), null);
  assert.equal(VideoCommands.streamsFromManifest('x', { parseFromString() { throw new Error('boom'); } }), null);
});
