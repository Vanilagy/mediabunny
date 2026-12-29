# @mediabunny/mjpeg

[![](https://img.shields.io/npm/v/@mediabunny/mjpeg)](https://www.npmjs.com/package/@mediabunny/mjpeg)
[![](https://img.shields.io/bundlephobia/minzip/@mediabunny/mjpeg)](https://bundlephobia.com/package/@mediabunny/mjpeg)
[![](https://img.shields.io/npm/dm/@mediabunny/mjpeg)](https://www.npmjs.com/package/@mediabunny/mjpeg)
[![](https://img.shields.io/discord/1390044844285497344?logo=discord&label=Discord)](https://discord.gg/hmpkyYuS4U)

<div align="center">
    <img src="../../docs/public/mediabunny-logo.svg" width="180" height="180">
</div>

This extension adds Motion JPEG (MJPEG) decoding and encoding to [Mediabunny](https://github.com/Vanilagy/mediabunny) in the browser.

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

See the [guide](https://mediabunny.dev/guide/extensions/mjpeg#quality) for quality and bitrate settings.

## Building and development

The complete JavaScript package can be built alongside the rest of Mediabunny by running `npm run build` in Mediabunny's root.
