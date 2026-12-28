/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { CustomVideoDecoder, EncodedPacket, Logging, registerDecoder, VideoCodec, VideoSample } from 'mediabunny';
import { Decoder, Frame, PixelFormat, PIXEL_FORMATS, FilledFrame } from 'turbores';
import {
	assert,
	isWebKit,
} from '../../../src/misc';
import { type ProresFourCc } from '../../../src/codec';

const PRORES_LOADED_SYMBOL = Symbol.for('@mediabunny/prores loaded');
if ((globalThis as Record<symbol, unknown>)[PRORES_LOADED_SYMBOL]) {
	Logging._error(
		'[WARNING]\n@mediabunny/prores was loaded twice.'
		+ ' This will likely cause the decoder not to work correctly.'
		+ ' Check if multiple dependencies are importing different versions of @mediabunny/prores,'
		+ ' or if something is being bundled incorrectly.',
	);
}
(globalThis as Record<symbol, unknown>)[PRORES_LOADED_SYMBOL] = true;

class ProresDecoder extends CustomVideoDecoder {
	private decoder: Decoder | null = null;
	private framePool: Frame[] = [];
	private lastDecodePromise = Promise.resolve();
	private useVideoFrames = preferVideoFrameBacking && typeof VideoFrame !== 'undefined';

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	static override supports(codec: VideoCodec, config: VideoDecoderConfig): boolean {
		return codec === 'prores';
	}

	/** @internal */
	static _supportedVideoFrameFormats: PixelFormat[] | null = null;

	/** @internal */
	static _determineSupportedVideoFrameFormats() {
		const result: PixelFormat[] = [];
		const data = new Uint8Array(32);

		for (const format of PIXEL_FORMATS) {
			try {
				const frame = new VideoFrame(data, {
					format: format as VideoPixelFormat,
					codedWidth: 2,
					codedHeight: 2,
					timestamp: 0,
					duration: 0,
				});
				frame.close();

				result.push(format);
			} catch {
				// Format is not supported
			}
		}

		return result;
	}

	async init() {
		if (this.useVideoFrames) {
			// Not all VideoFrame implementations support all pixel formats, therefore let's determine the supported set
			ProresDecoder._supportedVideoFrameFormats ??= ProresDecoder._determineSupportedVideoFrameFormats();
		}

		const decoder = await Decoder.create({
			proresFourCc: this.config.codec as ProresFourCc,
			useSharedMemory: Decoder.canUseSharedMemory(),
			allowedOutputFormats: this.useVideoFrames ? ProresDecoder._supportedVideoFrameFormats! : undefined,
		});
		if (decoder instanceof Error) {
			throw decoder;
		}

		this.decoder = decoder;
	}

	async decode(packet: EncodedPacket) {
		assert(this.decoder);

		while (this.decoder.desiredSize <= 0) {
			await this.decoder.dequeued;
		}

		this.lastDecodePromise = this.runDecode(packet)
			.catch(error => this.onError(error));
	}

	private async runDecode(packet: EncodedPacket) {
		assert(this.decoder);

		let frame: Frame;
		if (this.framePool.length > 0) {
			frame = this.framePool.shift()!;
		} else {
			frame = new Frame();
		}

		const result = await this.decoder.decode(packet.data, frame);
		this.framePool.push(frame);

		if (result instanceof Error) {
			throw result;
		}

		if (result.visibleHeight < result.codedHeight && isWebKit()) {
			// WebKit has (had) a bug with displaying height-trimmed YUV frames, so we must compact the frame data a
			// little https://bugs.webkit.org/show_bug.cgi?id=317524
			this.trimCodedHeightToVisibleHeight(result);
		}

		const configColorSpace = this.config.colorSpace;
		const colorSpaceInit = {
			primaries: configColorSpace?.primaries ?? result.colorPrimariesString as VideoColorPrimaries | undefined,
			matrix: configColorSpace?.matrix ?? result.colorMatrixString as VideoMatrixCoefficients | undefined,
			transfer: configColorSpace?.transfer
				?? result.colorTransferString as VideoTransferCharacteristics | undefined,
			fullRange: configColorSpace?.fullRange ?? result.colorRangeFull,
		};

		let pixelAspectRatio = result.pixelAspectRatio;
		if (this.config.displayAspectWidth !== undefined && this.config.displayAspectHeight !== undefined) {
			pixelAspectRatio = {
				num: this.config.displayAspectWidth * result.visibleHeight,
				den: this.config.displayAspectHeight * result.visibleWidth,
			};
		}

		let displayWidth = result.visibleWidth;
		let displayHeight = result.visibleHeight;

		if (pixelAspectRatio.num > pixelAspectRatio.den) {
			displayWidth = Math.round(result.visibleWidth * pixelAspectRatio.num / pixelAspectRatio.den);
		} else {
			displayHeight = Math.round(result.visibleHeight * pixelAspectRatio.den / pixelAspectRatio.num);
		}

		let sample: VideoSample;
		if (this.useVideoFrames) {
			// Create a VideoFrame directly; this avoids the frame data being copied twice when drawing
			const frame = new VideoFrame(result.frameData, {
				format: result.pixelFormat as VideoPixelFormat,
				codedWidth: result.codedWidth,
				codedHeight: result.codedHeight,
				displayWidth,
				displayHeight,
				visibleRect: {
					x: 0,
					y: 0,
					width: result.visibleWidth,
					height: result.visibleHeight,
				},
				timestamp: packet.microsecondTimestamp,
				duration: packet.microsecondDuration,
				colorSpace: colorSpaceInit,
			});

			sample = new VideoSample(frame, {
				timestamp: packet.timestamp,
				duration: packet.duration,
			});
		} else {
			sample = new VideoSample(result.frameData, {
				format: result.pixelFormat,
				codedWidth: result.codedWidth,
				codedHeight: result.codedHeight,
				displayWidth,
				displayHeight,
				visibleRect: {
					left: 0,
					top: 0,
					width: result.visibleWidth,
					height: result.visibleHeight,
				},
				timestamp: packet.timestamp,
				duration: packet.duration,
				colorSpace: colorSpaceInit,
			});
		}

		this.onSample(sample);
	}

	private trimCodedHeightToVisibleHeight(result: FilledFrame) {
		const bytesPerSample = result.pixelFormat.includes('P') ? 2 : 1;
		const subWidth = result.pixelFormat.includes('444') ? 1 : 2;
		const subHeight = result.pixelFormat.includes('420') ? 2 : 1;

		const chromaCodedWidth = result.codedWidth / subWidth;
		const chromaCodedHeight = result.codedHeight / subHeight;
		const chromaVisibleHeight = Math.ceil(result.visibleHeight / subHeight);

		const lumaCodedPixels = result.codedWidth * result.codedHeight;
		const lumaVisiblePixels = result.codedWidth * result.visibleHeight;
		const chromaCodedPixels = chromaCodedWidth * chromaCodedHeight;
		const chromaVisiblePixels = chromaCodedWidth * chromaVisibleHeight;

		// U
		result.frameData.set(
			result.frameData.subarray(
				bytesPerSample * lumaCodedPixels,
				bytesPerSample * (lumaCodedPixels + chromaCodedPixels),
			),
			bytesPerSample * lumaVisiblePixels,
		);
		// V
		result.frameData.set(
			result.frameData.subarray(
				bytesPerSample * (lumaCodedPixels + chromaCodedPixels),
				bytesPerSample * (lumaCodedPixels + 2 * chromaCodedPixels),
			),
			bytesPerSample * (lumaVisiblePixels + chromaVisiblePixels),
		);

		if (result.pixelFormat.includes('A')) {
			// A
			result.frameData.set(
				result.frameData.subarray(
					bytesPerSample * (lumaCodedPixels + 2 * chromaCodedPixels),
					bytesPerSample * (2 * lumaCodedPixels + 2 * chromaCodedPixels),
				),
				bytesPerSample * (lumaVisiblePixels + 2 * chromaVisiblePixels),
			);
		}

		result.codedHeight = result.visibleHeight;
	}

	async flush() {
		await this.lastDecodePromise;
	}

	async close() {
		assert(this.decoder);

		await this.decoder.close();

		for (const frame of this.framePool) {
			frame.clear();
		}
	}
}

let registered = false;
let preferVideoFrameBacking = true;

/**
 * Registers an Apple ProRes decoder which Mediabunny will then use automatically when applicable. Make sure to call
 * this function before starting any decoding task.
 *
 * You can pass optional {@link ProresDecoderOptions} for additional configuration. Only the options of the first call
 * take effect.
 *
 * @group \@mediabunny/prores
 * @public
 */
export const registerProresDecoder = (options: ProresDecoderOptions = {}) => {
	if (typeof options !== 'object' || !options) {
		throw new TypeError('options must be an object.');
	}
	if (options.preferVideoFrameBacking !== undefined && typeof options.preferVideoFrameBacking !== 'boolean') {
		throw new TypeError('options.preferVideoFrameBacking, when provided, must be a boolean.');
	}

	if (registered) {
		return;
	}
	registered = true;
	preferVideoFrameBacking = options.preferVideoFrameBacking ?? true;

	registerDecoder(ProresDecoder);
};

/**
 * Options for configuring the ProRes decoder.
 *
 * @group \@mediabunny/prores
 * @public
 */
export type ProresDecoderOptions = {
	/**
	 * Whether decoded samples are backed by a `VideoFrame` when the environment supports it. This is best when the
	 * samples are drawn to a canvas, since the frame data is then copied only once. However, it restricts the
	 * decoder's output to the pixel formats the local `VideoFrame` implementation supports. When `false`, samples
	 * always hold the decoded data in the source's native pixel format, which is best when the samples are read via
	 * `VideoSample.copyTo()`.
	 *
	 * Defaults to `true`.
	 */
	preferVideoFrameBacking?: boolean;
};
