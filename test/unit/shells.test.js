// Runs generated command lines in real shells and checks that the program receives exactly
// the arguments that went in. bash and sh are used when installed; Command Prompt and
// Windows PowerShell when they can be started (on Windows, or from WSL). Shells that are
// not there are skipped.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const VideoCommands = require('../../commands.js');

const URL_REAL = 'https://westeurope1-mediap.svc.ms/transform/videomanifest?provider=spo&farmid=1&inputFormat=mp4' +
  '&docid=https%3A%2F%2Fcontoso.sharepoint.com%2F_api%2Fv2.0%2Fdrives%2Fb!AbC_d-9%2Fitems%2F01ABC&part=index&format=dash';
const URL_PLAIN = 'https://westeurope1-mediap.svc.ms/transform/videomanifest?provider=spo&docid=b!AbC_d-9&part=index&format=dash';

// Arguments a shell could change if they were quoted wrongly
const ARGUMENTS = [
  'plain',
  'two words',
  '',
  URL_REAL,
  URL_PLAIN,
  'X-SPOPacToken: eyJ0eXAi.eyJhdWQi-_~+/=',
  'it\'s',
  '\'\'',
  '$HOME ${PATH} $(echo hacked) `echo hacked`',
  '$env:USERPROFILE @args $(1+1)',
  'a;b & c | d > e < f',
  '(x) [y] {z}',
  '* ? ~ # =x',
  'b!abc',
  'bang !! and !$',
  '50% off',
  '%PATH%',
  '%CD% and %DATE%',
  'caret^here',
  'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  '/data/My Videos/out.mp4',
  '-a.video.mp4',
  '--flag=value',
  'bv*+ba/b',
  'comma,semi;equals=',
  'back`tick'
];

function acceptedBy(shell) {
  return ARGUMENTS.filter(arg => {
    try {
      VideoCommands.quoteArg(arg, shell);
      return true;
    } catch (e) {
      return false;
    }
  });
}

// ---- bash, sh

const PRINT_ARGV = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';

function posixShells() {
  return ['bash', 'sh', 'zsh'].filter(shell => spawnSync(shell, ['-c', 'exit 0']).status === 0);
}

for (const shell of ['bash', 'sh', 'zsh']) {
  const available = posixShells().includes(shell);
  test(shell + ' passes every argument through unchanged', { skip: !available && shell + ' is not installed' }, () => {
    const args = acceptedBy('posix');
    assert.equal(args.length, ARGUMENTS.length, 'posix quoting takes every argument');
    const line = VideoCommands.commandLine(process.execPath, ['-e', PRINT_ARGV, '--'].concat(args), 'posix');
    const result = spawnSync(shell, ['-c', line], { encoding: 'utf8' });
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), args);
  });
}

test('bash with history expansion on leaves "!" alone', { skip: !posixShells().includes('bash') && 'bash is not installed' }, () => {
  const args = ['b!abc', 'bang !! and !$', URL_REAL];
  const line = VideoCommands.commandLine(process.execPath, ['-e', PRINT_ARGV, '--'].concat(args), 'posix');
  const run = text => spawnSync('bash', [], { input: 'unset HISTFILE\nset -o history -H\n' + text + '\n', encoding: 'utf8',
    env: Object.assign({}, process.env, { HISTFILE: '/dev/null' }) });
  assert.deepEqual(JSON.parse(run(line).stdout), args);
  // what double quotes would have done
  assert.match(run('echo "b!abc"').stderr, /event not found/);
});

// ---- Command Prompt and Windows PowerShell

function findProgram(candidates, args) {
  return candidates.find(candidate => {
    try {
      return spawnSync(candidate, args, { timeout: 20000, cwd: windowsCwd() }).status === 0;
    } catch (e) {
      return false;
    }
  }) || null;
}

// A folder Windows programs can start in (from WSL, a Linux path is not one)
function windowsCwd() {
  return process.platform === 'win32' ? undefined : fs.existsSync('/mnt/c/Windows') ? '/mnt/c/Windows' : undefined;
}

const cmdExe = findProgram([process.env.ComSpec, 'cmd.exe', '/mnt/c/Windows/System32/cmd.exe'].filter(Boolean), ['/d', '/c', 'exit 0']);
const powershellExe = findProgram(['powershell.exe', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
  ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']);

// A program that prints its arguments, one "ARG<code,code,...>" line each, without needing a
// script file: Windows PowerShell with a command that ends in "#", so that the arguments
// after it are a comment to PowerShell but still arguments of the process.
const PRINTER = '[Environment]::GetCommandLineArgs()|Select-Object -Skip 4|ForEach-Object{\'ARG<\'+(([int[]][char[]]$_) -join \',\')+\'>\'} #';

function printerLine(args, shell) {
  return VideoCommands.commandLine('powershell.exe', ['-NoProfile', '-Command', PRINTER].concat(args), shell);
}

function printedArgs(output) {
  return (output.match(/^ARG<[\d,]*>/gm) || []).map(line =>
    String.fromCharCode(...line.slice(4, -1).split(',').filter(Boolean).map(Number)));
}

// Feed lines to cmd.exe the way a terminal does (not as a batch file, where % works differently)
function runCmd(lines, delayedExpansion) {
  const result = spawnSync(cmdExe, ['/d', delayedExpansion ? '/v:on' : '/v:off'],
    { input: lines.concat('exit').join('\r\n') + '\r\n', encoding: 'latin1', cwd: windowsCwd(), timeout: 120000 });
  return result.stdout;
}

const noWindows = !(cmdExe && powershellExe) && 'cmd.exe and powershell.exe are not available';

for (const delayedExpansion of [false, true]) {
  test('Command Prompt passes every accepted argument through unchanged' + (delayedExpansion ? ' (delayed expansion on)' : ''),
    { skip: noWindows }, () => {
      // No empty argument: cmd passes "" on, but the printer's own command line doesn't show it.
      // One argument per line, because a cmd line may hold one % and one ! in total.
      const args = acceptedBy('cmd').filter(arg => arg !== '');
      assert.ok(args.includes('50% off') && args.includes('b!abc') && args.includes(URL_PLAIN));
      const lines = [];
      args.forEach((arg, i) => lines.push('echo CASE ' + i, printerLine([arg], 'cmd')));
      const output = runCmd(lines, delayedExpansion);
      const blocks = output.split(/^CASE \d+\r?$/m).slice(1);
      assert.equal(blocks.length, args.length);
      args.forEach((arg, i) => assert.deepEqual(printedArgs(blocks[i]), [arg], 'argument ' + JSON.stringify(arg)));
    });
}

test('Command Prompt does change what quoteArg refuses', { skip: noWindows }, () => {
  // Why the rules in quoteArg exist: cmd expands these inside double quotes.
  for (const refused of ['%CD% and %DATE%', '%PATH%', URL_REAL]) {
    assert.throws(() => VideoCommands.quoteArg(refused, 'cmd'));
  }
  const output = runCmd([
    'set "3A=CHANGED"',
    'echo CASE',
    'powershell.exe -NoProfile -Command "' + PRINTER + '" "x%CD%y" "https%3A%2F%2Fhost"'
  ], false);
  const [cd, url] = printedArgs(output.split(/^CASE\r?$/m)[1]);
  assert.match(cd, /^x[A-Za-z]:\\.*y$/, 'cmd replaced %CD% by the current folder');
  assert.equal(url, 'httpsCHANGED2F%2Fhost', 'cmd replaced %3A% by the variable 3A');
});

test('Windows PowerShell passes every accepted argument through unchanged', { skip: noWindows }, () => {
  // Windows PowerShell 5.1 drops an empty argument for a program; no command has one
  const args = acceptedBy('powershell').filter(arg => arg !== '');
  assert.ok(args.includes(URL_REAL) && args.includes('%CD% and %DATE%') && args.includes('it\'s'));
  const line = printerLine(args, 'powershell');
  // -EncodedCommand takes the line as UTF-16, so nothing depends on the console's code page
  const result = spawnSync(powershellExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(line, 'utf16le').toString('base64')], { encoding: 'latin1', cwd: windowsCwd(), timeout: 120000 });
  assert.deepEqual(printedArgs(result.stdout), args);
});

test('Windows PowerShell: typographic quotes do not end the string', { skip: noWindows }, () => {
  const args = ['it\u2019s', '\u2018quoted\u2019 ; Write-Output hacked', 'low\u201aquote\u201b'];
  const line = printerLine(args, 'powershell');
  const result = spawnSync(powershellExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(line, 'utf16le').toString('base64')], { encoding: 'latin1', cwd: windowsCwd(), timeout: 120000 });
  assert.deepEqual(printedArgs(result.stdout), args);
  assert.doesNotMatch(result.stdout, /^hacked/m);
});
