# Tests

Node 22 or newer. The extension itself has no build step; these are only for development.

## Unit tests

```
npm test
```

No packages to install. `test/unit/` covers the logic that doesn't need a browser:

- `commands.test.js`: file names (length, reserved names), the checks on page-supplied URLs and tokens, quoting for
  PowerShell, Command Prompt and bash/zsh, the generated commands, the choice of streams.
- `shells.test.js`: runs generated command lines in real shells and compares what the
  program receives. bash and sh when installed; Command Prompt and Windows PowerShell when
  they can be started (on Windows, or from WSL). Missing shells are skipped.
- `media.test.js`: download plans from DASH manifests, DASH-SEA, refusal of DRM,
  oneDrive.transcode sessions, transcripts as SRT and WebVTT, the per-tab summary.
- `mp4mux.test.js`: combining a video and an audio track into one MP4. The result is
  compared packet by packet with what ffprobe read from the tracks (`fixtures/dash`), and
  checked with ffprobe and ffmpeg when they are installed, also for a stream cut from the
  middle, where the video starts later than the audio.
- `downloader.test.js`: downloading and AES-128-CBC decryption from a local server, error
  pages, retries of a busy server and of a connection that drops in the middle of a part,
  cancelling, both ways of storing a download, the combined file.

## End-to-end tests

```
npm install
npx playwright-core install chromium
npm run test:e2e
```

`test/e2e/` starts Chromium with the extension loaded and a stand-in for SharePoint,
Microsoft's media service and Teams (`mock-sharepoint.js`), and works the popup and the
panel like a user. It needs openssl for the test server's certificate. `SPVD_CHROMIUM` can
point at another Chromium or Chrome for Testing binary; `SPVD_HEADED=1` shows the browser.
The tests are skipped, with the reason, when something is missing.

```
SPVD_LARGE_MB=1500 npm run test:e2e
```

also downloads a made-up recording of that size in megabytes, once kept in the browser
and once written to disk, and prints how much memory the browser used.

```
node test/e2e/screenshot.js
```

writes `docs/screenshot.png`, the picture in the README: the real popup after downloading
a made-up recording from the stand-in.

The stand-in follows what the extension expects SharePoint to do. It can't show that the
extension works on a real tenant; only trying it on real recordings can.
