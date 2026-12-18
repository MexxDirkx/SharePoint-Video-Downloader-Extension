// content.js
// Runs in every frame of SharePoint and Teams pages, in the extension's isolated world.
//  - Collects what intercept.js (the page's own world) and the page's Resource Timing reveal
//    about the video, its transcript and the file, and reports it to background.js.
//  - Handles the popup's requests: read the manifest, download the transcript, download the
//    video. Downloads run here, in the page, so they continue when the popup closes.
//
// The transcript lookup and the wait for the audio track follow ms-teams-sharepoint-downloader
// by Brendan Gooden (https://github.com/brendangooden/ms-teams-sharepoint-downloader),
// MIT License, Copyright (c) 2025 Brendan Gooden. See THIRD_PARTY_NOTICES.md.
(function () {
  'use strict';

  const captured = { fileInfo: null, manifest: null, transcode: null, key: null, bearer: null, transcript: null };
  // Identifies this document: the background worker ignores reports from replaced documents
  const startedAt = Math.round(performance.timeOrigin);
  let lastReport = '';
  let reportTimer = null;
  let job = null;

  function send(message) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(message, response => {
          void chrome.runtime.lastError;
          resolve(response);
        });
      } catch (e) {
        resolve(undefined); // extension was reloaded; this script is orphaned
      }
    });
  }

  function report() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      const frame = {
        url: location.href,
        startedAt,
        fileInfo: captured.fileInfo,
        manifest: captured.manifest,
        transcode: captured.transcode,
        hasKey: !!captured.key
      };
      const text = JSON.stringify(frame);
      if (text !== lastReport) {
        lastReport = text;
        send({ type: 'capture', frame });
      }
    }, 100);
  }

  // The page can post anything, so only well-formed manifest URLs and tokens are kept.
  function onManifestUrl(url, token) {
    const trimmed = VideoCommands.trimManifestUrl(url);
    if (!VideoCommands.isManifestUrl(trimmed)) return;
    if (!VideoCommands.isToken(token)) token = null;
    const previous = captured.manifest;
    if (previous && previous.url === trimmed && (previous.token || !token)) return;
    captured.manifest = { url: trimmed, token: token || null, at: previous && previous.url === trimmed ? previous.at : Date.now() };
    report();
  }

  // Messages from intercept.js
  window.addEventListener('message', event => {
    if (event.source !== window || !event.data || event.data.source !== 'spvd-intercept') return;
    const data = event.data.data;
    const isText = value => typeof value === 'string' && value.length > 0;
    switch (event.data.kind) {
      case 'manifest':
        if (data && isText(data.url)) onManifestUrl(data.url, isText(data.token) ? data.token : null);
        break;
      case 'bearer':
        if (isText(data)) captured.bearer = data;
        break;
      case 'transcript':
        // Kept with the file it belongs to: the player may show several videos in turn
        if (data && isText(data.temporaryDownloadUrl) && isText(data.url)) {
          captured.transcript = Object.assign({}, data, { item: VideoMedia.itemKey(data.url) });
        }
        break;
      case 'fileInfo':
        if (data && typeof data === 'object') {
          captured.fileInfo = data;
          report();
        }
        break;
      case 'key':
        if (data && Array.isArray(data.key) && data.key.length === 16 && Array.isArray(data.iv) && data.iv.length === 16) {
          captured.key = data;
          report();
        }
        break;
    }
  });

  function refreshFromPage() {
    window.postMessage({ source: 'spvd-content', kind: 'refresh' }, '*');
    return new Promise(resolve => setTimeout(resolve, 200));
  }

  // Requests the page made, including ones the Resource Timing buffer dropped when full.
  function onResource(url) {
    if (VideoMedia.isTranscodeUrl(url)) {
      const before = JSON.stringify(captured.transcode);
      captured.transcode = VideoMedia.addTranscodeUrl(captured.transcode, url);
      if (JSON.stringify(captured.transcode) !== before) captured.transcode.at = Date.now();
      report();
    } else if (/\/videomanifest\?/i.test(url) && !/tempauth/i.test(url)) {
      onManifestUrl(url, null);
    }
  }
  try {
    new PerformanceObserver(list => list.getEntries().forEach(entry => onResource(entry.name)))
      .observe({ type: 'resource', buffered: true });
  } catch (e) { /* no PerformanceObserver; intercept.js and background.js still capture */ }

  send({ type: 'frame-start', startedAt });
  report();
  refreshFromPage();
  // Tell the background worker when this document goes away (navigation, removed iframe),
  // and again when it comes back from the back/forward cache.
  window.addEventListener('pagehide', () => send({ type: 'frame-gone', startedAt }));
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    lastReport = '';
    send({ type: 'frame-start', startedAt });
    report();
  });

  // ---------------------------------------------------------------------------------------
  // Requests from the popup

  const handlers = { ping, fetchManifest, transcript, downloadVideo, cancel };

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const handler = handlers[request && request.action];
    if (!handler) return;
    handler(request).then(sendResponse, error => sendResponse({ error: error.message || String(error) }));
    return true;
  });

  async function ping() {
    return { ok: true };
  }

  async function tabState() {
    const response = await send({ type: 'get-state' });
    return (response && response.state) || { frames: {}, net: {} };
  }

  // The manifest is fetched like the player does: with its X-SPOPacToken, without cookies.
  async function fetchManifestText(url, token) {
    const response = await fetch(url, { credentials: 'omit', headers: token ? { 'x-spopactoken': token } : {} });
    if (!response.ok) {
      throw new Error('Reading the manifest failed: HTTP ' + response.status +
        (response.status === 401 ? ' (the access token was missing or has expired; reload the page and play the video again)' : ''));
    }
    return response.text();
  }

  async function fetchManifest(request) {
    return { manifest: await fetchManifestText(request.url, request.token) };
  }

  function newestManifest(state) {
    const candidates = [captured.manifest, state.net && state.net.manifest].filter(Boolean)
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    const manifest = candidates[0];
    if (manifest && !manifest.token) {
      const withToken = candidates.find(m => m.url === manifest.url && m.token);
      if (withToken) return Object.assign({}, manifest, { token: withToken.token });
    }
    return manifest || null;
  }

  function transcodeSession(state) {
    return [state.net && state.net.transcode, captured.transcode]
      .find(session => VideoMedia.transcodeTrackReady(session, 'video')) || null;
  }

  // Transcript: find it through SharePoint's API, then fetch it as JSON.
  // request.item ("driveId/itemId") is the video the popup means, which can differ from the
  // file this frame was opened for.
  async function transcript(request) {
    await refreshFromPage();
    const state = await tabState();
    const manifest = newestManifest(state);
    const session = transcodeSession(state);
    const context = VideoMedia.transcriptContext({
      item: request.item,
      spItemUrl: captured.fileInfo && captured.fileInfo.spItemUrl,
      transcodeUrl: session && session.tracks.video.initUrl,
      manifestUrl: manifest && manifest.url,
      pathname: location.pathname
    });
    if (!context) {
      return { error: 'Could not tell which file this video is. Reload the page, start the video and try again.' };
    }
    const item = context.driveId + '/' + context.itemId;
    const ownFile = captured.fileInfo && VideoMedia.itemKey(captured.fileInfo.spItemUrl) === item;
    if (ownFile && captured.fileInfo.hasTranscripts === false) return { none: true };
    let found = captured.transcript && captured.transcript.item === item ? captured.transcript : null;
    if (!found) {
      const headers = { Accept: 'application/json' };
      // The sign-in token was captured from a request to SharePoint, so it only goes to a
      // SharePoint site: this frame can also be a Teams page.
      if (captured.bearer && VideoMedia.isSharePointHost(location.hostname)) headers.Authorization = captured.bearer;
      let status = 0;
      for (const url of VideoMedia.transcriptMetadataUrls(location.origin, context)) {
        const response = await fetch(url, { credentials: 'include', headers });
        status = response.status;
        if (!response.ok) continue;
        const result = VideoMedia.transcriptFromMetadata(await response.json());
        if (result.none) return { none: true };
        found = result.transcript;
        break;
      }
      if (!found) return { error: 'Could not look up the transcript' + (status ? ' (HTTP ' + status + ')' : '') + '.' };
    }
    const response = await fetch(VideoMedia.transcriptJsonUrl(found.temporaryDownloadUrl, location.hostname));
    if (!response.ok) return { error: 'Downloading the transcript failed: HTTP ' + response.status };
    const json = await response.json();
    const text = request.format === 'vtt' ? VideoMedia.toVtt(json) : VideoMedia.toSrt(json);
    return { text, entries: ((json && json.entries) || []).length };
  }

  // ---------------------------------------------------------------------------------------
  // Video

  async function cancel() {
    if (job) job.controller.abort();
    return { ok: true };
  }

  async function downloadVideo(request) {
    if (job) return { error: 'A download is already running on this page.' };
    const controller = new AbortController();
    const panel = VideoDownloader.createPanel(request.baseName);
    // The popup gets the status at most every 400 ms; the last one always arrives, so a
    // download that waits (a slow part, a retry) doesn't leave an older text in the popup
    let lastSent = 0;
    let later = null;
    const status = (state, text, extra, force) => {
      panel.status(text, state === 'error');
      const report = () => {
        lastSent = Date.now();
        send({ type: 'job', startedAt, job: Object.assign({ state, text, item: request.item || null }, extra) });
      };
      clearTimeout(later);
      const wait = lastSent + 400 - Date.now();
      if (force || wait <= 0) report();
      else later = setTimeout(report, wait);
    };
    job = { controller };
    panel.onClose(() => controller.abort());
    const cancelButton = panel.button('Cancel', () => controller.abort(), true);

    runVideoJob(request, controller.signal, panel, status).then(result => {
      cancelButton.remove();
      status('done', result.text, { files: result.files, muxCommand: result.muxCommand || null }, true);
    }, error => {
      cancelButton.remove();
      panel.progress(null);
      if (error.name === 'AbortError') {
        status('cancelled', 'Download cancelled.', {}, true);
      } else {
        status('error', error.message, {}, true);
      }
    }).finally(() => {
      job = null;
    });
    return { started: true };
  }

  async function runVideoJob(request, signal, panel, status) {
    status('running', 'Looking for the original file...');
    const original = await tryOriginalFile(request.baseName, signal);
    if (original) {
      panel.button('Download again', () => clickDownload(original.url, original.filename));
      return { text: 'Downloading the original file. Your browser shows its progress.', files: [{ filename: original.filename }] };
    }

    await refreshFromPage();
    const tracks = await videoTracks(await tabState(), signal, status);
    const separate = tracks.length > 1;
    // Video and audio arrive as separate tracks. They are joined into one MP4 at the end
    // (see mp4mux.js), for which every part is indexed while it downloads.
    const join = separate && request.combine !== false;
    const noAudio = !tracks.some(track => track.type === 'audio') ?
      ' No audio track was found, so the file probably has no sound: let the video play a little longer and download again.' : '';
    const names = { video: request.baseName + (separate ? '.video.mp4' : '.mp4'), audio: request.baseName + '.audio.m4a' };

    let directory = null;
    if (request.saveMode === 'folder' && typeof window.showDirectoryPicker === 'function' && window === window.top) {
      directory = await chooseFolder(panel, status, signal);
    }
    for (const track of tracks) {
      track.sink = directory ? await VideoDownloader.fileSink(directory, names[track.type]) :
        VideoDownloader.blobSink(names[track.type], track.type === 'audio' ? 'audio/mp4' : 'video/mp4');
      if (join) track.scan = VideoMux.collector();
    }

    const label = tracks.map(t => t.type + (t.height ? ' ' + t.width + 'x' + t.height : '')).join(' and ') +
      (noAudio ? ' (no audio track found)' : '');
    const files = await VideoDownloader.downloadTracks(tracks, signal, (done, total, note) => {
      panel.progress(done / total);
      status('running', note || 'Downloading ' + label + ': ' + done + ' of ' + total + ' parts...', { done, total });
    });
    // One MP4 from the two tracks. If that doesn't work out, the two files are still there.
    let combined = null;
    let whyNot = '';
    if (join) {
      status('running', 'Combining video and audio into one file...', {}, true);
      try {
        const plan = VideoMux.plan(tracks.map(track => track.scan));
        combined = await VideoDownloader.combine(files, plan, request.baseName + '.mp4', directory, signal,
          (done, total) => panel.progress(done / total));
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        whyNot = ' They could not be combined into one file in the browser (' + (e.message || e) + ').';
      }
    }
    panel.progress(null);

    const describe = list => list.map(f => f.filename + ' (' + VideoDownloader.formatSize(f.size) + ')').join(', ');
    const saveButtons = list => list.forEach(file =>
      panel.button('Save ' + file.filename, () => VideoDownloader.saveBlob(file.blob, file.filename)));
    if (combined) {
      const saved = 'Saved ' + describe([combined]) + ' in the folder you chose.';
      if (!directory) {
        saveButtons([combined]);
        // The tracks are still in the browser, in case the combined file gives trouble
        const both = panel.button('Save as two files instead', () => {
          both.remove();
          saveButtons(files);
          showMuxCommand(panel, tracks, files, request);
        }, true);
      } else {
        // Nothing here can tell whether the combined file plays, so the two files it was
        // made from stay in the folder until the user removes them
        const remove = panel.button('Remove the two track files', async () => {
          remove.remove();
          let gone = true;
          for (const file of files) gone = await file.remove() && gone;
          status('done', saved + (gone ? ' The two track files were removed.' :
            ' The two track files could not be removed; delete them yourself.') + noAudio,
            { files: summary([combined]), muxCommand: null }, true);
        }, true);
      }
      return {
        text: (directory ? saved + ' The video and audio it was made from are still there too, as ' +
          files.map(file => file.filename).join(' and ') + ': check that the MP4 plays, then remove them with the button ' +
          'in the panel on the page, or delete them yourself.' :
          'Downloaded ' + describe([combined]) + '. Use the Save button in the panel on the page to store it.') + noAudio,
        files: summary([combined]),
        muxCommand: null
      };
    }

    if (!directory) saveButtons(files);
    const mux = separate ? showMuxCommand(panel, tracks, files, request) : { command: null, note: '' };
    return {
      text: (directory ? 'Saved ' + describe(files) + ' in the folder you chose.' :
        'Downloaded ' + describe(files) + '. Use the Save buttons in the panel on the page to store them.') +
        whyNot + mux.note + noAudio,
      files: summary(files),
      muxCommand: mux.command
    };
  }

  // The ffmpeg command that joins the two files, for when they were not joined here. Built
  // from the actual file names (a folder may already have had files with those names).
  function showMuxCommand(panel, tracks, files, request) {
    let command = null;
    let note;
    try {
      const fileOf = type => files[tracks.findIndex(track => track.type === type)].filename;
      command = VideoCommands.muxCommand(fileOf('video'), fileOf('audio'), request.baseName + '.mp4',
        request.commandOptions || {});
      note = ' To combine video and audio into one file, run the ffmpeg command below in the folder with the files.';
    } catch (e) {
      // e.g. an ffmpeg path the chosen terminal can't take; the files themselves are fine
      note = ' To combine video and audio into one file, use ffmpeg with -map 0:v -map 1:a -c copy. ' +
        'No command is shown: ' + e.message;
    }
    if (command) {
      panel.code(command);
      panel.button('Copy ffmpeg command', () => navigator.clipboard.writeText(command).catch(() => {}), true);
    }
    return { command, note };
  }

  function summary(files) {
    return files.map(file => ({ filename: file.filename, size: file.size }));
  }

  // The folder picker needs a click on the page itself.
  function chooseFolder(panel, status, signal) {
    status('waiting', 'Choose the folder to save the video in.', {}, true);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
      const choose = panel.button('Choose folder...', async () => {
        try {
          const directory = await window.showDirectoryPicker({ id: 'spvd', mode: 'readwrite' });
          choose.remove();
          later.remove();
          resolve(directory);
        } catch (e) {
          if (e.name !== 'AbortError') reject(e);
        }
      });
      const later = panel.button('Keep in browser instead', () => {
        choose.remove();
        later.remove();
        resolve(null);
      }, true);
    });
  }

  function clickDownload(url, filename) {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    (document.body || document.documentElement).appendChild(link);
    link.click();
    link.remove();
  }

  // When the owner allows downloads, the original file is the best copy. View-only files
  // answer with an error page, which the first bytes give away.
  async function tryOriginalFile(baseName, signal) {
    const name = captured.fileInfo && (captured.fileInfo.name || '');
    for (const url of VideoMedia.originalFileUrls(captured.fileInfo, location.href)) {
      let response;
      try {
        response = await fetch(url, { credentials: 'include', headers: { Range: 'bytes=0-15' }, signal });
      } catch (e) {
        if (signal.aborted) throw e;
        continue;
      }
      let bytes = [];
      if (response.ok && response.body) {
        const reader = response.body.getReader();
        const chunk = await reader.read();
        reader.cancel().catch(() => {});
        bytes = Array.from((chunk.value || []).slice(0, 16));
      }
      if (response.ok && VideoMedia.looksLikeVideo(response.headers.get('content-type'), bytes)) {
        const extension = (/\.[a-z0-9]{2,4}$/i.exec(name || new URL(url).pathname) || ['.mp4'])[0];
        const filename = baseName + extension;
        clickDownload(url, filename);
        return { url, filename };
      }
    }
    return null;
  }

  async function waitFor(check, ms) {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const value = await check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return check();
  }

  // What to download, from the newest manifest or else the oneDrive.transcode session.
  async function videoTracks(state, signal, status) {
    const manifest = newestManifest(state);
    if (manifest) {
      status('running', 'Reading the video manifest...');
      const text = await fetchManifestText(manifest.url, manifest.token);
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('The manifest could not be read.');
      const plan = VideoMedia.dashDownloadPlan(doc, manifest.url);
      if (plan.protection.kind === 'drm') {
        throw new Error('This video is protected with ' + plan.protection.name + ' DRM. It can only be played in the browser; it cannot be downloaded.');
      }
      if (plan.protection.kind === 'unknown') {
        throw new Error('This video uses a protection scheme the extension cannot decrypt (' + plan.protection.name + ').');
      }
      for (const track of plan.tracks) {
        track.requestInit = requestInit(track.initUrl || track.segments[0], manifest.token);
        if (track.encryption) {
          Object.assign(track, await seaKey(track.encryption, manifest.token, signal));
          track.encryption = 'always';
        } else {
          track.encryption = 'none';
        }
      }
      return plan.tracks;
    }

    let session = transcodeSession(state);
    if (session) {
      if (!VideoMedia.transcodeTrackReady(session, 'audio')) {
        status('running', 'Waiting for the audio track...');
        const withAudio = await waitFor(async () => {
          const next = transcodeSession(await tabState());
          return VideoMedia.transcodeTrackReady(next, 'audio') ? next : null;
        }, 5000);
        session = withAudio || session;
      }
      if (!captured.key) {
        await waitFor(async () => {
          await refreshFromPage();
          return captured.key;
        }, 5000);
      }
      const key = captured.key && await VideoDownloader.importKey(captured.key.key);
      return VideoMedia.transcodeTracks(session).map(track => Object.assign(track, {
        encryption: 'detect',
        key,
        iv: captured.key && new Uint8Array(captured.key.iv)
      }));
    }
    throw new Error('No video stream has been seen on this page yet. Play the video for a few seconds, then try again.');
  }

  // Requests to the *.svc.ms media service need the player's X-SPOPacToken; requests to
  // SharePoint itself need the sign-in cookies.
  function requestInit(url, token) {
    return /\.svc\.ms$/i.test(new URL(url).hostname) ?
      { credentials: 'omit', headers: token ? { 'x-spopactoken': token } : {} } :
      { credentials: 'include' };
  }

  // DASH-SEA: one AES-128 key per track, from the key URL in the manifest.
  async function seaKey(encryption, token, signal) {
    let fetched;
    try {
      fetched = await VideoDownloader.fetchBuffer(encryption.keyUrl, requestInit(encryption.keyUrl, token), signal, () => {});
    } catch (e) {
      if (!e.network) throw e;
      throw new Error('Getting the decryption key failed: the connection to the server was lost (' + (e.message || e) +
        '). Check your internet connection and download again.');
    }
    const { response, buffer } = fetched;
    if (!response.ok) throw new Error('Getting the decryption key failed: HTTP ' + response.status);
    const bytes = new Uint8Array(buffer);
    if (bytes.length !== 16) throw new Error('The decryption key has an unexpected size.');
    return { key: await VideoDownloader.importKey(bytes), iv: new Uint8Array(encryption.iv) };
  }
})();
