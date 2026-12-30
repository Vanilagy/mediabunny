/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import {
	type MaybePromise,
	VideoSamplePixelFormat,
	VideoSampleResource,
	VideoSampleColorSpace,
	SetRequired,
	VideoSampleInit,
	VideoSample,
	VideoDataPlane,
	VideoSampleTransformationDescription,
} from 'mediabunny';
import * as NodeAv from 'node-av';
import { assert, toUint8Array } from '../../../src/misc';
import {
	isRgbPixelFormat,
	toPixelFormat,
	unmapColorPrimaries,
	unmapTransferCharacteristics,
	unmapMatrixCoefficients,
	fromPixelFormat,
	mapColorPrimaries,
	mapMatrixCoefficients,
	mapTransferCharacteristics,
} from './misc';

const JPEG_RANGE_PIX_FORMATS = new Set([
	NodeAv.AV_PIX_FMT_YUVJ411P,
	NodeAv.AV_PIX_FMT_YUVJ420P,
	NodeAv.AV_PIX_FMT_YUVJ422P,
	NodeAv.AV_PIX_FMT_YUVJ440P,
	NodeAv.AV_PIX_FMT_YUVJ444P,
]);

/**
 * A custom `VideoSampleResource` backed by NodeAV's
 * [`Frame`](https://seydx.github.io/node-av/api/lib/classes/Frame.html), which in turn is backed by FFmpeg's
 * [`AVFrame`](https://ffmpeg.org/doxygen/2.7/structAVFrame.html). You can use this resource to create `VideoSample`
 * instances that are directly backed by FFmpeg's `AVFrame` without data having to be copied. Since `AVFrame`s can
 * themselves be backed by data on the GPU, this enables zero-copy hardware-accelerated decode and encode paths.
 *
 * When using Electron, you can directly create `Frame` instances without the data having to leave the GPU. For more,
 * see [NodeAV's docs](https://seydx.github.io/node-av/api/lib/classes/Frame.html).
 *
 * When passed, the `Frame` is now owned by resource, meaning it takes care of closing the frame later. If you want to
 * keep a copy for your own use, clone the frame first.
 *
 * @group \@mediabunny/server
 * @public
 */
export class AvFrameVideoSampleResource extends VideoSampleResource {
	/** @internal */
	_frame: NodeAv.Frame | null;

	/**
	 * The NodeAV [`Frame`](https://seydx.github.io/node-av/api/lib/classes/Frame.html) instance backing this resource.
	 * Access throws if the resource has already been closed.
	 */
	get frame() {
		if (!this._frame) {
			throw new Error('AvFrameVideoSampleResource has been closed.');
		}

		return this._frame;
	}

	constructor(frame: NodeAv.Frame) {
		super();

		if (!(frame instanceof NodeAv.Frame)) {
			throw new TypeError('frame must be a NodeAv.Frame.');
		}
		if (frame.getMediaType() !== NodeAv.AVMEDIA_TYPE_VIDEO) {
			throw new Error('AvFrameVideoSampleResource must be initialized with a video frame.');
		}

		this._frame = frame;
	}

	getFormat(): VideoSamplePixelFormat | null {
		return toPixelFormat(this.frame.format as NodeAv.AVPixelFormat);
	}

	getCodedWidth(): number {
		return this.frame.width;
	}

	getCodedHeight(): number {
		return this.frame.height;
	}

	getSquarePixelWidth(): number {
		if (this.frame.sampleAspectRatio.num > this.frame.sampleAspectRatio.den) {
			return Math.round(this.frame.width * this.frame.sampleAspectRatio.num / this.frame.sampleAspectRatio.den);
		} else {
			return this.frame.width;
		}
	}

	getSquarePixelHeight(): number {
		if (
			this.frame.sampleAspectRatio.num > this.frame.sampleAspectRatio.den
			|| this.frame.sampleAspectRatio.num === 0 // FFmpeg uses 0:1 for an unknown aspect ratio
		) {
			return this.frame.height;
		} else {
			return Math.round(this.frame.height * this.frame.sampleAspectRatio.den / this.frame.sampleAspectRatio.num);
		}
	}

	getColorSpace(): VideoSampleColorSpace {
		return new VideoSampleColorSpace({
			primaries: unmapColorPrimaries(this.frame.colorPrimaries) as VideoColorPrimaries | null,
			transfer: unmapTransferCharacteristics(this.frame.colorTrc) as VideoTransferCharacteristics | null,
			matrix: unmapMatrixCoefficients(this.frame.colorSpace) as VideoMatrixCoefficients | null,
			fullRange: this.frame.colorRange === NodeAv.AVCOL_RANGE_JPEG
				|| JPEG_RANGE_PIX_FORMATS.has(this.frame.format as NodeAv.AVPixelFormat)
				? true
				: this.frame.colorRange === NodeAv.AVCOL_RANGE_MPEG
					? false
					: null,
		});
	}

	close(): void {
		this.frame.free();
		this._frame = null;
	}

	getDataPlanes(): MaybePromise<VideoDataPlane[]> {
		assert(this.frame.data);

		return this.frame.data.map((data, i) => ({
			data: toUint8Array(data),
			stride: this.frame.linesize[i]!,
		}));
	}

	async toRgbSample(
		init: SetRequired<VideoSampleInit, 'timestamp'>,
		// Will respect it when somebody complains
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		colorSpace: PredefinedColorSpace,
	): Promise<VideoSample> {
		const width = this.frame.width;
		const height = this.frame.height;

		// A separate ref so we can fill in unspecified color properties without changing the original frame
		const srcFrame = new NodeAv.Frame();
		srcFrame.alloc();
		srcFrame.ref(this.frame);

		const srcIsRgb = isRgbPixelFormat(srcFrame.format as NodeAv.AVPixelFormat);
		if (srcFrame.colorPrimaries === NodeAv.AVCOL_PRI_UNSPECIFIED) {
			srcFrame.colorPrimaries = NodeAv.AVCOL_PRI_BT709;
		}
		if (srcFrame.colorTrc === NodeAv.AVCOL_TRC_UNSPECIFIED) {
			srcFrame.colorTrc = srcIsRgb ? NodeAv.AVCOL_TRC_IEC61966_2_1 : NodeAv.AVCOL_TRC_BT709;
		}
		if (srcFrame.colorSpace === NodeAv.AVCOL_SPC_UNSPECIFIED) {
			srcFrame.colorSpace = srcIsRgb ? NodeAv.AVCOL_SPC_RGB : NodeAv.AVCOL_SPC_BT709;
		}
		if (srcFrame.colorRange === NodeAv.AVCOL_RANGE_UNSPECIFIED) {
			srcFrame.colorRange = srcIsRgb ? NodeAv.AVCOL_RANGE_JPEG : NodeAv.AVCOL_RANGE_MPEG;
		}

		const dstFrame = new NodeAv.Frame();
		dstFrame.alloc();
		dstFrame.width = width;
		dstFrame.height = height;
		dstFrame.format = fromPixelFormat('RGBA');
		dstFrame.allocBuffer();

		dstFrame.colorPrimaries = srcFrame.colorPrimaries;
		dstFrame.colorTrc = srcFrame.colorTrc;
		dstFrame.colorSpace = NodeAv.AVCOL_SPC_RGB;
		dstFrame.colorRange = NodeAv.AVCOL_RANGE_JPEG;

		// Left unconfigured on purpose: getContext/initContext ignore the frames' color properties and use BT.601
		const scaler = new NodeAv.SoftwareScaleContext();
		scaler.allocContext();
		scaler.setOption('sws_flags', 'bilinear');

		try {
			const ret = await scaler.scaleFrame(dstFrame, srcFrame);
			NodeAv.FFmpegError.throwIfError(ret, 'Scale frame');
		} finally {
			scaler.freeContext();
			srcFrame.free();
		}

		dstFrame.sampleAspectRatio = this.frame.sampleAspectRatio;

		return new VideoSample(new AvFrameVideoSampleResource(dstFrame), init);
	}
}

export const copyVideoSampleToAvFrame = async (sample: VideoSample, frame: NodeAv.Frame, lastBuffer: Buffer | null) => {
	assert(sample.format !== null);

	frame.unref();

	const widenFrom12To16Bit = sample.format === 'I420AP12'; // Need to widen this because of the missing pixel format

	frame.format = widenFrom12To16Bit
		? NodeAv.AV_PIX_FMT_YUVA420P16LE
		: fromPixelFormat(sample.format);
	frame.width = sample.codedWidth;
	frame.height = sample.codedHeight;
	frame.sampleAspectRatio = new NodeAv.Rational(
		sample.pixelAspectRatio.num,
		sample.pixelAspectRatio.den,
	);
	frame.colorPrimaries = mapColorPrimaries(sample.colorSpace.primaries ?? 'unknown')
		?? NodeAv.AVCOL_PRI_UNSPECIFIED;
	frame.colorSpace = mapMatrixCoefficients(sample.colorSpace.matrix ?? 'unknown')
		?? NodeAv.AVCOL_SPC_UNSPECIFIED;
	frame.colorTrc = mapTransferCharacteristics(sample.colorSpace.transfer ?? 'unknown')
		?? NodeAv.AVCOL_TRC_UNSPECIFIED;
	frame.colorRange = sample.colorSpace.fullRange === false
		? NodeAv.AVCOL_RANGE_MPEG
		: sample.colorSpace.fullRange === true
			? NodeAv.AVCOL_RANGE_JPEG
			: NodeAv.AVCOL_RANGE_UNSPECIFIED;

	const size = sample.allocationSize();
	if (!lastBuffer || lastBuffer.byteLength !== size) {
		lastBuffer = Buffer.from({ length: size });
	}

	await sample.copyTo(lastBuffer);

	if (widenFrom12To16Bit) {
		const values = new Uint16Array(lastBuffer.buffer, lastBuffer.byteOffset, lastBuffer.byteLength / 2);
		for (let i = 0; i < values.length; i++) {
			values[i] = (values[i]! << 4) | (values[i]! >> 8);
		}
	}

	frame.fromBuffer(lastBuffer);

	return lastBuffer;
};

const MAX_CHROMA_SUBSAMPLING = 4;
const UNSUBSAMPLED_PIXEL_FORMATS = [
	'yuv444p',
	'yuva444p',
	'yuv444p10le',
	'yuva444p10le',
	'yuv444p12le',
	'yuva444p12le',
	'yuv444p16le',
	'yuva444p16le',
	'gbrp',
	'gbrap',
	'gbrp10le',
	'gbrap10le',
	'gbrp12le',
	'gbrap12le',
	'gbrp16le',
	'gbrap16le',
	'rgba',
	'bgra',
	'rgb0',
	'bgr0',
].join('|');

const createGraph = async (srcArgs: string, filters: string) => {
	const graph = new NodeAv.FilterGraph();
	graph.alloc();
	try {
		const bufferSrc = graph.createFilter(NodeAv.Filter.getByName('buffer')!, 'src', srcArgs);
		const bufferSink = graph.createFilter(NodeAv.Filter.getByName('buffersink')!, 'sink');
		assert(bufferSrc && bufferSink);

		// The naming here looks inverted but matches FFmpeg's parse semantics: from the parsed chain's
		// perspective, its inputs are fed by the graph's existing outputs (the buffer src), and its outputs
		// feed the graph's existing inputs (the buffer sink).
		const outputs = NodeAv.FilterInOut.createList([{ name: 'in', filterCtx: bufferSrc, padIdx: 0 }]);
		const inputs = NodeAv.FilterInOut.createList([{ name: 'out', filterCtx: bufferSink, padIdx: 0 }]);

		const parseRet = graph.parsePtr(`[in]${filters}[out]`, inputs, outputs);
		NodeAv.FFmpegError.throwIfError(parseRet, 'FilterGraph.parsePtr');

		const configRet = await graph.config();
		NodeAv.FFmpegError.throwIfError(configRet, 'FilterGraph.config');
		return { graph, bufferSrc, bufferSink };
	} catch (error) {
		graph.free();
		throw error;
	}
};

type ConfiguredGraph = Awaited<ReturnType<typeof createGraph>>;
type GraphSlot = { key: string; idle: ConfiguredGraph | null };

const slots = new WeakMap<AbortSignal, GraphSlot>();

const getSlot = (lifetime: AbortSignal) => {
	const existing = slots.get(lifetime);
	if (existing) {
		return existing;
	}

	const slot: GraphSlot = { key: '', idle: null };
	slots.set(lifetime, slot);
	lifetime.addEventListener('abort', () => {
		slot.idle?.graph.free();
		slots.delete(lifetime);
	}, { once: true });
	return slot;
};

export const transformVideoSample = async (
	sample: VideoSample,
	description: VideoSampleTransformationDescription,
): Promise<VideoSample | null> => {
	const resource = sample._data;
	if (!(resource instanceof AvFrameVideoSampleResource) && sample.format === null) {
		return null;
	}

	// Keep our own reference while native operations are in flight, even if the source is canceled.
	const srcFrame = new NodeAv.Frame();
	srcFrame.alloc();
	let active: ConfiguredGraph | null = null;
	let dstFrame: NodeAv.Frame | null = null;
	try {
		if (resource instanceof AvFrameVideoSampleResource) {
			NodeAv.FFmpegError.throwIfError(srcFrame.ref(resource.frame), 'Frame.ref');
		} else {
			await copyVideoSampleToAvFrame(sample, srcFrame, null);
		}

		const formatName = NodeAv.avGetPixFmtName(srcFrame.format as NodeAv.AVPixelFormat);
		assert(formatName);

		// Build the filter chain. Order: square-pixel normalize -> rotate -> flip -> crop -> resize-with-fit.
		const chain: string[] = [];

		if (sample.squarePixelWidth !== sample.codedWidth || sample.squarePixelHeight !== sample.codedHeight) {
			chain.push(`scale=${sample.squarePixelWidth}:${sample.squarePixelHeight}`);
			chain.push('setsar=1');
		}

		if (description.rotation === 90) {
			chain.push('transpose=1');
		} else if (description.rotation === 180) {
			chain.push('transpose=1,transpose=1');
		} else if (description.rotation === 270) {
			chain.push('transpose=2');
		}

		if (description.flip) {
			chain.push('hflip');
		}

		const cropWidth = Math.round(description.crop.width);
		const cropHeight = Math.round(description.crop.height);

		// Without exact=1, crop rounds its rectangle to whole chroma samples
		chain.push(`crop=${cropWidth}:${cropHeight}`
			+ `:${Math.round(description.crop.left)}:${Math.round(description.crop.top)}:exact=1`);

		const { width, height } = description;
		if (description.fit === 'fill') {
			chain.push(`scale=${width}:${height}`);
		} else if (description.fit === 'contain') {
			const scaleFactor = Math.min(width / cropWidth, height / cropHeight);
			const contentWidth = Math.max(1, Math.round(scaleFactor * cropWidth));
			const contentHeight = Math.max(1, Math.round(scaleFactor * cropHeight));
			const x = Math.floor((width - contentWidth) / 2);
			const y = Math.floor((height - contentHeight) / 2);
			const pad = `pad=${width}:${height}:${x}:${y}:color=black@0`;

			chain.push(`scale=${contentWidth}:${contentHeight}`);
			const geometry = [width, height, contentWidth, contentHeight, x, y];
			if (geometry.every(value => value % MAX_CHROMA_SUBSAMPLING === 0)) {
				chain.push(pad);
			} else {
				// pad rounds its sizes and offsets down to whole chroma samples, so pad without chroma subsampling
				chain.push(`format=${UNSUBSAMPLED_PIXEL_FORMATS}`, pad, `format=${formatName}`);
			}
		} else if (description.fit === 'cover') {
			chain.push(`scale=${width}:${height}:force_original_aspect_ratio=increase`);
			// Offsets on whole chroma samples keep the chroma aligned with the luma
			chain.push(`crop=${width}:${height}:'trunc((iw-ow)/2/hsub)*hsub':'trunc((ih-oh)/2/vsub)*vsub':exact=1`);
		}

		chain.push('setsar=1');

		if (description.alpha === 'discard') {
			// Premultiplying the color by the alpha paints the frame onto black, after which the alpha plane can go
			const opaqueFormatName = formatName
				.replace(/^yuva/, 'yuv')
				.replace(/^gbrap/, 'gbrp')
				.replace(/^ya8$/, 'gray')
				.replace(/^ya16/, 'gray16')
				.replace(/^(rgb|bgr)a64/, '$148')
				.replace(/^(rgb|bgr)a/, '$10')
				.replace(/^a(rgb|bgr)/, '0$1');

			if (opaqueFormatName !== formatName) {
				assert(NodeAv.avGetPixFmtFromName(opaqueFormatName) !== NodeAv.AV_PIX_FMT_NONE);
				chain.splice(-1, 0, 'premultiply=inplace=1', `format=${opaqueFormatName}`);
			}
		}

		const srcArgs = `video_size=${srcFrame.width}x${srcFrame.height}`
			+ `:pix_fmt=${srcFrame.format}`
			+ `:time_base=1/1000000`
			+ `:pixel_aspect=${sample.pixelAspectRatio.num}/${sample.pixelAspectRatio.den}`
			+ `:colorspace=${srcFrame.colorSpace}`
			+ `:range=${srcFrame.colorRange}`;

		const filters = chain.join(',');
		const lifetime = description._lifetime;
		const slot = lifetime && !lifetime.aborted && !srcFrame.hwFramesCtx ? getSlot(lifetime) : null;
		const key = `${srcArgs}|${filters}|${srcFrame.colorPrimaries}:${srcFrame.colorTrc}`
			+ `:${srcFrame.chromaLocation}:${srcFrame.alphaMode}`;

		// A graph belongs either to this call or to the stream. Closing the stream must never free
		// a graph that a native call is still using.
		if (slot?.idle) {
			if (slot.key === key) {
				active = slot.idle;
			} else {
				slot.idle.graph.free();
			}
			slot.idle = null;
		}
		active ??= await createGraph(srcArgs, filters);
		const { bufferSrc, bufferSink } = active;

		const addRet = await bufferSrc.buffersrcAddFrame(srcFrame);
		NodeAv.FFmpegError.throwIfError(addRet, 'buffersrcAddFrame');

		// All filters above produce exactly one frame immediately. Sending EOF would seal the graph.
		dstFrame = new NodeAv.Frame();
		dstFrame.alloc();
		const getRet = await bufferSink.buffersinkGetFrame(dstFrame);
		NodeAv.FFmpegError.throwIfError(getRet, 'buffersinkGetFrame');

		const result = new VideoSample(new AvFrameVideoSampleResource(dstFrame), {
			timestamp: sample.timestamp,
			duration: sample.duration,
			// Baked in by the filter graph:
			rotation: 0,
			flip: false,
			encodeOptions: sample.encodeOptions,
		});
		dstFrame = null;

		if (slot && !lifetime?.aborted && !slot.idle) {
			slot.key = key;
			slot.idle = active;
			active = null;
		}
		return result;
	} finally {
		dstFrame?.free();
		active?.graph.free();
		srcFrame.free();
	}
};
