// Writes docs/screenshot.png, the picture in the README: the extension's real popup, drawn
// by Chromium, after it has downloaded a video.
//
//   npm install && npx playwright-core install chromium     (once)
//   node test/e2e/screenshot.js
//
// The video is made up: a recording called "Weekly sync recording" on the stand-in for
// SharePoint the end-to-end tests use (mock-sharepoint.js), about 100 MB of generated data.
// No real site, recording or name is involved. Nothing in the picture is drawn or edited:
// it is the popup as the browser shows it after the steps below.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const browser = require('./browser.js');
const mock = require('./mock-sharepoint.js');

const NAME = 'Weekly sync recording';
const OUTPUT = path.join(__dirname, '../../docs/screenshot.png');

async function main() {
  const why = browser.missing();
  if (why) throw new Error(why);
  mock.CASES[NAME + '.mp4'] = { item: '01WEEKLY', kind: 'sea', title: NAME, transcript: true, big: true };
  const b = await browser.launch({ bigMegabytes: 96, deviceScaleFactor: 2 });
  try {
    const page = await b.openVideo(NAME + '.mp4');
    const popup = await b.openPopup(page);
    await popup.waitForFunction(() => /Video found/.test(document.getElementById('page-status').textContent));
    await popup.waitForFunction(name => document.getElementById('filename').value === name, NAME);
    await popup.click('#download-video');
    await popup.waitForFunction(() => /^Downloaded /.test(document.getElementById('job-text').textContent), null, { timeout: 300000 });
    // the green "Download started" line goes away by itself
    await popup.waitForFunction(() => !document.getElementById('status').textContent, null, { timeout: 30000 });
    // The popup is as wide as its content; as a tab it would be as wide as the window
    const size = await popup.evaluate(() => {
      const box = document.body.getBoundingClientRect();
      // the Settings link floats below the body's own box
      const lowest = Math.max(...Array.from(document.body.querySelectorAll('*'), element => element.getBoundingClientRect().bottom));
      return { width: Math.ceil(box.right + box.left), height: Math.ceil(Math.max(box.bottom, lowest) + box.top) };
    });
    await popup.setViewportSize(size);
    fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
    await popup.screenshot({ path: OUTPUT });
    console.log('wrote ' + OUTPUT + ' (' + size.width + ' x ' + size.height + ' at 2x): ' +
      await popup.textContent('#job-text'));
  } finally {
    await b.close();
  }
}

main().catch(error => {
  console.error(error.message || error);
  process.exit(1);
});
