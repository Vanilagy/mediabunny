/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { validateAudioChunkMetadata } from '../codec';
import { createVorbisComments, FlacBlockType } from '../codec-data';
import {
	assert,
	textEncoder,
	toDataView,
	toUint8Array,
} from '../misc';
import { Muxer } from '../muxer';
import { Output, OutputAudioTrack } from '../output';
import { FlacOutputFormat } from '../output-format';
import { EncodedPacket } from '../packet';
import { FileSlice } from '../reader';
import { AttachedImage, metadataTagsAreEmpty } from '../metadata';
import { Writer } from '../writer';
import {
	calculateCrc8,
	calculateCrc16,
	getSampleRateOrUncommon,
	readSampleRate,
	readBlockSize,
	getBlockSizeOrUncommon,
	readCodedNumber,
} from './flac-misc';
import { Bitstream } from '../../shared/bitstream';

const FLAC_HEADER = /* #__PURE__ */ new Uint8Array([0x66, 0x4c, 0x61, 0x43]); // 'fLaC'
const STREAMINFO_SIZE = 38;
const STREAMINFO_BLOCK_SIZE = 34;
const MAX_METADATA_BLOCK_SIZE = 2 ** 24 - 1;

export class FlacMuxer extends Muxer {
	private writer!: Writer;
	private metadataWritten = false;

	private frameCount = 0;
	private minimumBlockSize = Infinity; // Excluding the last block
	private maximumBlockSize = 0;
	private lastBlockSize: number | null = null;
	private minimumFrameSize = Infinity;
	private maximumFrameSize = 0;
	private totalSamples = 0;

	private sampleRate: number | null = null;
	private channels: number | null = null;
	private bitsPerSample: number | null = null;

	private format: FlacOutputFormat;

	constructor(output: Output, format: FlacOutputFormat) {
		super(output);

		this.format = format;
	}

	async start() {
		const release = await this.mutex.acquire();

		try {
			this.writer = await this.output._getRootWriter(!!this.format._options.appendOnly);
			this.writer.write(FLAC_HEADER);

			// If the track already tells us what the stream looks like, we can pin the stream info down right now
			const track = this.output.tracks[0];
			assert(track?.isAudioTrack());

			if (track.metadata.decoderConfig) {
				validateAudioChunkMetadata({ decoderConfig: track.metadata.decoderConfig }, track.source._codec);
				this.applyDecoderConfig(track.metadata.decoderConfig);
			}
		} finally {
			release();
		}
	}

	applyDecoderConfig(decoderConfig: AudioDecoderConfig) {
		assert(decoderConfig.description);

		this.sampleRate = decoderConfig.sampleRate;
		this.channels = decoderConfig.numberOfChannels;

		const descriptionBitstream = new Bitstream(
			toUint8Array(decoderConfig.description),
		);
		// skip 'fLaC' + block size + frame size + sample rate + number of channels
		// See demuxer for the exact structure
		descriptionBitstream.skipBits(103 + 64);
		this.bitsPerSample = descriptionBitstream.readBits(5) + 1;

		if (this.format._options.appendOnly) {
			// Write STREAMINFO immediately since we can't seek back later.
			this.writeHeader({
				// https://www.rfc-editor.org/rfc/rfc9639.html#name-streaminfo
				// Per RFC 9639, min/max block sizes can be looser than
				// actual values, so we use the full valid range (16–65535).
				// "The actual max block size MAY be smaller than what's
				// listed, and the actual min (excluding last block) MAY be
				// larger. This is because the encoder has to write these
				// fields before receiving any input audio data and cannot
				// know beforehand what block sizes it will use."
				minimumBlockSize: 16,
				maximumBlockSize: 65535,
				// https://www.rfc-editor.org/rfc/rfc9639.html#name-streaminfo
				// "A value of 0 signifies that the value is not known."
				minimumFrameSize: 0,
				maximumFrameSize: 0,
				sampleRate: this.sampleRate,
				channels: this.channels,
				bitsPerSample: this.bitsPerSample,
				totalSamples: 0,
			});
		}
	}

	writeHeader({
		bitsPerSample,
		minimumBlockSize,
		maximumBlockSize,
		minimumFrameSize,
		maximumFrameSize,
		sampleRate,
		channels,
		totalSamples,
	}: {
		minimumBlockSize: number;
		maximumBlockSize: number;
		minimumFrameSize: number;
		maximumFrameSize: number;
		sampleRate: number;
		channels: number;
		bitsPerSample: number;
		totalSamples: number;
	}) {
		assert(this.writer.getPos() === 4);

		const hasMetadata = !metadataTagsAreEmpty(this.output._metadataTags);
		const headerBitstream = new Bitstream(new Uint8Array(4));
		headerBitstream.writeBits(1, Number(!hasMetadata)); // isLastMetadata
		headerBitstream.writeBits(7, FlacBlockType.STREAMINFO); // metaBlockType = streaminfo
		headerBitstream.writeBits(24, STREAMINFO_BLOCK_SIZE); // size
		this.writer.write(headerBitstream.bytes);

		const contentBitstream = new Bitstream(new Uint8Array(18));

		contentBitstream.writeBits(16, minimumBlockSize);
		contentBitstream.writeBits(16, maximumBlockSize);
		contentBitstream.writeBits(24, minimumFrameSize);
		contentBitstream.writeBits(24, maximumFrameSize);
		contentBitstream.writeBits(20, sampleRate);
		contentBitstream.writeBits(3, channels - 1);
		contentBitstream.writeBits(5, bitsPerSample - 1);
		// 0 means unknown, which is also what libFLAC writes when the count doesn't fit
		contentBitstream.writeBits(36, totalSamples < 2 ** 36 ? totalSamples : 0);
		this.writer.write(contentBitstream.bytes);
		// The MD5 hash is calculated from decoded audio data, but we do not have access
		// to it here. We are allowed to set 0:
		// "A value of 0 signifies that the value is not known."
		// https://www.rfc-editor.org/rfc/rfc9639.html#name-streaminfo
		this.writer.write(new Uint8Array(16));
	}

	writePictureBlock(picture: AttachedImage) {
		// Header size:
		// 4 bytes: picture type
		// 4 bytes: media type length
		// x bytes: media type
		// 4 bytes: description length
		// y bytes: description
		// 1 bytes: width
		// 1 bytes: height
		// 1 bytes: color depth
		// 1 bytes: number of indexed colors
		// 4 bytes: picture data length
		// z bytes: picture data
		// Total: 20 + x + y + z
		const mimeTypeBytes = textEncoder.encode(picture.mimeType);
		const descriptionBytes = textEncoder.encode(picture.description ?? '');
		const headerSize
			= 32
				+ mimeTypeBytes.length
				+ descriptionBytes.length
				+ picture.data.length;

		if (headerSize > MAX_METADATA_BLOCK_SIZE) {
			throw new Error(
				`Picture is too big for FLAC: its metadata block would take ${headerSize} bytes, but FLAC metadata`
				+ ` blocks can take at most ${MAX_METADATA_BLOCK_SIZE} bytes.`,
			);
		}

		const header = new Uint8Array(headerSize);

		let offset = 0;
		const dataView = toDataView(header);
		dataView.setUint32(
			offset,
			picture.kind === 'coverFront' ? 3 : picture.kind === 'coverBack' ? 4 : 0,
		);
		offset += 4;
		dataView.setUint32(offset, mimeTypeBytes.length);
		offset += 4;
		header.set(mimeTypeBytes, offset);
		offset += mimeTypeBytes.length;
		dataView.setUint32(offset, descriptionBytes.length);
		offset += 4;
		header.set(descriptionBytes, offset);
		offset += descriptionBytes.length;
		offset += 4 + 4 + 4 + 4; // setting width, height, color depth, number of indexed colors to 0
		dataView.setUint32(offset, picture.data.length);
		offset += 4;
		header.set(picture.data, offset);
		offset += picture.data.length;
		assert(offset === headerSize);

		const headerBitstream = new Bitstream(new Uint8Array(4));
		headerBitstream.writeBits(1, 0); // Last metadata block -> false, will be continued by vorbis comment
		headerBitstream.writeBits(7, FlacBlockType.PICTURE); // Type -> Picture
		headerBitstream.writeBits(24, headerSize);
		this.writer.write(headerBitstream.bytes);
		this.writer.write(header);
	}

	writeVorbisCommentAndPictureBlock() {
		if (!this.format._options.appendOnly) {
			this.writer.seek(STREAMINFO_SIZE + FLAC_HEADER.byteLength);
		}
		if (metadataTagsAreEmpty(this.output._metadataTags)) {
			this.metadataWritten = true;
			return;
		}

		const pictures = this.output._metadataTags.images ?? [];
		for (const picture of pictures) {
			this.writePictureBlock(picture);
		}

		const vorbisComment = createVorbisComments(
			new Uint8Array(0),
			this.output._metadataTags,
			false,
		);

		if (vorbisComment.length > MAX_METADATA_BLOCK_SIZE) {
			throw new Error(
				`Metadata tags are too big for FLAC: their Vorbis comment block would take ${vorbisComment.length}`
				+ ` bytes, but FLAC metadata blocks can take at most ${MAX_METADATA_BLOCK_SIZE} bytes.`,
			);
		}

		const headerBitstream = new Bitstream(new Uint8Array(4));
		headerBitstream.writeBits(1, 1); // Last metadata block -> true
		headerBitstream.writeBits(7, FlacBlockType.VORBIS_COMMENT); // Type -> Vorbis comment
		headerBitstream.writeBits(24, vorbisComment.length);
		this.writer.write(headerBitstream.bytes);
		this.writer.write(vorbisComment);

		this.metadataWritten = true;
	}

	async getMimeType() {
		return 'audio/flac';
	}

	async addEncodedVideoPacket() {
		throw new Error('FLAC does not support video.');
	}

	async addEncodedAudioPacket(
		track: OutputAudioTrack,
		packet: EncodedPacket,
		meta?: EncodedAudioChunkMetadata,
	): Promise<void> {
		const release = await this.mutex.acquire();

		try {
			this.validateTimestamp(
				track,
				packet.timestamp,
				packet.type === 'key',
			);

			if (this.sampleRate === null) {
				// It's the first packet
				validateAudioChunkMetadata(meta, track.source._codec);

				assert(meta);
				assert(meta.decoderConfig);

				this.applyDecoderConfig(meta.decoderConfig);
			}

			if (!this.metadataWritten) {
				this.writeVorbisCommentAndPictureBlock();
			}

			let data = packet.data;
			const slice = FileSlice.tempFromBytes(data);
			slice.skip(4);
			const blockSizeOrUncommon = getBlockSizeOrUncommon(data[2]! >> 4);
			if (blockSizeOrUncommon === null) {
				throw new Error('Invalid FLAC frame: Invalid block size.');
			}

			const number = readCodedNumber(slice);
			const numberEnd = slice.filePos;
			const blockSize = readBlockSize(slice, blockSizeOrUncommon);

			// Copied frames may still be numbered relative to the untrimmed stream. Variable-block streams
			// count samples instead of frames.
			const expectedNumber = (data[1]! & 1) ? this.totalSamples : this.frameCount;
			if (number !== expectedNumber) {
				const sampleRate = getSampleRateOrUncommon(data[2]! & 0xf, this.sampleRate!);
				if (sampleRate === null) {
					throw new Error('Invalid FLAC frame: Invalid sample rate.');
				}
				readSampleRate(slice, sampleRate);
				data = renumberFrame(data, expectedNumber, numberEnd, slice.filePos);
			}

			this.frameCount++;
			this.totalSamples += blockSize;

			if (!this.format._options.appendOnly) {
				// The minimum excludes the last block, so a block only counts toward it once the next one comes in
				// https://www.rfc-editor.org/rfc/rfc9639.html#name-streaminfo
				if (this.lastBlockSize !== null) {
					this.minimumBlockSize = Math.min(this.minimumBlockSize, this.lastBlockSize);
				}

				this.maximumBlockSize = Math.max(this.maximumBlockSize, blockSize);
				this.lastBlockSize = blockSize;
				this.minimumFrameSize = Math.min(this.minimumFrameSize, data.length);
				this.maximumFrameSize = Math.max(this.maximumFrameSize, data.length);
			}

			const startPos = this.writer.getPos();
			this.writer.write(data);

			if (this.format._options.onFrame) {
				this.format._options.onFrame(data, startPos);
			}

			await this.writer.flush();
		} finally {
			release();
		}
	}

	override addSubtitleCue(): Promise<void> {
		throw new Error('FLAC does not support subtitles.');
	}

	async finalize(): Promise<void> {
		const release = await this.mutex.acquire();

		if (this.sampleRate === null) {
			throw new Error(
				'Cannot finalize an empty FLAC file: no packets were added and the track specified no decoderConfig in'
				+ ' its metadata, so there\'s no telling what the file should look like.',
			);
		}

		if (!this.metadataWritten) {
			// Not a single packet came in, so this never happened yet
			this.writeVorbisCommentAndPictureBlock();
		}

		if (!this.format._options.appendOnly) {
			let minimumBlockSize = this.minimumBlockSize;
			let maximumBlockSize = this.maximumBlockSize;
			let minimumFrameSize = this.minimumFrameSize;
			let maximumFrameSize = this.maximumFrameSize;

			if (this.frameCount === 0) {
				// There are no frames to derive these from, so let's use the full valid range like we do for
				// append-only output
				minimumBlockSize = 16;
				maximumBlockSize = 65535;
				minimumFrameSize = 0;
				maximumFrameSize = 0;
			} else if (this.frameCount === 1) {
				// The only block is also the last one, so it's a fixed block size stream. Being the last block, it may
				// be shorter than 16 samples, which STREAMINFO's block sizes must never go below
				maximumBlockSize = Math.max(maximumBlockSize, 16);
				minimumBlockSize = maximumBlockSize;
			}

			assert(this.channels !== null);
			assert(this.bitsPerSample !== null);

			this.writer.seek(4);
			this.writeHeader({
				minimumBlockSize,
				maximumBlockSize,
				minimumFrameSize,
				maximumFrameSize,
				sampleRate: this.sampleRate,
				channels: this.channels,
				bitsPerSample: this.bitsPerSample,
				totalSamples: this.totalSamples,
			});
		}

		release();
	}
}

const renumberFrame = (data: Uint8Array, number: number, numberEnd: number, crcOffset: number) => {
	// FLAC uses an extended UTF-8 encoding for numbers up to 36 bits.
	// https://www.rfc-editor.org/rfc/rfc9639.html#name-coded-number
	let length = 1;
	while (number >= (length === 1 ? 128 : 2 ** (5 * length + 1))) {
		length++;
	}

	const delta = 4 + length - numberEnd;
	const frame = new Uint8Array(data.length + delta);
	frame.set(data.subarray(0, 4));
	frame.set(data.subarray(numberEnd), 4 + length);

	for (let i = length - 1; i > 0; i--) {
		frame[4 + i] = 0x80 | (number & 0x3f);
		number = Math.floor(number / 64);
	}
	frame[4] = length === 1 ? number : (0xff << (8 - length)) | number;

	crcOffset += delta;
	frame[crcOffset] = calculateCrc8(frame.subarray(0, crcOffset));
	toDataView(frame).setUint16(frame.length - 2, calculateCrc16(frame.subarray(0, -2)));
	return frame;
};
