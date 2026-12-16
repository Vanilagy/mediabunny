/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

/// <reference types="@webgpu/types" />

import type { VideoSampleTransformationDescription } from './sample';

const WGSL_SHADER = /* wgsl */ `
struct Params {
	// dstRect: (dstLeft, dstTop, dstWidth, dstHeight) in target pixels
	dstRect: vec4f,
	// cropNorm: (cropLeft / rotW, cropTop / rotH, cropWidth / rotW, cropHeight / rotH)
	cropNorm: vec4f,
	// taps: (tapsX, tapsY)
	taps: vec2f,
	// flags: (rotationSteps 0..3, flip 0|1, discardAlpha 0|1, 0)
	flags: vec4f,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var extTex: texture_external;

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
	var pos = array<vec2f, 3>(
		vec2f(-1.0, -1.0),
		vec2f(3.0, -1.0),
		vec2f(-1.0, 3.0),
	);
	return vec4f(pos[vid], 0.0, 1.0);
}

fn unmapUv(rxIn: f32, ry: f32, rotSteps: u32, flip: bool) -> vec2f {
	let rx = select(rxIn, 1.0 - rxIn, flip);
	if (rotSteps == 1u) {
		return vec2f(ry, 1.0 - rx);
	} else if (rotSteps == 2u) {
		return vec2f(1.0 - rx, 1.0 - ry);
	} else if (rotSteps == 3u) {
		return vec2f(1.0 - ry, rx);
	}
	return vec2f(rx, ry);
}

@fragment
fn fs(@builtin(position) fragPos: vec4f) -> @location(0) vec4f {
	let discardAlpha = params.flags.z > 0.5;
	let dstLeft = params.dstRect.x;
	let dstTop = params.dstRect.y;
	let dstW = params.dstRect.z;
	let dstH = params.dstRect.w;

	if (fragPos.x < dstLeft || fragPos.x >= dstLeft + dstW || fragPos.y < dstTop || fragPos.y >= dstTop + dstH) {
		return select(vec4f(0.0, 0.0, 0.0, 0.0), vec4f(0.0, 0.0, 0.0, 1.0), discardAlpha);
	}

	let tapsX = max(1u, u32(params.taps.x));
	let tapsY = max(1u, u32(params.taps.y));
	let rotSteps = u32(params.flags.x);
	let flip = params.flags.y > 0.5;

	let pxLeft = fragPos.x - 0.5;
	let pxTop = fragPos.y - 0.5;
	let invTapsX = 1.0 / f32(tapsX);
	let invTapsY = 1.0 / f32(tapsY);

	var accum = vec4f(0.0);
	for (var iy = 0u; iy < tapsY; iy = iy + 1u) {
		let sy = (pxTop + (f32(iy) + 0.5) * invTapsY - dstTop) / dstH;
		let ry = params.cropNorm.y + sy * params.cropNorm.w;
		for (var ix = 0u; ix < tapsX; ix = ix + 1u) {
			let sx = (pxLeft + (f32(ix) + 0.5) * invTapsX - dstLeft) / dstW;
			let rx = params.cropNorm.x + sx * params.cropNorm.z;
			let uv = unmapUv(rx, ry, rotSteps, flip);
			accum = accum + textureSampleBaseClampToEdge(extTex, samp, uv);
		}
	}

	let color = accum * (invTapsX * invTapsY);
	if (discardAlpha) {
		return vec4f(color.rgb, 1.0);
	}
	return color;
}
`;

type WebGpuState = {
	device: GPUDevice;
	format: GPUTextureFormat;
	pipeline: GPURenderPipeline;
	sampler: GPUSampler;
	uniformBuffer: GPUBuffer;
	canvas: OffscreenCanvas;
	context: GPUCanvasContext;
	alphaMode?: GPUCanvasAlphaMode;
	idleTimer?: ReturnType<typeof setTimeout>;
};

// Concurrent transforms share one initialization, including the pixel check. Cache a failed check
// too, so unsupported drivers don't retry on every frame.
let initialization: Promise<WebGpuState | null> | null = null;

const initialize = async (): Promise<WebGpuState | null> => {
	if (typeof navigator === 'undefined' || !navigator.gpu || typeof OffscreenCanvas === 'undefined') {
		return null;
	}

	const adapter = await navigator.gpu.requestAdapter();
	if (!adapter) {
		return null;
	}

	const canvas = new OffscreenCanvas(2, 2);
	const context = canvas.getContext('webgpu');
	if (!context) {
		return null;
	}

	const device = await adapter.requestDevice();
	try {
		const format = navigator.gpu.getPreferredCanvasFormat();
		const module = device.createShaderModule({ code: WGSL_SHADER });
		const pipeline = await device.createRenderPipelineAsync({
			layout: 'auto',
			vertex: { module, entryPoint: 'vs' },
			fragment: { module, entryPoint: 'fs', targets: [{ format }] },
		});
		const state: WebGpuState = {
			device,
			format,
			pipeline,
			canvas,
			context,
			sampler: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
			uniformBuffer: device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
		};

		if (!await selfTest(state)) {
			device.destroy();
			return null;
		}

		void device.lost.then(() => {
			clearTimeout(state.idleTimer);
			initialization = null;
		});
		return state;
	} catch (error) {
		device.destroy();
		throw error;
	}
};

const render = (
	state: WebGpuState,
	frame: VideoFrame,
	options: VideoSampleTransformationDescription,
	timing: VideoFrameInit,
): VideoFrame | null => {
	const { width: targetWidth, height: targetHeight, fit, rotation, flip, crop } = options;
	const discardAlpha = options.alpha === 'discard';
	const [rotatedWidth, rotatedHeight] = rotation % 180 === 0
		? [frame.displayWidth, frame.displayHeight]
		: [frame.displayHeight, frame.displayWidth];

	let dstLeft = 0;
	let dstTop = 0;
	let dstW = targetWidth;
	let dstH = targetHeight;
	if (fit !== 'fill') {
		const scale = fit === 'contain'
			? Math.min(targetWidth / crop.width, targetHeight / crop.height)
			: Math.max(targetWidth / crop.width, targetHeight / crop.height);
		dstW = crop.width * scale;
		dstH = crop.height * scale;
		dstLeft = (targetWidth - dstW) / 2;
		dstTop = (targetHeight - dstH) / 2;
	}

	// Each bilinear sample covers up to 2x2 pixels. Bound the work to 16 samples per output pixel.
	const tapsX = Math.ceil(crop.width / dstW / 2);
	const tapsY = Math.ceil(crop.height / dstH / 2);
	if (tapsX > 4 || tapsY > 4) {
		return null; // Use mipmapping rather than skipping source pixels on extreme reductions.
	}

	const { device, canvas, context } = state;
	if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
		canvas.width = targetWidth;
		canvas.height = targetHeight;
	}

	const alphaMode = discardAlpha ? 'opaque' : 'premultiplied';
	if (state.alphaMode !== alphaMode) {
		context.configure({ device, format: state.format, alphaMode });
		state.alphaMode = alphaMode;
	}

	device.queue.writeBuffer(state.uniformBuffer, 0, new Float32Array([
		dstLeft, dstTop, dstW, dstH,
		crop.left / rotatedWidth, crop.top / rotatedHeight, crop.width / rotatedWidth, crop.height / rotatedHeight,
		tapsX, tapsY, 0, 0,
		rotation / 90, Number(flip), Number(discardAlpha), 0,
	]));

	const externalTexture = device.importExternalTexture({ source: frame });
	const bindGroup = device.createBindGroup({
		layout: state.pipeline.getBindGroupLayout(0),
		entries: [
			{ binding: 0, resource: { buffer: state.uniformBuffer } },
			{ binding: 1, resource: state.sampler },
			{ binding: 2, resource: externalTexture },
		],
	});

	const encoder = device.createCommandEncoder();
	const pass = encoder.beginRenderPass({
		colorAttachments: [{
			view: context.getCurrentTexture().createView(),
			loadOp: 'clear',
			storeOp: 'store',
			clearValue: discardAlpha ? { r: 0, g: 0, b: 0, a: 1 } : { r: 0, g: 0, b: 0, a: 0 },
		}],
	});
	pass.setPipeline(state.pipeline);
	pass.setBindGroup(0, bindGroup);
	pass.draw(3);
	pass.end();
	device.queue.submit([encoder.finish()]);

	// Snapshot before yielding. Another transform can resize or overwrite the shared canvas immediately.
	return new VideoFrame(canvas, timing);
};

// Some drivers accept the commands but return a blank frame. Check the complete round trip once.
const selfTest = async (state: WebGpuState) => {
	const red = new Uint8Array([255, 0, 0, 255]);
	const source = new VideoFrame(new Uint8Array([...red, ...red, ...red, ...red]), {
		format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 0,
	});
	let result: VideoFrame | null = null;
	try {
		result = render(state, source, {
			width: 2, height: 2, fit: 'fill', rotation: 0, flip: false, alpha: 'discard',
			crop: { left: 0, top: 0, width: 2, height: 2 },
		}, { timestamp: 0 });
		if (!result) return false;
		const pixels = new Uint8Array(16);
		await result.copyTo(pixels, { format: 'RGBA' });
		return pixels[0]! > 200 && pixels[1]! < 20 && pixels[2]! < 20 && pixels[3]! > 200;
	} finally {
		source.close();
		result?.close();
	}
};

/** @internal */
export const downscaleWithWebGpu = async (
	frame: VideoFrame,
	options: VideoSampleTransformationDescription,
	timing: VideoFrameInit,
): Promise<VideoFrame | null> => {
	// Leave HDR and wide-gamut tone mapping to the browser's 2D canvas path.
	const { transfer, primaries } = frame.colorSpace;
	if (['pq', 'hlg'].includes(transfer ?? '') || ['bt2020', 'smpte432'].includes(primaries ?? '')) {
		return null;
	}

	initialization ??= initialize().catch(() => null);
	const state = await initialization;
	if (!state || Math.max(options.width, options.height) > state.device.limits.maxTextureDimension2D) {
		return null;
	}

	// Release the drawing buffer after a burst of transforms. Keep the pipeline for the next batch.
	clearTimeout(state.idleTimer);
	state.idleTimer = setTimeout(() => {
		state.context.unconfigure();
		state.alphaMode = undefined;
	}, 10_000);
	if (typeof state.idleTimer === 'object' && 'unref' in state.idleTimer) {
		state.idleTimer.unref();
	}

	try {
		return render(state, frame, options, timing);
	} catch {
		// External texture import can fail for individual frames.
		return null;
	}
};
