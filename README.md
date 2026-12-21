# SharePoint Video Downloader

Chrome and Edge extension that saves Teams recordings and SharePoint, OneDrive and Stream videos you already have access to. You normally get one MP4, plus the transcript as SRT or VTT if there is one.

![The extension's popup after downloading a made-up example video](docs/screenshot.png)

## Install

It's not in the Chrome Web Store, so you load it yourself. You need version 111 or newer of Chrome, Edge or Brave. Firefox doesn't work.

1. Download the zip from the [latest release](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/releases/latest) and extract it somewhere you won't delete it.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on Developer mode.
3. Click Load unpacked and pick the folder that has `manifest.json` in it.
4. Reload any SharePoint or Teams tabs you had open.

To update, replace the files in that folder, click the reload button on the extension's card and reload your tabs.

## Use

1. Open the recording in your browser and let it play for a few seconds.
2. Click the extension icon, then Download Video.
3. Keep the tab open until it's done, then click Save in the panel at the bottom right.

For subtitles, click Transcript (SRT) or Transcript (VTT). VTT keeps the speaker names.

For recordings longer than about an hour, go to Settings and set "Save downloaded videos" to "Write straight to a folder I choose". Otherwise the whole video sits in memory. You need about twice the video's size in free disk space.

If the video and audio can't be combined, you get two files and an ffmpeg command that joins them.

## If something goes wrong

- No video found: reload the page, play the video for a few seconds and open the popup again.
- 401 or 403: your session expired. Reload the page and start again. If you got it from a command made by version 1.0, use Download Video instead, those commands stopped working in 2026.
- Low quality: set the player to its highest quality, let it play a bit and download again.
- Doesn't work inside Teams: open the recording in SharePoint or OneDrive.
- "Manifest file is missing": you picked the wrong folder, it's usually one level deeper.
- No Load unpacked button, or "blocked by your administrator": your organisation blocks this and only IT can change it.

Anything else, [open an issue](https://github.com/MexxDirkx/SharePoint-Video-Downloader-Extension/issues) with the exact message. Don't paste commands or links from the extension, they can contain an access token.

## Good to know

- It can save view-only videos. Being able to doesn't mean you're allowed to, so check your organisation's rules and think of the people in the recording.
- It doesn't work on videos you can't open yourself, or on DRM-protected ones.
- A download can't be resumed. If it stops, it starts over.
- So far it's been tested on one organisation's SharePoint, so yours may behave differently.
- Personal OneDrive (`onedrive.live.com`) isn't supported.

## ffmpeg and yt-dlp

For videos that aren't encrypted, the popup can also give you an ffmpeg or yt-dlp command under Advanced. Since 2026 most videos are encrypted, and then only Download Video works. Pick your terminal in Settings first. On Windows use PowerShell, because Command Prompt messes up the `%` signs in the video address.

## Privacy

Everything runs in your browser with your own login. There's no server and no tracking, and nothing is sent to me or anyone else. It only runs on SharePoint and Teams pages, and only talks to SharePoint and the Microsoft addresses the video comes from. Your settings are stored on your computer. What it finds on a page is kept in memory until you close the tab.

## Development

No build step. The tests need Node 22 or newer, see [test/README.md](test/README.md).

```
npm test
npm install && npx playwright-core install chromium && npm run test:e2e
```

## Credits

The 2026 fix builds on [ms-teams-sharepoint-downloader](https://github.com/brendangooden/ms-teams-sharepoint-downloader) by Brendan Gooden (MIT). [AboElnoor](https://github.com/AboElnoor) made the yt-dlp button, [KrisReynoldsCCC](https://github.com/KrisReynoldsCCC) the icons, and [Jxck-S](https://github.com/Jxck-S) wrote the first install instructions.

MIT licensed, see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Not affiliated with Microsoft.
