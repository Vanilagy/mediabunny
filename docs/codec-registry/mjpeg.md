---
description: Motion JPEG (MJPEG) video codec definition, including the codec string and packet data format.
---

<script setup>
import { VPBadge } from 'vitepress/theme'
</script>

<VPBadge type="info" text="Video codec" />

# MJPEG codec registration

## Description

Motion JPEG (MJPEG) encodes each video frame as a separate JPEG image.

## Codec ID

```ts
'mjpeg'
```

## `EncodedPacket` data

The packet's data must be a JPEG image as defined in [ITU-T T.81](https://www.w3.org/Graphics/JPEG/itu-t81.pdf).

## `EncodedPacket` type

Since MJPEG is intra-frame-only, every packet is a key frame and its type is
therefore always `'key'`.

## `VideoDecoderConfig` codec string

The codec string must be `'jpeg'`.

## `VideoDecoderConfig` description

`description` is not used for this codec.

## Quantizer range

MJPEG supports quantizer values in the range [0, 100].
Lower values produce higher quality, with 0 giving the highest quality and 100 the lowest.
