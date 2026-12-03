/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import {
	AUDIO_CODECS,
	AudioCodec,
	AV1_CODEC_STRING_REGEX,
	AVC_CODEC_STRING_REGEX,
	buildAudioCodecString,
	buildVideoCodecString,
	DTS_FOURCCS,
	guessDescriptionForAudio,
	guessDescriptionForVideo,
	HEVC_CODEC_STRING_REGEX,
	inferCodecFromCodecString,
	MediaCodec,
	OPUS_SAMPLE_RATE,
	parsePcmCodec,
	PCM_AUDIO_CODECS,
	PcmAudioCodec,
	PRORES_FOURCCS,
	VALID_AUDIO_CODEC_STRING_PREFIXES,
	VALID_VIDEO_CODEC_STRING_PREFIXES,
	VIDEO_CODECS,
	VideoCodec,
	VP9_CODEC_STRING_REGEX,
} from './codec';
import {
	addAvcBitstreamRestriction,
	AvcNalUnitType,
	concatAvcNalUnits,
	countShownVideoFrames,
	deserializeAvcDecoderConfigurationRecord,
	determineVideoPacketType,
	extractNalUnitTypeForAvc,
	extractNalUnitTypeForHevc,
	getAudioPacketDuration,
	HevcNalUnitType,
	iterateAvcNalUnits,
	iterateHevcNalUnits,
	parseAvcSps,
	parseOpusIdentificationHeader,
	sanitizeHevcPacketForChromium,
	serializeAvcDecoderConfigurationRecord,
} from './codec-data';
import {
	CustomAudioDecoder,
	customAudioDecoders,
	CustomVideoDecoder,
	customVideoDecoders,
} from './custom-coder';
import {
	arrayCount,
	assert,
	assertNever,
	binarySearchLessOrEqual,
	CallSerializer,
	clamp,
	COLOR_PRIMARIES_MAP,
	CoderGcState,
	CoderRef,
	colorSpaceIsComplete,
	createCoderGcRegistry,
	createWorker,
	DeepReadonly,
	getInt24,
	getUint24,
	insertSorted,
	isAllowSharedBufferSource,
	isAndroid,
	isChromium,
	isGenerator,
	isWebKit,
	last,
	MATRIX_COEFFICIENTS_MAP,
	MaybePromise,
	polyfillSymbolDispose,
	promiseWithResolvers,
	removeItem,
	Rotation,
	SetOptional,
	toDataView,
	toUint8Array,
	TRANSFER_CHARACTERISTICS_MAP,
	uint8ArraysAreEqual,
} from './misc';
import { EncodedPacket, PacketOrderValidator } from './packet';
import {
	fromAlaw,
	fromUlaw,
	getPcmFormat,
	PCM_FORMAT_ALAW,
	PCM_FORMAT_F32_BE,
	PCM_FORMAT_F32_LE,
	PCM_FORMAT_F64_BE,
	PCM_FORMAT_F64_LE,
	PCM_FORMAT_S16_BE,
	PCM_FORMAT_S16_LE,
	PCM_FORMAT_S24_BE,
	PCM_FORMAT_S24_LE,
	PCM_FORMAT_S32_BE,
	PCM_FORMAT_S32_LE,
	PCM_FORMAT_S8,
	PCM_FORMAT_U16_BE,
	PCM_FORMAT_U16_LE,
	PCM_FORMAT_U24_BE,
	PCM_FORMAT_U24_LE,
	PCM_FORMAT_U32_BE,
	PCM_FORMAT_U32_LE,
	PCM_FORMAT_U8,
	PCM_FORMAT_ULAW,
} from './pcm';
import {
	AudioSample,
	getBytesPerSample,
	MAX_SILENCE_SAMPLE_FRAMES,
	VideoSample,
	VideoSamplePixelFormat,
} from './sample';

polyfillSymbolDispose();

/**
 * Describes a video decoder configuration for decoding packets.
 *
 * The type is an extended version of WebCodecs's
 * [`VideoDecoderConfig`](https://www.w3.org/TR/webcodecs/#video-decoder-config), which makes it compatible with both
 * Mediabunny's built-in {@link VideoPacketDecoder} and WebCodecs's native
 * [`VideoDecoder`](https://www.w3.org/TR/webcodecs/#videodecoder-interface).
 *
 * @group Decoding
 * @public
 */
export type ExtendedVideoDecoderConfig = {
	/** The type of this decoder configuration. */
	type: 'video';
	/**
	 * The codec string describing the codec, which must adhere to the
	 * [Mediabunny Codec Registry](https://mediabunny.dev/codec-registry/overview).
	 */
	codec: string;
	/**
	 * A sequence of codec-specific bytes, commonly known as extradata, which must adhere to the
	 * [Mediabunny Codec Registry](https://mediabunny.dev/codec-registry/overview).
	 */
	description?: AllowSharedBufferSource;
	/**
	 * Width of the video frames in pixels, potentially including non-visible padding, and prior to considering
	 * potential ratio adjustments.
	 */
	codedWidth?: number;
	/**
	 * Height of the video frames in pixels, potentially including non-visible padding, and prior to considering
	 * potential ratio adjustments.
	 */
	codedHeight?: number;
	/** Horizontal dimension of the video's aspect ratio when displayed. */
	displayAspectWidth?: number;
	/** Vertical dimension of the video's aspect ratio when displayed. */
	displayAspectHeight?: number;
	/**
	 * Configures the color space of the decoded video frames. If provided, these values will override any in-band
	 * values from the bitstream.
	 */
	colorSpace?: VideoColorSpaceInit;
	/** Hint that configures hardware acceleration for this codec. Defaults to `'no-preference'`. */
	hardwareAcceleration?: HardwareAcceleration;
	/**
	 * Hint that the selected decoder should be configured to minimize the number of chunks that have to be decoded
	 * before a frame is output. Defaults to `false`.
	 */
	optimizeForLatency?: boolean;
	/** Sets the rotation of the decoded video frames. Defaults to `0`. */
	rotation?: number;
	/** Sets the flip of the decoded video frames. Defaults to `false`. */
	flip?: boolean;
};

/**
 * Describes an audio decoder configuration for decoding packets.
 *
 * The type is an extended version of WebCodecs's
 * [`AudioDecoderConfig`](https://www.w3.org/TR/webcodecs/#audio-decoder-config), which makes it compatible with both
 * Mediabunny's built-in {@link AudioPacketDecoder} and WebCodecs's native
 * [`AudioDecoder`](https://www.w3.org/TR/webcodecs/#audiodecoder-interface).
 *
 * @group Decoding
 * @public
 */
export type ExtendedAudioDecoderConfig = {
	/** The type of this decoder configuration. */
	type: 'audio';
	/**
	 * The codec string describing the codec, which must adhere to the
	 * [Mediabunny Codec Registry](https://mediabunny.dev/codec-registry/overview).
	 */
	codec: string;
	/**
	 * A sequence of codec-specific bytes, commonly known as extradata, which must adhere to the
	 * [Mediabunny Codec Registry](https://mediabunny.dev/codec-registry/overview).
	 */
	description?: AllowSharedBufferSource;
	/** The number of frame samples per second. */
	sampleRate: number;
	/** The number of audio channels. */
	numberOfChannels: number;
};

/**
 * Generic options for {@link PacketDecoder}.
 * @group Decoding
 * @public
 */
export type PacketDecoderOptions = {
	/**
	 * The queue size at which `push()` starts applying backpressure. The queue holds both the packets waiting to be
	 * decoded and the decoded samples waiting to be pulled. Must be a positive integer; defaults to 4.
	 */
	highWaterMark?: number;
};

/**
 * Specific options for {@link VideoPacketDecoder}.
 * @group Decoding
 * @public
 */
export type VideoPacketDecoderOptions = PacketDecoderOptions & {
	/**
	 * A hint that configures the hardware acceleration method of the decoder. This is best left on `'no-preference'`,
	 * the default.
	 */
	hardwareAcceleration?: 'no-preference' | 'prefer-hardware' | 'prefer-software';
	/**
	 * Hint that the selected decoder should be configured to minimize the number of packets that have to be decoded
	 * before video frames are output.
	 */
	optimizeForLatency?: boolean;
};

/**
 * Specific options for {@link AudioPacketDecoder}.
 * @group Decoding
 * @public
 */
export type AudioPacketDecoderOptions = PacketDecoderOptions;

export const validateExtendedVideoDecoderConfig = (
	config: Partial<ExtendedVideoDecoderConfig>,
	subject: string,
	optionalFields: { type?: boolean; codec?: boolean } = {},
) => {
	if (!config || typeof config !== 'object') {
		throw new TypeError(`${subject} must be an object.`);
	}

	if ((config.type !== undefined || !optionalFields.type) && config.type !== 'video') {
		throw new TypeError(`${subject} type must be 'video'.`);
	}
	const codec = config.codec;
	if (codec !== undefined || !optionalFields.codec) {
		if (typeof codec !== 'string') {
			throw new TypeError(`${subject} must specify a codec string.`);
		}
		if (!VALID_VIDEO_CODEC_STRING_PREFIXES.some(prefix => codec.startsWith(prefix))) {
			throw new TypeError(
				`${subject} codec string must be a valid video codec string as specified in the Mediabunny Codec`
				+ ` Registry.`,
			);
		}
	}
	if (config.codedWidth !== undefined && (!Number.isInteger(config.codedWidth) || config.codedWidth <= 0)) {
		throw new TypeError(`${subject} codedWidth, when defined, must be a positive integer.`);
	}
	if (config.codedHeight !== undefined && (!Number.isInteger(config.codedHeight) || config.codedHeight <= 0)) {
		throw new TypeError(`${subject} codedHeight, when defined, must be a positive integer.`);
	}
	if ((config.codedWidth !== undefined) !== (config.codedHeight !== undefined)) {
		throw new TypeError(`${subject} must specify both codedWidth and codedHeight, or neither.`);
	}
	if (
		config.displayAspectWidth !== undefined
		&& (!Number.isInteger(config.displayAspectWidth) || config.displayAspectWidth <= 0)
	) {
		throw new TypeError(`${subject} displayAspectWidth, when defined, must be a positive integer.`);
	}
	if (
		config.displayAspectHeight !== undefined
		&& (!Number.isInteger(config.displayAspectHeight) || config.displayAspectHeight <= 0)
	) {
		throw new TypeError(`${subject} displayAspectHeight, when defined, must be a positive integer.`);
	}
	if ((config.displayAspectWidth !== undefined) !== (config.displayAspectHeight !== undefined)) {
		throw new TypeError(`${subject} must specify both displayAspectWidth and displayAspectHeight, or neither.`);
	}
	if (config.description !== undefined && !isAllowSharedBufferSource(config.description)) {
		throw new TypeError(`${subject} description, when defined, must be an ArrayBuffer or an ArrayBuffer view.`);
	}
	if (config.colorSpace !== undefined) {
		const { colorSpace } = config;

		if (typeof colorSpace !== 'object') {
			throw new TypeError(`${subject} colorSpace, when provided, must be an object.`);
		}

		const primariesValues = Object.keys(COLOR_PRIMARIES_MAP);
		if (colorSpace.primaries != null && !primariesValues.includes(colorSpace.primaries)) {
			throw new TypeError(
				`${subject} colorSpace primaries, when defined, must be one of ${primariesValues.join(', ')}.`,
			);
		}

		const transferValues = Object.keys(TRANSFER_CHARACTERISTICS_MAP);
		if (colorSpace.transfer != null && !transferValues.includes(colorSpace.transfer)) {
			throw new TypeError(
				`${subject} colorSpace transfer, when defined, must be one of ${transferValues.join(', ')}.`,
			);
		}

		const matrixValues = Object.keys(MATRIX_COEFFICIENTS_MAP);
		if (colorSpace.matrix != null && !matrixValues.includes(colorSpace.matrix)) {
			throw new TypeError(
				`${subject} colorSpace matrix, when defined, must be one of ${matrixValues.join(', ')}.`,
			);
		}

		if (colorSpace.fullRange != null && typeof colorSpace.fullRange !== 'boolean') {
			throw new TypeError(`${subject} colorSpace fullRange, when defined, must be a boolean.`);
		}
	}
	if (
		config.hardwareAcceleration !== undefined
		&& !['no-preference', 'prefer-hardware', 'prefer-software'].includes(config.hardwareAcceleration)
	) {
		throw new TypeError(
			`${subject} hardwareAcceleration, when defined, must be 'no-preference', 'prefer-hardware' or`
			+ ` 'prefer-software'.`,
		);
	}
	if (config.optimizeForLatency !== undefined && typeof config.optimizeForLatency !== 'boolean') {
		throw new TypeError(`${subject} optimizeForLatency, when defined, must be a boolean.`);
	}
	if (
		config.rotation !== undefined
		&& (typeof config.rotation !== 'number' || !Number.isFinite(config.rotation))
	) {
		throw new TypeError(`${subject} rotation, when defined, must be a finite number.`);
	}
	if (config.flip !== undefined && typeof config.flip !== 'boolean') {
		throw new TypeError(`${subject} flip, when defined, must be a boolean.`);
	}

	if (codec === undefined) {
		return;
	}

	if (codec.startsWith('avc1') || codec.startsWith('avc3')) {
		// AVC-specific validation

		if (!AVC_CODEC_STRING_REGEX.test(codec)) {
			throw new TypeError(
				`${subject} codec string for AVC must be a valid AVC codec string as specified in Section 3.4 of`
				+ ` RFC 6381.`,
			);
		}

		// `description` may or may not be set, depending on if the format is AVCC or Annex B, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-avc-codec-registration
	} else if (codec.startsWith('hev1') || codec.startsWith('hvc1')) {
		// HEVC-specific validation

		if (!HEVC_CODEC_STRING_REGEX.test(codec)) {
			throw new TypeError(
				`${subject} codec string for HEVC must be a valid HEVC codec string as specified in Section E.3 of`
				+ ` ISO 14496-15.`,
			);
		}

		// `description` may or may not be set, depending on if the format is HEVC or Annex B, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-hevc-codec-registration
	} else if (codec.startsWith('vp8')) {
		// VP8-specific validation

		if (codec !== 'vp8') {
			throw new TypeError(`${subject} codec string for VP8 must be "vp8".`);
		}
	} else if (codec.startsWith('vp09')) {
		// VP9-specific validation

		if (!VP9_CODEC_STRING_REGEX.test(codec)) {
			throw new TypeError(
				`${subject} codec string for VP9 must be a valid VP9 codec string as specified in Section "Codecs`
				+ ` Parameter String" of https://www.webmproject.org/vp9/mp4/.`,
			);
		}
	} else if (codec.startsWith('av01')) {
		// AV1-specific validation

		if (!AV1_CODEC_STRING_REGEX.test(codec)) {
			throw new TypeError(
				`${subject} codec string for AV1 must be a valid AV1 codec string as specified in Section "Codecs`
				+ ` Parameter String" of https://aomediacodec.github.io/av1-isobmff/.`,
			);
		}
	} else if (PRORES_FOURCCS.some(x => codec.startsWith(x))) {
		// ProRes-specific validation

		if (!PRORES_FOURCCS.some(x => codec === x)) {
			throw new TypeError(
				`${subject} codec string for ProRes must be one of the valid ProRes four-character codes:`
				+ ` ${PRORES_FOURCCS.join(', ')}.`,
			);
		}
	}
};

export const videoDecoderConfigsAreEqual = (
	a: DeepReadonly<ExtendedVideoDecoderConfig>,
	b: DeepReadonly<ExtendedVideoDecoderConfig>,
) => {
	return a.codec === b.codec
		&& descriptionsAreEqual(a.description, b.description)
		&& a.codedWidth === b.codedWidth
		&& a.codedHeight === b.codedHeight
		&& a.displayAspectWidth === b.displayAspectWidth
		&& a.displayAspectHeight === b.displayAspectHeight
		&& (a.colorSpace?.primaries ?? null) === (b.colorSpace?.primaries ?? null)
		&& (a.colorSpace?.transfer ?? null) === (b.colorSpace?.transfer ?? null)
		&& (a.colorSpace?.matrix ?? null) === (b.colorSpace?.matrix ?? null)
		&& (a.colorSpace?.fullRange ?? null) === (b.colorSpace?.fullRange ?? null)
		&& (a.hardwareAcceleration ?? 'no-preference') === (b.hardwareAcceleration ?? 'no-preference')
		&& (a.optimizeForLatency ?? false) === (b.optimizeForLatency ?? false)
		&& (a.rotation ?? 0) === (b.rotation ?? 0)
		&& (a.flip ?? false) === (b.flip ?? false);
};

export const validateExtendedAudioDecoderConfig = (
	config: Partial<ExtendedAudioDecoderConfig>,
	subject: string,
	optionalFields: { type?: boolean; codec?: boolean; numberOfChannels?: boolean; sampleRate?: boolean } = {},
) => {
	if (!config || typeof config !== 'object') {
		throw new TypeError(`${subject} must be an object.`);
	}

	if ((config.type !== undefined || !optionalFields.type) && config.type !== 'audio') {
		throw new TypeError(`${subject} type must be 'audio'.`);
	}
	const codec = config.codec;
	if (codec !== undefined || !optionalFields.codec) {
		if (typeof codec !== 'string') {
			throw new TypeError(`${subject} must specify a codec string.`);
		}
		if (!VALID_AUDIO_CODEC_STRING_PREFIXES.some(prefix => codec.startsWith(prefix))) {
			throw new TypeError(
				`${subject} codec string must be a valid audio codec string as specified in the Mediabunny Codec`
				+ ` Registry.`,
			);
		}
	}
	if (
		(config.sampleRate !== undefined || !optionalFields.sampleRate)
		&& (!Number.isInteger(config.sampleRate) || config.sampleRate! <= 0)
	) {
		throw new TypeError(`${subject} must specify a valid sampleRate (positive integer).`);
	}
	if (
		(config.numberOfChannels !== undefined || !optionalFields.numberOfChannels)
		&& (!Number.isInteger(config.numberOfChannels) || config.numberOfChannels! <= 0)
	) {
		throw new TypeError(`${subject} must specify a valid numberOfChannels (positive integer).`);
	}
	if (config.description !== undefined && !isAllowSharedBufferSource(config.description)) {
		throw new TypeError(`${subject} description, when defined, must be an ArrayBuffer or an ArrayBuffer view.`);
	}

	if (codec === undefined) {
		return;
	}

	if (
		codec.startsWith('mp4a')
		// These three refer to MP3:
		&& codec !== 'mp4a.69'
		&& codec !== 'mp4a.6B'
		&& codec !== 'mp4a.6b'
	) {
		// AAC-specific validation

		const validStrings = [
			'mp4a.40.2', 'mp4a.40.02', 'mp4a.40.5', 'mp4a.40.05', 'mp4a.40.29', 'mp4a.40.42', 'mp4a.67',
		];
		if (!validStrings.includes(codec)) {
			throw new TypeError(
				`${subject} codec string for AAC must be a valid AAC codec string as specified in`
				+ ` https://www.w3.org/TR/webcodecs-aac-codec-registration/.`,
			);
		}

		// `description` may or may not be set, depending on if the format is AAC or ADTS, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-aac-codec-registration
	} else if (codec.startsWith('mp3') || codec.startsWith('mp4a')) {
		// MP3-specific validation

		if (
			codec !== 'mp3'
			&& codec !== 'mp4a.69'
			&& codec !== 'mp4a.6B'
			&& codec !== 'mp4a.6b'
		) {
			throw new TypeError(`${subject} codec string for MP3 must be "mp3", "mp4a.69" or "mp4a.6B".`);
		}
	} else if (codec.startsWith('opus')) {
		// Opus-specific validation

		if (codec !== 'opus') {
			throw new TypeError(`${subject} codec string for Opus must be "opus".`);
		}

		if (config.description && config.description.byteLength < 18) {
			// Description is optional for Opus per-spec, so we shouldn't enforce it
			throw new TypeError(
				`${subject} description, when specified, is expected to be an Identification Header as specified in`
				+ ` Section 5.1 of RFC 7845.`,
			);
		}
	} else if (codec.startsWith('vorbis')) {
		// Vorbis-specific validation

		if (codec !== 'vorbis') {
			throw new TypeError(`${subject} codec string for Vorbis must be "vorbis".`);
		}

		if (!config.description) {
			throw new TypeError(
				`${subject} for Vorbis must include a description, which is expected to adhere to the format described`
				+ ` in https://www.w3.org/TR/webcodecs-vorbis-codec-registration/.`,
			);
		}
	} else if (codec.startsWith('flac')) {
		// FLAC-specific validation

		if (codec !== 'flac') {
			throw new TypeError(`${subject} codec string for FLAC must be "flac".`);
		}

		const minDescriptionSize = 4 + 4 + 34; // 'fLaC' + metadata block header + STREAMINFO block
		if (!config.description || config.description.byteLength < minDescriptionSize) {
			throw new TypeError(
				`${subject} for FLAC must include a description, which is expected to adhere to the format described`
				+ ` in https://www.w3.org/TR/webcodecs-flac-codec-registration/.`,
			);
		}
	} else if (codec.startsWith('ac-3') || codec.startsWith('ac3')) {
		// AC3-specific validation

		if (codec !== 'ac-3') {
			throw new TypeError(`${subject} codec string for AC-3 must be "ac-3".`);
		}
	} else if (codec.startsWith('ec-3') || codec.startsWith('eac3')) {
		// EAC3-specific validation

		if (codec !== 'ec-3') {
			throw new TypeError(`${subject} codec string for EC-3 must be "ec-3".`);
		}
	} else if (codec.startsWith('dts')) {
		// DTS-specific validation

		if (!(DTS_FOURCCS as readonly string[]).includes(codec)) {
			throw new TypeError(
				`${subject} codec string for DTS must be one of the following four-character codes:`
				+ ` ${DTS_FOURCCS.join(', ')}.`,
			);
		}
	} else if (codec.startsWith('mlpa')) {
		// TrueHD-specific validation

		if (codec !== 'mlpa') {
			throw new TypeError(`${subject} codec string for TrueHD must be "mlpa".`);
		}
	} else if (
		codec.startsWith('pcm')
		|| codec.startsWith('ulaw')
		|| codec.startsWith('alaw')
	) {
		// PCM-specific validation

		if (!(PCM_AUDIO_CODECS as readonly string[]).includes(codec)) {
			throw new TypeError(
				`${subject} codec string for PCM must be one of the supported PCM codecs`
				+ ` (${PCM_AUDIO_CODECS.join(', ')}).`,
			);
		}
	}
};

export const audioDecoderConfigsAreEqual = (
	a: DeepReadonly<ExtendedAudioDecoderConfig>,
	b: DeepReadonly<ExtendedAudioDecoderConfig>,
) => {
	return a.codec === b.codec
		&& descriptionsAreEqual(a.description, b.description)
		&& a.sampleRate === b.sampleRate
		&& a.numberOfChannels === b.numberOfChannels;
};

const descriptionsAreEqual = (a: AllowSharedBufferSource | undefined, b: AllowSharedBufferSource | undefined) => {
	return a === b || (!!a && !!b && uint8ArraysAreEqual(toUint8Array(a), toUint8Array(b)));
};

export const validateVideoPacketDecoderOptions = (options: VideoPacketDecoderOptions, subject: string) => {
	if (!options || typeof options !== 'object') {
		throw new TypeError(`${subject} must be an object.`);
	}
	if (
		options.hardwareAcceleration !== undefined
		&& !['no-preference', 'prefer-hardware', 'prefer-software'].includes(options.hardwareAcceleration)
	) {
		throw new TypeError(
			`${subject}.hardwareAcceleration, when provided, must be 'no-preference', 'prefer-hardware' or`
			+ ` 'prefer-software'.`,
		);
	}
	if (options.optimizeForLatency !== undefined && typeof options.optimizeForLatency !== 'boolean') {
		throw new TypeError(`${subject}.optimizeForLatency, when provided, must be a boolean.`);
	}
};

export const validateHighWaterMark = (highWaterMark: number | undefined, subject: string) => {
	if (highWaterMark !== undefined && (!Number.isInteger(highWaterMark) || highWaterMark <= 0)) {
		throw new TypeError(`${subject}.highWaterMark, when provided, must be a positive integer.`);
	}
};

export const DEFAULT_HIGH_WATER_MARK = 4;

type AnyDecoderConfig = DeepReadonly<ExtendedVideoDecoderConfig | ExtendedAudioDecoderConfig>;

/**
 * Used to reject pending `.pull()` calls when `.close()` is called.
 * @group Decoding
 * @public
 */
export class CoderClosedError extends Error {
	constructor(message = 'The coder was closed during a pending pull.') {
		super(message);
		this.name = 'CoderClosedError';
	}
}

const decoderGcRegistry = createCoderGcRegistry(
	'A decoder was garbage collected without first being closed. For proper resource management, make sure to call'
	+ ' close() on all your decoders as soon as you\'re done using them.',
);

/**
 * Abstract base class for packet decoders. You push encoded packets in, and pull decoded media data out the other end.
 * @group Decoding
 * @public
 */
export abstract class PacketDecoder<
	MediaSample extends VideoSample | AudioSample,
> {
	/** @internal */
	_results: (MediaSample | Generator<MediaSample, void, void> | null)[] = [];
	/** @internal */
	_pendingPulls: ReturnType<typeof promiseWithResolvers<MediaSample | null>>[] = [];
	/** @internal */
	_backpressure: ReturnType<typeof promiseWithResolvers<void>> | null = null;
	/** @internal */
	_pendingInputs: (EncodedPacket | AnyDecoderConfig | null)[] = [];
	/** @internal */
	_flushInProgress = false;
	/** @internal */
	_dirty = false;
	/** @internal */
	_needsKeyPacket = true;
	/** @internal */
	_needsDecoderConfig = true;
	/** @internal */
	_lastDecoderConfig: AnyDecoderConfig | null = null;
	/** @internal */
	_packetOrderValidator = new PacketOrderValidator();
	/** @internal */
	_error: unknown = null;
	/** @internal */
	_hasError = false;
	/** @internal */
	_pushable = true;
	/** @internal */
	_endEmitted = false;
	/** @internal */
	_pullable = true;
	/** @internal */
	_released = false;
	/** @internal */
	_finishedResolver = promiseWithResolvers();

	// State needed for proper cleanup on GC
	/** @internal */
	_selfRef = new CoderRef(this);
	/** @internal */
	_gcState: CoderGcState = {
		finished: false,
		resources: new Set(),
		queues: [this._results],
		customCoder: null,
	};

	constructor() {
		decoderGcRegistry?.register(this, this._gcState);
	}

	/**
	 * Whether packets can be pushed into the decoder. Starts out as `true`, and turns `false` after a call to `.end()`,
	 * `.close()`, or after a decoder error has occurred. The error itself will eventually be yielded by `.pull()`,
	 * assuming `.close()` isn't called first.
	 *
	 * It is considered a usage error to call `.push()` when `pushable` is `false`.
	 *
	 * This field is *not* a backpressure signal - once `false`, it will be `false` forever. For backpressure, use the
	 * promise returned by `.push()`.
	 */
	get pushable() {
		return this._pushable;
	}

	/**
	 * Whether `.pull()` can be called. Starts out as `true` and turns `false` once the final `null` after a call to
	 * `.end()` has been pulled, `.close()` has been called, or a decoder error has been surfaced.
	 *
	 * It is considered a usage error to call `.pull()` when `pullable` is `false`.
	 *
	 * This field is *not* a signal of "is data available right now" - once `false`, it will be `false` forever. This
	 * question is instead answered by whether `.pull()` returns a promise or not.
	 */
	get pullable() {
		return this._pullable;
	}

	/** @internal */
	abstract _type: 'video' | 'audio';
	/** @internal */
	abstract _highWaterMark: number;

	/**
	 * Pushes a packet to be decoded into the decoder. The decoded media data can be retrieved via `.pull()`.
	 *
	 * When a promise is returned, it acts as a backpressure signal: you await its resolution before pushing in
	 * more packets. This promise can never reject.
	 *
	 * Pushing `null` signals the end of a packet stream, flushes the decoder internally, and eventually yields a `null`
	 * in the output as well. You may continue pushing packets after that.
	 *
	 * The first packet of a new packet stream must be a key packet and contain a decoder config. You may push packets
	 * with changing decoder configs, as long as every packet that changes the decoder config is a key packet.
	 *
	 * Within a packet stream, packets must be pushed in *contiguous decode order*, exactly as they appear in the
	 * bitstream. Any non-contiguous jump, forwards or backwards, requires pushing `null` first. Violating this rule may
	 * throw or lead to incorrect or inconsistent output.
	 */
	push(packet: EncodedPacket | null) {
		if (packet !== null && !(packet instanceof EncodedPacket)) {
			throw new TypeError('packet must be an EncodedPacket or null.');
		}

		if (!this._pushable) {
			throw new Error('Cannot push after the decoder has been ended or closed.');
		}

		let changedDecoderConfig: AnyDecoderConfig | null = null;
		if (packet) {
			const decoderConfig = packet.decoderConfig;
			if (decoderConfig) {
				if (decoderConfig.type !== this._type) {
					throw new TypeError(`Packets for this decoder must have a ${this._type} decoder config.`);
				}

				// Comparing references is enough for the common case of packets sharing one config object
				if (
					decoderConfig !== this._lastDecoderConfig
					&& (
						this._lastDecoderConfig === null
						|| !this._decoderConfigsAreEqual(decoderConfig, this._lastDecoderConfig)
					)
				) {
					changedDecoderConfig = decoderConfig;
				}
			} else if (this._needsDecoderConfig) {
				throw new Error('The first packet of a packet stream must have a decoder config.');
			}

			if (this._needsKeyPacket && packet.type !== 'key') {
				throw new Error('The first packet of a packet stream must be a key packet.');
			}
			if (changedDecoderConfig && packet.type !== 'key') {
				throw new Error('A packet that changes the decoder config must be a key packet.');
			}
			if (!this._packetOrderValidator.check(packet.timestamp, packet.type)) {
				throw new Error(
					this._packetOrderValidator.getOrderErrorMessage(packet.timestamp, packet.type)
					+ ' Packets must be pushed in contiguous decode order; to jump to a different position in the'
					+ ' stream, push null first.',
				);
			}

			this._needsKeyPacket = false;
			this._needsDecoderConfig = false;
			if (decoderConfig) {
				this._lastDecoderConfig = decoderConfig;
			}
			this._packetOrderValidator.digest(packet.timestamp, packet.type);
		} else {
			this._needsKeyPacket = true;
			this._needsDecoderConfig = true;
			this._packetOrderValidator = new PacketOrderValidator();
		}

		if (changedDecoderConfig) {
			this._pendingInputs.push(changedDecoderConfig, packet);
			this._processInputs();
		} else if (
			this._pendingInputs.length === 0
			&& !this._flushInProgress
			&& (!packet || this._getAdmittedQueueSize() < this._highWaterMark)
		) {
			this._processInput(packet);
		} else {
			this._pendingInputs.push(packet);
		}

		if (this._released || this._getQueueSize() < this._highWaterMark) {
			return null;
		}

		this._backpressure ??= promiseWithResolvers();
		this._updateSelfRef();

		return this._backpressure.promise;
	}

	/**
	 * Pulls the next decoded media data, decoded from the packets passed to `.push()`. Returns the next result
	 * instantly if available. Otherwise, it returns a promise that resolves once decoded media data becomes available.
	 * Within an output stream, media data is yielded in presentation order.
	 *
	 * Returns or resolves to `null` to signal the end of an output stream, caused either by a call to `.end()` or
	 * `.push(null)`.
	 *
	 * Any decoder errors will also be surfaced by this method, but only once all samples decoded up until that point
	 * have been yielded. So if the decoder closes due to an error, pull it empty to learn about the error.
	 */
	pull(): MaybePromise<MediaSample | null> {
		if (!this._pullable) {
			throw new Error('Cannot pull past the end of the decoder.');
		}

		while (this._results.length > 0) {
			const result = this._results[0];
			if (isGenerator(result)) {
				const next = result.next();
				if (!next.done) {
					return next.value;
				}

				this._results.shift();
				this._handleDequeue();
				continue;
			}

			this._results.shift();

			if (result) {
				this._handleDequeue();
			} else if (this._endEmitted && this._results.length === 0) {
				this._pullable = false;
				this._finishedResolver.resolve();
			}

			return result as MediaSample | null;
		}

		if (this._hasError) {
			this._pullable = false;
			throw this._error;
		}

		const resolver = promiseWithResolvers<MediaSample | null>();
		this._pendingPulls.push(resolver);
		this._updateSelfRef();

		return resolver.promise;
	}

	/**
	 * Signals the end of the input packet stream, prevents any further input to the decoder and releases decoder
	 * resources once all pending packets have been decoded. Like `.push(null)`, it flushes the decoder internally and
	 * eventually yields a `null` in the output, which is the last one. But unlike `.push(null)`, which merely signals
	 * the end of the current packet input stream, it can't be followed up with more calls to `.push()`.
	 *
	 * Call `.end()` when you have pushed all input to the decoder and want to gracefully close it once everything has
	 * been decoded.
	 *
	 * Returns a promise that resolves once all decoded output has been pulled from the decoder, when `.close()` is
	 * called, or when a decoder error occurs. This promise can never reject.
	 *
	 * Does nothing when `pushable` is already `false`, other than returning the same promise.
	 */
	end() {
		this._gcState.finished = true;

		if (this._pushable) {
			this._pushable = false;
			this._pendingInputs.push(null);
			this._processInputs();
		}

		return this._finishedResolver.promise;
	}

	/**
	 * Closes this decoder and stops all pending work immediately. Any pending `.pull()` call will reject with a
	 * {@link CoderClosedError}. Any decoded media data or decoder error will be discarded.
	 *
	 * Does nothing when `pullable` is already `false`.
	 */
	close() {
		this._gcState.finished = true;

		if (!this._pullable) {
			return;
		}

		for (const result of this._results) {
			if (result && !isGenerator(result)) {
				result.close();
			}
		}
		this._results.length = 0;
		this._pullable = false;

		for (const pendingPull of this._pendingPulls) {
			pendingPull.reject(new CoderClosedError('The decoder was closed during a pending pull.'));
		}
		this._pendingPulls.length = 0;
		this._updateSelfRef();

		this._abort();
	}

	/** Calls `.close()`. */
	[Symbol.dispose]() {
		this.close();
	}

	/** @internal */
	abstract _decoderConfigsAreEqual(a: AnyDecoderConfig, b: AnyDecoderConfig): boolean;
	/** @internal */
	abstract _configure(decoderConfig: AnyDecoderConfig): void;
	/** @internal */
	abstract _decodePacket(packet: EncodedPacket): void;
	/** @internal */
	abstract _flush(): Promise<void>;
	/** @internal */
	abstract _getDecoderQueueSize(): number;
	/** @internal */
	abstract _releaseDecoder(): void;

	/** @internal */
	_processInputs() {
		while (this._pendingInputs.length > 0 && !this._flushInProgress && !this._released) {
			const input = this._pendingInputs[0]!;

			// Packets wait here until the decoder has room, since handing them over copies their data
			if (input instanceof EncodedPacket && this._getAdmittedQueueSize() >= this._highWaterMark) {
				break;
			}

			this._pendingInputs.shift();
			this._processInput(input);
		}
	}

	/** @internal */
	_processInput(input: EncodedPacket | AnyDecoderConfig | null) {
		if (input instanceof EncodedPacket) {
			this._dirty = true;

			try {
				this._decodePacket(input);
			} catch (error) {
				this._handleError(error);
			}
		} else if (input) {
			if (!this._dirty) {
				this._applyDecoderConfig(input);
			} else {
				// Flush out what was decoded with the old config first, but without emitting a flush marker
				this._dirty = false;
				this._flushInProgress = true;

				void this._flush().then(() => {
					this._flushInProgress = false;
					if (this._released) {
						return;
					}

					this._applyDecoderConfig(input);
					this._processInputs();
				}, (error) => {
					this._handleError(error);
				});
			}
		} else {
			// The flush queued by end() is always the last input
			const isEnd = !this._pushable && this._pendingInputs.length === 0;

			if (!this._dirty) {
				this._finishFlush(isEnd);
			} else {
				this._dirty = false;
				this._flushInProgress = true;

				void this._flush().then(() => {
					this._flushInProgress = false;
					if (this._released) {
						return;
					}

					this._finishFlush(isEnd);
					this._processInputs();
				}, (error) => {
					this._handleError(error);
				});
			}
		}
	}

	/** @internal */
	_applyDecoderConfig(decoderConfig: AnyDecoderConfig) {
		try {
			this._configure(decoderConfig);
		} catch (error) {
			this._handleError(error);
		}
	}

	/** @internal */
	_finishFlush(isEnd: boolean) {
		if (!isEnd) {
			this._emit(null);
			return;
		}

		this._release();
		this._endEmitted = true;

		const pendingPull = this._pendingPulls.shift();
		if (pendingPull) {
			this._pullable = false;
			this._finishedResolver.resolve();
			pendingPull.resolve(null);

			for (const pendingPull of this._pendingPulls) {
				pendingPull.reject(new Error('Cannot pull past the end of the decoder.'));
			}
			this._pendingPulls.length = 0;
			this._updateSelfRef();
		} else {
			this._results.push(null);
		}
	}

	/** @internal */
	_handleDequeue() {
		this._processInputs();

		if (this._backpressure && this._getQueueSize() < this._highWaterMark) {
			this._backpressure.resolve();
			this._backpressure = null;
		}
		this._updateSelfRef();
	}

	/** @internal */
	_emitSample(sample: MediaSample) {
		if (this._released) {
			sample.close();
			return;
		}

		this._emit(sample);
	}

	/** @internal */
	_emit(result: MediaSample | Generator<MediaSample, void, void> | null) {
		if (isGenerator(result)) {
			// Serve the pulls already waiting, and produce the rest as it gets pulled
			while (this._pendingPulls.length > 0) {
				const next = result.next();
				if (next.done) {
					return;
				}

				this._emit(next.value);
			}

			this._results.push(result);
			return;
		}

		const pendingPull = this._pendingPulls.shift();
		if (pendingPull) {
			pendingPull.resolve(result);
			this._updateSelfRef();
		} else {
			this._results.push(result);
		}
	}

	/** @internal */
	_getQueueSize() {
		return this._getAdmittedQueueSize() + arrayCount(this._pendingInputs, x => x instanceof EncodedPacket);
	}

	/** @internal */
	_getAdmittedQueueSize() {
		return this._getDecoderQueueSize() + arrayCount(this._results, x => x !== null);
	}

	/** @internal */
	_handleError(error: unknown) {
		if (this._released) {
			return;
		}

		this._gcState.finished = true;
		this._error = error;
		this._hasError = true;

		if (this._pendingPulls.length > 0) {
			this._pullable = false;
		}
		for (const pendingPull of this._pendingPulls) {
			pendingPull.reject(error);
		}
		this._pendingPulls.length = 0;
		this._updateSelfRef();

		this._abort();
	}

	/** @internal */
	_abort() {
		this._pushable = false;
		this._pendingInputs.length = 0;

		this._release();
		this._finishedResolver.resolve();
	}

	/** @internal */
	_release() {
		if (this._released) {
			return;
		}

		this._released = true;
		this._releaseDecoder();
		this._gcState.resources.clear();
		this._gcState.customCoder = null;

		this._backpressure?.resolve();
		this._backpressure = null;
		this._updateSelfRef();
	}

	/** @internal */
	_updateSelfRef() {
		// Whoever waits on this decoder must still be woken up by the codec, even when nothing else references the
		// decoder. Backpressure only lifts on its own while the codec still has work queued, and holding on any longer
		// would keep abandoned decoders alive, since browsers keep configured codecs alive.
		this._selfRef.held = this._pendingPulls.length > 0
			|| (this._backpressure && this._getDecoderQueueSize() > 0)
			? this
			: null;
	}
}

/**
 * A low-level video packet decoder with a simple push/pull API. Encoded video packets ({@link EncodedPacket} instances)
 * are pushed in, and decoded video frames ({@link VideoSample} instances) are pulled out.
 * @group Decoding
 * @public
 */
export class VideoPacketDecoder extends PacketDecoder<VideoSample> {
	/** @internal */
	_type = 'video' as const;
	/** @internal */
	_highWaterMark: number;
	/** @internal */
	_options: VideoPacketDecoderOptions;
	/** @internal */
	_codec!: VideoCodec;
	/** @internal */
	_decoderConfig!: VideoDecoderConfig;
	/** @internal */
	_rotation: Rotation = 0;
	/** @internal */
	_flip = false;

	/** @internal */
	_decoder: VideoDecoder | null = null;

	/** @internal */
	_customDecoder: CustomVideoDecoder | null = null;
	/** @internal */
	_customDecoderCallSerializer = new CallSerializer();
	/** @internal */
	_customDecoderQueueSize = 0;

	/** @internal */
	_inputTimings: { timestamp: number; duration: number }[] = []; // Of the packets input into the decoder, sorted.
	/** @internal */
	_sampleQueue: VideoSample[] = []; // Safari-specific thing, check usage.
	/** @internal */
	_currentPacketIndex = 0;
	/** @internal */
	_raslSkipped = false; // For HEVC stuff

	// Alpha stuff
	/** @internal */
	_alphaDecoder: VideoDecoder | null = null;
	/** @internal */
	_alphaHadKeyframe = false;
	/** @internal */
	_colorQueue: VideoFrame[] = [];
	/** @internal */
	_alphaQueue: (VideoFrame | null)[] = [];
	/** @internal */
	_merger: ColorAlphaMerger | null = null;
	/** @internal */
	_decodedAlphaChunkCount = 0;
	/** @internal */
	_alphaDecoderQueueSize = 0;
	/**
	 * Each value is the number of decoded alpha chunks at which a null alpha frame should be added.
	 * @internal
	 */
	_nullAlphaFrameQueue: number[] = [];
	/** @internal */
	_currentAlphaPacketIndex = 0;
	/** @internal */
	_alphaRaslSkipped = false; // For HEVC stuff
	/** @internal */
	_finalSamples: { sample: VideoSample | null }[] = [];
	/** @internal */
	_mergeAlphaPromises: Promise<void>[] = [];
	/** @internal */
	_flushing = false;

	// Needed for a Chromium for Android workaround
	/** @internal */
	_frameCopyContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

	constructor(options: VideoPacketDecoderOptions = {}) {
		validateVideoPacketDecoderOptions(options, 'options');
		validateHighWaterMark(options.highWaterMark, 'options');

		super();

		this._options = options;
		this._highWaterMark = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
		this._gcState.queues.push(this._colorQueue, this._alphaQueue, this._sampleQueue);
	}

	/** @internal */
	_decoderConfigsAreEqual(a: AnyDecoderConfig, b: AnyDecoderConfig) {
		assert(a.type === 'video' && b.type === 'video');
		return videoDecoderConfigsAreEqual(a, b);
	}

	/** @internal */
	_configure(config: AnyDecoderConfig) {
		assert(config.type === 'video');

		const { rotation, flip, ...decoderConfig } = config;
		const codec = inferCodecFromCodecString(decoderConfig.codec) as VideoCodec;
		this._codec = codec;
		this._decoderConfig = {
			...decoderConfig,
			hardwareAcceleration: this._options.hardwareAcceleration ?? decoderConfig.hardwareAcceleration,
			optimizeForLatency: this._options.optimizeForLatency ?? decoderConfig.optimizeForLatency,
		};
		const alignedRotation = 90 * Math.round((rotation ?? 0) / 90);
		this._rotation = (alignedRotation - 360 * Math.floor(alignedRotation / 360)) as Rotation;
		this._flip = flip ?? false;

		// The callbacks below must only reach this decoder through its ref, so that they don't keep it alive
		const packetDecoderRef = this._selfRef;

		// Decoders of the previous config are torn down, except for the main WebCodecs decoder, which gets reconfigured
		if (this._customDecoder) {
			const customDecoder = this._customDecoder;
			void this._customDecoderCallSerializer
				.call(() => customDecoder.close())
				.catch(() => {});
			this._gcState.customCoder = null;
			this._customDecoder = null;
		}
		if (this._alphaDecoder) {
			this._alphaDecoder.close();
			this._gcState.resources.delete(this._alphaDecoder);
			this._alphaDecoder = null;
		}

		const customDecoderConfig = {
			...config,
			hardwareAcceleration: this._decoderConfig.hardwareAcceleration,
			optimizeForLatency: this._decoderConfig.optimizeForLatency,
		};
		const MatchingCustomDecoder = customVideoDecoders.find(x => x.supports(codec, customDecoderConfig));
		if (MatchingCustomDecoder) {
			if (this._decoder) {
				this._decoder.close();
				this._gcState.resources.delete(this._decoder);
				this._decoder = null;
			}

			// @ts-expect-error "Can't create instance of abstract class 🤓"
			const customDecoder = new MatchingCustomDecoder() as CustomVideoDecoder;
			// @ts-expect-error It's technically readonly
			customDecoder.codec = codec;
			// @ts-expect-error It's technically readonly
			customDecoder.config = customDecoderConfig;
			// @ts-expect-error It's technically readonly
			customDecoder.onSample = (sample) => {
				if (!(sample instanceof VideoSample)) {
					throw new TypeError('The argument passed to onSample must be a VideoSample.');
				}

				const packetDecoder = packetDecoderRef.deref();
				if (!packetDecoder) {
					sample.close();
					return;
				}

				packetDecoder._finalizeAndEmitSample(sample);
			};
			// @ts-expect-error It's technically readonly
			customDecoder.onError = (error) => {
				packetDecoderRef.deref()?._handleError(error);
			};

			this._customDecoder = customDecoder;
			this._gcState.customCoder = {
				coder: customDecoder,
				serializer: this._customDecoderCallSerializer,
			};
			void this._customDecoderCallSerializer
				.call(() => customDecoder.init())
				.catch(error => packetDecoderRef.deref()?._handleError(error));
		} else {
			if (isChromium()) {
				if (codec === 'avc' && this._decoderConfig.description) {
					const record = deserializeAvcDecoderConfigurationRecord(
						toUint8Array(this._decoderConfig.description),
					);
					if (record && record.sequenceParameterSets.length > 0) {
						const firstSps = parseAvcSps(record.sequenceParameterSets[0]!);
						if (firstSps && firstSps.frameMbsOnlyFlag === 0) {
							// Chromium has/had a bug with playing interlaced AVC
							// (https://issues.chromium.org/issues/456919096) which can be worked around by
							// requesting that software decoding be used. So, here we peek into the AVC description,
							// if present, and switch to software decoding if we find interlaced content.
							this._decoderConfig = {
								...this._decoderConfig,
								hardwareAcceleration: 'prefer-software',
							};
						}

						// Modify the SPSs to fix potential loss of B frames
						let recordModified = false;
						for (let i = 0; i < record.sequenceParameterSets.length; i++) {
							const sps = parseAvcSps(record.sequenceParameterSets[i]!);
							if (sps && sps.maxDecFrameBuffering !== 0 && sps.bitstreamRestrictionFlag !== 1) {
								record.sequenceParameterSets[i] = addAvcBitstreamRestriction(sps);
								recordModified = true;
							}
						}

						if (recordModified) {
							this._decoderConfig = {
								...this._decoderConfig,
								description: serializeAvcDecoderConfigurationRecord(record),
							};
						}
					}
				}

				if (!colorSpaceIsComplete(this._decoderConfig.colorSpace)) {
					// Found via https://github.com/remotion-dev/remotion/issues/10841.
					// If the color space is incomplete (which is often that it's just partially filled), Chromium has
					// some nasty logic where it doesn't pass that information along to the GPU at all. The result is
					// that information is genuinely lost, like the color matrix for example. Chromium has other code
					// paths where it just fills the missing values with a hardcoded default, so we do the exact same
					// thing here, with the same hardcoded defaults:
					this._decoderConfig = {
						...this._decoderConfig,
						colorSpace: {
							primaries: this._decoderConfig.colorSpace?.primaries ?? 'bt709',
							matrix: this._decoderConfig.colorSpace?.matrix ?? 'bt709',
							transfer: this._decoderConfig.colorSpace?.transfer ?? 'bt709',
							fullRange: this._decoderConfig.colorSpace?.fullRange ?? false,
						},
					};
				}
			}

			if (this._decoder) {
				this._decoder.reset();
			} else {
				const stack = new Error('Decoding error').stack;

				this._decoder = new VideoDecoder({
					output: (frame) => {
						const packetDecoder = packetDecoderRef.deref();
						if (!packetDecoder) {
							frame.close();
							return;
						}

						try {
							const colorFrame = packetDecoder._copyFrameIfNeeded(frame);
							if (packetDecoder._alphaQueue.length > 0) {
								// Even when no alpha data is present (most of the time), there will be nulls in this
								// queue
								const alphaFrame = packetDecoder._alphaQueue.shift();
								assert(alphaFrame !== undefined);

								void packetDecoder._mergeAlpha(colorFrame, alphaFrame);
							} else {
								packetDecoder._colorQueue.push(colorFrame);
							}
						} catch (error) {
							packetDecoder._handleError(error);
						}
					},
					error: (error) => {
						error.stack = stack; // Provide a more useful stack trace, the default one sucks
						packetDecoderRef.deref()?._handleError(error);
					},
				});
				this._decoder.addEventListener('dequeue', () => {
					packetDecoderRef.deref()?._handleDequeue();
				});
				this._gcState.resources.add(this._decoder);
			}

			this._decoder.configure(this._decoderConfig);
		}
	}

	/** @internal */
	_decodePacket(packet: EncodedPacket) {
		if (this._codec === 'hevc' && this._currentPacketIndex > 0 && !this._raslSkipped) {
			if (this._hasHevcRaslPicture(packet.data)) {
				return; // Drop
			}

			this._raslSkipped = true;
		}

		if (this._customDecoder) {
			this._customDecoderQueueSize++;
			void this._customDecoderCallSerializer
				.call(() => this._customDecoder!.decode(packet))
				.catch(error => this._handleError(error))
				.finally(() => {
					this._customDecoderQueueSize--;
					this._handleDequeue();
				});
		} else {
			assert(this._decoder);

			// It is important that we don't add timings for packets that won't produce a frame. If we did, it would
			// offset everything. See https://github.com/Vanilagy/mediabunny/issues/642.
			const shownFrameCount = countShownVideoFrames(this._codec, packet.data);
			for (let i = 0; i < shownFrameCount; i++) {
				// Make sure it doesn't grow indefinitely
				if (this._inputTimings.length >= 128) {
					this._inputTimings.shift();
				}

				insertSorted(
					this._inputTimings,
					{ timestamp: packet.timestamp, duration: packet.duration },
					x => x.timestamp,
				);
			}

			if (isChromium() && this._currentPacketIndex === 0) {
				const fixedData = this._fixFirstPacketDataForChromium(packet.data);
				if (fixedData) {
					packet = packet.clone({ data: fixedData });
				}
			}

			if (
				this._currentPacketIndex === 0
				&& packet.sideData.alpha
				&& (this._decoderConfig.hardwareAcceleration ?? 'no-preference') === 'no-preference'
			) {
				// Merging color and alpha reads both frames back into memory, which is much faster with frames that
				// are already in RAM
				this._decoderConfig = {
					...this._decoderConfig,
					hardwareAcceleration: 'prefer-software',
				};
				this._decoder.configure(this._decoderConfig);
			}

			this._decoder.decode(packet.toEncodedVideoChunk());
			this._decodeAlphaData(packet);
		}

		this._currentPacketIndex++;
	}

	/** @internal */
	async _flush() {
		if (this._customDecoder) {
			await this._customDecoderCallSerializer.call(() => this._customDecoder!.flush());
		} else {
			assert(this._decoder);
			this._flushing = true;
			await Promise.all([
				this._decoder.flush(),
				this._alphaDecoder?.flush(),
			]);
			this._flushing = false;
			await Promise.all(this._mergeAlphaPromises);

			this._inputTimings.length = 0;

			this._colorQueue.forEach(x => x.close());
			this._colorQueue.length = 0;
			this._alphaQueue.forEach(x => x?.close());
			this._alphaQueue.length = 0;

			this._alphaHadKeyframe = false;
			this._decodedAlphaChunkCount = 0;
			this._alphaDecoderQueueSize = 0;
			this._nullAlphaFrameQueue.length = 0;
			this._currentAlphaPacketIndex = 0;
			this._alphaRaslSkipped = false;
		}

		if (isWebKit()) {
			for (const sample of this._sampleQueue) {
				this._finalizeAndEmitSample(sample);
			}

			this._sampleQueue.length = 0;
		}

		this._currentPacketIndex = 0;
		this._raslSkipped = false;
	}

	/** @internal */
	_decodeAlphaData(packet: EncodedPacket) {
		if (!packet.sideData.alpha) {
			// No alpha side data in the packet, most common case
			this._pushNullAlphaFrame();
			return;
		}

		if (!this._merger) {
			this._merger = new ColorAlphaMerger();
			this._gcState.resources.add(this._merger);
		}

		// Check if we need to set up the alpha decoder
		if (!this._alphaDecoder) {
			// The callbacks below must only reach this decoder through its ref, so that they don't keep it alive
			const packetDecoderRef = this._selfRef;
			const stack = new Error('Decoding error').stack;

			this._alphaDecoder = new VideoDecoder({
				output: (frame) => {
					const packetDecoder = packetDecoderRef.deref();
					if (!packetDecoder) {
						frame.close();
						return;
					}

					try {
						const alphaFrame = packetDecoder._copyFrameIfNeeded(frame);
						if (packetDecoder._colorQueue.length > 0) {
							const colorFrame = packetDecoder._colorQueue.shift();
							assert(colorFrame !== undefined);

							void packetDecoder._mergeAlpha(colorFrame, alphaFrame);
						} else {
							packetDecoder._alphaQueue.push(alphaFrame);
						}

						// Check if any null frames have been queued for this point
						packetDecoder._decodedAlphaChunkCount++;
						while (
							packetDecoder._nullAlphaFrameQueue.length > 0
							&& packetDecoder._nullAlphaFrameQueue[0] === packetDecoder._decodedAlphaChunkCount
						) {
							packetDecoder._nullAlphaFrameQueue.shift();

							if (packetDecoder._colorQueue.length > 0) {
								const colorFrame = packetDecoder._colorQueue.shift();
								assert(colorFrame !== undefined);

								void packetDecoder._mergeAlpha(colorFrame, null);
							} else {
								packetDecoder._alphaQueue.push(null);
							}
						}

						packetDecoder._alphaDecoderQueueSize--;
					} catch (error) {
						packetDecoder._handleError(error);
					}
				},
				error: (error) => {
					error.stack = stack; // Provide a more useful stack trace, the default one sucks
					packetDecoderRef.deref()?._handleError(error);
				},
			});
			this._alphaDecoder.addEventListener('dequeue', () => {
				packetDecoderRef.deref()?._handleDequeue();
			});
			this._gcState.resources.add(this._alphaDecoder);
			this._alphaDecoder.configure({
				...this._decoderConfig,
				// For the same reason as with the color decoder
				hardwareAcceleration: (this._decoderConfig.hardwareAcceleration ?? 'no-preference') === 'no-preference'
					? 'prefer-software'
					: this._decoderConfig.hardwareAcceleration,
				// Alpha is always full range, regardless of what the color track says. The decoder only honors the
				// override if all fields are set tho.
				colorSpace: {
					fullRange: true,
					// These fields are irrelevant:
					matrix: 'bt709',
					primaries: 'bt709',
					transfer: 'bt709',
				},
			});
		}

		const type = determineVideoPacketType(this._codec, this._decoderConfig, packet.sideData.alpha);

		// Alpha packets might follow a different key frame rhythm than the main packets. Therefore, before we start
		// decoding, we must first find a packet that's actually a key frame. Until then, we treat the image as opaque.
		if (!this._alphaHadKeyframe) {
			this._alphaHadKeyframe = type === 'key';
		}

		if (this._alphaHadKeyframe) {
			// Same RASL skipping logic as for color, unlikely to be hit (since who uses HEVC with separate alpha??) but
			// here for symmetry.
			if (this._codec === 'hevc' && this._currentAlphaPacketIndex > 0 && !this._alphaRaslSkipped) {
				if (this._hasHevcRaslPicture(packet.sideData.alpha)) {
					this._pushNullAlphaFrame();
					return;
				}

				this._alphaRaslSkipped = true;
			}

			// The alpha decoder is a decoder of its own, so its first packet needs the same treatment
			if (isChromium() && this._currentAlphaPacketIndex === 0) {
				const fixedData = this._fixFirstPacketDataForChromium(packet.sideData.alpha);
				if (fixedData) {
					packet = packet.clone({
						sideData: {
							...packet.sideData,
							alpha: fixedData,
						},
					});
				}
			}

			this._currentAlphaPacketIndex++;
			this._alphaDecoder.decode(packet.alphaToEncodedVideoChunk(type ?? packet.type));
			this._alphaDecoderQueueSize++;
		} else {
			this._pushNullAlphaFrame();
		}
	}

	/** @internal */
	_fixFirstPacketDataForChromium(data: Uint8Array) {
		if (this._codec === 'avc') {
			// Workaround for https://issues.chromium.org/issues/470109459
			const filteredNalUnits: Uint8Array[] = [];
			let hasFrameData = false;

			for (const loc of iterateAvcNalUnits(data, this._decoderConfig)) {
				const type = extractNalUnitTypeForAvc(data[loc.offset]!);
				hasFrameData ||= type >= 1 && type <= 5;

				if (type === AvcNalUnitType.AUD) {
					if (hasFrameData) {
						// Already has actual frame data, so treat an AUD as simply the end of the packet
						break;
					} else {
						// If packets contain an AUD and have NALUs before it, this trips up Chromium's key frame
						// detector. Clear the NALUs if an AUD is encountered.
						// https://github.com/Vanilagy/mediabunny/issues/396
						filteredNalUnits.length = 0;
					}
				}

				// These trip up Chromium's key frame detection, so let's strip them
				if (!(type >= 20 && type <= 31)) {
					filteredNalUnits.push(data.subarray(loc.offset, loc.offset + loc.length));
				}
			}

			if (!this._decoderConfig.description) {
				// Do SPS fixups if necessary
				for (let i = 0; i < filteredNalUnits.length; i++) {
					const nalUnit = filteredNalUnits[i]!;
					if (extractNalUnitTypeForAvc(nalUnit[0]!) !== AvcNalUnitType.SPS) {
						continue;
					}

					const sps = parseAvcSps(nalUnit);
					if (sps && sps.maxDecFrameBuffering !== 0 && sps.bitstreamRestrictionFlag !== 1) {
						filteredNalUnits[i] = addAvcBitstreamRestriction(sps);
					}
				}
			}

			return concatAvcNalUnits(filteredNalUnits, this._decoderConfig);
		} else if (this._codec === 'hevc') {
			// Workaround for https://issues.chromium.org/issues/507611247
			return sanitizeHevcPacketForChromium(data, this._decoderConfig);
		} else {
			return null;
		}
	}

	/** @internal */
	_pushNullAlphaFrame() {
		if (this._alphaDecoderQueueSize === 0) {
			// Easy
			this._alphaQueue.push(null);
		} else {
			// There are still alpha chunks being decoded, so pushing `null` immediately would result in out-of-order
			// data and be incorrect. Instead, we need to enqueue a "null frame" for when the current decoder workload
			// has finished.
			this._nullAlphaFrameQueue.push(this._decodedAlphaChunkCount + this._alphaDecoderQueueSize);
		}
	}

	/**
	 * If we're using HEVC, we need to make sure to skip any RASL slices that follow a non-IDR key frame such as
	 * CRA_NUT. This is because RASL slices cannot be decoded without data before the CRA_NUT. Browsers behave
	 * differently here: Chromium drops the packets, Safari throws a decoder error. Either way, it's not good
	 * and causes bugs upstream. So, let's take the dropping into our own hands.
	 * @internal
	 */
	_hasHevcRaslPicture(packetData: Uint8Array) {
		for (const loc of iterateHevcNalUnits(packetData, this._decoderConfig)) {
			const type = extractNalUnitTypeForHevc(packetData[loc.offset]!);
			if (type === HevcNalUnitType.RASL_N || type === HevcNalUnitType.RASL_R) {
				return true;
			}
		}

		return false;
	}

	/** @internal */
	async _mergeAlpha(color: VideoFrame, alpha: VideoFrame | null) {
		const resolver = promiseWithResolvers();
		this._mergeAlphaPromises.push(resolver.promise);

		// Alpha merging is concurrent but the samples must still be emitted in the same order in which the merging
		// began. Therefore, serialize the results in an array.
		const result: { sample: VideoSample | null } = { sample: null };
		this._finalSamples.push(result);

		try {
			if (!alpha) {
				// Nothing needs to be merged
				result.sample = new VideoSample(color);
			} else {
				assert(this._merger);

				// The merger takes ownership of the frames, so no need to close them ourselves
				const finalFrame = await this._merger.merge(color, alpha);
				result.sample = new VideoSample(finalFrame);
			}

			// Emit any leading samples that are ready, preserving input order
			while (this._finalSamples.length > 0 && this._finalSamples[0]!.sample !== null) {
				const next = this._finalSamples.shift()!;
				this._sampleHandler(next.sample!);
			}
		} catch (error) {
			removeItem(this._finalSamples, result);

			// Samples that finished merging after this one were waiting on it and would be stuck forever otherwise
			while (this._finalSamples.length > 0 && this._finalSamples[0]!.sample !== null) {
				this._finalSamples.shift()!.sample!.close();
			}

			this._handleError(error);
		} finally {
			removeItem(this._mergeAlphaPromises, resolver.promise);
			resolver.resolve();
			this._handleDequeue();
		}
	}

	/**
	 * Handler for the WebCodecs VideoDecoder for ironing out browser differences.
	 * @internal
	 */
	_sampleHandler(sample: VideoSample) {
		if (this._released) {
			sample.close();
			return;
		}

		if (isWebKit()) {
			// Safari keeps each frame's packet timestamp, but only to the microsecond and sometimes off by one, so we
			// take the timing of the packet with the closest timestamp
			const lowerIndex = binarySearchLessOrEqual(this._inputTimings, sample.timestamp, x => x.timestamp);
			let index = lowerIndex;
			if (
				lowerIndex + 1 < this._inputTimings.length
				&& (
					lowerIndex === -1
					|| this._inputTimings[lowerIndex + 1]!.timestamp - sample.timestamp
					< sample.timestamp - this._inputTimings[lowerIndex]!.timestamp
				)
			) {
				index = lowerIndex + 1;
			}

			if (index !== -1) {
				const timing = this._inputTimings[index]!;
				this._inputTimings.splice(index, 1);
				sample.setTimestamp(timing.timestamp);
				sample.setDuration(timing.duration);
			}

			// For correct B-frame handling, we don't just hand over the frames directly but instead add them to
			// a queue, because we want to ensure frames are emitted in presentation order. We flush the queue
			// each time we receive a frame with a timestamp larger than the highest we've seen so far, as we
			// can sure that is not a B-frame. Typically, WebCodecs automatically guarantees that frames are
			// emitted in presentation order, but Safari doesn't always follow this rule.
			if (this._sampleQueue.length > 0 && (sample.timestamp >= last(this._sampleQueue)!.timestamp)) {
				for (const sample of this._sampleQueue) {
					this._finalizeAndEmitSample(sample);
				}

				this._sampleQueue.length = 0;
			}

			insertSorted(this._sampleQueue, sample, x => x.timestamp);
		} else {
			// Assign it the next earliest timing from the input. We do this because browsers, by spec, are
			// required to emit decoded frames in presentation order *while* retaining the timestamp of their
			// originating EncodedVideoChunk. For files with B-frames but no out-of-order timestamps (like a
			// missing ctts box, for example), this causes a mismatch. We therefore fix the timestamps and
			// ensure they are sorted by doing this.
			const timing = this._inputTimings.shift();

			// There's no way we'd have more decoded frames than encoded packets we passed in. Actually, the
			// correspondence should be 1:1.
			assert(timing);

			sample.setTimestamp(timing.timestamp);
			sample.setDuration(timing.duration);
			this._finalizeAndEmitSample(sample);
		}
	}

	/** @internal */
	_finalizeAndEmitSample(sample: VideoSample) {
		sample.setRotation(this._rotation);
		sample.setFlip(this._flip);

		this._emitSample(sample);
	}

	/** @internal */
	_getDecoderQueueSize() {
		if (this._customDecoder) {
			return this._customDecoderQueueSize;
		} else if (this._decoder) {
			return Math.max(
				this._decoder.decodeQueueSize,
				this._alphaDecoder?.decodeQueueSize ?? 0,
			) + this._finalSamples.length;
		} else {
			return 0; // Not configured yet
		}
	}

	/** @internal */
	_releaseDecoder() {
		if (this._customDecoder) {
			void this._customDecoderCallSerializer
				.call(() => this._customDecoder!.close())
				.catch(() => {});
		} else if (this._decoder) {
			if (this._decoder.state !== 'closed') {
				this._decoder.close();
			}
			if (this._alphaDecoder && this._alphaDecoder.state !== 'closed') {
				this._alphaDecoder.close();
			}

			this._colorQueue.forEach(x => x.close());
			this._colorQueue.length = 0;
			this._alphaQueue.forEach(x => x?.close());
			this._alphaQueue.length = 0;

			this._merger?.close();
		}

		for (const sample of this._sampleQueue) {
			sample.close();
		}
		this._sampleQueue.length = 0;
	}

	/**
	 * This is a workaround for https://issues.chromium.org/issues/579043455. It circumvents the problem by instantly
	 * drawing a frame to a new region of GPU memory (a canvas), which we know for certain won't get fucked up by
	 * other draws.
	 * Also see: https://github.com/Vanilagy/mediabunny/issues/573
	 * @internal
	 */
	_copyFrameIfNeeded(frame: VideoFrame) {
		if (!isChromium() || !isAndroid()) {
			return frame;
		}

		const visibleRect = frame.visibleRect!;
		const width = visibleRect.width;
		const height = visibleRect.height;

		if (!this._frameCopyContext) {
			let context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
			if (typeof OffscreenCanvas !== 'undefined') {
				context = new OffscreenCanvas(width, height).getContext('2d', { alpha: false });
			} else {
				context = document.createElement('canvas').getContext('2d', { alpha: false });
			}

			if (!context) {
				throw new Error('The \'2d\' canvas context is required to decode video on Chromium for Android.');
			}

			this._frameCopyContext = context;
		}

		const canvas = this._frameCopyContext.canvas;
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}

		// TODO: might need to make this more sophisticated once `rotation` and `flip` on VideoFrame are handled
		this._frameCopyContext.drawImage(frame, 0, 0, width, height);
		if (this._flushing) {
			// The draw only runs on the GPU later, so a codec reset could beat it and leave us copying a stale picture.
			// Reading back a pixel forces the draw to complete right now.
			this._frameCopyContext.getImageData(0, 0, 1, 1);
		}

		const copy = new VideoFrame(canvas, {
			timestamp: frame.timestamp,
			duration: frame.duration ?? undefined,
			displayWidth: frame.displayWidth,
			displayHeight: frame.displayHeight,
		});
		frame.close();

		return copy;
	}
}

/** Utility class that merges together color and alpha information on the CPU in a pool of workers. */
export class ColorAlphaMerger {
	private workers: Worker[] = [];
	private nextWorkerIndex = 0;
	private pendingRequests = new Map<number, ReturnType<typeof promiseWithResolvers<VideoFrame>>>();
	private nextRequestId = 0;

	merge(color: VideoFrame, alpha: VideoFrame): Promise<VideoFrame> {
		if (this.workers.length === 0) {
			const poolSize = clamp(navigator.hardwareConcurrency, 1, 4);
			for (let i = 0; i < poolSize; i++) {
				const worker = createWorker('color-alpha-merger', colorAlphaMergerWorkerCode);

				worker.addEventListener('message', (event: MessageEvent<ColorAlphaMergerWorkerResponse>) => {
					const data = event.data;
					const pending = this.pendingRequests.get(data.id);
					if (!pending) {
						if ('frame' in data) {
							data.frame.close(); // So it's still closed
						}

						return;
					}
					this.pendingRequests.delete(data.id);

					if ('error' in data) {
						pending.reject(new Error(data.error));
					} else {
						pending.resolve(data.frame);
					}
				});

				worker.addEventListener('error', (event) => {
					const error = new Error(event.message || 'Color/alpha merge worker error.');
					for (const pending of this.pendingRequests.values()) {
						pending.reject(error);
					}
					this.pendingRequests.clear();
				});

				this.workers.push(worker);
			}
		}

		const id = this.nextRequestId++;
		const pending = promiseWithResolvers<VideoFrame>();
		this.pendingRequests.set(id, pending);

		// Hand the job to the next worker in round-robin fashion
		const worker = this.workers[this.nextWorkerIndex]!;
		this.nextWorkerIndex = (this.nextWorkerIndex + 1) % this.workers.length;
		worker.postMessage({ id, color, alpha }, { transfer: [color, alpha] });

		return pending.promise;
	}

	close() {
		for (const worker of this.workers) {
			worker.terminate();
		}
		this.workers.length = 0;

		const error = new Error('Color/alpha merger closed.');
		for (const pending of this.pendingRequests.values()) {
			pending.reject(error);
		}
		this.pendingRequests.clear();
	}
}

type ColorAlphaMergerWorkerRequest = {
	id: number;
	color: VideoFrame;
	alpha: VideoFrame;
};

type ColorAlphaMergerWorkerResponse =
	| { id: number; frame: VideoFrame }
	| { id: number; error: string };

export const colorAlphaMergerWorkerCode = () => {
	// These buffers are reused across frames as long as the size matches, since consecutive frames usually share
	// dimensions
	let cpuAlphaBuffer: Uint8Array | null = null;
	let cpuColorBuffer: Uint8Array | null = null;

	// Serialize execution internally so concurrent requests don't race on the shared cpu*Buffer state.
	let chain: Promise<void> = Promise.resolve();
	self.addEventListener('message', (event: MessageEvent<ColorAlphaMergerWorkerRequest>) => {
		const { id, color, alpha } = event.data;
		chain = chain.then(async () => {
			try {
				const frame = await merge(color, alpha);
				self.postMessage({ id, frame }, { transfer: [frame] });
			} catch (error) {
				self.postMessage({ id, error: (error as Error).message });
			} finally {
				// We took ownership of the inputs via transfer; close them now that the merge (or its error) is done.
				color.close();
				alpha.close();
			}
		});
	});

	const merge = async (color: VideoFrame, alpha: VideoFrame): Promise<VideoFrame> => {
		const format = color.format as VideoSamplePixelFormat | null;
		const alphaFormat = alpha.format as VideoSamplePixelFormat | null;
		if (!format || !alphaFormat) {
			throw new Error('CPU color/alpha merging requires a known VideoFrame format.');
		}

		// The alpha frame must have the same bit depth as the color frame
		const colorIs10 = format.includes('P10');
		const colorIs12 = format.includes('P12');
		const alphaIs10 = alphaFormat.includes('P10');
		const alphaIs12 = alphaFormat.includes('P12');
		if (alphaIs10 !== colorIs10 || alphaIs12 !== colorIs12) {
			throw new Error(
				`CPU color/alpha merging requires the alpha frame to have the same bit depth as the color frame`
				+ ` (color: '${format}', alpha: '${alphaFormat}').`,
			);
		}

		if (format === 'RGBX' || format === 'RGBA' || format === 'BGRX' || format === 'BGRA') {
			return await mergeInterleavedRgba(color, alpha, format);
		} else if (
			format === 'I420' || format === 'I420P10' || format === 'I420P12'
			|| format === 'I422' || format === 'I422P10' || format === 'I422P12'
			|| format === 'I444' || format === 'I444P10' || format === 'I444P12'
		) {
			return await mergePlanarYuv(color, alpha, format);
		} else if (format === 'NV12') {
			return await mergeNv12(color, alpha);
		}

		throw new Error(`CPU color/alpha merging does not support format '${format}'.`);
	};

	const mergeInterleavedRgba = async (
		color: VideoFrame,
		alpha: VideoFrame,
		format: 'RGBX' | 'RGBA' | 'BGRX' | 'BGRA',
	): Promise<VideoFrame> => {
		const width = color.visibleRect?.width ?? color.codedWidth;
		const height = color.visibleRect?.height ?? color.codedHeight;

		const pixelCount = width * height;
		const output = new Uint8Array(pixelCount * 4);

		// Color goes straight into the output buffer via copyTo, no intermediate copy needed
		await color.copyTo(output);

		// And now add the alpha data
		const alphaY = await readAlpha(alpha, width, height, 1);
		for (let i = 0, j = 3; i < pixelCount; i++, j += 4) {
			output[j] = alphaY[i]!;
		}

		const outputFormat = (format === 'RGBX' || format === 'RGBA') ? 'RGBA' : 'BGRA';
		const init = {
			format: outputFormat,
			codedWidth: width,
			codedHeight: height,
			displayWidth: color.displayWidth,
			displayHeight: color.displayHeight,
			colorSpace: color.colorSpace.toJSON(),
			timestamp: color.timestamp,
			duration: color.duration ?? undefined,
			transfer: [output.buffer],
		} as const;

		return new VideoFrame(output, init);
	};

	const mergePlanarYuv = async (
		color: VideoFrame,
		alpha: VideoFrame,
		format:
			| 'I420' | 'I420P10' | 'I420P12'
			| 'I422' | 'I422P10' | 'I422P12'
			| 'I444' | 'I444P10' | 'I444P12',
	): Promise<VideoFrame> => {
		const width = color.visibleRect?.width ?? color.codedWidth;
		const height = color.visibleRect?.height ?? color.codedHeight;

		const is10 = format.includes('P10');
		const is12 = format.includes('P12');
		const bytesPerSample = (is10 || is12) ? 2 : 1;

		let chromaW: number;
		let chromaH: number;
		if (format.startsWith('I420')) {
			chromaW = Math.ceil(width / 2);
			chromaH = Math.ceil(height / 2);
		} else if (format.startsWith('I422')) {
			chromaW = Math.ceil(width / 2);
			chromaH = height;
		} else {
			chromaW = width;
			chromaH = height;
		}

		const ySamples = width * height;
		const uvSamples = chromaW * chromaH;
		const yBytes = ySamples * bytesPerSample;
		const uvBytes = uvSamples * bytesPerSample;
		const aBytes = ySamples * bytesPerSample;

		const outputBytes = yBytes + 2 * uvBytes + aBytes;
		const output = new Uint8Array(outputBytes);

		// Write color planes directly into the output buffer via copyTo, no intermediate copy
		await color.copyTo(output);

		const alphaY = await readAlpha(alpha, width, height, bytesPerSample);
		const aOffset = yBytes + 2 * uvBytes;
		output.set(alphaY, aOffset);

		const outputFormat = (format.slice(0, 4) + 'A' + format.slice(4)) as VideoPixelFormat;

		const init = {
			format: outputFormat,
			codedWidth: width,
			codedHeight: height,
			displayWidth: color.displayWidth,
			displayHeight: color.displayHeight,
			colorSpace: color.colorSpace.toJSON(),
			timestamp: color.timestamp,
			duration: color.duration ?? undefined,
			transfer: [output.buffer],
		};

		return new VideoFrame(output, init);
	};

	const mergeNv12 = async (
		color: VideoFrame,
		alpha: VideoFrame,
	): Promise<VideoFrame> => {
		const width = color.visibleRect?.width ?? color.codedWidth;
		const height = color.visibleRect?.height ?? color.codedHeight;

		const ySize = width * height;
		const chromaW = Math.ceil(width / 2);
		const chromaH = Math.ceil(height / 2);
		const uvSize = chromaW * chromaH;

		const sourceSize = color.allocationSize();
		if (!cpuColorBuffer || cpuColorBuffer.byteLength !== sourceSize) {
			cpuColorBuffer = new Uint8Array(sourceSize);
		}
		await color.copyTo(cpuColorBuffer);

		const output = new Uint8Array(ySize + 2 * uvSize + ySize);

		// Y plane copies straight over
		output.set(cpuColorBuffer.subarray(0, ySize), 0);

		// Deinterleave the UV plane into separate U and V planes
		const uOffset = ySize;
		const vOffset = ySize + uvSize;
		const uvStart = ySize;
		for (let i = 0; i < uvSize; i++) {
			output[uOffset + i] = cpuColorBuffer[uvStart + i * 2]!;
			output[vOffset + i] = cpuColorBuffer[uvStart + i * 2 + 1]!;
		}

		const alphaY = await readAlpha(alpha, width, height, 1);
		output.set(alphaY, ySize + 2 * uvSize);

		const init = {
			format: 'I420A',
			codedWidth: width,
			codedHeight: height,
			displayWidth: color.displayWidth,
			displayHeight: color.displayHeight,
			colorSpace: color.colorSpace.toJSON(),
			timestamp: color.timestamp,
			duration: color.duration ?? undefined,
			transfer: [output.buffer],
		} as const;

		return new VideoFrame(output, init);
	};

	const readAlpha = async (alpha: VideoFrame, width: number, height: number, bytesPerSample: number) => {
		const size = alpha.allocationSize();
		if (!cpuAlphaBuffer || cpuAlphaBuffer.byteLength !== size) {
			cpuAlphaBuffer = new Uint8Array(size);
		}
		await alpha.copyTo(cpuAlphaBuffer);

		const format = alpha.format;
		if (format === 'RGBA' || format === 'BGRA' || format === 'RGBX' || format === 'BGRX') {
			// Pack alpha data tightly. Assume alpha is stored in RGB, so sample just from R for simplicity.
			const rOffset = (format === 'RGBA' || format === 'RGBX') ? 0 : 2;
			const pixelCount = width * height;
			for (let i = 0; i < pixelCount; i++) {
				cpuAlphaBuffer[i] = cpuAlphaBuffer[i * 4 + rOffset]!;
			}
			return cpuAlphaBuffer.subarray(0, pixelCount);
		} else {
			// For Y-plane-first formats (I*** and NV12), the leading width*height samples are the Y plane
			const yPlane = cpuAlphaBuffer.subarray(0, width * height * bytesPerSample);

			if (alpha.colorSpace.fullRange === false) {
				// Some decoders hand us limited-range alpha, so stretch it back out to full range
				const bitDepth = format!.includes('P12') ? 12 : format!.includes('P10') ? 10 : 8;
				const low = 16 << (bitDepth - 8);
				const high = 235 << (bitDepth - 8);
				const max = (1 << bitDepth) - 1;
				const samples = bytesPerSample === 2
					? new Uint16Array(yPlane.buffer, 0, width * height)
					: yPlane;

				for (let i = 0; i < samples.length; i++) {
					const value = Math.round((samples[i]! - low) * max / (high - low));
					samples[i] = Math.min(Math.max(value, 0), max);
				}
			}

			return yPlane;
		}
	};
};

type TimestampCorrection = {
	position: number;
	timestamp: number;
};

/**
 * A low-level audio packet decoder with a simple push/pull API. Encoded audio packets ({@link EncodedPacket} instances)
 * are pushed in, and decoded audio samples ({@link AudioSample} instances) are pulled out.
 * @group Decoding
 * @public
 */
export class AudioPacketDecoder extends PacketDecoder<AudioSample> {
	/** @internal */
	_type = 'audio' as const;
	/** @internal */
	_highWaterMark: number;
	/** @internal */
	_codec!: AudioCodec;
	/** @internal */
	_decoderConfig!: AudioDecoderConfig;

	/** @internal */
	_decoder: AudioDecoder | null = null;

	/** @internal */
	_customDecoder: CustomAudioDecoder | null = null;
	/** @internal */
	_customDecoderCallSerializer = new CallSerializer();
	/** @internal */
	_customDecoderQueueSize = 0;

	// There are a lot of PCM variants not natively supported by the browser and by AudioData. Therefore we need a
	// simple decoder that maps any input PCM format into a PCM format supported by the browser.
	/** @internal */
	_isPcmDecoder = false;
	/** @internal */
	_pcmInputSampleSize = 0;
	/** @internal */
	_pcmInputFormat = PCM_FORMAT_U8;
	/** @internal */
	_pcmOutputSampleSize = 0;
	/** @internal */
	_pcmOutputSampleFormat: 'u8' | 's16' | 's32' | 'f32' | null = null;
	/** @internal */
	_pcmOutputFormat = PCM_FORMAT_U8;

	// Internal state to accumulate a precise current timestamp based on audio durations, not the (potentially
	// inaccurate) packet timestamps.
	/** @internal */
	_currentTimestamp: number | null = null;
	// Index of the packet, since the last flush, whose timestamp the first decoded audio sample has
	/** @internal */
	_referencePacketIndex = 0;
	/** @internal */
	_packetsSinceFlush = 0;
	/** @internal */
	_inputTimestampShift = 0;
	/** @internal */
	_opusPreSkip = 0;

	// Decoders may not carry packet timestamps over to their output, so the timeline is built on the input side from
	// bitstream durations, and corrections to it are applied to the output once it reaches their position. We do what
	// we gotta do!
	/** @internal */
	_previousPacketData: Uint8Array | null = null;
	/** @internal */
	_inputPosition = 0;
	/** @internal */
	_inputTimestamp: number | null = null;
	/** @internal */
	_timestampCorrections: TimestampCorrection[] = [];
	/** @internal */
	_currentTimestampCorrection: TimestampCorrection | null = null;
	/** @internal */
	_outputPosition = 0;
	/** @internal */
	_outputEndFrame: number | null = null;

	constructor(options: AudioPacketDecoderOptions = {}) {
		if (!options || typeof options !== 'object') {
			throw new TypeError('options must be an object.');
		}
		validateHighWaterMark(options.highWaterMark, 'options');

		super();

		this._highWaterMark = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
	}

	/** @internal */
	_decoderConfigsAreEqual(a: AnyDecoderConfig, b: AnyDecoderConfig) {
		assert(a.type === 'audio' && b.type === 'audio');
		return audioDecoderConfigsAreEqual(a, b);
	}

	/** @internal */
	_configure(config: AnyDecoderConfig) {
		assert(config.type === 'audio');

		const codec = inferCodecFromCodecString(config.codec) as AudioCodec;
		this._codec = codec;
		this._decoderConfig = config;

		// A Vorbis decoder outputs nada for the first packet it receives
		this._referencePacketIndex = codec === 'vorbis' ? 1 : 0;

		this._opusPreSkip = codec === 'opus' && config.description
			? parseOpusIdentificationHeader(toUint8Array(config.description)).preSkip / OPUS_SAMPLE_RATE
			: 0;

		// The callbacks below must only reach this decoder through its ref, so that they don't keep it alive
		const packetDecoderRef = this._selfRef;

		// Decoders of the previous config are torn down, except for the WebCodecs decoder, which gets reconfigured
		if (this._customDecoder) {
			const customDecoder = this._customDecoder;
			void this._customDecoderCallSerializer
				.call(() => customDecoder.close())
				.catch(() => {});
			this._gcState.customCoder = null;
			this._customDecoder = null;
		}
		this._isPcmDecoder = false;

		if ((PCM_AUDIO_CODECS as readonly string[]).includes(codec)) {
			if (this._decoder) {
				this._decoder.close();
				this._gcState.resources.delete(this._decoder);
				this._decoder = null;
			}

			this._isPcmDecoder = true;

			const { dataType, sampleSize } = parsePcmCodec(codec as PcmAudioCodec);
			this._pcmInputSampleSize = sampleSize;
			this._pcmInputFormat = getPcmFormat(codec as PcmAudioCodec);

			switch (sampleSize) {
				case 1: {
					if (dataType === 'ulaw' || dataType === 'alaw') {
						this._pcmOutputSampleSize = 2;
						this._pcmOutputSampleFormat = 's16';
						this._pcmOutputFormat = PCM_FORMAT_S16_LE;
					} else {
						this._pcmOutputSampleSize = 1;
						this._pcmOutputSampleFormat = 'u8';
						this._pcmOutputFormat = PCM_FORMAT_U8;
					}
				}; break;
				case 2: {
					this._pcmOutputSampleSize = 2;
					this._pcmOutputSampleFormat = 's16';
					this._pcmOutputFormat = PCM_FORMAT_S16_LE;
				}; break;
				case 3: {
					this._pcmOutputSampleSize = 4;
					this._pcmOutputSampleFormat = 's32';
					// From https://www.w3.org/TR/webcodecs:
					// AudioData containing 24-bit samples SHOULD store those samples in s32 or f32. When samples are
					// stored in s32, each sample MUST be left-shifted by 8 bits.
					this._pcmOutputFormat = PCM_FORMAT_S24_LE;
				}; break;
				case 4: {
					this._pcmOutputSampleSize = 4;

					if (dataType === 'float') {
						this._pcmOutputSampleFormat = 'f32';
						this._pcmOutputFormat = PCM_FORMAT_F32_LE;
					} else {
						this._pcmOutputSampleFormat = 's32';
						this._pcmOutputFormat = PCM_FORMAT_S32_LE;
					}
				}; break;
				case 8: {
					this._pcmOutputSampleSize = 4;

					this._pcmOutputSampleFormat = 'f32';
					this._pcmOutputFormat = PCM_FORMAT_F32_LE;
				}; break;
				default: {
					assertNever(sampleSize);
					assert(false);
				};
			};
		} else {
			const MatchingCustomDecoder = customAudioDecoders.find(x => x.supports(codec, config));
			if (MatchingCustomDecoder) {
				if (this._decoder) {
					this._decoder.close();
					this._gcState.resources.delete(this._decoder);
					this._decoder = null;
				}

				// @ts-expect-error "Can't create instance of abstract class 🤓"
				const customDecoder = new MatchingCustomDecoder() as CustomAudioDecoder;
				// @ts-expect-error It's technically readonly
				customDecoder.codec = codec;
				// @ts-expect-error It's technically readonly
				customDecoder.config = config;
				// @ts-expect-error It's technically readonly
				customDecoder.onSample = (sample) => {
					if (!(sample instanceof AudioSample)) {
						throw new TypeError('The argument passed to onSample must be an AudioSample.');
					}

					const packetDecoder = packetDecoderRef.deref();
					if (!packetDecoder) {
						sample.close();
						return;
					}

					packetDecoder._handleSample(sample);
				};
				// @ts-expect-error It's technically readonly
				customDecoder.onError = (error) => {
					packetDecoderRef.deref()?._handleError(error);
				};

				this._customDecoder = customDecoder;
				this._gcState.customCoder = {
					coder: customDecoder,
					serializer: this._customDecoderCallSerializer,
				};
				void this._customDecoderCallSerializer
					.call(() => customDecoder.init())
					.catch(error => packetDecoderRef.deref()?._handleError(error));
			} else {
				if (this._decoder) {
					this._decoder.reset();
				} else {
					const stack = new Error('Decoding error').stack;

					this._decoder = new AudioDecoder({
						output: (data) => {
							const packetDecoder = packetDecoderRef.deref();
							if (!packetDecoder) {
								data.close();
								return;
							}

							try {
								packetDecoder._handleSample(new AudioSample(data));
							} catch (error) {
								packetDecoder._handleError(error);
							}
						},
						error: (error) => {
							error.stack = stack; // Provide a more useful stack trace, the default one sucks
							packetDecoderRef.deref()?._handleError(error);
						},
					});
					this._decoder.addEventListener('dequeue', () => {
						packetDecoderRef.deref()?._handleDequeue();
					});
					this._gcState.resources.add(this._decoder);
				}

				this._decoder.configure(this._decoderConfig);
			}
		}
	}

	/** @internal */
	_decodePacket(packet: EncodedPacket) {
		if (this._isPcmDecoder) {
			const inputFormat = this._pcmInputFormat;
			const outputFormat = this._pcmOutputFormat;
			const outputSampleFormat = this._pcmOutputSampleFormat;
			assert(outputSampleFormat);

			const inputView = toDataView(packet.data);
			const { numberOfChannels, sampleRate } = this._decoderConfig;

			// A trailing partial frame (only in malformed files) gets dropped
			const numberOfFrames = Math.floor(packet.byteLength / numberOfChannels / this._pcmInputSampleSize);
			if (numberOfFrames === 0) {
				// Skip empty samples, just like the regular decoder does
				return;
			}

			const valueCount = numberOfFrames * numberOfChannels;
			const outputBufferSize = valueCount * this._pcmOutputSampleSize;
			const outputBuffer = new ArrayBuffer(outputBufferSize);
			const outputView = new DataView(outputBuffer);

			// This loop is plenty fast. The important thing is that the switches use integer keys and not strings.
			for (let i = 0; i < valueCount; i++) {
				let value = 0;

				switch (inputFormat) {
					case PCM_FORMAT_U8: {
						value = inputView.getUint8(i) - 2 ** 7;
					}; break;
					case PCM_FORMAT_S8: {
						value = inputView.getInt8(i);
					}; break;
					case PCM_FORMAT_ULAW: {
						value = fromUlaw(inputView.getUint8(i));
					}; break;
					case PCM_FORMAT_ALAW: {
						value = fromAlaw(inputView.getUint8(i));
					}; break;
					case PCM_FORMAT_U16_LE: {
						value = inputView.getUint16(2 * i, true) - 2 ** 15;
					}; break;
					case PCM_FORMAT_U16_BE: {
						value = inputView.getUint16(2 * i, false) - 2 ** 15;
					}; break;
					case PCM_FORMAT_S16_LE: {
						value = inputView.getInt16(2 * i, true);
					}; break;
					case PCM_FORMAT_S16_BE: {
						value = inputView.getInt16(2 * i, false);
					}; break;
					case PCM_FORMAT_U24_LE: {
						value = getUint24(inputView, 3 * i, true) - 2 ** 23;
					}; break;
					case PCM_FORMAT_U24_BE: {
						value = getUint24(inputView, 3 * i, false) - 2 ** 23;
					}; break;
					case PCM_FORMAT_S24_LE: {
						value = getInt24(inputView, 3 * i, true);
					}; break;
					case PCM_FORMAT_S24_BE: {
						value = getInt24(inputView, 3 * i, false);
					}; break;
					case PCM_FORMAT_U32_LE: {
						value = inputView.getUint32(4 * i, true) - 2 ** 31;
					}; break;
					case PCM_FORMAT_U32_BE: {
						value = inputView.getUint32(4 * i, false) - 2 ** 31;
					}; break;
					case PCM_FORMAT_S32_LE: {
						value = inputView.getInt32(4 * i, true);
					}; break;
					case PCM_FORMAT_S32_BE: {
						value = inputView.getInt32(4 * i, false);
					}; break;
					case PCM_FORMAT_F32_LE: {
						value = inputView.getFloat32(4 * i, true);
					}; break;
					case PCM_FORMAT_F32_BE: {
						value = inputView.getFloat32(4 * i, false);
					}; break;
					case PCM_FORMAT_F64_LE: {
						value = inputView.getFloat64(8 * i, true);
					}; break;
					case PCM_FORMAT_F64_BE: {
						value = inputView.getFloat64(8 * i, false);
					}; break;
				}

				switch (outputFormat) {
					case PCM_FORMAT_U8: {
						outputView.setUint8(i, value + 2 ** 7);
					}; break;
					case PCM_FORMAT_S16_LE: {
						outputView.setInt16(2 * i, value, true);
					}; break;
					case PCM_FORMAT_S24_LE: {
						outputView.setInt32(4 * i, value << 8, true);
					}; break;
					case PCM_FORMAT_S32_LE: {
						outputView.setInt32(4 * i, value, true);
					}; break;
					case PCM_FORMAT_F32_LE: {
						outputView.setFloat32(4 * i, value, true);
					}; break;
				}
			}

			const preciseDuration = numberOfFrames / sampleRate;
			if (
				this._currentTimestamp === null
				|| Math.abs(packet.timestamp - this._currentTimestamp) >= preciseDuration
			) {
				// We need to sync with the packet timestamp again
				this._currentTimestamp = packet.timestamp;
			}

			const preciseTimestamp = this._currentTimestamp;
			this._currentTimestamp += preciseDuration;

			this._emitAudioSample(new AudioSample({
				format: outputSampleFormat,
				data: outputBuffer,
				numberOfChannels,
				sampleRate,
				numberOfFrames,
				timestamp: preciseTimestamp,
				_doNotCopy: true,
			}), preciseTimestamp);
		} else {
			const duration = getAudioPacketDuration(
				this._codec,
				this._decoderConfig,
				packet.data,
				this._previousPacketData,
			);
			this._previousPacketData = packet.data;

			if (this._packetsSinceFlush >= this._referencePacketIndex && duration > 0) {
				if (this._inputTimestamp === null || Math.abs(packet.timestamp - this._inputTimestamp) >= duration) {
					// We need to sync with the packet timestamp again
					this._timestampCorrections.push({
						position: this._inputPosition,
						timestamp: packet.timestamp,
					});
					this._inputTimestamp = packet.timestamp;
				}

				this._inputTimestamp += duration;
				this._inputPosition += duration;
			}

			if (this._packetsSinceFlush === 0) {
				this._inputTimestampShift = -packet.timestamp;
			}
			this._packetsSinceFlush++;

			if (this._customDecoder) {
				this._customDecoderQueueSize++;
				void this._customDecoderCallSerializer
					.call(() => this._customDecoder!.decode(packet))
					.catch(error => this._handleError(error))
					.finally(() => {
						this._customDecoderQueueSize--;
						this._handleDequeue();
					});
			} else {
				assert(this._decoder);

				// Some decoders mishandle negative or otherwise unusual timestamps, so we always feed them a stream
				// that starts at zero. Their output timestamps get ignored anyway.
				// See https://github.com/Vanilagy/mediabunny/issues/653
				const shiftedPacket = packet.clone({ timestamp: packet.timestamp + this._inputTimestampShift });
				this._decoder.decode(shiftedPacket.toEncodedAudioChunk());
			}
		}
	}

	/** @internal */
	async _flush() {
		if (this._customDecoder) {
			await this._customDecoderCallSerializer.call(() => this._customDecoder!.flush());
		} else if (!this._isPcmDecoder) {
			assert(this._decoder);
			await this._decoder.flush();
		}

		this._currentTimestamp = null;
		this._packetsSinceFlush = 0;
		this._inputTimestampShift = 0;
		this._previousPacketData = null;
		this._inputPosition = 0;
		this._inputTimestamp = null;
		this._timestampCorrections.length = 0;
		this._currentTimestampCorrection = null;
		this._outputPosition = 0;
		this._outputEndFrame = null;
	}

	/** @internal */
	_handleSample(sample: AudioSample) {
		if (sample.numberOfFrames === 0) {
			// We skip zero-data (empty) AudioSamples. These are sometimes emitted, for example, by Firefox when it
			// decodes Vorbis (at the start). Skip them before they can anchor the timestamp offset.
			sample.close();
			return;
		}

		// The decoder trims the pre-skip off its output, so the output starts that far into the input
		const position = this._outputPosition + this._opusPreSkip;
		this._outputPosition += sample.duration;

		// Apply the corrections this sample has reached, rounded to the nearest sample boundary
		while (
			this._timestampCorrections.length > 0
			&& this._timestampCorrections[0]!.position < position + sample.duration / 2
		) {
			this._currentTimestampCorrection = this._timestampCorrections.shift()!;
		}
		assert(this._currentTimestampCorrection);

		const correction = this._currentTimestampCorrection;
		this._emitAudioSample(sample, correction.timestamp + position - correction.position);
	}

	/** @internal */
	_emitAudioSample(sample: AudioSample, preciseTimestamp: number) {
		// Keep the output contiguous like the encoder does, by filling gaps with silence and trimming overlaps. It's
		// all in whole frames, since summing up durations in seconds would drift at large timestamps.
		let startFrame = Math.round(sample.sampleRate * preciseTimestamp);

		if (this._outputEndFrame !== null) {
			const frameDifference = startFrame - this._outputEndFrame;

			if (frameDifference > 0) {
				if (!this._released) {
					this._emit(this._generateSilence(
						sample.format,
						sample.numberOfChannels,
						sample.sampleRate,
						this._outputEndFrame,
						frameDifference,
					));
				}
			} else if (frameDifference < 0) {
				if (-frameDifference >= sample.numberOfFrames) {
					// Nothing left
					sample.close();
					return;
				}

				const trimmedSample = sample.trim(-frameDifference);
				sample.close();
				sample = trimmedSample;
				startFrame = this._outputEndFrame;
			}
		}
		this._outputEndFrame = startFrame + sample.numberOfFrames;

		sample.setTimestamp(startFrame / sample.sampleRate);
		this._emitSample(sample);
	}

	/** @internal */
	* _generateSilence(
		format: AudioSampleFormat,
		numberOfChannels: number,
		sampleRate: number,
		startFrame: number,
		frameCount: number,
	) {
		for (let frame = 0; frame < frameCount; frame += MAX_SILENCE_SAMPLE_FRAMES) {
			const chunkFrameCount = Math.min(frameCount - frame, MAX_SILENCE_SAMPLE_FRAMES);
			const data = new Uint8Array(getBytesPerSample(format) * numberOfChannels * chunkFrameCount);
			if (format === 'u8' || format === 'u8-planar') {
				data.fill(2 ** 7); // Fill it with the silent value
			}

			yield new AudioSample({
				data,
				_doNotCopy: true,
				format,
				sampleRate,
				numberOfChannels,
				numberOfFrames: chunkFrameCount,
				timestamp: (startFrame + frame) / sampleRate,
			});
		}
	}

	/** @internal */
	_getDecoderQueueSize() {
		if (this._customDecoder) {
			return this._customDecoderQueueSize;
		} else if (this._decoder) {
			return this._decoder.decodeQueueSize;
		} else {
			return 0; // PCM, or not configured yet
		}
	}

	/** @internal */
	_releaseDecoder() {
		if (this._customDecoder) {
			void this._customDecoderCallSerializer
				.call(() => this._customDecoder!.close())
				.catch(() => {});
		} else if (this._decoder && this._decoder.state !== 'closed') {
			this._decoder.close();
		}
	}
}

/**
 * Checks if the browser is able to decode the given codec.
 * @group Decoding
 * @public
 */
export const canDecode = async (codec: MediaCodec) => {
	if ((VIDEO_CODECS as readonly string[]).includes(codec)) {
		return canDecodeVideo(codec as VideoCodec);
	} else if ((AUDIO_CODECS as readonly string[]).includes(codec)) {
		return canDecodeAudio(codec as AudioCodec);
	}

	return false;
};

export const canDecodeVideoMemo = new Map<string, Promise<boolean>>();

/**
 * Checks if the browser is able to decode the given video codec with the given parameters.
 * @group Decoding
 * @public
 */
export const canDecodeVideo = async (
	codec: VideoCodec,
	options: SetOptional<ExtendedVideoDecoderConfig, 'type' | 'codec'> = {},
) => {
	if (!VIDEO_CODECS.includes(codec)) {
		return false;
	}

	validateExtendedVideoDecoderConfig(options, 'options', { type: true, codec: true });
	if (options.codec !== undefined && inferCodecFromCodecString(options.codec) !== codec) {
		throw new TypeError(`options.codec, when provided, must match the specified codec (${codec}).`);
	}

	const codedWidth = options.codedWidth ?? 1280;
	const codedHeight = options.codedHeight ?? 720;
	const resolvedOptions: ExtendedVideoDecoderConfig = {
		...options,
		type: 'video',
		codedWidth,
		codedHeight,
		codec: options.codec ?? buildVideoCodecString(codec, codedWidth, codedHeight, 1e6, false),
	};
	resolvedOptions.description ??= guessDescriptionForVideo(resolvedOptions);

	const key = getDecoderConfigMemoKey(resolvedOptions);
	const memoized = canDecodeVideoMemo.get(key);
	if (memoized) {
		return memoized;
	}

	const promise = (async () => {
		if (customVideoDecoders.some(x => x.supports(codec, resolvedOptions))) {
			return true;
		}
		if (typeof VideoDecoder === 'undefined') {
			return false;
		}

		const support = await VideoDecoder.isConfigSupported(resolvedOptions);
		return support.supported === true;
	})();
	canDecodeVideoMemo.set(key, promise);

	return promise;
};

export const canDecodeAudioMemo = new Map<string, Promise<boolean>>();

/**
 * Checks if the browser is able to decode the given audio codec with the given parameters.
 * @group Decoding
 * @public
 */
export const canDecodeAudio = async (
	codec: AudioCodec,
	options: SetOptional<ExtendedAudioDecoderConfig, 'type' | 'codec' | 'numberOfChannels' | 'sampleRate'> = {},
) => {
	if (!AUDIO_CODECS.includes(codec)) {
		return false;
	}

	validateExtendedAudioDecoderConfig(options, 'options', {
		type: true,
		codec: true,
		numberOfChannels: true,
		sampleRate: true,
	});
	if (options.codec !== undefined && inferCodecFromCodecString(options.codec) !== codec) {
		throw new TypeError(`options.codec, when provided, must match the specified codec (${codec}).`);
	}

	const resolvedOptions: ExtendedAudioDecoderConfig = {
		...options,
		type: 'audio',
		numberOfChannels: options.numberOfChannels ?? 2,
		sampleRate: options.sampleRate ?? 48000,
		codec: options.codec ?? buildAudioCodecString(codec),
	};

	if (resolvedOptions.description === undefined) {
		const generatedDescription = guessDescriptionForAudio(resolvedOptions);
		if (generatedDescription === false) {
			return false;
		}

		resolvedOptions.description = generatedDescription;
	}

	const key = getDecoderConfigMemoKey(resolvedOptions);
	const memoized = canDecodeAudioMemo.get(key);
	if (memoized) {
		return memoized;
	}

	const promise = (async () => {
		if (customAudioDecoders.some(x => x.supports(codec, resolvedOptions))) {
			return true;
		}
		if ((PCM_AUDIO_CODECS as readonly string[]).includes(codec)) {
			return true;
		}
		if (typeof AudioDecoder === 'undefined') {
			return false;
		}

		const support = await AudioDecoder.isConfigSupported(resolvedOptions);
		return support.supported === true;
	})();
	canDecodeAudioMemo.set(key, promise);

	return promise;
};

const getDecoderConfigMemoKey = (config: VideoDecoderConfig | AudioDecoderConfig) => JSON.stringify({
	...config,
	description: config.description && [...toUint8Array(config.description)], // So it gets serialized properly
});

/**
 * Returns the list of all media codecs that can be decoded by the browser.
 * @group Decoding
 * @public
 */
export const getDecodableCodecs = async (): Promise<MediaCodec[]> => {
	const [videoCodecs, audioCodecs] = await Promise.all([
		getDecodableVideoCodecs(),
		getDecodableAudioCodecs(),
	]);

	return [...videoCodecs, ...audioCodecs];
};

/**
 * Returns the list of all video codecs that can be decoded by the browser.
 * @group Decoding
 * @public
 */
export const getDecodableVideoCodecs = async (
	checkedCodecs: VideoCodec[] = VIDEO_CODECS as unknown as VideoCodec[],
	options?: SetOptional<ExtendedVideoDecoderConfig, 'type' | 'codec'>,
): Promise<VideoCodec[]> => {
	const bools = await Promise.all(checkedCodecs.map(codec => canDecodeVideo(codec, options)));
	return checkedCodecs.filter((_, i) => bools[i]);
};

/**
 * Returns the list of all audio codecs that can be decoded by the browser.
 * @group Decoding
 * @public
 */
export const getDecodableAudioCodecs = async (
	checkedCodecs: AudioCodec[] = AUDIO_CODECS as unknown as AudioCodec[],
	options?: SetOptional<ExtendedAudioDecoderConfig, 'type' | 'codec' | 'numberOfChannels' | 'sampleRate'>,
): Promise<AudioCodec[]> => {
	const bools = await Promise.all(checkedCodecs.map(codec => canDecodeAudio(codec, options)));
	return checkedCodecs.filter((_, i) => bools[i]);
};
