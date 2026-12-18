// Starts Chromium with the extension loaded and the mock SharePoint (mock-sharepoint.js)
// behind the real host names, and gives the tests what a user has: the video page, the
// extension's popup, the panel the extension adds to the page, and the Downloads folder.
//
// Needs the playwright-core package (npm install) and a Chromium it can drive: the one
// `npx playwright-core install chromium` downloads, or the path in SPVD_CHROMIUM.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mock = require('./mock-sharepoint.js');

const ROOT = path.join(__dirname, '../..');

// Why the end-to-end tests can't run here, or null
function missing() {
  try {
    require.resolve('playwright-core');
  } catch (e) {
    return 'playwright-core is not installed (run npm install)';
  }
  if (!chromiumPath()) return 'no Chromium found (run npx playwright-core install chromium, or set SPVD_CHROMIUM)';
  if (spawnSync('openssl', ['version']).status !== 0) return 'openssl is not installed (it makes the test server\'s certificate)';
  return null;
}

function chromiumPath() {
  if (process.env.SPVD_CHROMIUM) return fs.existsSync(process.env.SPVD_CHROMIUM) ? process.env.SPVD_CHROMIUM : null;
  try {
    const own = require('playwright-core').chromium.executablePath();
    if (own && fs.existsSync(own)) return own;
  } catch (e) { /* fall through */ }
  // Another build that Playwright installed earlier
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === 'win32' ?
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright') : process.platform === 'darwin' ?
    path.join(os.homedir(), 'Library/Caches/ms-playwright') : path.join(os.homedir(), '.cache/ms-playwright'));
  const candidates = [];
  try {
    for (const build of fs.readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()) {
      for (const relative of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']) {
        candidates.push(path.join(cache, build, relative));
      }
    }
  } catch (e) { /* no cache folder */ }
  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

// The files the browser loads as the extension: what manifest.json refers to, without the
// tests and the repository around them
function copyExtension(to) {
  fs.mkdirSync(path.join(to, 'images'), { recursive: true });
  for (const name of fs.readdirSync(ROOT)) {
    if (/\.(js|html|json)$/.test(name) && !/^package(-lock)?\.json$/.test(name)) fs.copyFileSync(path.join(ROOT, name), path.join(to, name));
  }
  for (const name of fs.readdirSync(path.join(ROOT, 'images'))) {
    fs.copyFileSync(path.join(ROOT, 'images', name), path.join(to, 'images', name));
  }
}

// options: { bigMegabytes } for the mock server, { deviceScaleFactor } for the browser
async function launch(options) {
  const { chromium } = require('playwright-core');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spvd-e2e-'));
  const extension = path.join(directory, 'extension');
  const downloads = path.join(directory, 'downloads');
  fs.mkdirSync(downloads);
  copyExtension(extension);
  const server = await mock.start(Object.assign({ extensionFiles: extension }, options));
  const hosts = ['*.sharepoint.com', '*.svc.ms', 'teams.microsoft.com'].map(host => 'MAP ' + host + ' 127.0.0.1:' + server.port).join(', ');
  const context = await chromium.launchPersistentContext(path.join(directory, 'profile'), {
    executablePath: chromiumPath(),
    headless: process.env.SPVD_HEADED ? false : true,
    acceptDownloads: true,
    downloadsPath: downloads,
    viewport: { width: 1100, height: 700 },
    deviceScaleFactor: (options && options.deviceScaleFactor) || 1,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--host-resolver-rules=' + hosts,
      '--ignore-certificate-errors'
    ]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 30000 });
  const extensionId = new URL(worker.url()).host;

  // A video page, as the user opens it
  // options.teams: the page as Teams shows it, in a frame
  let opened = 0;
  async function openVideo(name, options) {
    const page = await context.newPage();
    // a number in the address tells this tab from others with the same video
    await page.goto((options && options.teams ? mock.teamsUrl(name) : mock.pageUrl(name)) + '&n=' + (++opened));
    return page;
  }

  // The extension's popup for that page. Opened as a tab, it would take itself for the
  // active tab, so it is told which tab the user was on; everything else is the real popup.
  async function openPopup(page) {
    const tabs = await worker.evaluate(() => chrome.tabs.query({}));
    const tab = tabs.find(candidate => candidate.url === page.url());
    if (!tab) throw new Error('no tab for ' + page.url());
    const popup = await context.newPage();
    await popup.addInitScript(active => {
      chrome.tabs.query = (query, callback) => callback([active]);
    }, { id: tab.id, url: tab.url, title: tab.title });
    await popup.goto('chrome-extension://' + extensionId + '/popup.html');
    return popup;
  }

  // The panel the extension adds to the page lives in a closed shadow root, out of reach
  // of the page's scripts. The debugger protocol still sees it, like the user does.
  // frame: the frame of the page that holds the panel, when it is not the page itself.
  async function panel(page, frame) {
    const session = await context.newCDPSession(frame || page);
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    const buttons = [];
    const texts = [];
    let inPanel = false;
    const walk = (node, inside) => {
      const isHost = (node.attributes || []).some((value, i, list) => i % 2 === 0 && value === 'id' && list[i + 1] === 'spvd-panel');
      const here = inside || isHost;
      inPanel = inPanel || isHost;
      if (here && node.nodeType === 3 && node.nodeValue.trim()) texts.push(node.nodeValue);
      if (here && node.nodeName === 'BUTTON') {
        buttons.push({ label: (node.children || []).map(child => child.nodeValue || '').join(''), backendNodeId: node.backendNodeId });
      }
      for (const child of (node.children || []).concat(node.shadowRoots || [])) walk(child, here);
    };
    walk(root, false);
    await session.detach();
    return {
      exists: inPanel,
      text: texts.join('\n'),
      buttons: buttons.map(button => button.label),
      // A real mouse click on the button with this label
      async click(label) {
        const button = buttons.find(candidate => candidate.label === label);
        if (!button) throw new Error('no "' + label + '" button in the panel; it has: ' + buttons.map(b => b.label).join(', '));
        await page.bringToFront();
        const click = await context.newCDPSession(frame || page);
        const { model } = await click.send('DOM.getBoxModel', { backendNodeId: button.backendNodeId });
        await click.detach();
        const [x1, y1, x2, y2, x3, y3, x4, y4] = model.content;
        // positions in a frame count from the frame's corner
        const corner = frame ? await (await frame.frameElement()).boundingBox() : { x: 0, y: 0 };
        await page.mouse.click(corner.x + (x1 + x2 + x3 + x4) / 4, corner.y + (y1 + y2 + y3 + y4) / 4);
      }
    };
  }

  // Do something that starts a download in `page` and return the bytes that were saved
  async function saved(page, action) {
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), action()]);
    const file = path.join(downloads, 'saved-' + Date.now() + '-' + download.suggestedFilename());
    await download.saveAs(file);
    return { filename: download.suggestedFilename(), file, bytes: () => fs.readFileSync(file) };
  }

  // Play an MP4 file in a <video> element to its end. Returns what the player made of it,
  // { error } when it could not play it, or null when this browser has no H.264 and AAC.
  async function play(bytes) {
    const page = await context.newPage();
    try {
      return await page.evaluate(async base64 => {
        const video = document.createElement('video');
        if (!video.canPlayType('video/mp4; codecs="avc1.64000c, mp4a.40.2"')) return null;
        video.muted = true;
        document.body.appendChild(video);
        video.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: 'video/mp4' }));
        const until = event => new Promise((resolve, reject) => {
          video.addEventListener(event, resolve, { once: true });
          video.addEventListener('error', () => reject(new Error(video.error ? video.error.message : 'media error')), { once: true });
          setTimeout(() => reject(new Error('no "' + event + '" after a minute, at ' + video.currentTime + ' s')), 60000);
        });
        try {
          await until('loadedmetadata');
          const ended = until('ended');
          await video.play();
          await ended;
        } catch (e) {
          return { error: e.message };
        }
        return { duration: video.duration, width: video.videoWidth, height: video.videoHeight, ended: video.ended,
          frames: video.getVideoPlaybackQuality().totalVideoFrames, videoBytes: video.webkitVideoDecodedByteCount,
          audioBytes: video.webkitAudioDecodedByteCount };
      }, bytes.toString('base64'));
    } finally {
      await page.close();
    }
  }

  // Memory of the browser and all its processes together, in bytes: the proportional set
  // size, which counts shared pages once. Linux only; null elsewhere.
  function memory() {
    let total = 0;
    try {
      for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try {
          if (!fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(directory)) continue;
          const pss = /^Pss:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/' + pid + '/smaps_rollup', 'utf8'));
          if (pss) total += Number(pss[1]) * 1024;
        } catch (e) { /* the process ended, or is not ours to read */ }
      }
    } catch (e) {
      return null;
    }
    return total;
  }

  return {
    context,
    worker,
    server,
    extensionId,
    downloads,
    openVideo,
    openPopup,
    panel,
    saved,
    play,
    memory,
    async close() {
      await context.close().catch(() => {});
      await server.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

module.exports = { missing, launch };
