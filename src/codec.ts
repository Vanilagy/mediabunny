/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { aacFrequencyTable, parseAacAudioSpecificConfig } from '../shared/aac-misc';
import { AC3_SAMPLE_RATES, EAC3_REDUCED_SAMPLE_RATES } from '../shared/ac3-misc';
import { MP3_FRAME_HEADER_SIZE, readMp3FrameHeader } from '../shared/mp3-misc';
import { MIN_ADTS_FRAME_HEADER_SIZE } from './adts/adts-reader';
import {
	AC3_FRAME_SIZES,
	AC3_SAMPLES_PER_FRAME,
	Av1CodecInfo,
	av1CodecInfoHasColorInfo,
	AVC_LEVEL_TABLE,
	AvcDecoderConfigurationRecord,
	deserializeAvcDecoderConfigurationRecord,
	deserializeHevcDecoderConfigurationRecord,
	DTS_CORE_SAMPLE_RATES,
	DTS_CORE_SYNC_WORD,
	DTS_PCM_BLOCK_SAMPLES,
	HevcDecoderConfigurationRecord,
	HevcNalUnitType,
	parseAvcSps,
	parseDtsFrame,
	parseHevcSps,
	parseModesFromVorbisSetupPacket,
	parseOpusTocByte,
	ProresCodecInfo,
	splitEac3AudioFrames,
	VP9_LEVEL_TABLE,
	Vp9CodecInfo,
} from './codec-data';
import {
	getBlockSizeOrUncommon,
	getSampleRateOrUncommon,
	readBlockSize,
	readCodedNumber,
	readSampleRate,
} from './flac/flac-misc';
import {
	COLOR_PRIMARIES_MAP,
	COLOR_PRIMARIES_MAP_INVERSE,
	MATRIX_COEFFICIENTS_MAP,
	MATRIX_COEFFICIENTS_MAP_INVERSE,
	TRANSFER_CHARACTERISTICS_MAP,
	TRANSFER_CHARACTERISTICS_MAP_INVERSE,
	assert,
	assertNever,
	base64ToBytes,
	bytesToHexString,
	isAllowSharedBufferSource,
	isWebKit,
	last,
	reverseBitsU32,
	toDataView,
	toUint8Array,
} from './misc';
import { extractSampleMetadata, OggCodecInfo } from './ogg/ogg-misc';
import { FileSlice } from './reader';
import { SubtitleMetadata } from './subtitles';

/**
 * List of known video codecs, ordered by encoding preference.
 * @group Codecs
 * @public
 */
export const VIDEO_CODECS = [
	'avc',
	'hevc',
	'vp9',
	'av1',
	'vp8',
	'prores',
] as const;
/**
 * List of known PCM (uncompressed) audio codecs, ordered by encoding preference.
 * @group Codecs
 * @public
 */
export const PCM_AUDIO_CODECS = [
	'pcm-s16', // We don't prefix 'le' so we're compatible with the WebCodecs-registered PCM codec strings
	'pcm-s16be',
	'pcm-s24',
	'pcm-s24be',
	'pcm-s32',
	'pcm-s32be',
	'pcm-f32',
	'pcm-f32be',
	'pcm-f64',
	'pcm-f64be',
	'pcm-u8',
	'pcm-s8',
	'ulaw',
	'alaw',
] as const;
/**
 * List of known compressed audio codecs, ordered by encoding preference.
 * @group Codecs
 * @public
 */
export const NON_PCM_AUDIO_CODECS = [
	'aac',
	'opus',
	'mp3',
	'vorbis',
	'flac',
	'ac3',
	'eac3',
	'dts',
	'truehd',
] as const;
/**
 * List of known audio codecs, ordered by encoding preference.
 * @group Codecs
 * @public
 */
export const AUDIO_CODECS = [
	...NON_PCM_AUDIO_CODECS,
	...PCM_AUDIO_CODECS,
] as const;
/**
 * List of known subtitle codecs, ordered by encoding preference.
 * @group Codecs
 * @public
 */
export const SUBTITLE_CODECS = [
	'webvtt',
] as const; // TODO add the rest

/**
 * Union type of known video codecs.
 * @group Codecs
 * @public
 */
export type VideoCodec = typeof VIDEO_CODECS[number];
/**
 * Union type of known audio codecs.
 * @group Codecs
 * @public
 */
export type AudioCodec = typeof AUDIO_CODECS[number];
export type PcmAudioCodec = typeof PCM_AUDIO_CODECS[number];
/**
 * Union type of known subtitle codecs.
 * @group Codecs
 * @public
 */
export type SubtitleCodec = typeof SUBTITLE_CODECS[number];

export const AUDIO_CODECS_WITH_DELTA_PACKETS: readonly AudioCodec[] = ['truehd'];
/**
 * Union type of known media codecs.
 * @group Codecs
 * @public
 */
export type MediaCodec = VideoCodec | AudioCodec | SubtitleCodec;

// https://en.wikipedia.org/wiki/High_Efficiency_Video_Coding
const HEVC_LEVEL_TABLE = [
	{ maxPictureSize: 36864, maxBitrate: 128000, tier: 'L', level: 30 }, // Level 1 (Low Tier)
	{ maxPictureSize: 122880, maxBitrate: 1500000, tier: 'L', level: 60 }, // Level 2 (Low Tier)
	{ maxPictureSize: 245760, maxBitrate: 3000000, tier: 'L', level: 63 }, // Level 2.1 (Low Tier)
	{ maxPictureSize: 552960, maxBitrate: 6000000, tier: 'L', level: 90 }, // Level 3 (Low Tier)
	{ maxPictureSize: 983040, maxBitrate: 10000000, tier: 'L', level: 93 }, // Level 3.1 (Low Tier)
	{ maxPictureSize: 2228224, maxBitrate: 12000000, tier: 'L', level: 120 }, // Level 4 (Low Tier)
	{ maxPictureSize: 2228224, maxBitrate: 30000000, tier: 'H', level: 120 }, // Level 4 (High Tier)
	{ maxPictureSize: 2228224, maxBitrate: 20000000, tier: 'L', level: 123 }, // Level 4.1 (Low Tier)
	{ maxPictureSize: 2228224, maxBitrate: 50000000, tier: 'H', level: 123 }, // Level 4.1 (High Tier)
	{ maxPictureSize: 8912896, maxBitrate: 25000000, tier: 'L', level: 150 }, // Level 5 (Low Tier)
	{ maxPictureSize: 8912896, maxBitrate: 100000000, tier: 'H', level: 150 }, // Level 5 (High Tier)
	{ maxPictureSize: 8912896, maxBitrate: 40000000, tier: 'L', level: 153 }, // Level 5.1 (Low Tier)
	{ maxPictureSize: 8912896, maxBitrate: 160000000, tier: 'H', level: 153 }, // Level 5.1 (High Tier)
	{ maxPictureSize: 8912896, maxBitrate: 60000000, tier: 'L', level: 156 }, // Level 5.2 (Low Tier)
	{ maxPictureSize: 8912896, maxBitrate: 240000000, tier: 'H', level: 156 }, // Level 5.2 (High Tier)
	{ maxPictureSize: 35651584, maxBitrate: 60000000, tier: 'L', level: 180 }, // Level 6 (Low Tier)
	{ maxPictureSize: 35651584, maxBitrate: 240000000, tier: 'H', level: 180 }, // Level 6 (High Tier)
	{ maxPictureSize: 35651584, maxBitrate: 120000000, tier: 'L', level: 183 }, // Level 6.1 (Low Tier)
	{ maxPictureSize: 35651584, maxBitrate: 480000000, tier: 'H', level: 183 }, // Level 6.1 (High Tier)
	{ maxPictureSize: 35651584, maxBitrate: 240000000, tier: 'L', level: 186 }, // Level 6.2 (Low Tier)
	{ maxPictureSize: 35651584, maxBitrate: 800000000, tier: 'H', level: 186 }, // Level 6.2 (High Tier)
];

// https://en.wikipedia.org/wiki/AV1
const AV1_LEVEL_TABLE = [
	// Level 2.0 (Main Tier)
	{ maxPictureSize: 147456, maxHSize: 2048, maxVSize: 1152, maxBitrate: 1500000, tier: 'M', level: 0 },
	// Level 2.1 (Main Tier)
	{ maxPictureSize: 278784, maxHSize: 2816, maxVSize: 1584, maxBitrate: 3000000, tier: 'M', level: 1 },
	// Level 3.0 (Main Tier)
	{ maxPictureSize: 665856, maxHSize: 4352, maxVSize: 2448, maxBitrate: 6000000, tier: 'M', level: 4 },
	// Level 3.1 (Main Tier)
	{ maxPictureSize: 1065024, maxHSize: 5504, maxVSize: 3096, maxBitrate: 10000000, tier: 'M', level: 5 },
	// Level 4.0 (Main Tier)
	{ maxPictureSize: 2359296, maxHSize: 6144, maxVSize: 3456, maxBitrate: 12000000, tier: 'M', level: 8 },
	// Level 4.0 (High Tier)
	{ maxPictureSize: 2359296, maxHSize: 6144, maxVSize: 3456, maxBitrate: 30000000, tier: 'H', level: 8 },
	// Level 4.1 (Main Tier)
	{ maxPictureSize: 2359296, maxHSize: 6144, maxVSize: 3456, maxBitrate: 20000000, tier: 'M', level: 9 },
	// Level 4.1 (High Tier)
	{ maxPictureSize: 2359296, maxHSize: 6144, maxVSize: 3456, maxBitrate: 50000000, tier: 'H', level: 9 },
	// Level 5.0 (Main Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 30000000, tier: 'M', level: 12 },
	// Level 5.0 (High Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 100000000, tier: 'H', level: 12 },
	// Level 5.1 (Main Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 40000000, tier: 'M', level: 13 },
	// Level 5.1 (High Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 160000000, tier: 'H', level: 13 },
	// Level 5.2 (Main Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 60000000, tier: 'M', level: 14 },
	// Level 5.2 (High Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 240000000, tier: 'H', level: 14 },
	// Level 5.3 (Main Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 60000000, tier: 'M', level: 15 },
	// Level 5.3 (High Tier)
	{ maxPictureSize: 8912896, maxHSize: 8192, maxVSize: 4352, maxBitrate: 240000000, tier: 'H', level: 15 },
	// Level 6.0 (Main Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 60000000, tier: 'M', level: 16 },
	// Level 6.0 (High Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 240000000, tier: 'H', level: 16 },
	// Level 6.1 (Main Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 100000000, tier: 'M', level: 17 },
	// Level 6.1 (High Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 480000000, tier: 'H', level: 17 },
	// Level 6.2 (Main Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 160000000, tier: 'M', level: 18 },
	// Level 6.2 (High Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 800000000, tier: 'H', level: 18 },
	// Level 6.3 (Main Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 160000000, tier: 'M', level: 19 },
	// Level 6.3 (High Tier)
	{ maxPictureSize: 35651584, maxHSize: 16384, maxVSize: 8704, maxBitrate: 800000000, tier: 'H', level: 19 },
];

const VP9_DEFAULT_SUFFIX = '.01.01.01.01.00';
const AV1_DEFAULT_SUFFIX = '.0.110.01.01.01.0';

export const PRORES_FOURCCS = [
	'ap4x', // ProRes 4444 XQ
	'ap4h', // ProRes 4444
	'apch', // ProRes 422 High Quality
	'apcn', // ProRes 422 Standard Definition
	'apcs', // ProRes 422 LT
	'apco', // ProRes 422 Proxy
] as const;
export type ProresFourCc = typeof PRORES_FOURCCS[number];

export const DTS_FOURCCS = [
	'dtsc', // DTS core
	'dtsh', // DTS-HD, core plus extension substreams
	'dtsl', // DTS-HD Lossless, no core
	'dtse', // DTS Express
] as const;
export type DtsFourCc = typeof DTS_FOURCCS[number];

// Target data rates of the ProRes profiles at 1920x1080 ~30fps, as published by Apple
const PRORES_PROFILE_TARGET_BITRATES: { fourCc: ProresFourCc; bitrate: number; alpha: boolean }[] = [
	{ fourCc: 'apco', bitrate: 45_000_000, alpha: false }, // 422 Proxy
	{ fourCc: 'apcs', bitrate: 102_000_000, alpha: false }, // 422 LT
	{ fourCc: 'apcn', bitrate: 147_000_000, alpha: false }, // 422 Standard
	{ fourCc: 'apch', bitrate: 220_000_000, alpha: false }, // 422 HQ
	{ fourCc: 'ap4h', bitrate: 330_000_000, alpha: true }, // 4444
	{ fourCc: 'ap4x', bitrate: 500_000_000, alpha: true }, // 4444 XQ
];

export const buildVideoCodecString = (
	codec: VideoCodec,
	width: number,
	height: number,
	bitrate: number,
	alpha: boolean,
) => {
	if (codec === 'avc') {
		// Needed as a workaround for https://github.com/WebKit/WebKit/pull/74602, otherwise the encoder stalls.
		// Also see https://github.com/Vanilagy/mediabunny/issues/541
		// and https://github.com/Vanilagy/mediabunny/issues/587
		// Unfortunately, Safari doesn't expose its version so we can't condition this on a specific Safari version. In
		// the future, we can consider adding some runtime detection logic for it.
		const constrainedBaseline = isWebKit();

		const profileIndication = constrainedBaseline ? 0x42 : 0x64; // Baseline or High Profile
		const totalMacroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);

		// Determine the level based on the table
		const levelInfo = AVC_LEVEL_TABLE.find(
			level => totalMacroblocks <= level.maxMacroblocks && bitrate <= level.maxBitrate,
		) ?? last(AVC_LEVEL_TABLE)!;
		const levelIndication = levelInfo ? levelInfo.level : 0;

		const hexProfileIndication = profileIndication.toString(16).padStart(2, '0');
		const hexProfileCompatibility = constrainedBaseline ? '40' : '00'; // constraint_set1_flag for Constrained
		const hexLevelIndication = levelIndication.toString(16).padStart(2, '0');

		return `avc1.${hexProfileIndication}${hexProfileCompatibility}${hexLevelIndication}`;
	} else if (codec === 'hevc') {
		const profilePrefix = ''; // Profile space 0
		const profileIdc = 1; // Main Profile

		const compatibilityFlags = '6'; // Taken from the example in ISO 14496-15

		const pictureSize = width * height;
		const levelInfo = HEVC_LEVEL_TABLE.find(
			level => pictureSize <= level.maxPictureSize && bitrate <= level.maxBitrate,
		) ?? last(HEVC_LEVEL_TABLE)!;

		const constraintFlags = 'B0'; // Progressive source flag

		return 'hvc1.' // Prefer this over 'hev1'. It makes a stronger promise which some players like Apple's want
			+ `${profilePrefix}${profileIdc}.`
			+ `${compatibilityFlags}.`
			+ `${levelInfo.tier}${levelInfo.level}.`
			+ `${constraintFlags}`;
	} else if (codec === 'vp8') {
		return 'vp8'; // Easy, this one
	} else if (codec === 'vp9') {
		const profile = '00'; // Profile 0

		const pictureSize = width * height;
		const levelInfo = VP9_LEVEL_TABLE.find(
			level => pictureSize <= level.maxPictureSize && bitrate <= level.maxBitrate,
		) ?? last(VP9_LEVEL_TABLE)!;

		const bitDepth = '08'; // 8-bit

		return `vp09.${profile}.${levelInfo.level.toString().padStart(2, '0')}.${bitDepth}`;
	} else if (codec === 'av1') {
		const profile = 0; // Main Profile, single digit

		const pictureSize = width * height;
		const levelInfo = AV1_LEVEL_TABLE.find(
			level => pictureSize <= level.maxPictureSize
				&& width <= level.maxHSize
				&& height <= level.maxVSize
				&& bitrate <= level.maxBitrate,
		) ?? last(AV1_LEVEL_TABLE)!;
		const level = levelInfo.level.toString().padStart(2, '0');

		const bitDepth = '08'; // 8-bit

		return `av01.${profile}.${level}${levelInfo.tier}.${bitDepth}`;
	} else if (codec === 'prores') {
		const referencePixels = 1920 * 1080;
		const scaleFactor = Math.pow((width * height) / referencePixels, 0.95);

		const candidates = PRORES_PROFILE_TARGET_BITRATES.filter(x => x.alpha === alpha);

		let bestFourCc = candidates[0]!.fourCc;
		let smallestDifference = Infinity;
		for (const { fourCc, bitrate: targetBitrate } of candidates) {
			const difference = Math.abs(targetBitrate * scaleFactor - bitrate);
			if (difference < smallestDifference) {
				smallestDifference = difference;
				bestFourCc = fourCc;
			}
		}

		return bestFourCc;
	} else {
		assertNever(codec);
	}

	throw new TypeError(`Unhandled codec '${String(codec)}'.`);
};

export const generateVp9CodecConfigurationFromCodecString = (codecString: string) => {
	// Reference: https://www.webmproject.org/docs/container/#vp9-codec-feature-metadata-codecprivate

	const parts = codecString.split('.'); // We can derive the required values from the codec string

	const profile = Number(parts[1]);
	const level = Number(parts[2]);
	const bitDepth = Number(parts[3]);
	const chromaSubsampling = parts[4] ? Number(parts[4]) : 1;

	return [
		1, 1, profile,
		2, 1, level,
		3, 1, bitDepth,
		4, 1, chromaSubsampling,
	];
};

export const generateAv1CodecConfigurationFromCodecString = (codecString: string) => {
	// Reference: https://aomediacodec.github.io/av1-isobmff/

	const parts = codecString.split('.'); // We can derive the required values from the codec string

	const marker = 1;
	const version = 1;
	const firstByte = (marker << 7) + version;

	const profile = Number(parts[1]);
	const levelAndTier = parts[2]!;
	const level = Number(levelAndTier.slice(0, -1));
	const secondByte = (profile << 5) + level;

	const tier = levelAndTier.slice(-1) === 'H' ? 1 : 0;
	const bitDepth = Number(parts[3]);
	const highBitDepth = bitDepth === 8 ? 0 : 1;
	const twelveBit = bitDepth === 12 ? 1 : 0;
	const monochrome = parts[4] ? Number(parts[4]) : 0;
	const chromaSubsamplingX = parts[5] ? Number(parts[5][0]) : 1;
	const chromaSubsamplingY = parts[5] ? Number(parts[5][1]) : 1;
	const chromaSamplePosition = parts[5] ? Number(parts[5][2]) : 0; // CSP_UNKNOWN
	const thirdByte = (tier << 7)
		+ (highBitDepth << 6)
		+ (twelveBit << 5)
		+ (monochrome << 4)
		+ (chromaSubsamplingX << 3)
		+ (chromaSubsamplingY << 2)
		+ chromaSamplePosition;

	const initialPresentationDelayPresent = 0; // Should be fine
	const fourthByte = initialPresentationDelayPresent;

	return [firstByte, secondByte, thirdByte, fourthByte];
};

export const extractVideoCodecString = (trackInfo: {
	width: number;
	height: number;
	codec: VideoCodec | null;
	codecDescription: Uint8Array | null;
	colorSpace: VideoColorSpaceInit | null;
	avcType: 1 | 3 | null;
	avcCodecInfo: AvcDecoderConfigurationRecord | null;
	hevcType: 'hev1' | 'hvc1' | null;
	hevcCodecInfo: HevcDecoderConfigurationRecord | null;
	vp9CodecInfo: Vp9CodecInfo | null;
	av1CodecInfo: Av1CodecInfo | null;
	proresFormat: ProresFourCc | null;
}) => {
	const {
		codec,
		codecDescription,
		colorSpace,
		avcCodecInfo,
		hevcCodecInfo,
		vp9CodecInfo,
		av1CodecInfo,
		proresFormat,
	} = trackInfo;

	if (codec === 'avc') {
		assert(trackInfo.avcType !== null);

		if (avcCodecInfo) {
			const bytes = new Uint8Array([
				avcCodecInfo.avcProfileIndication,
				avcCodecInfo.profileCompatibility,
				avcCodecInfo.avcLevelIndication,
			]);

			return `avc${trackInfo.avcType}.${bytesToHexString(bytes)}`;
		}

		if (!codecDescription || codecDescription.byteLength < 4) {
			throw new TypeError('AVC decoder description is not provided or is not at least 4 bytes long.');
		}

		return `avc${trackInfo.avcType}.${bytesToHexString(codecDescription.subarray(1, 4))}`;
	} else if (codec === 'hevc') {
		assert(trackInfo.hevcType !== null);

		let generalProfileSpace: number;
		let generalProfileIdc: number;
		let compatibilityFlags: number;
		let generalTierFlag: number;
		let generalLevelIdc: number;
		let constraintFlags: number[];

		if (hevcCodecInfo) {
			generalProfileSpace = hevcCodecInfo.generalProfileSpace;
			generalProfileIdc = hevcCodecInfo.generalProfileIdc;
			compatibilityFlags = reverseBitsU32(hevcCodecInfo.generalProfileCompatibilityFlags);
			generalTierFlag = hevcCodecInfo.generalTierFlag;
			generalLevelIdc = hevcCodecInfo.generalLevelIdc;
			constraintFlags = [...hevcCodecInfo.generalConstraintIndicatorFlags];
		} else {
			if (!codecDescription || codecDescription.byteLength < 23) {
				throw new TypeError('HEVC decoder description is not provided or is not at least 23 bytes long.');
			}

			const view = toDataView(codecDescription);
			const profileByte = view.getUint8(1);

			generalProfileSpace = (profileByte >> 6) & 0x03;
			generalProfileIdc = profileByte & 0x1F;
			compatibilityFlags = reverseBitsU32(view.getUint32(2));
			generalTierFlag = (profileByte >> 5) & 0x01;
			generalLevelIdc = view.getUint8(12);

			constraintFlags = [];
			for (let i = 0; i < 6; i++) {
				constraintFlags.push(view.getUint8(6 + i));
			}
		}

		let codecString = `${trackInfo.hevcType}.`;

		codecString += ['', 'A', 'B', 'C'][generalProfileSpace]! + generalProfileIdc;
		codecString += '.';
		codecString += compatibilityFlags.toString(16).toUpperCase();
		codecString += '.';
		codecString += generalTierFlag === 0 ? 'L' : 'H';
		codecString += generalLevelIdc;

		while (constraintFlags.length > 0 && constraintFlags[constraintFlags.length - 1] === 0) {
			constraintFlags.pop();
		}

		if (constraintFlags.length > 0) {
			codecString += '.';
			codecString += constraintFlags.map(x => x.toString(16).toUpperCase()).join('.');
		}

		return codecString;
	} else if (codec === 'vp8') {
		return 'vp8'; // Easy, this one
	} else if (codec === 'vp9') {
		// Calculate level based on dimensions
		const pictureSize = trackInfo.width * trackInfo.height;
		let levelFromSize = last(VP9_LEVEL_TABLE)!.level; // Default to highest level
		for (const entry of VP9_LEVEL_TABLE) {
			if (pictureSize <= entry.maxPictureSize) {
				levelFromSize = entry.level;
				break;
			}
		}

		if (!vp9CodecInfo) {
			// We don't really know better, so let's return a general-purpose, common codec string and hope for the best
			return `vp09.00.${levelFromSize.toString().padStart(2, '0')}.08`;
		}

		const profile = vp9CodecInfo.profile.toString().padStart(2, '0');
		// Some writers write 0 for unknown
		const level = (vp9CodecInfo.level === 0 ? levelFromSize : vp9CodecInfo.level).toString().padStart(2, '0');
		const bitDepth = vp9CodecInfo.bitDepth.toString().padStart(2, '0');
		const chromaSubsampling = vp9CodecInfo.chromaSubsampling.toString().padStart(2, '0');
		const colourPrimaries = vp9CodecInfo.colourPrimaries.toString().padStart(2, '0');
		const transferCharacteristics = vp9CodecInfo.transferCharacteristics.toString().padStart(2, '0');
		const matrixCoefficients = vp9CodecInfo.matrixCoefficients.toString().padStart(2, '0');
		const videoFullRangeFlag = vp9CodecInfo.videoFullRangeFlag.toString().padStart(2, '0');

		let string = `vp09.${profile}.${level}.${bitDepth}.${chromaSubsampling}`;
		string += `.${colourPrimaries}.${transferCharacteristics}.${matrixCoefficients}.${videoFullRangeFlag}`;

		if (string.endsWith(VP9_DEFAULT_SUFFIX)) {
			string = string.slice(0, -VP9_DEFAULT_SUFFIX.length);
		}

		return string;
	} else if (codec === 'av1') {
		if (!av1CodecInfo) {
			// Calculate level based on dimensions
			const pictureSize = trackInfo.width * trackInfo.height;
			let level = last(AV1_LEVEL_TABLE)!.level; // Default to highest level
			for (const entry of AV1_LEVEL_TABLE) {
				if (
					pictureSize <= entry.maxPictureSize
					&& trackInfo.width <= entry.maxHSize
					&& trackInfo.height <= entry.maxVSize
				) {
					level = entry.level;
					break;
				}
			}

			// We don't really know better, so let's return a general-purpose, common codec string and hope for the best
			return `av01.0.${level.toString().padStart(2, '0')}M.08`;
		}

		// https://aomediacodec.github.io/av1-isobmff/#codecsparam
		const profile = av1CodecInfo.profile; // Single digit
		const level = av1CodecInfo.level.toString().padStart(2, '0');
		const tier = av1CodecInfo.tier ? 'H' : 'M';
		const bitDepth = av1CodecInfo.bitDepth.toString().padStart(2, '0');
		const monochrome = av1CodecInfo.monochrome ? '1' : '0';
		const chromaSubsampling = 100 * av1CodecInfo.chromaSubsamplingX
			+ 10 * av1CodecInfo.chromaSubsamplingY
			+ 1 * (
				av1CodecInfo.chromaSubsamplingX && av1CodecInfo.chromaSubsamplingY
					? av1CodecInfo.chromaSamplePosition
					: 0
			);

		let colorPrimaries: number;
		let transferCharacteristics: number;
		let matrixCoefficients: number;
		let videoFullRangeFlag: number;

		if (av1CodecInfoHasColorInfo(av1CodecInfo)) {
			colorPrimaries = av1CodecInfo.colourPrimaries;
			transferCharacteristics = av1CodecInfo.transferCharacteristics;
			matrixCoefficients = av1CodecInfo.matrixCoefficients;
			videoFullRangeFlag = av1CodecInfo.videoFullRangeFlag;
		} else {
			// The defaults are 1 (ITU-R BT.709)
			colorPrimaries = colorSpace?.primaries ? COLOR_PRIMARIES_MAP[colorSpace.primaries] : 1;
			transferCharacteristics = colorSpace?.transfer ? TRANSFER_CHARACTERISTICS_MAP[colorSpace.transfer] : 1;
			matrixCoefficients = colorSpace?.matrix ? MATRIX_COEFFICIENTS_MAP[colorSpace.matrix] : 1;
			videoFullRangeFlag = colorSpace?.fullRange ? 1 : 0;
		}

		let string = `av01.${profile}.${level}${tier}.${bitDepth}`;
		string += `.${monochrome}.${chromaSubsampling.toString().padStart(3, '0')}`;
		string += `.${colorPrimaries.toString().padStart(2, '0')}`;
		string += `.${transferCharacteristics.toString().padStart(2, '0')}`;
		string += `.${matrixCoefficients.toString().padStart(2, '0')}`;
		string += `.${videoFullRangeFlag}`;

		if (string.endsWith(AV1_DEFAULT_SUFFIX)) {
			string = string.slice(0, -AV1_DEFAULT_SUFFIX.length);
		}

		return string;
	} else if (codec === 'prores') {
		return proresFormat ?? 'apch';
	} else if (codec !== null) {
		assertNever(codec);
	}

	throw new TypeError(`Unhandled codec '${codec}'.`);
};

export const extractColorSpace = (info: {
	codec: VideoCodec | null;
	codecDescription: Uint8Array | null;
	avcCodecInfo: AvcDecoderConfigurationRecord | null;
	hevcCodecInfo: HevcDecoderConfigurationRecord | null;
	vp9CodecInfo: Vp9CodecInfo | null;
	av1CodecInfo: Av1CodecInfo | null;
	proresCodecInfo: ProresCodecInfo | null;
}): VideoColorSpaceInit => {
	switch (info.codec) {
		case 'avc': {
			let spsData = info.avcCodecInfo?.sequenceParameterSets[0];
			if (!spsData && info.codecDescription) {
				spsData = deserializeAvcDecoderConfigurationRecord(info.codecDescription)?.sequenceParameterSets[0];
			}

			if (spsData) {
				const spsInfo = parseAvcSps(spsData);
				if (spsInfo) {
					return {
						primaries:
							COLOR_PRIMARIES_MAP_INVERSE[spsInfo.colourPrimaries] as
							VideoColorPrimaries | undefined,
						transfer:
							TRANSFER_CHARACTERISTICS_MAP_INVERSE[spsInfo.transferCharacteristics] as
							VideoTransferCharacteristics | undefined,
						matrix:
							MATRIX_COEFFICIENTS_MAP_INVERSE[spsInfo.matrixCoefficients] as
							VideoMatrixCoefficients | undefined,
						fullRange: !!spsInfo.fullRangeFlag,
					};
				}
			}
		}; break;

		case 'hevc': {
			let spsData = info.hevcCodecInfo?.arrays
				.find(x => x.nalUnitType === HevcNalUnitType.SPS_NUT)?.nalUnits[0];
			if (!spsData && info.codecDescription) {
				spsData = deserializeHevcDecoderConfigurationRecord(info.codecDescription)?.arrays
					.find(x => x.nalUnitType === HevcNalUnitType.SPS_NUT)?.nalUnits[0];
			}

			if (spsData) {
				const spsInfo = parseHevcSps(spsData);
				if (spsInfo) {
					return {
						primaries:
							COLOR_PRIMARIES_MAP_INVERSE[spsInfo.colourPrimaries] as
							VideoColorPrimaries | undefined,
						transfer:
							TRANSFER_CHARACTERISTICS_MAP_INVERSE[spsInfo.transferCharacteristics] as
							VideoTransferCharacteristics | undefined,
						matrix:
							MATRIX_COEFFICIENTS_MAP_INVERSE[spsInfo.matrixCoefficients] as
							VideoMatrixCoefficients | undefined,
						fullRange: !!spsInfo.fullRangeFlag,
					};
				}
			}
		}; break;

		case 'vp8': {
			// The situation is fucky; do nothing for now.
		}; break;

		case 'vp9': {
			if (info.vp9CodecInfo) {
				return {
					primaries:
						COLOR_PRIMARIES_MAP_INVERSE[info.vp9CodecInfo.colourPrimaries] as
						VideoColorPrimaries | undefined,
					transfer:
						TRANSFER_CHARACTERISTICS_MAP_INVERSE[info.vp9CodecInfo.transferCharacteristics] as
						VideoTransferCharacteristics | undefined,
					matrix:
						MATRIX_COEFFICIENTS_MAP_INVERSE[info.vp9CodecInfo.matrixCoefficients] as
						VideoMatrixCoefficients | undefined,
					fullRange: !!info.vp9CodecInfo.videoFullRangeFlag,
				};
			}
		}; break;

		case 'av1': {
			if (info.av1CodecInfo) {
				return {
					primaries:
						COLOR_PRIMARIES_MAP_INVERSE[info.av1CodecInfo.colourPrimaries] as
						VideoColorPrimaries | undefined,
					transfer:
						TRANSFER_CHARACTERISTICS_MAP_INVERSE[info.av1CodecInfo.transferCharacteristics] as
						VideoTransferCharacteristics | undefined,
					matrix:
						MATRIX_COEFFICIENTS_MAP_INVERSE[info.av1CodecInfo.matrixCoefficients] as
						VideoMatrixCoefficients | undefined,
					fullRange: !!info.av1CodecInfo.videoFullRangeFlag,
				};
			}
		}; break;

		case 'prores': {
			if (info.proresCodecInfo) {
				return {
					primaries:
						COLOR_PRIMARIES_MAP_INVERSE[info.proresCodecInfo.colourPrimaries] as
						VideoColorPrimaries | undefined,
					transfer:
						TRANSFER_CHARACTERISTICS_MAP_INVERSE[info.proresCodecInfo.transferCharacteristics] as
						VideoTransferCharacteristics | undefined,
					matrix: info.proresCodecInfo.matrixCoefficients === 0
						? undefined // ProRes maps 0 to unknown instead of identity
						: MATRIX_COEFFICIENTS_MAP_INVERSE[info.proresCodecInfo.matrixCoefficients] as
							VideoMatrixCoefficients | undefined,
					fullRange: info.proresCodecInfo.fullRange,
				};
			}
		}; break;
	}

	return {
		primaries: undefined,
		transfer: undefined,
		matrix: undefined,
		fullRange: undefined,
	};
};

export const buildAudioCodecString = (codec: AudioCodec) => {
	if (codec === 'aac') {
		return 'mp4a.40.2'; // AAC-LC
	} else if (codec === 'mp3') {
		return 'mp3';
	} else if (codec === 'opus') {
		return 'opus';
	} else if (codec === 'vorbis') {
		return 'vorbis';
	} else if (codec === 'flac') {
		return 'flac';
	} else if (codec === 'ac3') {
		return 'ac-3';
	} else if (codec === 'eac3') {
		return 'ec-3';
	} else if (codec === 'dts') {
		return 'dtsc';
	} else if (codec === 'truehd') {
		return 'mlpa';
	} else if ((PCM_AUDIO_CODECS as readonly string[]).includes(codec)) {
		return codec;
	}

	throw new TypeError(`Unhandled codec '${codec}'.`);
};

export type AacCodecInfo = {
	isMpeg2: boolean;
	objectType: number | null;
};

export const extractAudioCodecString = (trackInfo: {
	codec: AudioCodec | null;
	codecDescription: Uint8Array | null;
	aacCodecInfo: AacCodecInfo | null;
	dtsFormat: DtsFourCc | null;
}) => {
	const { codec, codecDescription, aacCodecInfo, dtsFormat } = trackInfo;

	if (codec === 'aac') {
		if (!aacCodecInfo) {
			throw new TypeError('AAC codec info must be provided.');
		}

		if (aacCodecInfo.isMpeg2) {
			return 'mp4a.67';
		} else {
			let objectType: number;
			if (aacCodecInfo.objectType !== null) {
				objectType = aacCodecInfo.objectType;
			} else {
				const audioSpecificConfig = parseAacAudioSpecificConfig(codecDescription);
				objectType = audioSpecificConfig.objectType;
			}

			return `mp4a.40.${objectType}`;
		}
	} else if (codec === 'mp3') {
		return 'mp3';
	} else if (codec === 'opus') {
		return 'opus';
	} else if (codec === 'vorbis') {
		return 'vorbis';
	} else if (codec === 'flac') {
		return 'flac';
	} else if (codec === 'ac3') {
		return 'ac-3';
	} else if (codec === 'eac3') {
		return 'ec-3';
	} else if (codec === 'dts') {
		return dtsFormat ?? 'dtsc';
	} else if (codec === 'truehd') {
		return 'mlpa';
	} else if (codec && (PCM_AUDIO_CODECS as readonly string[]).includes(codec)) {
		return codec;
	}

	throw new TypeError(`Unhandled codec '${codec}'.`);
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const guessDescriptionForVideo = (decoderConfig: VideoDecoderConfig): Uint8Array | undefined => {
	return undefined; // All codecs allow an undefined description
};

export const guessDescriptionForAudio = (decoderConfig: AudioDecoderConfig): Uint8Array | undefined | false => {
	switch (decoderConfig.codec) {
		case 'flac': {
			const referenceDescription = base64ToBytes('ZkxhQ4AAACIQABAAAAYtACWtCsRC8AANRBhVFucAcYu5ASE2m1Dxv8tw');
			if (decoderConfig.sampleRate >= (1 << 20) || decoderConfig.numberOfChannels > 8) {
				return false;
			}

			referenceDescription[18] = decoderConfig.sampleRate >>> 12;
			referenceDescription[19] = decoderConfig.sampleRate >>> 4;
			referenceDescription[20]
				= ((decoderConfig.sampleRate & 0x0f) << 4) | ((decoderConfig.numberOfChannels - 1) << 1);

			return referenceDescription;
		};

		case 'vorbis': {
			// eslint-disable-next-line @stylistic/max-len
			const referenceDescription = base64ToBytes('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AAAAAAAAAAAIAAAYcAAACDChDBQashIAiAIAcCiKZQHHsSzgOJYFJMmyAJYF0DyApgFEEQAIAAAocAAACLBBU2JxgEJDVgIAUQAABsWxLE0TRZKkaZoniiRJ0zxPFGma53meacLzPM80IYqiaJoQRVE0TZimaaoqME1VFQAAUOAAABBgg6bE4gCFhqwEAEICAByKYlma5nmeJ4qmqZokSdM8TxRF0TRNU1VJkqZ5niiKommapqqyLE3zPFEURdNUVVWFpnmeKIqiaaqq6sLzPE8URdE0VdV14XmeJ4qiaJqq6roQRVE0TdNUTVV1XSCKpmmaqqqqrgtETxRNU1Vd13WB54miaaqqq7ouEE3TVFVVdV1ZBpimaaqq68oyQFVV1XVdV5YBqqqqruu6sgxQVdd1XVmWZQCu67qyLMsCAAAOHAAAAoygk4wqi7DRhAsPQKEhKwKAKAAAwBimFFPKMCYhpBAaxiSEFEImJaXSUqogpFJSKRWEVEoqJaOUUmopVRBSKamUCkIqJZVSAADYgQMA2IGFUGjISgAgDwCAMEYpxhhzTiKkFGPOOScRUoox55yTSjHmnHPOSSkZc8w556SUzjnnnHNSSuacc845KaVzzjnnnJRSSuecc05KKSWEzkEnpZTSOeecEwAAVOAAABBgo8jmBCNBhYasBABSAQAMjmNZmuZ5omialiRpmud5niiapiZJmuZ5nieKqsnzPE8URdE0VZXneZ4oiqJpqirXFUXTNE1VVV2yLIqmaZqq6rowTdNUVdd1XZimaaqq67oubFtVVdV1ZRm2raqq6rqyDFzXdWXZloEsu67s2rIAAPAEBwCgAhtWRzgpGgssNGQlAJABAEAYg5BCCCFlEEIKIYSUUggJAAAYcAAACDChDBQashIASAUAAIyx1lprrbXWQGettdZaa62AzFprrbXWWmuttdZaa6211lJrrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmstpZRSSimllFJKKaWUUkoppZRSSgUA+lU4APg/2LA6wknRWGChISsBgHAAAMAYpRhzDEIppVQIMeacdFRai7FCiDHnJKTUWmzFc85BKCGV1mIsnnMOQikpxVZjUSmEUlJKLbZYi0qho5JSSq3VWIwxqaTWWoutxmKMSSm01FqLMRYjbE2ptdhqq7EYY2sqLbQYY4zFCF9kbC2m2moNxggjWywt1VprMMYY3VuLpbaaizE++NpSLDHWXAAAd4MDAESCjTOsJJ0VjgYXGrISAAgJACAQUooxxhhzzjnnpFKMOeaccw5CCKFUijHGnHMOQgghlIwx5pxzEEIIIYRSSsaccxBCCCGEkFLqnHMQQgghhBBKKZ1zDkIIIYQQQimlgxBCCCGEEEoopaQUQgghhBBCCKmklEIIIYRSQighlZRSCCGEEEIpJaSUUgohhFJCCKGElFJKKYUQQgillJJSSimlEkoJJYQSUikppRRKCCGUUkpKKaVUSgmhhBJKKSWllFJKIYQQSikFAAAcOAAABBhBJxlVFmGjCRcegEJDVgIAZAAAkKKUUiktRYIipRikGEtGFXNQWoqocgxSzalSziDmJJaIMYSUk1Qy5hRCDELqHHVMKQYtlRhCxhik2HJLoXMOAAAAQQCAgJAAAAMEBTMAwOAA4XMQdAIERxsAgCBEZohEw0JweFAJEBFTAUBigkIuAFRYXKRdXECXAS7o4q4DIQQhCEEsDqCABByccMMTb3jCDU7QKSp1IAAAAAAADADwAACQXAAREdHMYWRobHB0eHyAhIiMkAgAAAAAABcAfAAAJCVAREQ0cxgZGhscHR4fICEiIyQBAIAAAgAAAAAggAAEBAQAAAAAAAIAAAAEBA==');

			const view = toDataView(referenceDescription);
			view.setUint8(15, decoderConfig.numberOfChannels);
			view.setUint32(16, decoderConfig.sampleRate, true);

			return referenceDescription;
		};

		default: return undefined; // All other codecs allow an undefined description
	}
};

export const getAudioPreRollDuration = (codec: AudioCodec, decoderConfig: AudioDecoderConfig) => {
	switch (codec) {
		case 'aac': {
			if (!decoderConfig.description) {
				// Best guess
				return 1024 / decoderConfig.sampleRate;
			}

			const audioSpecificConfig = parseAacAudioSpecificConfig(toUint8Array(decoderConfig.description));
			if (audioSpecificConfig.coreSampleRate === null) {
				throw new Error('Invalid AAC sampling frequency index.');
			}

			const frameCount = audioSpecificConfig.sbrPresent
				? 3 // SBR state reaches further back than the core's MDCT overlap
				: 1;
			return frameCount * audioSpecificConfig.frameLength / audioSpecificConfig.coreSampleRate;
		}

		case 'opus': {
			return OPUS_PRE_ROLL_DURATION;
		}

		case 'mp3': {
			// The bit reservoir reaches back a fixed number of bytes, so it spans the most frames when a (VBR)
			// stream drops to the lowest bitrate. We can't rule that out, so we go with that worst case, plus one
			// frame of overlap on top.
			const { sampleRate, numberOfChannels } = decoderConfig;

			const isMpeg1 = sampleRate >= 32000; // MPEG-2 and MPEG-2.5 cover the rates below
			const frameSamples = isMpeg1 ? 1152 : 576;
			const minBitrate = isMpeg1 ? 32000 : 8000;
			const maxMainDataBegin = isMpeg1 ? 511 : 255;
			const sideInfoSize = isMpeg1
				? (numberOfChannels === 1 ? 17 : 32)
				: (numberOfChannels === 1 ? 9 : 17);

			const minFrameSize = Math.floor(frameSamples / 8 * minBitrate / sampleRate);
			const minMainDataSize = minFrameSize - MP3_FRAME_HEADER_SIZE - sideInfoSize;
			const frameCount = 1 + Math.ceil(maxMainDataBegin / minMainDataSize);

			return frameCount * frameSamples / sampleRate;
		}

		case 'vorbis': {
			assert(decoderConfig.description);

			// Skip the Xiph lacing to get to the identification header
			const bytes = toUint8Array(decoderConfig.description);
			let pos = 1;
			let lacedLengthsLeft = 2;
			while (lacedLengthsLeft > 0) {
				if (bytes[pos++]! < 255) {
					lacedLengthsLeft--;
				}
			}

			const blockSizeByte = bytes[pos + 28]!;
			const longBlockSize = 1 << (blockSizeByte >> 4); // blocksize_1

			// The previous packet's long window overlaps by up to half its size
			return (longBlockSize / 2) / decoderConfig.sampleRate;
		}

		case 'ac3':
		case 'eac3': {
			return 256 / decoderConfig.sampleRate;
		}

		case 'dts': {
			return 512 / decoderConfig.sampleRate;
		}

		case 'flac':
		case 'truehd':
		case 'pcm-s16':
		case 'pcm-s16be':
		case 'pcm-s24':
		case 'pcm-s24be':
		case 'pcm-s32':
		case 'pcm-s32be':
		case 'pcm-f32':
		case 'pcm-f32be':
		case 'pcm-f64':
		case 'pcm-f64be':
		case 'pcm-u8':
		case 'pcm-s8':
		case 'ulaw':
		case 'alaw': {
			return 0;
		}

		default: {
			assertNever(codec);
			assert(false);
		}
	}
};

export const PCM_ENCODER_PACKET_SIZE = 2048; // In frames

/** Returns the shortest packet length, in samples, that encoders commonly produce for the given codec */
export const getMinimumAudioPacketSize = (codec: AudioCodec, sampleRate: number) => {
	switch (codec) {
		case 'aac': return 1024;
		case 'opus': return 0.02 * sampleRate; // Fixed 20 ms frames, regardless of sample rate
		case 'mp3': return 576;
		case 'vorbis': return 256;
		case 'flac': return 1152;
		case 'ac3': return 1536;
		case 'eac3': return 256;
		case 'dts': return 512;
		case 'truehd': return 40;

		case 'pcm-s16':
		case 'pcm-s16be':
		case 'pcm-s24':
		case 'pcm-s24be':
		case 'pcm-s32':
		case 'pcm-s32be':
		case 'pcm-f32':
		case 'pcm-f32be':
		case 'pcm-f64':
		case 'pcm-f64be':
		case 'pcm-u8':
		case 'pcm-s8':
		case 'ulaw':
		case 'alaw': {
			return PCM_ENCODER_PACKET_SIZE;
		}

		default: {
			assertNever(codec);
			assert(false);
		}
	}
};

export const OPUS_SAMPLE_RATE = 48_000;

// RFC 7845 recommends 80 ms, but that one's very far from convergence (gives around -30 dBFS error). 400 ms was found
// empirically to almost always give an error well below -100 dBFS, so we're using that
export const OPUS_PRE_ROLL_DURATION = 0.4;

const PCM_CODEC_REGEX = /^pcm-([usf])(\d+)(be)?$/;

export const parsePcmCodec = (codec: PcmAudioCodec) => {
	assert(PCM_AUDIO_CODECS.includes(codec));

	if (codec === 'ulaw') {
		return { dataType: 'ulaw' as const, sampleSize: 1 as const, littleEndian: true, silentValue: 255 };
	} else if (codec === 'alaw') {
		return { dataType: 'alaw' as const, sampleSize: 1 as const, littleEndian: true, silentValue: 213 };
	}

	const match = PCM_CODEC_REGEX.exec(codec);
	assert(match);

	let dataType: 'unsigned' | 'signed' | 'float' | 'ulaw' | 'alaw';
	if (match[1] === 'u') {
		dataType = 'unsigned';
	} else if (match[1] === 's') {
		dataType = 'signed';
	} else {
		dataType = 'float';
	}

	const sampleSize = (Number(match[2]) / 8) as 1 | 2 | 3 | 4 | 8;
	const littleEndian = match[3] !== 'be';
	const silentValue = codec === 'pcm-u8' ? 2 ** 7 : 0;

	return { dataType, sampleSize, littleEndian, silentValue };
};

/** Returns the duration of an audio packet in seconds, read from the bitstream. */
export const getAudioPacketDuration = (
	codec: AudioCodec,
	decoderConfig: AudioDecoderConfig,
	packetData: Uint8Array,
	previousPacketData: Uint8Array | null,
) => {
	const { sampleRate, numberOfChannels } = decoderConfig;

	if (packetData.length === 0) {
		return 0;
	}

	switch (codec) {
		case 'aac': {
			if (decoderConfig.description) {
				const audioSpecificConfig = parseAacAudioSpecificConfig(toUint8Array(decoderConfig.description));
				if (audioSpecificConfig.coreSampleRate === null) {
					throw new Error('Invalid AAC sampling frequency index.');
				}

				return audioSpecificConfig.frameLength / audioSpecificConfig.coreSampleRate;
			}

			// Without a description, packets are ADTS frames
			if (
				packetData.length < MIN_ADTS_FRAME_HEADER_SIZE
				|| packetData[0] !== 0xff
				|| packetData[1]! >> 4 !== 0xf
			) {
				throw new Error('Invalid ADTS frame header.');
			}

			const coreSampleRate = aacFrequencyTable[(packetData[2]! >> 2) & 0b1111];
			if (coreSampleRate === undefined) {
				throw new Error('Invalid AAC sampling frequency index.');
			}

			const rawDataBlockCount = (packetData[6]! & 0b11) + 1;
			return 1024 * rawDataBlockCount / coreSampleRate;
		}

		case 'opus': {
			return parseOpusTocByte(packetData).durationInSamples / OPUS_SAMPLE_RATE;
		}

		case 'mp3': {
			if (packetData.length < MP3_FRAME_HEADER_SIZE) {
				throw new Error('Invalid MP3 frame header.');
			}

			const word = toDataView(packetData).getUint32(0);
			const { header } = readMp3FrameHeader(word, null);
			if (!header) {
				throw new Error('Invalid MP3 frame header.');
			}

			return header.audioSamplesInFrame / header.sampleRate;
		}

		case 'vorbis': {
			assert(decoderConfig.description);

			// The description holds the three Vorbis headers in Xiph lacing, with only the first two lengths laced
			const description = toUint8Array(decoderConfig.description);
			let pos = 1;
			const headerLengths: number[] = [];
			for (let i = 0; i < 2; i++) {
				let length = 0;
				while (true) {
					const lacingValue = description[pos++]!;
					length += lacingValue;

					if (lacingValue < 255) {
						break;
					}
				}

				headerLengths.push(length);
			}

			const vorbisSampleRate = toDataView(description).getUint32(pos + 12, true);
			const blockSizeByte = description[pos + 28]!;
			const setupHeader = description.subarray(pos + headerLengths[0]! + headerLengths[1]!);
			const codecInfo: OggCodecInfo = {
				codec: 'vorbis',
				vorbisInfo: {
					blocksizes: [
						1 << (blockSizeByte & 0xf),
						1 << (blockSizeByte >> 4),
					],
					modeBlockflags: parseModesFromVorbisSetupPacket(setupHeader).modeBlockflags,
				},
				opusInfo: null,
			};

			const previousBlockSize = previousPacketData
				? extractSampleMetadata(previousPacketData, codecInfo, null).vorbisBlockSize
				: null;

			const { durationInSamples } = extractSampleMetadata(packetData, codecInfo, previousBlockSize);
			return durationInSamples / vorbisSampleRate;
		}

		case 'flac': {
			if (packetData.length < 4 || ((packetData[0]! << 8) | packetData[1]!) >> 1 !== 0b111111111111100) {
				throw new Error('Invalid FLAC frame header.');
			}

			const blockSizeOrUncommon = getBlockSizeOrUncommon(packetData[2]! >> 4);
			if (blockSizeOrUncommon === null) {
				throw new Error('Invalid FLAC block size.');
			}

			// The description is 'fLaC' followed by the STREAMINFO block
			assert(decoderConfig.description);
			const description = toUint8Array(decoderConfig.description);
			const streamInfoSampleRate = (description[18]! << 12) | (description[19]! << 4) | (description[20]! >> 4);

			const sampleRateOrUncommon = getSampleRateOrUncommon(packetData[2]! & 0b1111, streamInfoSampleRate);
			if (sampleRateOrUncommon === null) {
				throw new Error('Invalid FLAC sample rate.');
			}

			const slice = FileSlice.tempFromBytes(packetData);
			slice.skip(4);
			readCodedNumber(slice);
			const blockSize = readBlockSize(slice, blockSizeOrUncommon);
			const flacSampleRate = readSampleRate(slice, sampleRateOrUncommon);
			if (!flacSampleRate) {
				throw new Error('Invalid FLAC sample rate.');
			}

			return blockSize / flacSampleRate;
		}

		case 'ac3': {
			let duration = 0;
			let offset = 0;

			while (offset < packetData.length) {
				if (offset + 5 > packetData.length || packetData[offset] !== 0x0b || packetData[offset + 1] !== 0x77) {
					throw new Error('Invalid AC-3 syncframe.');
				}

				const fscod = packetData[offset + 4]! >> 6;
				const frmsizecod = packetData[offset + 4]! & 0b111111;
				if (fscod === 3 || 3 * frmsizecod >= AC3_FRAME_SIZES.length) {
					throw new Error('Invalid AC-3 syncframe.');
				}

				duration += AC3_SAMPLES_PER_FRAME / AC3_SAMPLE_RATES[fscod]!;
				offset += AC3_FRAME_SIZES[3 * frmsizecod + fscod]!;
			}

			return duration;
		}

		case 'eac3': {
			const frames = splitEac3AudioFrames(packetData);
			if (!frames) {
				throw new Error('Invalid E-AC-3 syncframes.');
			}

			const fscod = packetData[4]! >> 6;
			const eac3SampleRate = fscod === 3
				? EAC3_REDUCED_SAMPLE_RATES[(packetData[4]! >> 4) & 0b11]
				: AC3_SAMPLE_RATES[fscod];
			if (eac3SampleRate === undefined) {
				throw new Error('Invalid E-AC-3 sample rate.');
			}

			const blockCount = frames.reduce((sum, frame) => sum + frame.blockCount, 0);
			return 256 * blockCount / eac3SampleRate;
		}

		case 'dts': {
			if (packetData.length >= 9 && toDataView(packetData).getUint32(0) === DTS_CORE_SYNC_WORD) {
				// Read the fields directly, since the full core header parse rejects termination frames
				const pcmBlockCount = (((packetData[4]! & 0b1) << 6) | (packetData[5]! >> 2)) + 1;
				const coreSampleRate = DTS_CORE_SAMPLE_RATES[(packetData[8]! >> 2) & 0b1111]!;
				if (coreSampleRate === 0) {
					throw new Error('Invalid DTS sample rate.');
				}

				return DTS_PCM_BLOCK_SAMPLES * pcmBlockCount / coreSampleRate;
			}

			const frameInfo = parseDtsFrame(packetData);
			if (!frameInfo) {
				throw new Error('Invalid DTS frame.');
			}

			return frameInfo.sampleCount / frameInfo.sampleRate;
		}

		case 'truehd': {
			// Each access unit spans 40 samples at 48 or 44.1 kHz, and proportionally more at multiples of those
			const baseSampleRate = sampleRate % 44100 === 0 ? 44100 : 48000;

			let duration = 0;
			let offset = 0;

			while (offset < packetData.length) {
				const accessUnitLength = offset + 2 <= packetData.length
					? 2 * (((packetData[offset]! & 0b1111) << 8) | packetData[offset + 1]!)
					: 0;
				if (accessUnitLength < 4 || offset + accessUnitLength > packetData.length) {
					throw new Error('Invalid TrueHD access unit.');
				}

				duration += 40 / baseSampleRate;
				offset += accessUnitLength;
			}

			return duration;
		}

		case 'pcm-s16':
		case 'pcm-s16be':
		case 'pcm-s24':
		case 'pcm-s24be':
		case 'pcm-s32':
		case 'pcm-s32be':
		case 'pcm-f32':
		case 'pcm-f32be':
		case 'pcm-f64':
		case 'pcm-f64be':
		case 'pcm-u8':
		case 'pcm-s8':
		case 'ulaw':
		case 'alaw': {
			return Math.floor(packetData.length / (parsePcmCodec(codec).sampleSize * numberOfChannels)) / sampleRate;
		}

		default: {
			assertNever(codec);
			assert(false);
		}
	}
};

export const inferCodecFromCodecString = (codecString: string): MediaCodec | null => {
	// Video codecs
	if (codecString.startsWith('avc1') || codecString.startsWith('avc3')) {
		return 'avc';
	} else if (codecString.startsWith('hev1') || codecString.startsWith('hvc1')) {
		return 'hevc';
	} else if (codecString === 'vp8') {
		return 'vp8';
	} else if (codecString.startsWith('vp09')) {
		return 'vp9';
	} else if (codecString.startsWith('av01')) {
		return 'av1';
	} else if ((PRORES_FOURCCS as readonly string[]).includes(codecString)) {
		return 'prores';
	}

	// Audio codecs
	if (
		codecString === 'mp3'
		|| codecString === 'mp4a.69'
		|| codecString === 'mp4a.6B'
		|| codecString === 'mp4a.6b'
		|| codecString === 'mp4a.40.34'
	) {
		return 'mp3';
	} else if (codecString.startsWith('mp4a.40.') || codecString === 'mp4a.67') {
		return 'aac';
	} else if (codecString === 'opus' || codecString === 'Opus' /* HLS variant */) {
		return 'opus';
	} else if (codecString === 'vorbis') {
		return 'vorbis';
	} else if (codecString === 'flac' || codecString === 'fLaC' /* HLS variant */) {
		return 'flac';
	} else if (codecString === 'ac-3' || codecString === 'ac3') {
		return 'ac3';
	} else if (codecString === 'ec-3' || codecString === 'eac3') {
		return 'eac3';
	} else if ((DTS_FOURCCS as readonly string[]).includes(codecString)) {
		return 'dts';
	} else if (codecString === 'mlpa') {
		return 'truehd';
	} else if (codecString === 'ulaw') {
		return 'ulaw';
	} else if (codecString === 'alaw') {
		return 'alaw';
	} else if (PCM_CODEC_REGEX.test(codecString)) {
		return codecString as PcmAudioCodec;
	}

	// Subtitle codecs
	if (codecString === 'webvtt') {
		return 'webvtt';
	}

	return null;
};

export const getVideoEncoderConfigExtension = (codec: VideoCodec) => {
	if (codec === 'avc') {
		return {
			avc: {
				format: 'avc' as const, // Ensure the format is not Annex B
			},
		};
	} else if (codec === 'hevc') {
		return {
			hevc: {
				format: 'hevc' as const, // Ensure the format is not Annex B
			},
		};
	}

	return {};
};

export const getAudioEncoderConfigExtension = (codec: AudioCodec) => {
	if (codec === 'aac') {
		return {
			aac: {
				format: 'aac' as const, // Ensure the format is not ADTS
			},
		};
	} else if (codec === 'opus') {
		return {
			opus: {
				format: 'opus' as const,
			},
		};
	}

	return {};
};

const VALID_VIDEO_CODEC_STRING_PREFIXES = ['avc1', 'avc3', 'hev1', 'hvc1', 'vp8', 'vp09', 'av01', ...PRORES_FOURCCS];
const AVC_CODEC_STRING_REGEX = /^(avc1|avc3)\.[0-9a-fA-F]{6}$/;
const HEVC_CODEC_STRING_REGEX = /^(hev1|hvc1)\.(?:[ABC]?\d+)\.[0-9a-fA-F]{1,8}\.[LH]\d+(?:\.[0-9a-fA-F]{1,2}){0,6}$/;
const VP9_CODEC_STRING_REGEX = /^vp09(?:\.\d{2}){3}(?:(?:\.\d{2}){5})?$/;
const AV1_CODEC_STRING_REGEX = /^av01\.\d\.\d{2}[MH]\.\d{2}(?:\.\d\.\d{3}\.\d{2}\.\d{2}\.\d{2}\.\d)?$/;

export const validateVideoChunkMetadata = (
	metadata: EncodedVideoChunkMetadata | undefined,
	trackCodec: VideoCodec | null,
) => {
	if (!metadata) {
		throw new TypeError('Video chunk metadata must be provided.');
	}
	if (typeof metadata !== 'object') {
		throw new TypeError('Video chunk metadata must be an object.');
	}
	if (!metadata.decoderConfig) {
		throw new TypeError('Video chunk metadata must include a decoder configuration.');
	}
	if (typeof metadata.decoderConfig !== 'object') {
		throw new TypeError('Video chunk metadata decoder configuration must be an object.');
	}
	if (typeof metadata.decoderConfig.codec !== 'string') {
		throw new TypeError('Video chunk metadata decoder configuration must specify a codec string.');
	}
	if (!VALID_VIDEO_CODEC_STRING_PREFIXES.some(prefix => metadata.decoderConfig!.codec.startsWith(prefix))) {
		throw new TypeError(
			'Video chunk metadata decoder configuration codec string must be a valid video codec string as specified in'
			+ ' the Mediabunny Codec Registry.',
		);
	}
	if (!Number.isInteger(metadata.decoderConfig.codedWidth) || metadata.decoderConfig.codedWidth! <= 0) {
		throw new TypeError(
			'Video chunk metadata decoder configuration must specify a valid codedWidth (positive integer).',
		);
	}
	if (!Number.isInteger(metadata.decoderConfig.codedHeight) || metadata.decoderConfig.codedHeight! <= 0) {
		throw new TypeError(
			'Video chunk metadata decoder configuration must specify a valid codedHeight (positive integer).',
		);
	}
	if (
		metadata.decoderConfig.displayAspectWidth !== undefined
		&& (
			!Number.isInteger(metadata.decoderConfig.displayAspectWidth)
			|| metadata.decoderConfig.displayAspectWidth <= 0
		)
	) {
		throw new TypeError(
			'Video chunk metadata decoder configuration displayAspectWidth, when defined, must be a positive integer.',
		);
	}
	if (
		metadata.decoderConfig.displayAspectHeight !== undefined
		&& (
			!Number.isInteger(metadata.decoderConfig.displayAspectHeight)
			|| metadata.decoderConfig.displayAspectHeight <= 0
		)
	) {
		throw new TypeError(
			'Video chunk metadata decoder configuration displayAspectHeight, when defined, must be a positive integer.',
		);
	}
	if (
		(metadata.decoderConfig.displayAspectWidth !== undefined)
		!== (metadata.decoderConfig.displayAspectHeight !== undefined)
	) {
		throw new TypeError(
			'Video chunk metadata decoder configuration must specify both displayAspectWidth and displayAspectHeight,'
			+ ' or neither.',
		);
	}
	if (metadata.decoderConfig.description !== undefined) {
		if (!isAllowSharedBufferSource(metadata.decoderConfig.description)) {
			throw new TypeError(
				'Video chunk metadata decoder configuration description, when defined, must be an ArrayBuffer or an'
				+ ' ArrayBuffer view.',
			);
		}
	}
	if (metadata.decoderConfig.colorSpace !== undefined) {
		const { colorSpace } = metadata.decoderConfig;

		if (typeof colorSpace !== 'object') {
			throw new TypeError(
				'Video chunk metadata decoder configuration colorSpace, when provided, must be an object.',
			);
		}

		const primariesValues = Object.keys(COLOR_PRIMARIES_MAP);
		if (colorSpace.primaries != null && !primariesValues.includes(colorSpace.primaries)) {
			throw new TypeError(
				`Video chunk metadata decoder configuration colorSpace primaries, when defined, must be one of`
				+ ` ${primariesValues.join(', ')}.`,
			);
		}

		const transferValues = Object.keys(TRANSFER_CHARACTERISTICS_MAP);
		if (colorSpace.transfer != null && !transferValues.includes(colorSpace.transfer)) {
			throw new TypeError(
				`Video chunk metadata decoder configuration colorSpace transfer, when defined, must be one of`
				+ ` ${transferValues.join(', ')}.`,
			);
		}

		const matrixValues = Object.keys(MATRIX_COEFFICIENTS_MAP);
		if (colorSpace.matrix != null && !matrixValues.includes(colorSpace.matrix)) {
			throw new TypeError(
				`Video chunk metadata decoder configuration colorSpace matrix, when defined, must be one of`
				+ ` ${matrixValues.join(', ')}.`,
			);
		}

		if (colorSpace.fullRange != null && typeof colorSpace.fullRange !== 'boolean') {
			throw new TypeError(
				'Video chunk metadata decoder configuration colorSpace fullRange, when defined, must be a boolean.',
			);
		}
	}

	if (metadata.decoderConfig.codec.startsWith('avc1') || metadata.decoderConfig.codec.startsWith('avc3')) {
		// AVC-specific validation

		if (!AVC_CODEC_STRING_REGEX.test(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Video chunk metadata decoder configuration codec string for AVC must be a valid AVC codec string as'
				+ ' specified in Section 3.4 of RFC 6381.',
			);
		}

		// `description` may or may not be set, depending on if the format is AVCC or Annex B, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-avc-codec-registration
	} else if (metadata.decoderConfig.codec.startsWith('hev1') || metadata.decoderConfig.codec.startsWith('hvc1')) {
		// HEVC-specific validation

		if (!HEVC_CODEC_STRING_REGEX.test(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Video chunk metadata decoder configuration codec string for HEVC must be a valid HEVC codec string as'
				+ ' specified in Section E.3 of ISO 14496-15.',
			);
		}

		// `description` may or may not be set, depending on if the format is HEVC or Annex B, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-hevc-codec-registration
	} else if (metadata.decoderConfig.codec.startsWith('vp8')) {
		// VP8-specific validation

		if (metadata.decoderConfig.codec !== 'vp8') {
			throw new TypeError('Video chunk metadata decoder configuration codec string for VP8 must be "vp8".');
		}
	} else if (metadata.decoderConfig.codec.startsWith('vp09')) {
		// VP9-specific validation

		if (!VP9_CODEC_STRING_REGEX.test(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Video chunk metadata decoder configuration codec string for VP9 must be a valid VP9 codec string as'
				+ ' specified in Section "Codecs Parameter String" of https://www.webmproject.org/vp9/mp4/.',
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('av01')) {
		// AV1-specific validation

		if (!AV1_CODEC_STRING_REGEX.test(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Video chunk metadata decoder configuration codec string for AV1 must be a valid AV1 codec string as'
				+ ' specified in Section "Codecs Parameter String" of https://aomediacodec.github.io/av1-isobmff/.',
			);
		}
	} else if (PRORES_FOURCCS.some(x => metadata.decoderConfig!.codec.startsWith(x))) {
		// ProRes-specific validation

		if (!PRORES_FOURCCS.some(x => metadata.decoderConfig!.codec === x)) {
			throw new TypeError(
				`Video chunk metadata decoder configuration codec string for ProRes must be one of the valid ProRes`
				+ ` four-character codes: ${PRORES_FOURCCS.join(', ')}.`,
			);
		}
	}

	if (trackCodec !== null && inferCodecFromCodecString(metadata.decoderConfig.codec) !== trackCodec) {
		throw new TypeError(
			`Video chunk metadata decoder configuration codec string '${metadata.decoderConfig.codec}' does not fit to`
			+ ` the track codec '${trackCodec}'.`,
		);
	}
};

const VALID_AUDIO_CODEC_STRING_PREFIXES = [
	'mp4a', 'mp3', 'opus', 'vorbis', 'flac', 'ulaw', 'alaw', 'pcm', 'ac-3', 'ec-3', 'dts', 'mlpa',
];

export const validateAudioChunkMetadata = (
	metadata: EncodedAudioChunkMetadata | undefined,
	trackCodec: AudioCodec | null,
) => {
	if (!metadata) {
		throw new TypeError('Audio chunk metadata must be provided.');
	}
	if (typeof metadata !== 'object') {
		throw new TypeError('Audio chunk metadata must be an object.');
	}
	if (!metadata.decoderConfig) {
		throw new TypeError('Audio chunk metadata must include a decoder configuration.');
	}
	if (typeof metadata.decoderConfig !== 'object') {
		throw new TypeError('Audio chunk metadata decoder configuration must be an object.');
	}
	if (typeof metadata.decoderConfig.codec !== 'string') {
		throw new TypeError('Audio chunk metadata decoder configuration must specify a codec string.');
	}
	if (!VALID_AUDIO_CODEC_STRING_PREFIXES.some(prefix => metadata.decoderConfig!.codec.startsWith(prefix))) {
		throw new TypeError(
			'Audio chunk metadata decoder configuration codec string must be a valid audio codec string as specified in'
			+ ' the Mediabunny Codec Registry.',
		);
	}
	if (!Number.isInteger(metadata.decoderConfig.sampleRate) || metadata.decoderConfig.sampleRate <= 0) {
		throw new TypeError(
			'Audio chunk metadata decoder configuration must specify a valid sampleRate (positive integer).',
		);
	}
	if (!Number.isInteger(metadata.decoderConfig.numberOfChannels) || metadata.decoderConfig.numberOfChannels <= 0) {
		throw new TypeError(
			'Audio chunk metadata decoder configuration must specify a valid numberOfChannels (positive integer).',
		);
	}
	if (metadata.decoderConfig.description !== undefined) {
		if (!isAllowSharedBufferSource(metadata.decoderConfig.description)) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration description, when defined, must be an ArrayBuffer or an'
				+ ' ArrayBuffer view.',
			);
		}
	}

	if (
		metadata.decoderConfig.codec.startsWith('mp4a')
		// These three refer to MP3:
		&& metadata.decoderConfig.codec !== 'mp4a.69'
		&& metadata.decoderConfig.codec !== 'mp4a.6B'
		&& metadata.decoderConfig.codec !== 'mp4a.6b'
	) {
		// AAC-specific validation

		const validStrings = [
			'mp4a.40.2', 'mp4a.40.02', 'mp4a.40.5', 'mp4a.40.05', 'mp4a.40.29', 'mp4a.40.42', 'mp4a.67',
		];
		if (!validStrings.includes(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration codec string for AAC must be a valid AAC codec string as'
				+ ' specified in https://www.w3.org/TR/webcodecs-aac-codec-registration/.',
			);
		}

		// `description` may or may not be set, depending on if the format is AAC or ADTS, so don't perform any
		// validation for it.
		// https://www.w3.org/TR/webcodecs-aac-codec-registration
	} else if (metadata.decoderConfig.codec.startsWith('mp3') || metadata.decoderConfig.codec.startsWith('mp4a')) {
		// MP3-specific validation

		if (
			metadata.decoderConfig.codec !== 'mp3'
			&& metadata.decoderConfig.codec !== 'mp4a.69'
			&& metadata.decoderConfig.codec !== 'mp4a.6B'
			&& metadata.decoderConfig.codec !== 'mp4a.6b'
		) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration codec string for MP3 must be "mp3", "mp4a.69" or'
				+ ' "mp4a.6B".',
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('opus')) {
		// Opus-specific validation

		if (metadata.decoderConfig.codec !== 'opus') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for Opus must be "opus".');
		}

		if (metadata.decoderConfig.description && metadata.decoderConfig.description.byteLength < 18) {
			// Description is optional for Opus per-spec, so we shouldn't enforce it
			throw new TypeError(
				'Audio chunk metadata decoder configuration description, when specified, is expected to be an'
				+ ' Identification Header as specified in Section 5.1 of RFC 7845.',
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('vorbis')) {
		// Vorbis-specific validation

		if (metadata.decoderConfig.codec !== 'vorbis') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for Vorbis must be "vorbis".');
		}

		if (!metadata.decoderConfig.description) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration for Vorbis must include a description, which is expected to'
				+ ' adhere to the format described in https://www.w3.org/TR/webcodecs-vorbis-codec-registration/.',
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('flac')) {
		// FLAC-specific validation

		if (metadata.decoderConfig.codec !== 'flac') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for FLAC must be "flac".');
		}

		const minDescriptionSize = 4 + 4 + 34; // 'fLaC' + metadata block header + STREAMINFO block
		if (!metadata.decoderConfig.description || metadata.decoderConfig.description.byteLength < minDescriptionSize) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration for FLAC must include a description, which is expected to'
				+ ' adhere to the format described in https://www.w3.org/TR/webcodecs-flac-codec-registration/.',
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('ac-3') || metadata.decoderConfig.codec.startsWith('ac3')) {
		// AC3-specific validation

		if (metadata.decoderConfig.codec !== 'ac-3') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for AC-3 must be "ac-3".');
		}
	} else if (metadata.decoderConfig.codec.startsWith('ec-3') || metadata.decoderConfig.codec.startsWith('eac3')) {
		// EAC3-specific validation

		if (metadata.decoderConfig.codec !== 'ec-3') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for EC-3 must be "ec-3".');
		}
	} else if (metadata.decoderConfig.codec.startsWith('dts')) {
		// DTS-specific validation

		if (!(DTS_FOURCCS as readonly string[]).includes(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration codec string for DTS must be one of the following'
				+ ` four-character codes: ${DTS_FOURCCS.join(', ')}.`,
			);
		}
	} else if (metadata.decoderConfig.codec.startsWith('mlpa')) {
		// TrueHD-specific validation

		if (metadata.decoderConfig.codec !== 'mlpa') {
			throw new TypeError('Audio chunk metadata decoder configuration codec string for TrueHD must be "mlpa".');
		}
	} else if (
		metadata.decoderConfig.codec.startsWith('pcm')
		|| metadata.decoderConfig.codec.startsWith('ulaw')
		|| metadata.decoderConfig.codec.startsWith('alaw')
	) {
		// PCM-specific validation

		if (!(PCM_AUDIO_CODECS as readonly string[]).includes(metadata.decoderConfig.codec)) {
			throw new TypeError(
				'Audio chunk metadata decoder configuration codec string for PCM must be one of the supported PCM'
				+ ` codecs (${PCM_AUDIO_CODECS.join(', ')}).`,
			);
		}
	}

	if (trackCodec !== null && inferCodecFromCodecString(metadata.decoderConfig.codec) !== trackCodec) {
		throw new TypeError(
			`Audio chunk metadata decoder configuration codec string '${metadata.decoderConfig.codec}' does not fit to`
			+ ` the track codec '${trackCodec}'.`,
		);
	}
};

export const validateSubtitleMetadata = (metadata: SubtitleMetadata | undefined) => {
	if (!metadata) {
		throw new TypeError('Subtitle metadata must be provided.');
	}
	if (typeof metadata !== 'object') {
		throw new TypeError('Subtitle metadata must be an object.');
	}
	if (!metadata.config) {
		throw new TypeError('Subtitle metadata must include a config object.');
	}
	if (typeof metadata.config !== 'object') {
		throw new TypeError('Subtitle metadata config must be an object.');
	}
	if (typeof metadata.config.description !== 'string') {
		throw new TypeError('Subtitle metadata config description must be a string.');
	}
};
