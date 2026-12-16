/// <reference types="@webgpu/types" />

import { expect, test, vi } from 'vitest';
import { VideoSample, VideoSampleColorSpace, VideoSampleInit, VideoSampleResource } from '../../src/sample.js';
import { VideoSampleSource } from '../../src/media-source.js';
import { Output } from '../../src/output.js';
import { Mp4OutputFormat } from '../../src/output-format.js';
import { BufferTarget } from '../../src/target.js';
import { Quality } from '../../src/encode.js';
import { PacketType } from '../../src/packet.js';
import { Rectangle, Rotation, SetRequired } from '../../src/misc.js';

test('allocationSize', async () => {
	{
		const canvas = new OffscreenCanvas(1280, 720);
		canvas.getContext('2d');

		using sample = new VideoSample(canvas, { timestamp: 0 });

		const size1 = sample.allocationSize();
		expect(size1).toBe(1280 * 720 * 4);

		const size2 = sample.allocationSize({
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});
		expect(size2).toBe(1300 * 720 * 4);
	}

	{
		const data = new Uint8Array(1280 * 720 * 4);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'RGBA',
		});

		const size1 = sample.allocationSize();
		expect(size1).toBe(1280 * 720 * 4);

		const size2 = sample.allocationSize({
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});
		expect(size2).toBe(1300 * 720 * 4);
	}

	{
		const data = new Uint8Array(1280 * 720 * 1.5);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'I420',
		});

		const size1 = sample.allocationSize();
		expect(size1).toBe(1280 * 720 * 1.5);

		const size2 = sample.allocationSize({ format: 'RGBA' });
		expect(size2).toBe(1280 * 720 * 4);

		const size3 = sample.allocationSize({
			format: 'RGBA',
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});
		expect(size3).toBe(1300 * 720 * 4);
	}
});

test('copyTo and plane layouts', async () => {
	const buffer = new ArrayBuffer(1e7);

	{
		const canvas = new OffscreenCanvas(1280, 720);
		canvas.getContext('2d');

		using sample = new VideoSample(canvas, { timestamp: 0 });
		const layout = await sample.copyTo(buffer);

		expect(layout).toEqual([{
			offset: 0,
			stride: 1280 * 4,
		}]);
	}

	{
		const canvas = new OffscreenCanvas(1280, 720);
		canvas.getContext('2d');

		using sample = new VideoSample(canvas, { timestamp: 0 });
		const layout = await sample.copyTo(buffer, {
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});

		expect(layout).toEqual([{
			offset: 0,
			stride: 1300 * 4,
		}]);
	}

	{
		const data = new Uint8Array(1280 * 720 * 4);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'RGBA',
		});
		const layout = await sample.copyTo(buffer);

		expect(layout).toEqual([{
			offset: 0,
			stride: 1280 * 4,
		}]);
	}

	{
		const data = new Uint8Array(1280 * 720 * 4);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'RGBA',
		});
		const layout = await sample.copyTo(buffer, {
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});

		expect(layout).toEqual([{
			offset: 0,
			stride: 1300 * 4,
		}]);
	}

	{
		const data = new Uint8Array(1300 * 720 * 4);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'RGBA',
			layout: [{
				offset: 0,
				stride: 1300 * 4,
			}],
		});
		const layout = await sample.copyTo(buffer);

		expect(layout).toEqual([{
			offset: 0,
			stride: 1280 * 4,
		}]);

		using clone = sample.clone();
		const clonedLayout = await clone.copyTo(buffer);

		expect(clonedLayout).toEqual([{
			offset: 0,
			stride: 1280 * 4,
		}]);
	}

	{
		const data = new Uint8Array(1280 * 720 * 1.5);
		using sample = new VideoSample(data, {
			timestamp: 0,
			codedWidth: 1280,
			codedHeight: 720,
			format: 'I420',
		});
		const layout = await sample.copyTo(buffer);

		expect(layout).toEqual([{
			offset: 0,
			stride: 1280,
		}, {
			offset: 1280 * 720,
			stride: 1280 / 2,
		}, {
			offset: 1280 * 720 + (1280 / 2) * (720 / 2),
			stride: 1280 / 2,
		}]);

		const rgbLayout = await sample.copyTo(buffer, { format: 'RGBA' });

		expect(rgbLayout).toEqual([{
			offset: 0,
			stride: 4 * 1280,
		}]);
	}
});

test('RGB conversion for ArrayBuffer-backed data', async () => {
	// 2x2 RGBA image with distinct, easily-verifiable pixels
	const src = new Uint8Array([
		10, 20, 30, 255, 40, 50, 60, 255,
		70, 80, 90, 255, 100, 110, 120, 255,
	]);

	{
		// RGBA -> BGRA: R and B should swap
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'RGBA',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		const layout = await sample.copyTo(dest, { format: 'BGRA' });

		expect(layout).toEqual([{ offset: 0, stride: 2 * 4 }]);
		expect(Array.from(dest)).toEqual([
			30, 20, 10, 255, 60, 50, 40, 255,
			90, 80, 70, 255, 120, 110, 100, 255,
		]);
	}

	{
		// RGBA -> RGBA: no swap, bytes copied through unchanged
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'RGBA',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'RGBA' });

		expect(Array.from(dest)).toEqual(Array.from(src));
	}

	{
		// RGBA -> BGRX: R and B should swap
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'RGBA',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'BGRX' });

		expect(Array.from(dest)).toEqual([
			30, 20, 10, 255, 60, 50, 40, 255,
			90, 80, 70, 255, 120, 110, 100, 255,
		]);
	}

	{
		// BGRA -> RGBA: R and B should swap
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'BGRA',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'RGBA' });

		expect(Array.from(dest)).toEqual([
			30, 20, 10, 255, 60, 50, 40, 255,
			90, 80, 70, 255, 120, 110, 100, 255,
		]);
	}

	{
		// BGRA -> BGRA: no swap
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'BGRA',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'BGRA' });

		expect(Array.from(dest)).toEqual(Array.from(src));
	}

	{
		// RGBX -> RGBA: X (whatever it is) becomes 255 to mean A
		const xSrc = new Uint8Array([
			10, 20, 30, 0, 40, 50, 60, 77,
			70, 80, 90, 128, 100, 110, 120, 200,
		]);

		using sample = new VideoSample(xSrc.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'RGBX',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'RGBA' });

		expect(Array.from(dest)).toEqual([
			10, 20, 30, 255, 40, 50, 60, 255,
			70, 80, 90, 255, 100, 110, 120, 255,
		]);
	}

	{
		// RGBX -> BGRA: R and B swap, X becomes 255 to mean A
		const xSrc = new Uint8Array([
			10, 20, 30, 0, 40, 50, 60, 77,
			70, 80, 90, 128, 100, 110, 120, 200,
		]);

		using sample = new VideoSample(xSrc.slice(), {
			timestamp: 0,
			codedWidth: 2,
			codedHeight: 2,
			format: 'RGBX',
		});

		const dest = new Uint8Array(2 * 2 * 4);
		await sample.copyTo(dest, { format: 'BGRA' });

		expect(Array.from(dest)).toEqual([
			30, 20, 10, 255, 60, 50, 40, 255,
			90, 80, 70, 255, 120, 110, 100, 255,
		]);
	}
});

test('crop (rect option) for ArrayBuffer-backed data', async () => {
	// 4x4 RGBA image where each pixel's R/G channels encode (x, y)
	const width = 4;
	const height = 4;
	const src = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			src[i] = x;
			src[i + 1] = y;
			src[i + 2] = 0;
			src[i + 3] = 255;
		}
	}

	{
		// Crop a 2x2 region at (1, 1)
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: width,
			codedHeight: height,
			format: 'RGBA',
		});

		const size = sample.allocationSize({ rect: { x: 1, y: 1, width: 2, height: 2 } });
		expect(size).toBe(2 * 2 * 4);

		const dest = new Uint8Array(size);
		const layout = await sample.copyTo(dest, { rect: { x: 1, y: 1, width: 2, height: 2 } });

		expect(layout).toEqual([{ offset: 0, stride: 2 * 4 }]);
		expect(Array.from(dest)).toEqual([
			1, 1, 0, 255, 2, 1, 0, 255,
			1, 2, 0, 255, 2, 2, 0, 255,
		]);
	}

	{
		// Crop an offset rect at the top-right corner
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: width,
			codedHeight: height,
			format: 'RGBA',
		});

		const dest = new Uint8Array(2 * 1 * 4);
		const layout = await sample.copyTo(dest, { rect: { x: 2, y: 0, width: 2, height: 1 } });

		expect(layout).toEqual([{ offset: 0, stride: 2 * 4 }]);
		expect(Array.from(dest)).toEqual([
			2, 0, 0, 255, 3, 0, 0, 255,
		]);
	}

	{
		// Crop combined with a custom destination stride (padding between rows)
		using sample = new VideoSample(src.slice(), {
			timestamp: 0,
			codedWidth: width,
			codedHeight: height,
			format: 'RGBA',
		});

		const stride = 3 * 4; // wider than the crop, leaving trailing padding
		const dest = new Uint8Array(stride * 2);
		const layout = await sample.copyTo(dest, {
			rect: { x: 0, y: 2, width: 2, height: 2 },
			layout: [{ offset: 0, stride }],
		});

		expect(layout).toEqual([{ offset: 0, stride }]);
		// Row 0 of crop (y=2): pixels (0,2) and (1,2), then 4 bytes of untouched padding
		expect(Array.from(dest.subarray(0, 8))).toEqual([0, 2, 0, 255, 1, 2, 0, 255]);
		expect(Array.from(dest.subarray(stride, stride + 8))).toEqual([0, 3, 0, 255, 1, 3, 0, 255]);
	}
});

test('copyTo RGB conversion failure closes temporary frame', async () => {
	using sample = new VideoSample(new Uint8Array(4 * 4 * 3 / 2), {
		format: 'I420',
		codedWidth: 4,
		codedHeight: 4,
		timestamp: 0,
	});
	const toVideoFrameSpy = vi.spyOn(sample, 'toVideoFrame');

	// Too small
	await expect(sample.copyTo(new Uint8Array(4), { format: 'RGBA' })).rejects.toThrow();

	const frame = toVideoFrameSpy.mock.results[0]!.value as VideoFrame;
	expect(frame.format).toBe(null);
});

test('draw with flip', () => {
	using sample = makeCoordinateSample({ flip: true });
	const pixels = drawToPixels(sample, 4, 4);

	expect(pixelAt(pixels, 4, 0, 0)).toEqual([3, 0]);
	expect(pixelAt(pixels, 4, 3, 0)).toEqual([0, 0]);
	expect(pixelAt(pixels, 4, 0, 3)).toEqual([3, 3]);
});

test('draw with rotation then flip', () => {
	using sample = makeCoordinateSample({ rotation: 90, flip: true });
	const pixels = drawToPixels(sample, 4, 4);

	expect(pixelAt(pixels, 4, 0, 0)).toEqual([0, 0]);
	expect(pixelAt(pixels, 4, 3, 0)).toEqual([0, 3]);
	expect(pixelAt(pixels, 4, 0, 3)).toEqual([3, 0]);
});

test('drawWithFit with rotation, flip and crop', () => {
	using sample = makeCoordinateSample({ rotation: 90, flip: true });

	const canvas = new OffscreenCanvas(1, 4);
	const context = canvas.getContext('2d', { willReadFrequently: true })!;
	context.imageSmoothingEnabled = false;
	sample.drawWithFit(context, {
		fit: 'fill',
		crop: { left: 3, top: 0, width: 1, height: 4 },
	});

	const pixels = context.getImageData(0, 0, 1, 4).data;
	expect(pixelAt(pixels, 1, 0, 0)).toEqual([0, 3]);
	expect(pixelAt(pixels, 1, 0, 3)).toEqual([3, 3]);
});

test('transform with flip metadata and additional rotation', async () => {
	using sample = makeCoordinateSample({ flip: true });
	using result = await sample.transform({ rotate: 90 });

	expect(result.rotation).toBe(0);
	expect(result.flip).toBe(false);

	const pixels = drawToPixels(result, 4, 4);
	expect(pixelAt(pixels, 4, 3, 3)).toEqual([0, 0]);
	expect(pixelAt(pixels, 4, 0, 3)).toEqual([0, 3]);
	expect(pixelAt(pixels, 4, 3, 0)).toEqual([3, 0]);
});

test('toVideoFrame with visibleRect offset', async () => {
	using sample = makeCoordinateSample({ visibleRect: { left: 1, top: 2, width: 2, height: 2 } });

	const frame = sample.toVideoFrame();
	const data = new Uint8Array(frame.allocationSize());
	await frame.copyTo(data);
	frame.close();

	expect(Array.from(data)).toEqual([
		1, 2, 0, 255, 2, 2, 0, 255,
		1, 3, 0, 255, 2, 3, 0, 255,
	]);
});

test('drawWithFit with out-of-bounds crop', () => {
	using sample = makeCoordinateSample({});

	const canvas = new OffscreenCanvas(4, 4);
	const context = canvas.getContext('2d', { willReadFrequently: true })!;
	context.imageSmoothingEnabled = false;
	sample.drawWithFit(context, {
		fit: 'fill',
		// Gets clamped to a width of 2
		crop: { left: 2, top: 0, width: 4, height: 4 },
	});

	const pixels = context.getImageData(0, 0, 4, 4).data;
	expect(pixelAt(pixels, 4, 0, 0)).toEqual([2, 0]);
	expect(pixelAt(pixels, 4, 1, 0)).toEqual([2, 0]);
	expect(pixelAt(pixels, 4, 2, 0)).toEqual([3, 0]);
	expect(pixelAt(pixels, 4, 3, 0)).toEqual([3, 0]);
});

test('Concurrent WebGPU downscales preserve orientation, letterboxing and alpha', async ({ skip }) => {
	if (!await navigator.gpu?.requestAdapter()) {
		skip();
		return;
	}

	const canvas = new OffscreenCanvas(256, 256);
	const context = canvas.getContext('2d')!;
	context.fillStyle = 'red';
	context.fillRect(0, 0, 128, 256);
	context.fillStyle = 'blue';
	context.fillRect(128, 0, 128, 256);
	using sample = new VideoSample(canvas, { timestamp: 0 });
	const imports = vi.spyOn(GPUDevice.prototype, 'importExternalTexture');

	const check = async (rotation: Rotation, flip: boolean) => {
		const alpha = flip ? 'discard' : 'keep';
		const width = flip ? 96 : 80;
		using result = await sample.transform({ width, height: 64, fit: 'contain', rotate: rotation, flip, alpha });
		const pixels = drawToPixels(result, width, 64);
		expect(pixels[3]).toBe(flip ? 255 : 0);

		const reference = new OffscreenCanvas(width, 64).getContext('2d')!;
		sample.drawWithFit(reference, { fit: 'contain', rotation, flip });
		for (const [x, y] of [[24, 16], [64, 48]] as const) {
			const offset = (y * width + x) * 4;
			expect(pixels.slice(offset, offset + 4)).toEqual(reference.getImageData(x, y, 1, 1).data);
		}
	};

	const rotations: Rotation[] = [0, 90, 180, 270];
	await Promise.all(rotations.flatMap(rotation => [check(rotation, false), check(rotation, true)]));

	// The 2D fallback produces the same pixels. Check that the input actually reached the GPU.
	const source = sample.toCanvasImageSource();
	expect(imports.mock.calls.filter(([input]) => input.source === source)).toHaveLength(8);
});

test('transform after a failed transform', async () => {
	const closedSample = makeCoordinateSample({});
	closedSample.close();
	await expect(closedSample.transform({ flip: true })).rejects.toThrow('closed');

	// Uses the same cached canvas as the failed transform
	using sample = makeCoordinateSample({});
	using transformed = await sample.transform({});

	const pixels = drawToPixels(transformed, 4, 4);
	expect(pixelAt(pixels, 4, 0, 0)).toEqual([0, 0]);
	expect(pixelAt(pixels, 4, 1, 0)).toEqual([1, 0]);
	expect(pixelAt(pixels, 4, 2, 0)).toEqual([2, 0]);
	expect(pixelAt(pixels, 4, 3, 0)).toEqual([3, 0]);
});

/** 4x4 RGBA sample where each pixel's R/G channels encode its (x, y) position. */
const makeCoordinateSample = (init: { rotation?: Rotation; flip?: boolean; visibleRect?: Rectangle }) => {
	const data = new Uint8Array(4 * 4 * 4);
	for (let y = 0; y < 4; y++) {
		for (let x = 0; x < 4; x++) {
			const i = (y * 4 + x) * 4;
			data[i] = x;
			data[i + 1] = y;
			data[i + 2] = 0;
			data[i + 3] = 255;
		}
	}

	return new VideoSample(data, {
		format: 'RGBA',
		codedWidth: 4,
		codedHeight: 4,
		timestamp: 0,
		rotation: init.rotation,
		flip: init.flip,
		visibleRect: init.visibleRect,
	});
};

const drawToPixels = (sample: VideoSample, width: number, height: number) => {
	const canvas = new OffscreenCanvas(width, height);
	const context = canvas.getContext('2d', { willReadFrequently: true })!;
	context.imageSmoothingEnabled = false;
	sample.draw(context, 0, 0, width, height);

	return context.getImageData(0, 0, width, height).data;
};

const pixelAt = (pixels: Uint8ClampedArray, width: number, x: number, y: number) => {
	const i = (y * width + x) * 4;
	return [pixels[i]!, pixels[i + 1]!];
};

test('null format', async () => {
	const canvas = new OffscreenCanvas(1280, 720);
	canvas.getContext('2d');

	const frame = new VideoFrame(canvas, { timestamp: 0 });
	using sample = new VideoSample(frame);
	// @ts-expect-error Sybau
	sample.format = null;

	expect(() => sample.allocationSize()).toThrow('when format is null');
	await expect(async () => sample.copyTo(new ArrayBuffer())).rejects.toThrow('when format is null');

	// BUT: See https://github.com/Vanilagy/mediabunny/issues/267
	const size = sample.allocationSize({ format: 'RGBA' });
	expect(size).toBe(1280 * 720 * 4);
	const buffer = new ArrayBuffer(size);
	const layout = await sample.copyTo(buffer, { format: 'RGBA' });

	expect(layout).toEqual([{
		offset: 0,
		stride: 1280 * 4,
	}]);

	sample.allocationSize({ format: 'RGBX' });
	sample.allocationSize({ format: 'BGRA' });
	sample.allocationSize({ format: 'BGRX' });
	await sample.copyTo(buffer, { format: 'RGBX' });
	await sample.copyTo(buffer, { format: 'BGRA' });
	await sample.copyTo(buffer, { format: 'BGRX' });
});

test('encodeOptions', async () => {
	const canvas = new OffscreenCanvas(100, 100);
	canvas.getContext('2d');

	// The default is an empty object
	using a = new VideoSample(canvas, { timestamp: 0 });
	expect(a.encodeOptions).toEqual({});

	// It can be overridden via the setter
	a.setEncodeOptions({ keyFrame: true });
	expect(a.encodeOptions).toEqual({ keyFrame: true });

	// Cloning carries the encode options over
	using aClone = a.clone();
	expect(aClone.encodeOptions).toEqual({ keyFrame: true });

	// Transforming carries the encode options over
	using aTransformed = await a.transform({ width: 2 });
	expect(aTransformed.encodeOptions).toEqual({ keyFrame: true });

	// It can be set via the constructor
	using b = new VideoSample(canvas, { timestamp: 0, encodeOptions: { keyFrame: true } });
	expect(b.encodeOptions).toEqual({ keyFrame: true });
});

test('encodeOptions, key frame forcing', async () => {
	const samples = Array.from({ length: 5 }, (_, i) => makeRedSample(i / 30, { keyFrame: true }));

	await encodeAndAssertPacketTypes(
		samples,
		['key', 'key', 'key', 'key', 'key'],
	);
});

test('encodeOptions add() override', async () => {
	const samples = Array.from({ length: 5 }, (_, i) => makeRedSample(i / 30, { keyFrame: true }));

	await encodeAndAssertPacketTypes(
		samples,
		['key', 'delta', 'delta', 'delta', 'delta'],
		samples.map(() => ({ keyFrame: false })),
	);
});

const makeRedSample = (timestamp: number, encodeOptions?: VideoEncoderEncodeOptions) => {
	const canvas = new OffscreenCanvas(100, 100);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(0, 0, 100, 100);

	return new VideoSample(canvas, {
		timestamp,
		duration: 1 / 30,
		encodeOptions,
	});
};

const encodeAndAssertPacketTypes = async (
	samples: VideoSample[],
	expectedPacketTypes: PacketType[],
	addOptions?: (VideoEncoderEncodeOptions | undefined)[],
) => {
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	let i = 0;
	const videoSource = new VideoSampleSource({
		codec: 'vp8',
		quality: new Quality('medium'),
		onEncodedPacket: packet => expect(packet.type).toBe(expectedPacketTypes[i++]),
	});
	output.addVideoTrack(videoSource);
	await output.start();

	for (let i = 0; i < samples.length; i++) {
		await videoSource.add(samples[i]!, addOptions?.[i]);
		samples[i]!.close();
	}

	await output.finalize();
};

test('Treat non-standard VideoFrame color space values as unknown', () => {
	const frame = new VideoFrame(new Uint8Array(16), { format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 0 });

	Object.defineProperty(frame, 'colorSpace', {
		value: { primaries: 'unspecified', transfer: 'unspecified', matrix: 'smpte170m', fullRange: true },
	});

	using sample = new VideoSample(frame);
	expect(sample.colorSpace.primaries).toBe(null);
	expect(sample.colorSpace.transfer).toBe(null);
	expect(sample.colorSpace.matrix).toBe('smpte170m');
	expect(sample.colorSpace.fullRange).toBe(true);
});

test('VideoSample from a closed VideoFrame', () => {
	const frame = new VideoFrame(new Uint8Array(16), { format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 0 });
	frame.close();

	expect(() => new VideoSample(frame)).toThrow(TypeError);
});

test('toVideoFrame of a resource-backed sample without duration', () => {
	using sample = new VideoSample(new TestVideoSampleResource(), { timestamp: 0 });
	const frame = sample.toVideoFrame();
	frame.close();

	// Like for all other sample types, a 0 duration becomes no duration at all
	expect(frame.duration).toBe(null);
});

class TestVideoSampleResource extends VideoSampleResource {
	getFormat() {
		return 'RGBA' as const;
	}

	getCodedWidth() {
		return 2;
	}

	getCodedHeight() {
		return 2;
	}

	getSquarePixelWidth() {
		return 2;
	}

	getSquarePixelHeight() {
		return 2;
	}

	getColorSpace() {
		return new VideoSampleColorSpace();
	}

	getDataPlanes() {
		return [{ data: new Uint8Array(2 * 2 * 4), stride: 2 * 4 }];
	}

	toRgbSample(init: SetRequired<VideoSampleInit, 'timestamp'>) {
		return new VideoSample(this, init);
	}

	close() {}
}
