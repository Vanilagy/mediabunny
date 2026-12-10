/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { FlacBlockType, readVorbisComments } from '../codec-data';
import { Demuxer } from '../demuxer';
import { Input } from '../input';
import { InputAudioTrackBacking } from '../input-track';
import { PacketRetrievalOptions } from '../media-sink';
import {
	assert,
	AsyncMutex,
	binarySearchLessOrEqual,
	isThenable,
	last,
	roundIfAlmostInteger,
	textDecoder,
	UNDETERMINED_LANGUAGE,
} from '../misc';
import { EncodedPacket, PLACEHOLDER_DATA } from '../packet';
import {
	FileSlice,
	readBytes,
	Reader,
	readU24Be,
	readU32Be,
	readU64Be,
	readU8,
} from '../reader';
import { DEFAULT_TRACK_DISPOSITION, MetadataTags } from '../metadata';
import {
	calculateCrc8,
	readBlockSize,
	getBlockSizeOrUncommon,
	readCodedNumber,
	readSampleRate,
	getSampleRateOrUncommon,
} from './flac-misc';
import { Bitstream } from '../../shared/bitstream';
import { ID3_V2_HEADER_SIZE, parseId3V2Tag, readId3V2Header } from '../id3';
import { ReadableStreamSource } from '../source';

type FlacAudioInfo = {
	numberOfChannels: number;
	sampleRate: number;
	totalSamples: number;
	minimumBlockSize: number;
	maximumBlockSize: number;
	minimumFrameSize: number;
	maximumFrameSize: number;
	description: Uint8Array;
};

type Sample = {
	index: number;
	blockOffset: number;
	blockSize: number;
	byteOffset: number;
	byteSize: number;
};

type SampleRun = {
	samples: Sample[]; // Frames that directly follow each other, never empty
	complete: boolean; // Whether all frames up to the next run (or up to the end of the stream) are loaded
};

type SeekPoint = {
	sampleNumber: number;
	byteOffset: number;
};

type NextFlacFrameResult = {
	num: number;
	blockSize: number;
	sampleRate: number;
	size: number;
	isLastFrame: boolean;
};

export class FlacDemuxer extends Demuxer {
	reader: Reader;

	// Sorted. The first run starts with the first frame, the others where seeking jumped to a seek point. Runs are kept
	// apart even once the frames between them are loaded, so that loaded samples never have to be moved.
	sampleRuns: SampleRun[] = [];
	seekPoints: SeekPoint[] = [];

	metadataPromise: Promise<void> | null = null;
	trackBacking: FlacAudioTrackBacking | null = null;
	metadataTags: MetadataTags = {};

	audioInfo: FlacAudioInfo | null = null;
	firstFramePos: number | null = null;
	firstFrameNum: number | null = null;
	blockingBit: number | null = null;

	readingMutex = new AsyncMutex();
	noFrames = false;

	constructor(input: Input) {
		super(input);

		this.reader = input._reader;
	}

	override async getMetadataTags(): Promise<MetadataTags> {
		await this.readMetadata();
		return this.metadataTags;
	}

	async getTrackBackings() {
		await this.readMetadata();
		assert(this.trackBacking);
		return [this.trackBacking];
	}

	async getMimeType() {
		return 'audio/flac';
	}

	async readMetadata() {
		return (this.metadataPromise ??= (async () => {
			// Read all ID3v2 tags at the start of the file
			let currentPos = 0;
			while (true) {
				let headerSlice = this.reader.requestSlice(currentPos, ID3_V2_HEADER_SIZE);
				if (isThenable(headerSlice)) headerSlice = await headerSlice;

				if (!headerSlice) {
					break;
				}

				const id3V2Header = readId3V2Header(headerSlice);
				if (!id3V2Header) {
					break;
				}

				let contentSlice = this.reader.requestSlice(headerSlice.filePos, id3V2Header.size);
				if (isThenable(contentSlice)) contentSlice = await contentSlice;
				assert(contentSlice);

				parseId3V2Tag(contentSlice, id3V2Header, this.metadataTags);

				currentPos = headerSlice.filePos + id3V2Header.size;
			}

			currentPos += 4; // Skip 'fLaC'

			while (
				this.reader.fileSize === null
				|| currentPos < this.reader.fileSize
			) {
				let sizeSlice = this.reader.requestSlice(currentPos, 4);
				if (isThenable(sizeSlice)) sizeSlice = await sizeSlice;
				currentPos += 4;

				if (sizeSlice === null) {
					throw new Error(
						`Metadata block at position ${currentPos} is too small! Corrupted file.`,
					);
				}

				assert(sizeSlice);

				const byte = readU8(sizeSlice); // first bit: isLastMetadata, remaining 7 bits: metaBlockType
				const size = readU24Be(sizeSlice);
				const isLastMetadata = (byte & 0x80) !== 0;
				const metaBlockType = byte & 0x7f;

				switch (metaBlockType) {
					case FlacBlockType.STREAMINFO: {
						// Parse streaminfo block
						// https://www.rfc-editor.org/rfc/rfc9639.html#section-8.2
						if (size < 34) {
							throw new Error(`StreamInfo block at position ${currentPos} is too small! Corrupted file.`);
						}

						let streamInfoBlock = this.reader.requestSlice(
							currentPos,
							size,
						);
						if (isThenable(streamInfoBlock)) streamInfoBlock = await streamInfoBlock;

						if (streamInfoBlock === null) {
							throw new Error(
								`StreamInfo block at position ${currentPos} is too small! Corrupted file.`,
							);
						}

						const streamInfoBytes = readBytes(streamInfoBlock, 34);
						const bitstream = new Bitstream(streamInfoBytes);

						const minimumBlockSize = bitstream.readBits(16);
						const maximumBlockSize = bitstream.readBits(16);
						const minimumFrameSize = bitstream.readBits(24);
						const maximumFrameSize = bitstream.readBits(24);

						const sampleRate = bitstream.readBits(20);
						if (sampleRate === 0) {
							throw new Error('Invalid StreamInfo block: sample rate is 0. Corrupted file.');
						}

						const numberOfChannels = bitstream.readBits(3) + 1;
						bitstream.readBits(5); // bitsPerSample - 1
						const totalSamples = bitstream.readBits(36);

						// https://www.w3.org/TR/webcodecs-flac-codec-registration/#audiodecoderconfig-description
						// description is required, and has to be the following:
						// 1. The bytes 0x66 0x4C 0x61 0x43 ("fLaC" in ASCII)
						// 2. A metadata block (called the STREAMINFO block) as described in section 7 of [FLAC]
						// 3. Optionally (sic) other metadata blocks, that are not used by the specification

						bitstream.skipBits(16 * 8); // md5 hash

						const description = new Uint8Array(42);
						// 1. "fLaC"
						description.set(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), 0);
						// 2. STREAMINFO block
						description.set(new Uint8Array([128, 0, 0, 34]), 4);
						// 3. Other metadata blocks
						description.set(streamInfoBytes, 8);

						this.audioInfo = {
							numberOfChannels,
							sampleRate,
							totalSamples,
							minimumBlockSize,
							maximumBlockSize,
							minimumFrameSize,
							maximumFrameSize,
							description,
						};

						this.trackBacking = new FlacAudioTrackBacking(this);
						break;
					}
					case FlacBlockType.SEEKTABLE: {
						// Like the Ogg demuxer's bisection, seek points are only used when we can read anywhere in the
						// file (ReadableStreamSource knows its size once the stream has ended, but may have evicted the
						// bytes by then). They're also only used for fixed block size streams, where a frame's number
						// gives its exact index and sample offset, the same as reading all frames before it would.
						if (
							!this.audioInfo
							|| this.audioInfo.minimumBlockSize !== this.audioInfo.maximumBlockSize
							|| this.reader.fileSize === null
							|| this.reader.source instanceof ReadableStreamSource
						) {
							break;
						}

						// Parse seektable block
						// https://www.rfc-editor.org/rfc/rfc9639.html#name-seektable
						let seekTableBlock = this.reader.requestSlice(currentPos, size);
						if (isThenable(seekTableBlock)) seekTableBlock = await seekTableBlock;

						for (let i = 0; seekTableBlock && i < Math.floor(size / 18); i++) {
							const sampleNumber = readU64Be(seekTableBlock);
							const byteOffset = readU64Be(seekTableBlock); // Relative to the first frame
							seekTableBlock.skip(2); // Number of samples in the target frame

							// Skip placeholder points (sample number 0xFFFFFFFFFFFFFFFF) and points that aren't sorted
							const lastSeekPoint = this.seekPoints[this.seekPoints.length - 1];
							if (
								Number.isSafeInteger(sampleNumber)
								&& (!lastSeekPoint || (
									sampleNumber > lastSeekPoint.sampleNumber && byteOffset > lastSeekPoint.byteOffset
								))
							) {
								this.seekPoints.push({ sampleNumber, byteOffset });
							}
						}

						break;
					}
					case FlacBlockType.VORBIS_COMMENT: {
						// Parse vorbis comment block
						// https://www.rfc-editor.org/rfc/rfc9639.html#name-vorbis-comment
						let vorbisCommentBlock = this.reader.requestSlice(
							currentPos,
							size,
						);
						if (isThenable(vorbisCommentBlock)) vorbisCommentBlock = await vorbisCommentBlock;

						if (!vorbisCommentBlock) {
							throw new Error(
								`Vorbis comment block at position ${currentPos} exceeds the file. Corrupted file.`,
							);
						}

						readVorbisComments(
							readBytes(vorbisCommentBlock, size),
							this.metadataTags,
						);

						break;
					}
					case FlacBlockType.PICTURE: {
						// Parse picture block
						// https://www.rfc-editor.org/rfc/rfc9639.html#name-picture
						let pictureBlock = this.reader.requestSlice(
							currentPos,
							size,
						);
						if (isThenable(pictureBlock)) pictureBlock = await pictureBlock;

						if (!pictureBlock) {
							throw new Error(
								`Picture block at position ${currentPos} exceeds the file. Corrupted file.`,
							);
						}

						try {
							const pictureType = readU32Be(pictureBlock);
							const mediaTypeLength = readU32Be(pictureBlock);
							const mediaType = textDecoder.decode(
								readBytes(pictureBlock, mediaTypeLength),
							);
							const descriptionLength = readU32Be(pictureBlock);
							const description = textDecoder.decode(
								readBytes(pictureBlock, descriptionLength),
							);
							// Skip width, height, color depth, number of indexed colors
							pictureBlock.skip(4 + 4 + 4 + 4);
							const dataLength = readU32Be(pictureBlock);
							const data = readBytes(pictureBlock, dataLength);

							this.metadataTags.images ??= [];
							this.metadataTags.images.push({
								data,
								mimeType: mediaType,
								// https://www.rfc-editor.org/rfc/rfc9639.html#table13
								kind:
									pictureType === 3
										? 'coverFront'
										: pictureType === 4
											? 'coverBack'
											: 'unknown',
								description,
							});
						} catch {
							// The lengths inside the block are off, so it's a malformed picture; let's just skip it
						}
						break;
					}
					default:
						break;
				}
				currentPos += size;

				if (isLastMetadata) {
					break;
				}
			}

			// Even if no block was flagged as the last one, the audio frames come after the metadata
			this.firstFramePos = currentPos;

			if (!this.audioInfo) {
				throw new Error('Missing STREAMINFO metadata block! Corrupted FLAC file.');
			}

			const { totalSamples } = this.audioInfo;
			const fileSize = this.reader.fileSize ?? 0; // Known if there are seek points
			this.seekPoints = this.seekPoints
				.map(x => ({ sampleNumber: x.sampleNumber, byteOffset: currentPos + x.byteOffset }))
				.filter(x => (totalSamples === 0 || x.sampleNumber < totalSamples) && x.byteOffset < fileSize);
		})());
	}

	async readNextFlacFrame(startPos: number, endPos: number | null): Promise<NextFlacFrameResult | null> {
		assert(this.audioInfo);
		// we expect that there are at least `minimumFrameSize` bytes left in the file

		// Ideally we also want to validate the next header is valid
		// to throw out an accidental sync word

		// The shortest valid FLAC header I can think of, based off the code
		// of readFlacFrameHeader:
		// 4 bytes used for bitstream from syncword to bit depth
		// 1 byte coded number
		// (uncommon values, no bytes read)
		// 1 byte crc
		// --> 6 bytes
		const minimumHeaderLength = 6;
		// If we read everything in readFlacFrameHeader, we read 16 bytes
		const maximumHeaderLength = 16;

		// The shortest valid FLAC frame per RFC 9639:
		// 6 bytes header (see minimumHeaderLength above)
		// 2 bytes subframe (constant subframe with minimum bit depth,
		//   padded to byte boundary)
		// 2 bytes footer (CRC-16)
		// --> 10 bytes
		const minimumFrameLength = 10;

		// The longest valid FLAC frame per RFC 9639:
		// https://www.rfc-editor.org/rfc/rfc9639.html#name-prediction
		// https://www.rfc-editor.org/rfc/rfc9639.html#name-frame-structure
		// maximumBlockSize * numberOfChannels * 4 bytes (max 32 bps verbatim)
		// + 16 bytes header (see maximumHeaderSize above)
		// + 2 bytes footer (CRC-16)
		const maximumFrameLength = this.audioInfo.maximumBlockSize
			* this.audioInfo.numberOfChannels
			* 4
			+ maximumHeaderLength
			+ 2;

		// Per RFC 9639, a value of 0 means "unknown" for frame sizes.
		const effectiveMinFrameSize = this.audioInfo.minimumFrameSize || minimumFrameLength;
		const effectiveMaxFrameSize = this.audioInfo.maximumFrameSize || maximumFrameLength;

		const maximumSliceLength
			= effectiveMaxFrameSize + maximumHeaderLength;

		const slice = await this.reader.requestSliceRange(
			startPos,
			minimumHeaderLength,
			maximumSliceLength,
		);

		if (!slice) {
			return null;
		}

		const frameHeader = this.readFlacFrameHeader(slice);

		if (!frameHeader) {
			return null;
		}

		// We don't know exactly how long the packet is, we only know the `minimumFrameSize` and `maximumFrameSize`
		// The packet is over if the next 2 bytes are the sync word followed by a valid header
		// or the end of the file is reached

		// The next sync word is expected at earliest when `minimumFrameSize` is reached,
		// we can skip over anything before that
		slice.filePos = startPos + effectiveMinFrameSize;

		while (true) {
			// Reached the next frame that's already loaded, packet is over
			if (endPos !== null && slice.filePos >= endPos) {
				return {
					num: frameHeader.num,
					blockSize: frameHeader.blockSize,
					sampleRate: frameHeader.sampleRate,
					size: endPos - startPos,
					isLastFrame: false,
				};
			}

			// Reached end of the file, packet is over
			if (slice.filePos > slice.end - minimumHeaderLength) {
				return {
					num: frameHeader.num,
					blockSize: frameHeader.blockSize,
					sampleRate: frameHeader.sampleRate,
					size: slice.end - startPos,
					isLastFrame: true,
				};
			}

			const nextByte = readU8(slice);
			if (nextByte === 0xff) {
				const positionBeforeReading = slice.filePos;

				const byteAfterNextByte = readU8(slice);

				const expected = this.blockingBit === 1 ? 0b1111_1001 : 0b1111_1000;
				if (byteAfterNextByte !== expected) {
					slice.filePos = positionBeforeReading;
					continue;
				}

				slice.skip(-2);
				const lengthIfNextFlacFrameHeaderIsLegit = slice.filePos - startPos;

				const nextFrameHeader = this.readFlacFrameHeader(slice);

				if (!nextFrameHeader) {
					slice.filePos = positionBeforeReading;
					continue;
				}

				// Ensure the frameOrSampleNum is consecutive.
				// https://github.com/Vanilagy/mediabunny/issues/194
				// Concatenated files that restart their numbering therefore end at the join, which is intended.

				if (this.blockingBit === 0) {
					// Case A: If the stream is fixed block size, this is the frame number, which increments by 1
					if (nextFrameHeader.num - frameHeader.num !== 1) {
						slice.filePos = positionBeforeReading;
						continue;
					}
				} else {
					// Case B: If the stream is variable block size, this is the sample number, which increments by
					// amount of samples in a frame.
					if (nextFrameHeader.num - frameHeader.num !== frameHeader.blockSize) {
						slice.filePos = positionBeforeReading;
						continue;
					}
				}

				return {
					num: frameHeader.num,
					blockSize: frameHeader.blockSize,
					sampleRate: frameHeader.sampleRate,
					size: lengthIfNextFlacFrameHeaderIsLegit,
					isLastFrame: false,
				};
			}
		}
	}

	readFlacFrameHeader(slice: FileSlice) {
		// In this function, generally it is not safe to throw errors.
		// We might end up here because we stumbled upon a syncword,
		// but the data might not actually be a FLAC frame, it might be random bitstream
		// data, in that case we should return null and continue.

		const startOffset = slice.filePos;

		// https://www.rfc-editor.org/rfc/rfc9639.html#section-9.1
		// Each frame MUST start on a byte boundary and start with the 15-bit frame
		// sync code 0b111111111111100. Following the sync code is the blocking strategy
		// bit, which MUST NOT change during the audio stream.
		const bytes = readBytes(slice, 4);
		const bitstream = new Bitstream(bytes);

		const bits = bitstream.readBits(15);
		if (bits !== 0b111111111111100) {
			// This cannot be a valid FLAC frame, must start with the syncword
			return null;
		}

		const blockingBit = bitstream.readBits(1);
		if (this.blockingBit !== null && blockingBit !== this.blockingBit) {
			// This cannot be a valid FLAC frame, the blocking strategy changed
			return null;
		}

		const blockSizeOrUncommon = getBlockSizeOrUncommon(bitstream.readBits(4));
		if (!blockSizeOrUncommon) {
			// This cannot be a valid FLAC frame, the syncword was just coincidental
			return null;
		}
		assert(this.audioInfo);
		const sampleRateOrUncommon = getSampleRateOrUncommon(
			bitstream.readBits(4),
			this.audioInfo.sampleRate,
		);
		if (!sampleRateOrUncommon) {
			// This cannot be a valid FLAC frame, the syncword was just coincidental
			return null;
		}

		bitstream.readBits(4); // channel count
		bitstream.readBits(3); // bit depth
		const reservedZero = bitstream.readBits(1); // reserved zero

		if (reservedZero !== 0) {
			// This cannot be a valid FLAC frame, the syncword was just coincidental
			return null;
		}

		// Callers guarantee the minimum header length, but the rest depends on the fields, so let's make sure it's
		// actually there. The number of leading ones in the coded number's first byte gives its length.
		const codedNumberFirstByte = readU8(slice);
		slice.skip(-1);
		const codedNumberLength = Math.max(Math.clz32(~codedNumberFirstByte << 24), 1);
		const headerLength = 4
			+ codedNumberLength
			+ (blockSizeOrUncommon === 'uncommon-u16' ? 2 : blockSizeOrUncommon === 'uncommon-u8' ? 1 : 0)
			+ (sampleRateOrUncommon === 'uncommon-u8' ? 1 : typeof sampleRateOrUncommon === 'number' ? 0 : 2)
			+ 1; // CRC
		if (startOffset + headerLength > slice.end) {
			return null; // Cut off by the end of the file
		}

		const num = readCodedNumber(slice);
		const blockSize = readBlockSize(slice, blockSizeOrUncommon);

		const sampleRate = readSampleRate(slice, sampleRateOrUncommon);
		if (sampleRate === null) {
			// This cannot be a valid FLAC frame, the syncword was just coincidental
			return null;
		}

		if (sampleRate !== this.audioInfo.sampleRate) {
			// This cannot be a valid FLAC frame, the sample rate is not the same as in the stream info
			return null;
		}

		const size = slice.filePos - startOffset;
		const crc = readU8(slice);

		slice.skip(-size);
		slice.skip(-1);
		const crcCalculated = calculateCrc8(readBytes(slice, size));

		if (crc !== crcCalculated) {
			// Maybe this wasn't a FLAC frame at all, the syncword was just coincidentally
			// in the bitstream
			return null;
		}

		// Only a legit frame gets to determine the blocking strategy
		this.blockingBit = blockingBit;

		return { num, blockSize, sampleRate };
	}

	/**
	 * Loads the frame following the run at `runIndex` (-1 for the first frame). If `targetBlockOffset` is given and
	 * there's a seek point between the two, jumps to that seek point instead and starts a new run there.
	 */
	async advanceReader(runIndex: number, targetBlockOffset: number | null = null) {
		await this.readMetadata();
		assert(this.firstFramePos !== null);
		assert(this.audioInfo);

		const run = this.sampleRuns[runIndex];
		const prevSample = run && last(run.samples)!;
		let startPos = this.firstFramePos;
		let blockOffset = 0;
		let index = 0;
		if (prevSample) {
			startPos = prevSample.byteOffset + prevSample.byteSize;
			blockOffset = prevSample.blockOffset + prevSample.blockSize;
			index = prevSample.index + 1;
		}

		// A frame never reaches into the next run. In a valid stream, it ends there anyway, and in a broken one, this
		// keeps the packets already returned from the next run valid.
		const nextRun = this.sampleRuns[runIndex + 1];
		const endPos = nextRun ? nextRun.samples[0]!.byteOffset : null;

		// Seek points are only kept for eligible streams (see readMetadata), and need frames numbered by frame
		let seekPointIndex = -1;
		if (run && targetBlockOffset !== null && this.blockingBit === 0) {
			seekPointIndex = binarySearchLessOrEqual(this.seekPoints, targetBlockOffset, x => x.sampleNumber);
			const seekPoint = this.seekPoints[seekPointIndex];

			if (
				seekPoint
				&& seekPoint.sampleNumber > blockOffset
				&& seekPoint.byteOffset > startPos
				&& (endPos === null || seekPoint.byteOffset < endPos)
			) {
				startPos = seekPoint.byteOffset;
				blockOffset = seekPoint.sampleNumber;
				index = seekPoint.sampleNumber / this.audioInfo.maximumBlockSize;
			} else {
				seekPointIndex = -1;
			}
		}

		const frame = await this.readNextFlacFrame(startPos, endPos);

		if (seekPointIndex !== -1) {
			assert(this.firstFrameNum !== null);

			if (!frame || frame.num - this.firstFrameNum !== index) {
				// The seek point doesn't lead to the frame it claims to, so drop it. The caller will then try the
				// previous seek point, or end up reading the frames one by one.
				this.seekPoints.splice(seekPointIndex, 1);
				return;
			}
		} else if (!frame) {
			// Unexpected case, failed to read next FLAC frame
			// handling gracefully
			if (run) {
				run.complete = true;
			} else {
				this.noFrames = true;
			}
			return;
		}

		if (!run) {
			this.firstFrameNum = frame.num;
		}

		const sample: Sample = {
			index,
			blockOffset,
			blockSize: frame.blockSize,
			byteOffset: startPos,
			byteSize: frame.size,
		};
		const complete = frame.isLastFrame || startPos + frame.size === endPos;

		if (run && seekPointIndex === -1) {
			run.samples.push(sample);
			run.complete = complete;
		} else {
			this.sampleRuns.splice(runIndex + 1, 0, { samples: [sample], complete });
		}
	}
}

class FlacAudioTrackBacking implements InputAudioTrackBacking {
	constructor(public demuxer: FlacDemuxer) {}

	getType() {
		return 'audio' as const;
	}

	getNumber() {
		return 1;
	}

	getCodec() {
		return 'flac' as const;
	}

	getInternalCodecId(): string | number | Uint8Array | null {
		return null;
	}

	getNumberOfChannels() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.numberOfChannels;
	}

	getSampleRate() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.sampleRate;
	}

	getName(): string | null {
		return null;
	}

	getLanguageCode() {
		return UNDETERMINED_LANGUAGE;
	}

	getTimeResolution() {
		assert(this.demuxer.audioInfo);
		return this.demuxer.audioInfo.sampleRate;
	}

	isRelativeToUnixEpoch() {
		return false;
	}

	getUnixTimeForTimestamp() {
		return null;
	}

	getPairingMask() {
		return 1n;
	}

	getBitrate() {
		return null;
	}

	getAverageBitrate() {
		return null;
	}

	async getDurationFromMetadata() {
		assert(this.demuxer.audioInfo);

		if (this.demuxer.audioInfo.totalSamples === 0) {
			return null;
		}

		return this.demuxer.audioInfo.totalSamples / this.demuxer.audioInfo.sampleRate;
	}

	async getLiveRefreshInterval() {
		return null;
	}

	getDisposition() {
		return {
			...DEFAULT_TRACK_DISPOSITION,
		};
	}

	async getDecoderConfig(): Promise<AudioDecoderConfig | null> {
		assert(this.demuxer.audioInfo);

		return {
			codec: 'flac' as const,
			numberOfChannels: this.demuxer.audioInfo.numberOfChannels,
			sampleRate: this.demuxer.audioInfo.sampleRate,
			description: this.demuxer.audioInfo.description,
		};
	}

	async getPacket(
		timestamp: number,
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		assert(this.demuxer.audioInfo);

		if (timestamp < 0) {
			return null;
		}

		const release = await this.demuxer.readingMutex.acquire();

		try {
			const timestampInSamples = roundIfAlmostInteger(timestamp * this.demuxer.audioInfo.sampleRate);

			while (true) {
				const runs = this.demuxer.sampleRuns;
				const runIndex = binarySearchLessOrEqual(runs, timestampInSamples, x => x.samples[0]!.blockOffset);
				if (runIndex === -1) {
					if (this.demuxer.noFrames) {
						return null; // There are no packets at all
					}

					await this.demuxer.advanceReader(-1);
					continue;
				}

				const run = runs[runIndex]!;
				const sampleIndex = binarySearchLessOrEqual(run.samples, timestampInSamples, x => x.blockOffset);
				const packet = run.samples[sampleIndex]!;
				if (
					packet.blockOffset + packet.blockSize <= timestampInSamples
					&& packet === last(run.samples)
					&& !run.complete
				) {
					await this.demuxer.advanceReader(runIndex, timestampInSamples);
					continue;
				}

				return this.getPacketForSample(packet, options);
			}
		} finally {
			release();
		}
	}

	async getNextPacket(
		packet: EncodedPacket,
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		const release = await this.demuxer.readingMutex.acquire();
		try {
			const runs = this.demuxer.sampleRuns;
			const runIndex = binarySearchLessOrEqual(runs, packet.sequenceNumber, x => x.samples[0]!.index);
			const run = runs[runIndex];
			// Frames in a run follow each other, so the index is just the distance from the run's first frame
			const sampleIndex = run ? packet.sequenceNumber - run.samples[0]!.index : -1;
			if (!run || sampleIndex >= run.samples.length) {
				throw new Error('Packet was not created from this track.');
			}

			// Ensure the next sample exists
			while (sampleIndex === run.samples.length - 1 && !run.complete) {
				await this.demuxer.advanceReader(runIndex);
			}

			return this.getPacketForSample(run.samples[sampleIndex + 1] ?? runs[runIndex + 1]?.samples[0], options);
		} finally {
			release();
		}
	}

	getKeyPacket(
		timestamp: number,
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		return this.getPacket(timestamp, options);
	}

	getNextKeyPacket(
		packet: EncodedPacket,
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		return this.getNextPacket(packet, options);
	}

	async getPacketForSample(
		rawSample: Sample | undefined,
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		if (!rawSample) {
			return null;
		}

		let data: Uint8Array;
		if (options.metadataOnly) {
			data = PLACEHOLDER_DATA;
		} else {
			let slice = this.demuxer.reader.requestSlice(
				rawSample.byteOffset,
				rawSample.byteSize,
			);
			if (isThenable(slice)) slice = await slice;

			if (!slice) {
				return null; // Data didn't fit into the rest of the file
			}

			data = readBytes(slice, rawSample.byteSize);
		}

		assert(this.demuxer.audioInfo);
		const timestamp = rawSample.blockOffset / this.demuxer.audioInfo.sampleRate;
		const duration = rawSample.blockSize / this.demuxer.audioInfo.sampleRate;
		return new EncodedPacket(
			data,
			'key',
			timestamp,
			duration,
			rawSample.index,
			rawSample.byteSize,
		);
	}

	async getFirstPacket(
		options: PacketRetrievalOptions,
	): Promise<EncodedPacket | null> {
		const release = await this.demuxer.readingMutex.acquire();

		try {
			// Ensure the next sample exists
			while (
				this.demuxer.sampleRuns.length === 0
				&& !this.demuxer.noFrames
			) {
				await this.demuxer.advanceReader(-1);
			}

			return this.getPacketForSample(this.demuxer.sampleRuns[0]?.samples[0], options);
		} finally {
			release();
		}
	}
}
