/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { modEuclid } from '../misc';

export const MPEG_TS_TIMESCALE = 90_000; // MPEG-TS timestamps run on a 90 kHz clock
export const TIMESTAMP_MODULUS = 2 ** 33;
export const TS_PACKET_SIZE = 188;

const TS_PACKET_LAYOUTS = [
	// Regular MPEG-TS
	{
		stride: TS_PACKET_SIZE,
		prefixSize: 0,
	},
	// MPEG-TS with Forward Error Correction
	{
		stride: TS_PACKET_SIZE + 16,
		prefixSize: 0,
	},
	// MPEG-2-TS (DVHS)
	{
		stride: TS_PACKET_SIZE + 4,
		prefixSize: 4,
	},
];
const MAX_TS_PACKET_STRIDE = Math.max(...TS_PACKET_LAYOUTS.map(x => x.stride));
export const MIN_TS_PACKET_LAYOUT_DETECTION_LENGTH = MAX_TS_PACKET_STRIDE + 1;
export const MAX_TS_PACKET_LAYOUT_DETECTION_LENGTH = 3 * MAX_TS_PACKET_STRIDE;

export const detectTsPacketLayout = (bytes: Uint8Array) => {
	for (const { stride, prefixSize } of TS_PACKET_LAYOUTS) {
		if (bytes[prefixSize] === 0x47 && bytes[prefixSize + stride] === 0x47) {
			return {
				packetOffset: prefixSize,
				packetStride: stride,
				dataStartPos: 0,
			};
		}
	}

	// The data may begin in the middle of a cut-off packet, so check for that
	for (let packetOffset = 1; packetOffset < MAX_TS_PACKET_STRIDE; packetOffset++) {
		for (const { stride, prefixSize } of TS_PACKET_LAYOUTS) {
			// Require three consecutive packets for confidence
			if (
				bytes[packetOffset] === 0x47
				&& bytes[packetOffset + stride] === 0x47
				&& bytes[packetOffset + 2 * stride] === 0x47
			) {
				return {
					packetOffset,
					packetStride: stride,
					dataStartPos: Math.max(packetOffset - prefixSize, 0),
				};
			}
		}
	}

	return null;
};

export type TimestampWrapInfo = {
	reference: number;
};

export const enum MpegTsStreamType {
	MP3_MPEG1 = 0x03,
	MP3_MPEG2 = 0x04,
	AAC = 0x0f,
	AC3_SYSTEM_A = 0x81,
	EAC3_SYSTEM_A = 0x87,
	DTS = 0x82,
	DTS_ATSC = 0x8a,
	BLU_RAY_DTS_HD = 0x85,
	BLU_RAY_DTS_HD_MASTER = 0x86,
	BLU_RAY_DTS_EXPRESS_SECONDARY = 0xa2,
	PRIVATE_DATA = 0x06,
	AVC = 0x1b,
	HEVC = 0x24,
}

export const buildMpegTsMimeType = (codecStrings: (string | null)[]) => {
	let string = 'video/MP2T';

	const uniqueCodecStrings = [...new Set(codecStrings.filter(Boolean))];
	if (uniqueCodecStrings.length > 0) {
		string += `; codecs="${uniqueCodecStrings.join(', ')}"`;
	}

	return string;
};

export const secondsToMpegTsTimestamp = (seconds: number) => {
	// This supports writing negative timestamps by simply Euclid-modding them. It is then up to the demuxer to
	// interpret them as negative, if it wants to.
	return modEuclid(Math.round(MPEG_TS_TIMESCALE * seconds), TIMESTAMP_MODULUS);
};

export const createTimestampWrapInfo = (firstTimestamp: number): TimestampWrapInfo => {
	const tolerance = 60 * MPEG_TS_TIMESCALE;
	return {
		reference: firstTimestamp >= TIMESTAMP_MODULUS - tolerance
			? firstTimestamp - tolerance - TIMESTAMP_MODULUS // Timestamps close to the modulus are treated as negative
			: firstTimestamp - tolerance,
	};
};

export const normalizeWrappedTimestamp = (timestamp: number, wrapInfo: TimestampWrapInfo) => {
	// Every timestamp is mapped into the modulus-wide window starting a bit below the first timestamp
	return wrapInfo.reference + modEuclid(timestamp - wrapInfo.reference, TIMESTAMP_MODULUS);
};
