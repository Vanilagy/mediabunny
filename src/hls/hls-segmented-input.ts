/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { AES_128_BLOCK_SIZE, createAes128CbcDecryptStream } from '../aes';
import { ENCRYPTION_KEY_CACHE_GROUP, Input } from '../input';
import {
	getReferenceFirstTimestamp,
	Segment,
	SegmentedInput,
	SegmentedInputTrackDeclaration,
	SegmentRetrievalOptions,
} from '../segmented-input';
import {
	toDataView,
	joinPaths,
	last,
	assert,
	binarySearchLessOrEqual,
	arrayArgmin,
	wait,
	base64ToBytes,
	clamp,
	isThenable,
	textDecoder,
	toArray,
} from '../misc';
import { readAllLines, readBytes, Reader } from '../reader';
import { CustomPathedSource, PathedSource, ReadableStreamSource, SourceRef, SourceRequest } from '../source';
import { HlsDemuxer } from './hls-demuxer';
import {
	AttributeList,
	canIgnoreLine,
	HlsPlaylistVariables,
	TAG_BYTERANGE,
	TAG_DEFINE,
	TAG_DISCONTINUITY,
	TAG_DISCONTINUITY_SEQUENCE,
	TAG_ENDLIST,
	TAG_EXTINF,
	TAG_I_FRAMES_ONLY,
	TAG_KEY,
	TAG_MAP,
	TAG_MEDIA_SEQUENCE,
	TAG_PLAYLIST_TYPE,
	TAG_PROGRAM_DATE_TIME,
	TAG_TARGETDURATION,
	TIMESTAMP_PRIV_OWNER,
} from './hls-misc';
import { HlsInputFormat, type InputFormatOptions } from '../input-format';
import { parsePsshBoxContents, psshBoxesAreEqual, type PsshBox } from '../isobmff/isobmff-misc';
import {
	createTimestampWrapInfo,
	normalizeWrappedTimestamp,
	MPEG_TS_TIMESCALE,
	TIMESTAMP_MODULUS,
} from '../mpeg-ts/mpeg-ts-misc';

const IV_STRING_REGEX = /^0[xX][0-9a-fA-F]+$/;
const BASE64_DATA_URI_REGEX = /^data:.*;base64,/i;

export type HlsSegment = Segment & {
	index: number; // In the segment list, -1 for init segments
	sequenceNumber: number | null;
	location: HlsSegmentLocation;
	encryption: HlsEncryptionInfo | null;
	firstSegment: HlsSegment | null;
	initSegment: HlsSegment | null;
	lastProgramDateTimeSeconds: number | null;
};

export type HlsEncryptionInfo = {
	method: 'AES-128';
	keyUri: string;
	iv: Uint8Array | null;
	keyFormat: string;
} | {
	method: 'SAMPLE-AES' | 'SAMPLE-AES-CTR';
	psshBox: PsshBox | null;
};

export type HlsSegmentLocation = {
	path: string;
	offset: number;
	length: number | null;
};

// Way more than any real duration, but small enough to keep all timestamp (and derived sequence number) math finite
const MAX_DURATION = 1e9; // In seconds

export class HlsSegmentedInput extends SegmentedInput {
	rootPath: string;
	demuxer: HlsDemuxer;
	segments: HlsSegment[] = [];
	firstAvailableSegmentIndex = 0;
	nextLines: string[] | null = null;
	currentUpdateSegmentsPromise: Promise<void> | null = null;
	streamHasEnded = false;
	neverRemovesSegments = false;
	lastSegmentUpdateTime = -Infinity;
	refreshInterval = 5; // Reasonable default in case the playlist doesn't specify it
	segmentTimestampOffsetPromise: Promise<number> | null = null;

	constructor(
		demuxer: HlsDemuxer,
		path: string,
		trackDeclarations: SegmentedInputTrackDeclaration[] | null,
		lines: string[] | null,
	) {
		super(demuxer.input, path, trackDeclarations);

		this.rootPath = path;
		this.demuxer = demuxer;
		this.nextLines = lines;
	}

	runUpdateSegments() {
		return this.currentUpdateSegmentsPromise ??= (async () => {
			try {
				const remainingWaitTimeMs = this.getRemainingWaitTimeMs();
				if (remainingWaitTimeMs > 0) {
					await wait(remainingWaitTimeMs);
				}

				this.lastSegmentUpdateTime = performance.now();
				await this.updateSegments();
			} finally {
				this.currentUpdateSegmentsPromise = null;
			}
		})();
	}

	getRemainingWaitTimeMs() {
		const elapsed = performance.now() - this.lastSegmentUpdateTime;
		const result = Math.max(0, 1000 * this.refreshInterval - elapsed);

		if (result <= 50) {
			// If only a little bit of time is left, don't wait at all; this removes the chance for timing race
			// conditions when running a task every `refreshInterval` seconds
			return 0;
		}

		return result;
	}

	/**
	 * Reads and parses the segment info from the playlist file. When called more than one, it updates the existing
	 * segments by appending the new ones. Existing segments are never removed.
	 */
	async updateSegments() {
		let lines = this.nextLines;
		this.nextLines = null;

		if (!lines) {
			using ref = await this.demuxer.input._getSourceUncached({ path: this.rootPath, isRoot: false });
			const reader = new Reader(ref.source);

			// Check the start first, so that we don't read some (potentially huge) file in its entirety that isn't even
			// a playlist
			let headerSlice = reader.requestSliceRange(0, 0, 64);
			if (isThenable(headerSlice)) headerSlice = await headerSlice;

			if (headerSlice) {
				const header = textDecoder.decode(readBytes(headerSlice, headerSlice.length));
				if (!header.trimStart().startsWith('#EXTM3U')) {
					throw new Error('Invalid M3U8 file; expected first line to be #EXTM3U.');
				}
			}

			const slice = await reader.requestEntireFile();
			assert(slice);
			lines = readAllLines(slice, slice.length, { ignore: canIgnoreLine });

			if (ref.source instanceof PathedSource) {
				// Copy back the source's path to become aware of potential redirects
				this.rootPath = ref.source.rootPath;
			}
		}

		// Only do this if we know no segments yet or if we already had datetime-offset segments
		const offsetTimestampsByDateTime = this.input._formatOptions.hls?.offsetTimestampsByDateTime !== false
			&& (this.segments.length === 0 || this.segments[0]!.unixEpochTimestamp === this.segments[0]!.timestamp);
		const variables = new HlsPlaylistVariables(
			this.rootPath,
			this.demuxer.hasMasterPlaylist ? this.demuxer.masterPlaylistVariables : null,
		);

		const firstNewSegmentIndex = this.segments.length;

		let headerRead = false;
		let accumulatedTime = 0;
		let accumulatedUnixTime: number | null = null;
		let nextSegmentDuration: number | null = null;
		let currentKey: HlsEncryptionInfo | null = null;
		let nextSequenceNumber = 0;
		let nextDiscontinuityNumber = 0;
		let currentFirstSegment: HlsSegment | null = null;
		let currentInitSegment: HlsSegment | null = null;
		let lastByteRangeEnd: number | null = null;
		let nextByteRange: { offset: number; length: number } | null = null;
		let lastProgramDateTimeSeconds: number | null = null;

		// Used for repeated parses where our job it is to only add the new segments
		let prevLastSegment = last(this.segments) ?? null;
		let gapRecoveryPdtPending = false;
		let playlistFirstSequenceNumber = 0;

		const parseByteRange = (content: string) => {
			const atIndex = content.indexOf('@');

			const length = Number(atIndex === -1 ? content : content.slice(0, atIndex));
			if (!Number.isInteger(length) || length < 0) {
				throw new Error(`Invalid #EXT-X-BYTERANGE length '${content}'.`);
			}

			let offset: number | null = null;
			if (atIndex !== -1) {
				offset = Number(content.slice(atIndex + 1));
				if (!Number.isInteger(offset) || offset < 0) {
					throw new Error(`Invalid #EXT-X-BYTERANGE offset '${content}'.`);
				}
			}

			return { length, offset };
		};

		const setNextSequenceNumber = (number: number) => {
			nextSequenceNumber = number;

			if (prevLastSegment) {
				assert(prevLastSegment.sequenceNumber !== null);

				if (prevLastSegment.sequenceNumber < number) {
					// The sequence number has finally exceeded the last sequence number we knew, meaning we can now
					// continue the segment list from there. Set some data to continue where we left off. Segments that
					// dropped out of the playlist before we ever saw them still took up time, so estimate it.
					const elapsed = (number - prevLastSegment.sequenceNumber) * prevLastSegment.duration;
					accumulatedTime = prevLastSegment.timestamp + elapsed;
					currentFirstSegment = prevLastSegment.firstSegment ?? prevLastSegment;
					currentInitSegment = prevLastSegment.initSegment;
					lastProgramDateTimeSeconds = prevLastSegment.lastProgramDateTimeSeconds;
					accumulatedUnixTime = prevLastSegment.unixEpochTimestamp !== null
						? prevLastSegment.unixEpochTimestamp + elapsed
						: null;

					if (number > prevLastSegment.sequenceNumber + 1) {
						// There's a gap in sequence numbers. If the reloaded playlist carries a date-time, we can use
						// it to anchor the segments we're about to add more accurately.
						gapRecoveryPdtPending = true;
					}

					prevLastSegment = null;
				}
			}
		};

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;

			if (!headerRead) {
				if (line !== '#EXTM3U') {
					throw new Error('Invalid M3U8 file; expected first line to be #EXTM3U.');
				}

				headerRead = true;
				continue;
			}

			if (!line.startsWith('#')) {
				if (!prevLastSegment) {
					if (nextSegmentDuration === null) {
						throw new Error('Invalid M3U8 file; a segment must be preceded by an #EXTINF tag.');
					}

					let key = currentKey;
					if (key && key.method === 'AES-128' && !key.iv) {
						// "the Media Sequence Number is to be used as the IV when decrypting a Media Segment, by
						// putting its big-endian binary representation into a 16-octet (128-bit) buffer and padding
						// (on the left) with zeros"

						const iv = new Uint8Array(AES_128_BLOCK_SIZE);
						const view = toDataView(iv);
						view.setUint32(8, Math.floor(nextSequenceNumber / (2 ** 32)));
						view.setUint32(12, nextSequenceNumber);

						key = { ...key, iv };
					}

					const fullPath = joinPaths(this.rootPath, variables.substitute(line));
					const location: HlsSegmentLocation = {
						path: fullPath,
						offset: nextByteRange?.offset ?? 0,
						length: nextByteRange?.length ?? null,
					};

					if (currentFirstSegment && currentFirstSegment.discontinuityNumber !== nextDiscontinuityNumber) {
						// A discontinuity happened in segments that dropped out before we ever saw them
						currentFirstSegment = null;
					}

					const segment: HlsSegment = {
						index: this.segments.length,
						timestamp: accumulatedTime,
						unixEpochTimestamp: accumulatedUnixTime,
						discontinuityNumber: nextDiscontinuityNumber,
						firstSegment: currentFirstSegment,
						sequenceNumber: nextSequenceNumber,
						location,
						duration: nextSegmentDuration,
						encryption: key,
						initSegment: currentInitSegment,
						lastProgramDateTimeSeconds,
					};

					currentFirstSegment ??= segment;
					accumulatedTime += nextSegmentDuration;
					if (accumulatedUnixTime !== null) {
						accumulatedUnixTime += nextSegmentDuration;
					}

					this.segments.push(segment);
				} else {
					// We're still seeing segments we already know about
				}

				nextSegmentDuration = null;

				if (nextByteRange === null) {
					lastByteRangeEnd = null;
				} else {
					nextByteRange = null;
				}

				setNextSequenceNumber(nextSequenceNumber + 1);
			}

			if (line.startsWith(TAG_EXTINF)) {
				if (prevLastSegment) {
					continue;
				}

				const extinfContent = line.slice(TAG_EXTINF.length);
				const commaIndex = extinfContent.indexOf(',');
				const durationStr = commaIndex === -1 ? extinfContent : extinfContent.slice(0, commaIndex);
				const duration = Number(durationStr);
				if (!Number.isFinite(duration) || duration < 0 || duration > MAX_DURATION) {
					throw new Error(`Invalid #EXTINF tag duration '${durationStr}'.`);
				}

				nextSegmentDuration = duration;
			} else if (line.startsWith(TAG_DEFINE)) {
				variables.define(line.slice(TAG_DEFINE.length));
			} else if (line.startsWith(TAG_MAP)) {
				const attributes = new AttributeList(line.slice(TAG_MAP.length), variables);
				const uri = attributes.get('uri');
				if (!uri) {
					throw new Error('Invalid #EXT-X-MAP tag; missing URI attribute.');
				}

				const byteRange = attributes.get('byterange');
				let parsedByteRange: ReturnType<typeof parseByteRange> | null = null;
				if (byteRange !== null) {
					parsedByteRange = parseByteRange(byteRange);
				}

				if (parsedByteRange && parsedByteRange.offset === null) {
					throw new Error('Invalid #EXT-X-MAP tag; BYTERANGE attribute must have a specified offset.');
				}

				if (!prevLastSegment) {
					const fullPath = joinPaths(this.rootPath, uri);
					const location: HlsSegmentLocation = {
						path: fullPath,
						offset: parsedByteRange?.offset ?? 0,
						length: parsedByteRange?.length ?? null,
					};

					if (currentKey?.method === 'AES-128' && !currentKey.iv) {
						// Required by the spec
						throw new Error('IV attribute must be set on #EXT-X-KEY tag preceding the #EXT-X-MAP tag.');
					}

					const segment: HlsSegment = {
						index: -1,
						timestamp: accumulatedTime,
						unixEpochTimestamp: accumulatedUnixTime,
						discontinuityNumber: nextDiscontinuityNumber,
						firstSegment: null,
						sequenceNumber: null,
						location,
						duration: 0,
						encryption: currentKey,
						initSegment: null,
						lastProgramDateTimeSeconds,
					};

					// Accumulated time and sequence number are not updated in this case
					currentInitSegment = segment;
				} else {
					// We're still seeing segments we already know about
				}
			} else if (line.startsWith(TAG_KEY)) {
				const attributes = new AttributeList(line.slice(TAG_KEY.length), variables);
				const method = attributes.get('method');

				if (method === 'NONE') {
					currentKey = null;
				} else if (method === 'AES-128') {
					const uri = attributes.get('uri');
					if (!uri) {
						throw new Error('Invalid #EXT-X-KEY: AES-128 requires a URI attribute.');
					}

					let iv: Uint8Array | null = null;
					const ivString = attributes.get('iv');
					if (ivString) {
						if (!IV_STRING_REGEX.test(ivString)) {
							throw new Error(`Unsupported IV format '${ivString}'.`);
						}

						let hex = ivString.slice(2);
						hex = hex.padStart(2 * AES_128_BLOCK_SIZE, '0');
						hex = hex.slice(-2 * AES_128_BLOCK_SIZE);

						iv = new Uint8Array(AES_128_BLOCK_SIZE);
						for (let i = 0; i < AES_128_BLOCK_SIZE; i++) {
							const startIndex = 2 * i;
							iv[i] = parseInt(hex.slice(startIndex, startIndex + 2), 16);
						}
					}

					const keyFormat = attributes.get('keyformat') ?? 'identity';
					if (keyFormat !== 'identity') {
						throw new Error(
							'For AES-128 encryption, only the \'identity\' KEYFORMAT is currently supported. If you'
							+ ' think other formats should be supported, please raise an issue.',
						);
					}

					currentKey = {
						method: 'AES-128',
						keyUri: joinPaths(this.rootPath, uri),
						iv,
						keyFormat,
					};
				} else if (method === 'SAMPLE-AES' || method === 'SAMPLE-AES-CTR') {
					const uri = attributes.get('uri');
					if (!uri) {
						throw new Error(`Invalid #EXT-X-KEY: ${method} requires a URI attribute.`);
					}

					const keyFormat = attributes.get('keyformat') ?? 'identity';
					if (keyFormat === 'identity') {
						throw new Error(
							'For SAMPLE-AES and SAMPLE-AES-CTR encryption, the \'identity\' KEYFORMAT is not'
							+ ' supported. If you think this format should be supported, please raise an issue.',
						);
					}

					let psshBox: PsshBox | null = null;
					if (BASE64_DATA_URI_REGEX.test(uri)) {
						const commaIndex = uri.indexOf(',');
						const bytes = base64ToBytes(uri.slice(commaIndex + 1));

						if (
							bytes.length >= 8
							&& bytes[4] === 0x70
							&& bytes[5] === 0x73
							&& bytes[6] === 0x73
							&& bytes[7] === 0x68
						) {
							const size = toDataView(bytes).getUint32(0);
							psshBox = parsePsshBoxContents(bytes.subarray(8, Math.min(size, bytes.length)));
						}
					}

					currentKey = {
						method,
						psshBox,
					};
				} else {
					throw new Error(
						`Unsupported encryption method '${method}'. If you think this method should be supported,`
						+ ` please raise an issue.`,
					);
				}
			} else if (line.startsWith(TAG_MEDIA_SEQUENCE)) {
				const value = line.slice(TAG_MEDIA_SEQUENCE.length);
				const number = Number(value);

				if (!Number.isSafeInteger(number) || number < 0) {
					throw new Error(`Invalid EXT-X-MEDIA-SEQUENCE value '${value}'.`);
				}

				playlistFirstSequenceNumber = number;
				setNextSequenceNumber(number);
			} else if (line.startsWith(TAG_BYTERANGE)) {
				const parsed = parseByteRange(line.slice(TAG_BYTERANGE.length));
				if (parsed.offset === null) {
					if (lastByteRangeEnd === null) {
						throw new Error(
							'Invalid M3U8 file; #EXT-X-BYTERANGE without offset requires a previous byte range.',
						);
					}
					parsed.offset = lastByteRangeEnd;
				}

				nextByteRange = parsed as { length: number; offset: number };
				lastByteRangeEnd = parsed.offset + parsed.length;
			} else if (line.startsWith(TAG_PROGRAM_DATE_TIME)) {
				if (prevLastSegment) {
					// No need to spend effort parsing dates if we're gonna discard it anyway. Also would be wrong to do
					// the segment shifting!
					continue;
				}

				const dateTime = line.slice(TAG_PROGRAM_DATE_TIME.length);
				const dateTimeMs = Date.parse(dateTime);

				if (!Number.isFinite(dateTimeMs)) {
					continue;
				}

				const dateTimeSeconds = dateTimeMs / 1000;
				if (lastProgramDateTimeSeconds === dateTimeSeconds && !gapRecoveryPdtPending) {
					continue;
				}

				let extrapolateFromIndex: number | null = null;
				if (gapRecoveryPdtPending) {
					// Only extrapolate the segments added during this reload, not segments from earlier reloads
					extrapolateFromIndex = firstNewSegmentIndex;
					gapRecoveryPdtPending = false;
				} else if (lastProgramDateTimeSeconds === null && this.segments.length > 0) {
					// "If the first EXT-X-PROGRAM-DATE-TIME tag in a Playlist appears after
					// one or more Media Segment URIs, the client SHOULD extrapolate
					// backward from that tag (using EXTINF durations and/or media
					// timestamps) to associate dates with those segments."
					extrapolateFromIndex = 0;
				}

				if (extrapolateFromIndex !== null && extrapolateFromIndex < this.segments.length) {
					const offset = dateTimeSeconds - accumulatedTime;

					for (let j = extrapolateFromIndex; j < this.segments.length; j++) {
						const segment = this.segments[j]!;
						segment.unixEpochTimestamp = segment.timestamp + offset;
						if (offsetTimestampsByDateTime) {
							segment.timestamp = segment.unixEpochTimestamp;
						}
					}
				}

				lastProgramDateTimeSeconds = dateTimeSeconds;
				accumulatedUnixTime = dateTimeSeconds;

				if (offsetTimestampsByDateTime) {
					accumulatedTime = dateTimeSeconds; // Snap the accumulated time into Unix space
				}
			} else if (line === TAG_DISCONTINUITY) {
				currentFirstSegment = null;
				// Counted even for known segments since the discontinuity number is absolute, derived from the
				// playlist's discontinuity sequence
				nextDiscontinuityNumber++;
				// Note: the init segment is not reset; the #EXT-X-MAP statement simply lasts until the next
				// #EXT-X-MAP statement.
			} else if (line.startsWith(TAG_DISCONTINUITY_SEQUENCE)) {
				const value = line.slice(TAG_DISCONTINUITY_SEQUENCE.length);
				const number = Number(value);

				if (!Number.isSafeInteger(number) || number < 0) {
					throw new Error(`Invalid EXT-X-DISCONTINUITY-SEQUENCE value '${value}'.`);
				}

				nextDiscontinuityNumber = number;
			} else if (line.startsWith(TAG_TARGETDURATION)) {
				const value = line.slice(TAG_TARGETDURATION.length);
				const duration = Number(value);

				if (!Number.isFinite(duration) || duration < 0 || duration > MAX_DURATION) {
					throw new Error(`Invalid EXT-X-TARGETDURATION value '${value}'.`);
				}

				this.refreshInterval = clamp(duration, 0.5, 3600); // Clamped for safety
			} else if (line === TAG_I_FRAMES_ONLY) {
				this.hasOnlyKeyPackets = true;
			} else if (line === TAG_ENDLIST) {
				this.streamHasEnded = true;
				break; // No need to keep reading after this
			} else if (line.startsWith(TAG_PLAYLIST_TYPE)) {
				const type = line.slice(TAG_PLAYLIST_TYPE.length).toLowerCase();

				if (type === 'vod') {
					// A VOD playlist cannot be updated per spec so we can be sure the stream has ended
					this.streamHasEnded = true;
				}

				if (type === 'vod' || type === 'event') {
					// Per spec, neither can have segments removed
					this.neverRemovesSegments = true;
				}
			}
		}

		if (!headerRead) {
			throw new Error('Invalid M3U8 file; no #EXTM3U header.');
		}

		if (!this.neverRemovesSegments) {
			let firstAvailableIndex = this.firstAvailableSegmentIndex;
			while (firstAvailableIndex < this.segments.length) {
				const segment = this.segments[firstAvailableIndex]!;
				if (segment.sequenceNumber === null || segment.sequenceNumber >= playlistFirstSequenceNumber) {
					break;
				}

				firstAvailableIndex++;
			}

			this.firstAvailableSegmentIndex = firstAvailableIndex;
		}
	}

	async getFirstSegment() {
		if (this.firstAvailableSegmentIndex >= this.segments.length && !this.streamHasEnded) {
			await this.runUpdateSegments();
		}

		return this.segments[this.firstAvailableSegmentIndex] ?? null;
	}

	async getSegmentAt(timestamp: number, options: SegmentRetrievalOptions) {
		if (
			this.firstAvailableSegmentIndex >= this.segments.length
			&& !this.streamHasEnded
			&& !(options.skipLiveWait && this.getRemainingWaitTimeMs() > 0)
		) {
			await this.runUpdateSegments();
		}

		const playlistTimestamp = timestamp - (this.learnedSegmentTimestampOffset ?? 0);

		// If we're skipping the live wait BUT there's no wait time, we're actually not lazy for the first iteration
		let isLazy = !!options.skipLiveWait && this.getRemainingWaitTimeMs() > 0;

		while (true) {
			let index = binarySearchLessOrEqual(this.segments, playlistTimestamp, x => x.timestamp);
			if (index === -1) {
				return null;
			}

			if (index < this.firstAvailableSegmentIndex) {
				if (this.firstAvailableSegmentIndex >= this.segments.length) {
					return null;
				}

				index = this.firstAvailableSegmentIndex;
			}

			if (index < this.segments.length - 1 || this.streamHasEnded || isLazy) {
				return this.segments[index]!;
			}

			const segment = this.segments[index]!;
			if (playlistTimestamp < segment.timestamp + segment.duration) {
				return segment;
			}

			await this.runUpdateSegments();

			if (options.skipLiveWait) {
				isLazy = true; // Definitely lazy in the next iteration
			}
		}
	}

	async getNextSegment(segment: Segment, options: SegmentRetrievalOptions) {
		const index = (segment as HlsSegment).index;
		assert(index !== -1);

		let nextIndex = Math.max(index + 1, this.firstAvailableSegmentIndex);

		// If we're skipping the live wait BUT there's no wait time, we're actually not lazy for the first iteration
		let isLazy = !!options.skipLiveWait && this.getRemainingWaitTimeMs() > 0;

		while (true) {
			if (nextIndex < this.segments.length) {
				return this.segments[nextIndex]!;
			}

			if (this.streamHasEnded || isLazy) {
				return null;
			}

			await this.runUpdateSegments();
			nextIndex = Math.max(nextIndex, this.firstAvailableSegmentIndex);

			if (options.skipLiveWait) {
				isLazy = true; // Definitely lazy in the next iteration
			}
		}
	}

	async getPreviousSegment(segment: Segment) {
		const index = (segment as HlsSegment).index;
		assert(index !== -1);

		if (index - 1 < this.firstAvailableSegmentIndex) {
			return null;
		}

		return this.segments[index - 1] ?? null;
	}

	getInputForSegment(segment: Segment): Input {
		const hlsSegment = segment as HlsSegment;

		const cacheEntry = this.inputCache.find(x => x.segment === hlsSegment);
		if (cacheEntry) {
			cacheEntry.age = this.nextInputCacheAge++;
			return cacheEntry.input;
		}

		let initInput: Input | null = null;
		if (hlsSegment.initSegment) {
			initInput = this.getInputForSegment(hlsSegment.initSegment);

			// Fetch the init input's data immediately to avoid the serial request chain of first having to go through
			// the segment before the init section is even requested. Reduces latency.
			void initInput.getTracks().catch(() => {});
		} else if (hlsSegment.firstSegment) {
			// Don't prefetch this one. It's only needed in rare cases, like MPEG-TS segments that are missing media
			// initialization, so it's not generally worth it to prefetch this.
			initInput = this.getInputForSegment(hlsSegment.firstSegment);
		}

		const formatOptions: InputFormatOptions = {
			...this.input._formatOptions,
			isobmff: {
				...this.input._formatOptions.isobmff,
				// Intercept calls to resolveKeyId to inject our psshBox knowledge into it
				resolveKeyId: this.input._formatOptions.isobmff?.resolveKeyId && ((options) => {
					if (
						!hlsSegment.encryption
						|| !(
							hlsSegment.encryption.method === 'SAMPLE-AES'
							|| hlsSegment.encryption.method === 'SAMPLE-AES-CTR'
						)
						|| !hlsSegment.encryption.psshBox
					) {
						return this.input._formatOptions.isobmff!.resolveKeyId!(options);
					}

					let psshBoxes = options.psshBoxes;
					const { psshBox } = hlsSegment.encryption;

					if (
						(psshBox.keyIds === null || psshBox.keyIds.includes(options.keyId))
						&& !psshBoxes.some(x => psshBoxesAreEqual(x, psshBox))
					) {
						psshBoxes = [...psshBoxes, psshBox];
					}

					return this.input._formatOptions.isobmff!.resolveKeyId!({ ...options, psshBoxes });
				}),
			},
		};

		const input = new Input({
			source: new CustomPathedSource(
				hlsSegment.location.path,
				async (request) => {
					assert(request.isRoot); // Shouldn't fail since we don't allow recursive HLS

					const proxiedRequest: SourceRequest = {
						...request,
						isRoot: false,
					};

					let ref: SourceRef;
					const needsSlice = hlsSegment.location.offset > 0 || hlsSegment.location.length !== null;

					if (
						!hlsSegment.encryption
						|| hlsSegment.encryption.method === 'SAMPLE-AES'
						|| hlsSegment.encryption.method === 'SAMPLE-AES-CTR'
					) {
						ref = await this.input._getSourceCached(proxiedRequest);

						if (needsSlice) {
							const slice = ref.source.slice(
								hlsSegment.location.offset,
								hlsSegment.location.length ?? undefined,
							);
							const sliceRef = slice.ref();
							ref.free();
							ref = sliceRef;
						}
					} else if (hlsSegment.encryption.method === 'AES-128') {
						const encryption = hlsSegment.encryption;
						assert(encryption.iv);

						let ciphertextRef = await this.input._getSourceCached(proxiedRequest);
						if (needsSlice) {
							// Slice before decrypting
							const slice = ciphertextRef.source.slice(
								hlsSegment.location.offset,
								hlsSegment.location.length ?? undefined,
							);
							const sliceRef = slice.ref();
							ciphertextRef.free();
							ciphertextRef = sliceRef;
						}

						const ciphertextReader = new Reader(ciphertextRef.source);

						const stream = createAes128CbcDecryptStream(ciphertextReader, async () => {
							using keyRef = await this.input._getSourceCached(
								{ path: encryption.keyUri, isRoot: false },
								ENCRYPTION_KEY_CACHE_GROUP,
							);
							const keyReader = new Reader(keyRef.source);
							const keySlice = await keyReader.requestSlice(0, AES_128_BLOCK_SIZE);
							if (!keySlice) {
								throw new Error('Invalid AES-128 key; expected at least 16 bytes of data.');
							}
							const key = readBytes(keySlice, AES_128_BLOCK_SIZE);

							return { key, iv: encryption.iv! };
						}, () => {
							ciphertextRef.free();
						});

						ref = new ReadableStreamSource(stream).ref();
					} else {
						assert(false);
					}

					return ref;
				},
			),
			// Do not allow recursive HLS. Cool on paper, but allows for nasty infinite-depth request trees.
			formats: this.input._formats.filter(x => !(x instanceof HlsInputFormat)),
			initInput: initInput ?? undefined,
			formatOptions,
		});

		input._onFormatDetermined = (format) => {
			if (
				(hlsSegment.encryption?.method === 'SAMPLE-AES' || hlsSegment.encryption?.method === 'SAMPLE-AES-CTR')
				&& !format._isIsobmff
			) {
				// These methods can also be used for formats such as MPEG-TS
				// eslint-disable-next-line @stylistic/max-len
				// (see https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/HLS_Sample_Encryption/Encryption/Encryption.html)
				// but we don't support them there yet, so instead of silently decrypting nothing, we throw an error.
				throw new Error(
					'The SAMPLE-AES and SAMPLE-AES-CTR encryption methods are currently only supported for'
					+ ' ISOBMFF files.',
				);
			}
		};

		this.inputCache.push({
			segment: hlsSegment,
			input,
			age: this.nextInputCacheAge++,
		});

		const MAX_INPUT_CACHE_SIZE = 4;
		if (this.inputCache.length > MAX_INPUT_CACHE_SIZE) {
			const minAgeIndex = arrayArgmin(this.inputCache, x => x.age);
			assert(minAgeIndex !== -1);
			this.inputCache.splice(minAgeIndex, 1);

			// DON'T dispose here; the Input might still be used! The source disposal will happen with GC logic
		}

		return input;
	}

	async getLiveRefreshInterval() {
		if (!this.streamHasEnded && this.getRemainingWaitTimeMs() === 0) {
			await this.runUpdateSegments();
		}

		return this.streamHasEnded ? null : this.refreshInterval;
	}

	getMediaOffsetForDiscontinuity(discontinuityNumber: number) {
		return this.demuxer.getMediaOffsetForDiscontinuity(discontinuityNumber);
	}

	getFirstSegmentTimestampOffset() {
		return this.segmentTimestampOffsetPromise ??= (async () => {
			const referenceSegmentedInput = this.demuxer.getReferenceSegmentedInput();
			if (this === referenceSegmentedInput) {
				return 0;
			}

			const [firstSegment, referenceFirstSegment] = await Promise.all([
				this.getFirstSegment(),
				referenceSegmentedInput.getFirstSegment(),
			]);
			assert(firstSegment);

			// An offset of 0 is only safe (= close enough) if we start at the same point as the reference: either both
			// of us list all segments since the presentation's start, or both of us are on date-time-based timelines
			if (
				referenceFirstSegment
				&& (
					(this.listsAllSegments() && referenceSegmentedInput.listsAllSegments())
					|| (
						firstSegment.unixEpochTimestamp === firstSegment.timestamp
						&& referenceFirstSegment.unixEpochTimestamp === referenceFirstSegment.timestamp
					)
				)
			) {
				return 0;
			}

			// Otherwise, we must fetch the actual media timestamp of the first segment to properly deduce the offset
			// that we need

			const input = this.getInputForSegment(firstSegment);
			// Kick this off early so it runs in parallel to loading our own media
			void this.getMediaOffsetForDiscontinuity(firstSegment.discontinuityNumber).catch(() => {});

			if (await this.getRawTimestampOffset(input) === null) {
				return 0;
			}

			const firstTimestamp = await getReferenceFirstTimestamp(input);
			if (firstTimestamp === null) {
				throw new Error('The playlist\'s first segment contains no media.');
			}

			const mediaOffset = await this.getMediaOffset(firstSegment, input);
			const offset = firstTimestamp + mediaOffset - firstSegment.timestamp;

			// Set it if it isn't already
			this.learnedSegmentTimestampOffset ??= offset;

			return offset;
		})();
	}

	listsAllSegments() {
		return this.segments[0]!.sequenceNumber === 0 || this.neverRemovesSegments;
	}

	override isSegmentAvailable(segment: Segment) {
		return this.segments[(segment as HlsSegment).index] === segment
			&& (segment as HlsSegment).index >= this.firstAvailableSegmentIndex;
	}

	async getRawTimestampOffset(input: Input) {
		const format = await input.getFormat();
		if (format.supportsTimestampedMediaData) {
			return 0;
		}

		// Packed audio has the timestamp of its first sample in an ID3 PRIV frame (RFC 8216, Section 3.4)
		const tags = await input.getMetadataTags();
		const priv = tags.raw?.['PRIV'];

		for (const frame of toArray(priv)) {
			if (
				!(frame instanceof Uint8Array)
				|| frame.length !== TIMESTAMP_PRIV_OWNER.length + 1 + 8
				|| textDecoder.decode(frame.subarray(0, TIMESTAMP_PRIV_OWNER.length)) !== TIMESTAMP_PRIV_OWNER
				|| frame[TIMESTAMP_PRIV_OWNER.length] !== 0
			) {
				continue;
			}

			// A 33-bit MPEG-TS timestamp but stored as a big-endian 64-bit number
			const view = toDataView(frame);
			const timestampHigh = view.getUint32(TIMESTAMP_PRIV_OWNER.length + 1);
			const timestampLow = view.getUint32(TIMESTAMP_PRIV_OWNER.length + 5);
			if (timestampHigh > 1) {
				continue;
			}

			const timestamp = 2 ** 32 * timestampHigh + timestampLow;
			const privTimestamp = normalizeWrappedTimestamp(timestamp, createTimestampWrapInfo(timestamp))
				/ MPEG_TS_TIMESCALE;

			// The PRIV timestamp is that of the first packet
			return privTimestamp - await input.getFirstTimestamp();
		}

		return null;
	}

	getTimestampWrapPeriod() {
		return TIMESTAMP_MODULUS / MPEG_TS_TIMESCALE;
	}
}
