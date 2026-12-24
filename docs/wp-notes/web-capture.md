# Fast capture of web content

`apps/engine/src/web-capture/` turns the frames of a page into pictures on disk. A page is a composition of a Remotion
bundle, an HTML composition (GSAP, anime.js, a Lottie player: anything behind `window.__seek`), or a layer of our own
compositions bundle. Masters of composition clips (`mg-bundles`) and of baked layers (`layer-bake`) are encoded from
these pictures; the native renderer reads them directly.

| File | What it does |
| --- | --- |
| `cdp.ts` | A browser over Chrome's debugging pipe in CBOR: pictures arrive as bytes |
| `shell.ts` | Which browser, and its flags |
| `driver.ts` | One page: its clock, "did anything change?", the picture |
| `sources.ts` | How each kind of page is loaded and put at a frame |
| `pack.ts` | PNG → painted box, premultiplied, compressed (worker threads) |
| `store.ts` | The frame store |
| `service.ts` | A capture: missing frames, lanes, retries, limits |
| `baked.ts` | Captured frames as baked pictures of `packages/frame-program` |

## Browser

`HeadlessExperimental.beginFrame` draws a frame when we say so and answers whether anything had to be redrawn. Only
`chrome-headless-shell` has it. It is looked for in `JASPER_CAPTURE_BROWSER`, `<appdir>/browsers/` and Remotion's own
download. Without it the browser of the Remotion renders is used: every frame is captured with a screenshot, and equal
pictures are still stored once. The WebGL back end is the one the engine's probe found.

Text is hinted as the full Chrome does with fontconfig's defaults (`--font-render-hinting=slight`). The captured frames of a
real card were then the bytes of Remotion's own render in the full Chrome of the same back end (CPU: 4 of 4 frames; GPU: 3
of 4, the fourth differed in 2 pixels). GPU and CPU rasterisation themselves differ at edges and thin lines. Masters of
composition clips used to be drawn on the CPU; they are drawn on the GPU now where the probe found one, as the Program
monitor and the baked layers are.

## Clock

The page lives in virtual time (`Emulation.setVirtualTimePolicy`). Its tasks run only while it is given time; the shortest
step, 0.1 ms, runs everything due at that instant. Compositor frames carry the same time. Frame N is drawn 2 ms after
N / fps (rounded to 0.1 ms), whatever the seek needed before.

- The clock stays on multiples of 0.1 ms. Chrome rounds the times that pages and CSS animations see to 0.1 ms, up or down
  by a threshold that is random for each document; the multiples themselves are not moved.
- CSS animations started while the page loaded are set to 0 when it is ready: loading takes a little more or less
  virtual time every time.
- A page that waits for its own timers (20 frames without an answer) is given 10 ms at a time. Its clock then runs a
  little ahead until the frames catch up. This happens to pages that do not draw what `__seek` asks at once.
- The clock only runs forwards. A page asked for an earlier frame is loaded again.

## No change is missed

`hasDamage` comes from Chrome's display compositor: it is what decides whether a screen is presented again, below DOM,
CSSOM, canvas, WebGL, video, SVG and animations. The rules that make it sufficient:

1. It belongs to one frame, so the damage of every frame since the last picture is added up, those of the seek included.
2. The frame after a picture always has damage, from Chrome's own copy. One more frame is drawn a microsecond later and
   its answer ignored. A page that could have changed in that frame by itself (a pending `requestAnimationFrame`, a
   running animation, a playing video, SVG animation elements, an `OffscreenCanvas`, a frame inside the page) has its next
   frame captured in any case.
3. After 120 frames without a change, and at the end of each lane, a picture is taken anyway and compared. If it differs,
   the frames since the last picture are captured again and the rest of the capture takes every frame.

`test/web-capture-pages.test.ts` compares frames byte for byte with a Playwright screenshot of the page opened on its own
and put at that frame: DOM + SVG, canvas 2D, WebGL, a CSS animation the page runs by itself, a seeked video.

## Order

A picture must not depend on the frames drawn before it. `--disable-partial-raster` redraws changed tiles whole (otherwise
old edges stay beside new ones: `compositions/src/repaint.tsx`), and before a picture the layers are thrown away with
`content-visibility: hidden` on the body for one frame, because an animated layer keeps the resolution it was first
drawn at. Pages that use `IntersectionObserver` or are scrolled would notice, and are captured without this.

## Lanes

A lane is one warm browser with one page: two pages under `beginFrame` in one browser block each other. The missing frames
are cut into chunks of 8 and each lane takes the next one, so lanes that meet still stretches help with busy ones. A
capture starts with a lane for every 80 frames; more join while what is left takes the lanes there are more than twice a
page load. Bounds: the job's CPU slots, half the cores and at most 8 for all captures, and 400 MB of half the free memory
each. A browser that dies is replaced and its frames are captured again, three times per capture. A cancelled or failed
capture keeps the frames it finished.

## Frame store

`<appdir>/mg/<key>/` holds `index.bin`, `pictures.bin` and `meta.json` (cache bookkeeping). The key is a hash of the page's
content, props, size, rate and length, the browser's version and back end, and `WEB_CAPTURE_VERSION`: not of the app's
build. A later request adds the frames it is missing.

All numbers are little endian. `index.bin`:

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u32 | magic `4A 57 43 46` ("JWCF") |
| 4 | u32 | version, 1 |
| 8, 12 | u32 | width, height of a frame |
| 16 | u32 | F, frames of the composition |
| 20 | u32 | P, pictures |
| 24 | u64 | bytes of `pictures.bin` in use |
| 32, 36 | u32 | rate, numerator and denominator |
| 40 | 24 bytes | 0 |
| 64 | u32 × F | picture of each frame; `FFFFFFFF` = not captured yet. Padded with zeros to a multiple of 8 bytes |
| then | 48 bytes × P | pictures |

A picture:

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u64 | offset in `pictures.bin`, a multiple of 8 |
| 8 | u32 | size in bytes there |
| 12 | u32 | codec: 0 = raw, 1 = one zstd frame with a content checksum |
| 16, 20, 24, 28 | u32 | x, y, width, height of the painted box in the frame |
| 32 | 16 bytes | digest: equal digests, equal pixels |

Decoded, a picture is `width * height * 4` bytes: RGBA, 8 bits, premultiplied, sRGB, top row first, no padding. Outside its
box the frame is transparent. An empty picture has width, height and size 0.

`pictures.bin` only grows. `index.bin` is replaced whole by a rename, after the pictures it names are on disk. Bytes past
the size in the index belong to a capture that did not finish; the next one overwrites them.

zstd level 1 was chosen on 1720 × 816 pictures of a real card (5.4 MB each; user's PC, one thread): 1.9–3.2 ms to
compress, 0.8–1.8 ms to decompress, 171–205 KB. LZ4: 1.2–2.2 ms, 1.3–1.5 ms, 267–347 KB. QOI: 1.5–2.4 ms, 0.8–1.1 ms,
303–440 KB.

### Baked pictures

`bakeFrames` answers a `BakeRequest` of whole-canvas pictures. It sends messages, never pixels:

```
{ key, path, pictures: [{ index, offset, size, codec, x, y, width, height }] }
{ key, error: { code, message } }
```

`path` is a `pictures.bin`, `index` the position in `BakeRequest.frames`. A picture is announced once its bytes can be
read; announced bytes never change. Several messages about one key add up.

## Limits

- `OffthreadVideo` in a Remotion bundle needs the proxy of Remotion's renderer. Such a page fails here and is rendered by
  Remotion, as is any other page that cannot be captured; the job's log says so. Baked layers with media are not tried.
- Masters are still ProRes 4444 for the ffmpeg path: up to four encoders write a part each. For a still card that costs as
  much as the capture. The native renderer needs no master.
- Previews of Remotion compositions without a master are still rendered by Remotion.
- `bakeFrames` captures at the size of the page. Half-size requests are refused.
- Chrome has no raw picture output: a changed 1080p frame costs its PNG encoder 20–60 ms. Lanes divide it, nothing here
  removes it.
