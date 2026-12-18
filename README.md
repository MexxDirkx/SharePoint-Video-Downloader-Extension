# SharePoint Video Downloader

Save the recordings and transcripts you already have access to: Microsoft Teams meeting recordings and SharePoint, OneDrive and Stream videos, with their transcript as subtitles. For Chrome and Edge.

![The extension's popup after it has downloaded a video](docs/screenshot.png)

*The popup after a download. The video in the picture is a made-up example from the project's test server, not a real recording.*

- **Video**: the original file when its owner allows downloading, otherwise the stream your browser is playing, in the best quality it offers.
- **One MP4**: the extension joins video and audio into a single file itself. If it can't for a particular video, you get two files and a one-line ffmpeg command that joins them.
- **Transcript**: as SRT subtitles (or WebVTT, which keeps the speaker names).
- **In your browser**: it uses the sign-in you already have. It has no server of its own; its requests go to the SharePoint site you are on and to the Microsoft media addresses the player itself uses.

This is an independent open-source project. It is not affiliated with or endorsed by Microsoft.

## Contents

- [Install](#install)
- [Use](#use)
- [What it saves](#what-it-saves)
- [Troubleshooting](#troubleshooting)
- [Command-line tools: ffmpeg and yt-dlp](#command-line-tools-ffmpeg-and-yt-dlp)
- [Settings](#settings)
- [Limitations](#limitations)
- [Privacy](#privacy)
- [How it works](#how-it-works)
- [Development](#development)
- [Credits](#credits)
- [Licence](#licence)

## Install

The extension is not in the Chrome Web Store or the Edge Add-ons store, so you load it yourself. It takes about two minutes. You need Chrome, Edge, Brave or another Chromium-based browser, version 111 or newer. Firefox is not supported.

### 1. Get the files

Download the ZIP and extract it:

<https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/archive/refs/heads/main.zip>

or clone the repository:

```
git clone https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension.git
```

Put the folder somewhere permanent. The browser loads the extension from that folder every time it starts, so don't delete or move it afterwards.

### 2. Load it

**Google Chrome**

1. Type `chrome://extensions` in the address bar.
2. Turn on **Developer mode** (switch in the top right corner).
3. Click **Load unpacked** and choose the folder that contains `manifest.json`. After extracting the ZIP that is the `SharePoint-Video-Downloader-Extension-main` folder.
4. Click the Extensions button (the puzzle piece) in the toolbar and pin **SharePoint Video Downloader**.

**Microsoft Edge**

1. Type `edge://extensions` in the address bar.
2. Turn on **Developer mode** (switch in the left sidebar).
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.
4. Click the Extensions button in the toolbar and pin **SharePoint Video Downloader**.

Brave works like Chrome, at `brave://extensions`.

### 3. Reload your tabs

Reload any SharePoint or Teams tabs that were already open. The extension only works on pages loaded after it was installed.

### Updating

Replace the files in the folder with the new version (or run `git pull`), click the reload button on the extension's card on the extensions page, then reload your SharePoint and Teams tabs.

### What the browser tells you about permissions

The extension's details page says it can "read and change your data" on SharePoint sites, `svc.ms` (Microsoft's media service) and Teams. It needs that to see the video player's requests on those sites and to fetch the video with your sign-in. It does not run on any other site. See [Privacy](#privacy) for exactly what it reads.

## Use

1. Open the recording in your browser: on SharePoint, on OneDrive, or in Teams on the web (`teams.microsoft.com`). The Teams desktop app is not a browser, so open the recording in the browser from there (*Open in browser* or *Open in Stream*).
2. **Let the video play for a few seconds.** The extension learns where the video is from what the player requests.
3. Click the extension's icon. The popup says whether it found the video and suggests a file name, which you can change.
4. Click **Download Video**. A small panel appears in the bottom right corner of the page:
   - If the owner allows downloading, the original file downloads straight away, like any browser download.
   - Otherwise the extension saves the stream the player uses. The panel shows progress and you can close the popup, but keep the tab open. At the end it combines video and audio into one MP4. When it says *Downloaded*, click **Save**.
5. For the subtitles, click **Transcript (SRT)** or **Transcript (VTT)**. The buttons are greyed out when SharePoint reports that the video has no transcript.

**If you get two files.** SharePoint streams video and audio separately, and the extension joins them. When it can't join them for a video (the panel says why), or when you switched *Combine* off in Settings, you get `<name>.video.mp4` and `<name>.audio.m4a`. Both play on their own, for example in VLC. To join them into one MP4 without re-encoding, run the ffmpeg command shown in the panel and in the popup, in the folder where you saved them:

```
ffmpeg -i 'Name.video.mp4' -i 'Name.audio.m4a' -map 0:v -map 1:a -c copy 'Name.mp4'
```

After a combined download the panel also has **Save as two files instead**, in case the MP4 gives trouble in your player.

**Long recordings.** Kept in the browser, which is the default, a long video takes a lot of memory. For recordings longer than about an hour (roughly 1 GB), choose **Settings → Save downloaded videos → Write straight to a folder I choose**. The panel then asks for a folder and writes there while downloading:

- First the video and the audio as two files, then the combined `Name.mp4` next to them. The folder needs free space for about twice the size of the video.
- The two track files stay in the folder, because the extension can't check that the MP4 plays. Play the MP4, then click **Remove the two track files** in the panel, or delete them yourself.
- Files already in the folder are kept; a new one gets a number, like `Name (1).mp4`.
- This works when the video page is open on its own, not when it is embedded in Teams.

## What it saves

| What | Where it comes from | File you get |
| --- | --- | --- |
| **Video, when the owner allows downloading** | The original file, through your browser's normal download | The original, for example `Name.mp4` |
| **Video, otherwise** | The stream the player uses: the highest-resolution video and the highest-bitrate audio in the video's manifest, or, on the newer streaming format, the rendition the player requested. Nothing is re-encoded. | One `Name.mp4`. If the extension can't combine the tracks, or *Combine* is off: `Name.video.mp4` and `Name.audio.m4a` |
| **Transcript** | The transcript SharePoint keeps with the video | `Name.srt`, or `Name.vtt` with speaker names |

SRT files look like this and work in most video players:

```
1
00:00:01,500 --> 00:00:03,250
Good morning everyone.
```

If a video has several transcripts, the extension takes the one SharePoint marks as the default.

File names are made safe for Windows, macOS and Linux: characters such as `: / \ ? * %` become `_`, and very long titles are shortened.

## Troubleshooting

### ffmpeg or yt-dlp says `401 Unauthorized` ([#8](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/8))

During 2026 Microsoft changed how SharePoint serves video. The address of the video no longer works on its own: the media service also wants a short-lived access token that the player sends in an `X-SPOPacToken` header, and videos can now be delivered as encrypted segments that only your signed-in browser can fetch. Commands copied from version 1.0 therefore fail, typically with `Server returned 401 Unauthorized` or `Error when loading first fragment`.

- **Use Download Video.** Version 1.1 downloads inside the browser, where your sign-in already works, so it does not depend on a command.
- **HTTP 401 or 403 in the download panel**: the player's token or your session has expired. The download stops and nothing is kept. Reload the page, play the video for a few seconds and download again.
- **A command from Advanced fails with 401**: the token inside it has expired. Generate the command again and run it soon.

### The video is low quality ([#3](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/3))

- **Download Video** takes the highest-resolution video and the highest-bitrate audio that the video's manifest lists. The panel shows what it picked, for example `video 1920x1080 and audio`.
- On SharePoint's newer streaming format there is no such list. The extension then saves the rendition the player itself requested, preferring the original-quality copy when the player asked for one. If the result is lower than expected, set the player to its highest quality, let it play a few seconds, and download again.
- Among the commands under Advanced, **Best Quality Command** names the best video and audio streams explicitly. The plain **Generate FFmpeg Command** lets ffmpeg choose, which can give you the lowest-bitrate audio.
- The extension never re-encodes, so the result cannot be better than what SharePoint serves for that video.

### The extension does not find the video or the transcript ([#5](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/5))

- **"Open a video on SharePoint, OneDrive or Teams"** although you are on such a page: reload the page. Pages opened before the extension was installed or updated don't have it yet.
- **"No video stream seen yet"**: start the video, let it play a few seconds, and open the popup again.
- **"Let it play a few more seconds so the extension can get its decryption key"**: keep the video playing a little longer.
- **"Video found, but not its audio track yet"**: let it play a few more seconds, otherwise the file will have no sound.
- **The transcript buttons are greyed out**: SharePoint reports that this video has no transcript. If you see a transcript in the player and the buttons stay disabled or fail, please [open an issue](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues) with the message shown.
- **In Teams**: if the recording is not picked up, or Save does nothing, open the recording in SharePoint or OneDrive (*Open in browser*) and download it there.

### Installing

- **"Manifest file is missing or unreadable"**: you chose the wrong folder. Choose the folder that directly contains `manifest.json`; after extracting a ZIP it is often one level deeper.
- **No Developer mode switch, no Load unpacked button, or "blocked by your administrator"**: your organisation's browser policy does not allow extensions loaded this way. Only your IT department can change that.
- **The icon isn't in the toolbar**: pin it from the Extensions (puzzle piece) menu.

### Downloading

- **"This video is protected with Widevine / PlayReady / FairPlay DRM"**: the extension refuses these. They can only be played in the browser.
- **"The server is busy, retrying..."**: SharePoint is throttling. The extension waits and tries again by itself, up to eight attempts per part.
- **"The connection was interrupted, retrying..."**: the connection dropped while a part was on its way. The extension fetches that part again, up to eight attempts.
- **"...the connection to the server was lost and 8 attempts did not get the part"**: check your internet connection and download again. A download can't be resumed; it starts from the beginning.
- **"They could not be combined into one file in the browser"**: the video and audio were downloaded correctly, but in a layout the extension doesn't know how to join. The reason is shown in brackets. Save the two files and join them with the ffmpeg command in the panel. Please also [open an issue](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues) with that reason, so the extension can learn the layout.
- **The combined MP4 doesn't play properly, or picture and sound are out of step**: use **Save as two files instead** in the panel (or, in folder mode, the two track files that are still in the folder) and join them with the ffmpeg command. Please report it.
- **The browser asks whether the site may download multiple files**: allow it.
- **The browser runs out of memory or the tab crashes on a long video**: use *Write straight to a folder I choose* in Settings. In a test with a made-up 1.5 GB recording the browser used about 2.7 GB of memory when the video was kept in the browser, and about 0.8 GB when it was written to a folder.
- **"No audio track was found"**, or the file has no sound: the player had not fetched the audio yet. Let the video play a little longer and download again.
- **"Part ... is not video data"** or **"could not be decrypted"**: SharePoint sent an error page instead of video, or the key no longer matches. Reload the page, play the video for a few seconds and try again.

### Command-line tools

- **`ffmpeg` / `yt-dlp` is not recognized, or "command not found"**: the program isn't installed or isn't on your PATH. Open a new terminal after installing, or enter the full path in Settings.
- **ffmpeg says `Error when loading first fragment` or `Invalid data`, or yt-dlp says the video is `DRM protected`**: the video is encrypted, or its parts are only served to your signed-in browser. Use **Download Video** instead.
- **"No command: The video's manifest URL contains more than one % ..."**: you chose Command Prompt. It replaces text between two `%` signs, which can't be prevented at the prompt, and a video's address always contains several. Choose PowerShell under **Format commands for** (typing `powershell` in a Command Prompt window starts it).
- **"No command: Your ... setting contains ..."**: a program path or the download folder has a character the chosen terminal can't take safely, such as `"`, or `%`, `!` or `^` for Command Prompt. Change the setting or choose another terminal.
- **bash says `event not found`, or Command Prompt says `'inputFormat' is not recognized as an internal or external command`**: the command was formatted for a different terminal than the one you ran it in. Choose yours under **Format commands for**.

## Command-line tools: ffmpeg and yt-dlp

You don't need these for **Download Video**. ffmpeg is only needed to join two files when the extension couldn't (see above), and for the commands below.

For videos that SharePoint serves unencrypted, the popup can also write a command for you under **Advanced: command-line tools**. The extension checks the video first. It shows the buttons only when a command can work, and otherwise says why not: for encrypted videos, which the 2026 changes introduced, it points you to **Download Video**.

- **Generate yt-dlp Command** ([#6](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/6), [#7](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/pull/7)): yt-dlp picks the best video and audio itself and merges them into an MP4. It needs ffmpeg installed for the merge. This button was contributed by [AboElnoor](https://github.com/AboElnoor). Thank you!
- **Best Quality Command**: ffmpeg with the highest-resolution video and the highest-bitrate audio. The note under the command says what was picked.
- **Generate FFmpeg Command**: ffmpeg chooses the streams itself.
- **Copy ffprobe Command** and **Copy Manifest URL**: for choosing streams by hand. ffprobe lists them as `Stream #0:3: Video: h264 ..., 1920x1080`; run ffmpeg with the same `-headers` and `-i` parts as the ffprobe command and the stream numbers you want, for example `-map 0:3 -map 0:5 -c copy output.mp4`.

The commands contain a temporary access token for the video. Run them soon and do not share them.

**Which terminal.** Choose yours under **Settings → Format commands for**, because a command formatted for one terminal fails in another.

- **PowerShell** and **bash/zsh** (macOS, Linux, WSL): all commands.
- **Command Prompt**: only the command that joins two downloaded files. The download commands are not made for it, because a video's address contains `%` signs that Command Prompt would rewrite; the popup tells you to use PowerShell.

If a folder or program path contains characters the chosen terminal cannot take safely, the extension shows no command and tells you which setting to change.

**Installing the tools.** Windows: `winget install --id Gyan.FFmpeg -e` and `winget install --id yt-dlp.yt-dlp -e`, then open a new terminal window. macOS: `brew install ffmpeg yt-dlp`. Linux: ffmpeg from your package manager; yt-dlp with `pipx install yt-dlp` or from its [releases page](https://github.com/yt-dlp/yt-dlp/releases/latest), because distribution packages are often out of date. Check with `ffmpeg -version` and `yt-dlp --version`.

## Settings

- **Save downloaded videos**: keep them in the browser until you click Save (default), or write them straight to a folder you choose (for recordings over about an hour).
- **Combine video and audio into one MP4 file**: on by default. Switch it off to always get the video and the audio as two files.
- **Path to FFmpeg / Path to yt-dlp**: leave empty if the programs are on your PATH. Otherwise the full path, for example `C:\ffmpeg\bin\ffmpeg.exe`.
- **Download folder for command-line tools**: where the commands under Advanced save the video.
- **Format commands for**: PowerShell, Command Prompt (join command only) or bash/zsh. *Auto-detect* picks PowerShell on Windows and bash/zsh elsewhere.
- **yt-dlp: use cookies from browser**: adds yt-dlp's `--cookies-from-browser`. *None* by default.

## Limitations

Please read these before you rely on the extension.

- **It can save view-only videos.** When the owner of a recording has not allowed downloading, the extension can still save the stream your browser is playing for you. That it is technically possible does not mean you are permitted to keep a copy. Follow your organisation's policies, respect the wishes of the people in the recording, and only keep content you are permitted to keep. What you do with the files is your responsibility.
- **It only works on videos you can already play** while signed in. It gives you no access to anything you cannot open yourself.
- **It refuses DRM-protected streams** (Widevine, PlayReady, FairPlay) and tells you so.
- **Version 1.1 has only been tested against a simulated SharePoint**, not yet in a real organisation. The simulation follows public research on how SharePoint serves video, so real recordings can differ: a video may not be found, or may come as two files instead of one MP4. Reports are very welcome, with the exact message shown.
- **Chromium browsers only.** Chrome, Edge and Brave from version 111. Firefox and Safari are not supported, and neither is the Teams desktop app.
- **Not in the browser stores.** You load it by hand, and organisations that block that cannot use it.
- **Microsoft can change SharePoint at any time.** This already broke the extension once, in 2026. If it stops working, please open an issue.
- **Embedded in Teams**, saving can fail, and writing straight to a folder is not available. Open the recording in SharePoint or OneDrive instead.
- **The tab has to stay open** until the download finishes. A download can't be resumed: if it fails (for example when the player's access token expires halfway) or is cancelled, it starts again from the beginning.
- **Long recordings need the write-to-folder setting**, and then about twice the video's size in free disk space.
- **One MP4 is not guaranteed.** The extension joins the layouts it knows (ordinary fragmented MP4). Anything else is saved as two files with the ffmpeg command. The combined file is not checked by playing it.
- **OneDrive and Stream** here mean OneDrive for work or school and Stream on SharePoint, whose addresses end in `sharepoint.com`. Personal OneDrive (`onedrive.live.com`) and the retired classic Stream (`microsoftstream.com`) are not covered.
- **US government clouds**: SharePoint addresses ending in `sharepoint.us` and `sharepoint-mil.us` are covered, but nobody has reported testing there, and Teams addresses other than `teams.microsoft.com` and `teams.cloud.microsoft` are not covered.
- **Command-line tools** only work for videos that are not encrypted, and the download commands are not made for Command Prompt.

## Privacy

Everything happens in your browser. The extension has no server, no account, no analytics and no advertising, and it loads no code from the internet. The source is a handful of plain JavaScript files you can read.

**What it reads, on SharePoint and Teams pages only**

- The address of the video's manifest and the temporary access token (`X-SPOPacToken`) the player sends with it.
- The sign-in token (`Authorization: Bearer ...`) the page sends to SharePoint's own API, which the extension reuses for one thing: looking up the transcript on the SharePoint site you are on.
- File details the page already holds: file name, display name, the file's address on SharePoint, its download address if it has one, and whether it has a transcript.
- What SharePoint tells the player about the transcript, including a temporary link to it.
- The key the page gives the player for the video's segments.
- The addresses of the video segments the player requests, and the address of the page or frame the video is in.

To see these, a small script wraps the page's `fetch` and `XMLHttpRequest` on those sites and looks at each request's address. It keeps only the ones listed above, and reads no response except the transcript information.

**What it stores**

- Your seven settings (program paths, download folder, terminal type, cookie option, save mode, whether to combine video and audio), in the browser's extension storage on your computer.
- What it found for each open tab (page address, file details, the manifest address with its temporary access token, segment addresses, download progress), in session storage that lives in memory. It is removed when you close the tab and cleared when the browser closes.
- The video key and the sign-in token stay in the page's memory and are not stored.

**What it sends**

- Requests go to the SharePoint site you are on, to Microsoft's media service (`*.svc.ms`), and to the addresses that the video's manifest and transcript information name for the segments, the key and the transcript file. These are the same requests the player makes. The access token is sent only to `*.svc.ms`, and the sign-in token only to the SharePoint site you are on.
- Nothing is sent to the developer or to any third party. There is no address in the code for that.

**What it writes**

- Files you save from the browser, like any download.
- With *Write straight to a folder I choose*: files in the folder you picked. It does not overwrite existing files. When a download fails or is cancelled it removes the files it was writing (after a cancel during the combining step, the two track files too). After a finished download it removes the two track files only when you click **Remove the two track files**.

**Things to be careful with yourself**

- Commands under Advanced contain the temporary access token. Anyone who gets a command while the token is valid could fetch that video's manifest. Don't paste them into chats or issues.
- The saved video and transcript are ordinary files on your computer. They may contain other people's faces, voices and words.

## How it works

In 2026 Microsoft changed how SharePoint delivers video, which broke command-line downloads:

1. **Tokens instead of signed URLs.** The video manifest (`videomanifest` on `*.svc.ms`) used to work with its URL alone. It now also needs an `X-SPOPacToken` header from the player; without it the server answers *401 Unauthorized*.
2. **Encrypted segments served by SharePoint.** The manifest can point at segments on your SharePoint site, which only your signed-in browser can fetch. They are encrypted with AES-128 (DASH-SEA); the key comes from the media service with the same token.
3. **A newer streaming format** without a manifest: the player fetches `oneDrive.transcode` segments from a background worker and gets the AES key from the page.

So the extension works inside the browser. A small script in the page notes the request the player makes for the video (with its token), the file details and the key the page hands to the player. The extension's background worker watches for the player's video requests on SharePoint and the media service, including those made from the player's own worker. It only observes; it does not block or change any request.

When you click **Download Video**, the extension first asks SharePoint for the original file. If the owner has not allowed that, it fetches the best video and audio segment by segment from the page itself, four at a time, waiting and retrying when SharePoint throttles or the connection drops. For AES-128-encrypted segments it uses the key the page gives the player, in your browser. It checks every part and stops with an explanation if something other than video comes back. Streams protected by Widevine, PlayReady or FairPlay are refused before any key or segment is requested.

Each track arrives as many short fragments, each with its own small index. The extension writes one index for both tracks and puts it in front of the samples, which makes an ordinary MP4 without re-encoding or copying the samples in memory (`mp4mux.js`).

Transcripts come from SharePoint's own API for the video file (`/_api/v2.1/drives/.../items/...`), which returns a temporary link to the transcript.

## Development

The extension has no build step and no dependencies. The tests need Node 22 or newer:

```
npm test                 # unit tests, no packages to install
npm install
npx playwright-core install chromium
npm run test:e2e         # the extension in Chromium, against a stand-in for SharePoint
```

See [test/README.md](test/README.md) for what they cover. They run against a simulation of SharePoint, so they cannot show that the extension works on a real tenant.

## Credits

- The handling of the 2026 SharePoint changes builds on the research and code of [ms-teams-sharepoint-downloader](https://github.com/brendangooden/ms-teams-sharepoint-downloader) by Brendan Gooden (MIT License). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- The yt-dlp button was contributed by [AboElnoor](https://github.com/AboElnoor) ([#6](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/6), [#7](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/pull/7)).
- The icons were contributed by [KrisReynoldsCCC](https://github.com/KrisReynoldsCCC) ([#4](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/pull/4)).
- [Jxck-S](https://github.com/Jxck-S) wrote the first install instructions and reported the stream-quality problem ([#1](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/1), [#3](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/3)).
- Thanks to everyone who reported what broke in 2026 in [#5](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/5) and [#8](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues/8).

## Licence

MIT, see [LICENSE](LICENSE). Third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Issues and pull requests are welcome.
