---
description: The @mediabunny/mjpeg extension provides an MJPEG decoder and encoder for the browser.
---

# @mediabunny/mjpeg

WebCodecs don't support mjpeg. This extension uses Mediabunny's [custom coder API](../supported-formats-and-codecs#custom-coders) to decode and encode Motion JPEG (MJPEG) in the browser.

<a class="!no-underline inline-flex items-center gap-1.5" :no-icon="true" href="https://github.com/Vanilagy/mediabunny/blob/main/packages/mjpeg/README.md">
	GitHub page
	<span class="vpi-arrow-right" />
</a>

## MJPEG support

| Environment | Read and write packets | Decode | Encode | Fixed quantizer | Target bitrate |
| --- | --- | --- | --- | --- | --- |
| Browser with `@mediabunny/mjpeg` | Yes | Yes | Yes | Yes | Yes |
| Server with `@mediabunny/server` | Yes | No | No | No | No |

Mediabunny can copy MJPEG packets between MP4, MOV, and Matroska files without either extension.

## Installation

This library peer-depends on Mediabunny. Install both using npm:

```bash
npm install mediabunny @mediabunny/mjpeg
```

Alternatively, directly include them using a script tag:

```html
<script src="mediabunny.js"></script>
<script src="mediabunny-mjpeg.js"></script>
```

This will expose the global objects `Mediabunny` and `MediabunnyMjpeg`. Use `mediabunny-mjpeg.d.ts` to provide types for these globals. You can download the built distribution files from the [releases page](https://github.com/Vanilagy/mediabunny/releases).

## Usage

```ts
import { registerMjpegDecoder, registerMjpegEncoder } from '@mediabunny/mjpeg';

registerMjpegDecoder();
registerMjpegEncoder();
```

Mediabunny automatically uses the registered decoder and encoder for MJPEG.

### Quality

Set a quantizer from 0 to 100. Lower values produce higher quality.

```ts
import { Quality, VideoSampleSource } from 'mediabunny';

const source = new VideoSampleSource({
	codec: 'mjpeg',
	quality: new Quality({ quantizer: 25 }),
});
```

To target an average bitrate, use `new Quality({ bitrate: 1_000_000 })` instead. The encoder ignores `bitrateMode`. An explicit quantizer takes precedence over the bitrate.
