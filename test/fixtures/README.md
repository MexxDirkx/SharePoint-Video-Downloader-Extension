# Test fixtures

`dash/` is a three-second synthetic DASH stream (a test pattern and a sine tone, no real
recording), 27 KB in all. It was made with ffmpeg 6.1:

```
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=25:duration=3 \
  -f lavfi -i sine=frequency=440:sample_rate=44100:duration=3 \
  -c:v libx264 -preset veryslow -crf 42 -bf 2 -g 25 -keyint_min 25 -sc_threshold 0 -pix_fmt yuv420p \
  -c:a aac -b:a 24k -ac 1 -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -f dash -seg_duration 1 -use_template 1 -use_timeline 0 \
  -init_seg_name 'init-$RepresentationID$.mp4' -media_seg_name 'seg-$RepresentationID$-$Number$.m4s' \
  -adaptation_sets "id=0,streams=v id=1,streams=a" manifest.mpd
```

- `init-0.mp4`, `seg-0-1.m4s` … `seg-0-3.m4s`: H.264 video with B-frames, 75 frames.
- `init-1.mp4`, `seg-1-1.m4s` … `seg-1-4.m4s`: AAC audio, 131 frames. The fourth segment is
  what is left after three seconds; the manifest, like SharePoint's, only counts three.
- `manifest.mpd`: the manifest ffmpeg wrote for them.
- `packets.json`: what ffprobe 6.1 reads from the two tracks (the header and the three
  segments of each): time, size, key-frame flag and MD5 of every packet. The tests compare
  the MP4 the extension makes with this list. `node test/fixtures/packets.js` writes it again.

The tests serve these files as they are, or encrypted with AES-128-CBC the way SharePoint
does it, and check what the extension makes of them.
