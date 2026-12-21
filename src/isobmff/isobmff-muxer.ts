/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import {
	Box,
	free,
	ftyp,
	IsobmffBoxWriter,
	mdat,
	mfra,
	moof,
	moov,
	sidx,
	styp,
	vtta,
	vttc,
	vtte,
} from './isobmff-boxes';
import { Muxer } from '../muxer';
import { Output, OutputAudioTrack, OutputSubtitleTrack, OutputTrack, OutputVideoTrack, TrackType } from '../output';
import { Writer } from '../writer';
import { BufferTarget } from '../target';
import { assert, computeRationalApproximation, last, promiseWithResolvers, Rational, simplifyRational } from '../misc';
import { IsobmffOutputFormatOptions, IsobmffOutputFormat, MovOutputFormat, CmafOutputFormat } from '../output-format';
import { inlineTimestampRegex, SubtitleConfig, SubtitleCue, SubtitleMetadata } from '../subtitles';
import {
	aacChannelMap,
	aacFrequencyTable,
	AacProgramConfigElement,
	buildAacAudioSpecificConfig,
	getAacProgramConfigElementChannelCount,
	readAdtsProgramConfigElement,
} from '../../shared/aac-misc';
import {
	OPUS_PRE_ROLL_DURATION,
	OPUS_SAMPLE_RATE,
	parsePcmCodec,
	PCM_AUDIO_CODECS,
	PcmAudioCodec,
	SubtitleCodec,
	validateAudioChunkMetadata,
	validateSubtitleMetadata,
	validateVideoChunkMetadata,
} from '../codec';
import { MAX_ADTS_FRAME_HEADER_SIZE, MIN_ADTS_FRAME_HEADER_SIZE, readAdtsFrameHeader } from '../adts/adts-reader';
import { FileSlice } from '../reader';
import { EncodedPacket, PacketType } from '../packet';
import {
	concatNalUnitsInLengthPrefixed,
	extractAvcDecoderConfigurationRecord,
	extractHevcDecoderConfigurationRecord,
	iterateNalUnitsInAnnexB,
	parseOpusTocByte,
	serializeAvcDecoderConfigurationRecord,
	serializeHevcDecoderConfigurationRecord,
	splitEac3AudioFrames,
} from '../codec-data';
import { buildIsobmffMimeType, TIMESTAMP_OFFSET } from './isobmff-misc';
import { MAX_BOX_HEADER_SIZE, MIN_BOX_HEADER_SIZE } from './isobmff-reader';

export const GLOBAL_TIMESCALE = 57600; // LCM of a bunch of common frame rates (24, 25, 30, 60, 144, ...)
const MIN_CHUNK_DURATION = 0.5; // In seconds

export type Sample = {
	timestamp: number;
	decodeTimestamp: number;
	duration: number;
	data: Uint8Array | null;
	size: number;
	type: PacketType;
	timescaleUnitsToNextSample: number;
	prerollSamples: number;
};

type Chunk = {
	/** The lowest presentation timestamp in this chunk */
	startTimestamp: number;
	samples: Sample[];
	offset: number | null;
	// In the case of a fragmented file, this indicates the position of the moof box pointing to the data in this chunk
	moofOffset: number | null;
};

export type IsobmffTrackData = {
	muxer: IsobmffMuxer;
	timescale: number;
	samples: Sample[];
	sampleQueue: Sample[];
	timestampProcessingQueue: Sample[];

	timeToSampleTable: { sampleCount: number; sampleDelta: number }[];
	compositionTimeOffsetTable: { sampleCount: number; sampleCompositionTimeOffset: number }[];
	lastTimescaleUnits: number | null;
	lastSample: Sample | null;
	startTimestampOffset: number | null;

	finalizedChunks: Chunk[];
	currentChunk: Chunk | null;
	tfraEntries: {
		timestamp: number;
		moofOffset: number;
		trafIndex: number;
		sampleIndex: number;
	}[];
	compactlyCodedChunkTable: {
		firstChunk: number;
		samplesPerChunk: number;
	}[];

	// 0 means unknown
	avgBitrate: number;
	maxBitrate: number;
} & ({
	track: OutputVideoTrack;
	type: 'video';
	info: {
		width: number;
		height: number;
		pixelAspectRatio: Rational;
		decoderConfig: VideoDecoderConfig;
		/**
		 * The "Annex B transformation" involves converting the raw packet data from Annex B to
		 * "MP4" (length-prefixed) format.
		 * https://stackoverflow.com/questions/24884827
		 */
		requiresAnnexBTransformation: boolean;
		hasAlphaChannel: boolean;
	};
} | {
	track: OutputAudioTrack;
	type: 'audio';
	info: {
		numberOfChannels: number;
		sampleRate: number;
		decoderConfig: AudioDecoderConfig;
		/**
		 * The "PCM transformation" is making every sample in the sample table be exactly one PCM audio sample long.
		 * Some players expect this for PCM audio.
		 */
		requiresPcmTransformation: boolean;
		expectedNextPcmPacketTimestamp: number | null;
		/**
		 * The "ADTS stripping" involves removing the ADTS header from each AAC packet. SOBMFF stores raw AAC data, not
		 * ADTS-wrapped data.
		 */
		requiresAdtsStripping: boolean;
		primingPacket: EncodedPacket | null;
		pendingEac3Packets: {
			packet: EncodedPacket;
			blockCount: number;
		}[];
		preroll: {
			packetCount: number;
			accumulatedAudioSamples: number;
			audioSampleDurationHistory: number[];
		};
	};
} | {
	track: OutputSubtitleTrack;
	type: 'subtitle';
	info: {
		config: SubtitleConfig;
	};
	lastCueEndTimestamp: number | null;
	cueQueue: {
		cue: SubtitleCue;
		start: number;
		end: number;
	}[];
	nextSourceId: number;
	cueToSourceId: WeakMap<SubtitleCue, number>;
});

export type IsobmffVideoTrackData = IsobmffTrackData & { type: 'video' };
export type IsobmffAudioTrackData = IsobmffTrackData & { type: 'audio' };
export type IsobmffSubtitleTrackData = IsobmffTrackData & { type: 'subtitle' };

export type IsobmffMetadata = {
	name?: string;
};

export const getTrackMetadata = (trackData: IsobmffTrackData) => {
	const metadata: IsobmffMetadata = {};
	const track = trackData.track as OutputTrack;

	if (track.metadata.name !== undefined) {
		metadata.name = track.metadata.name;
	}

	return metadata;
};

export const intoTimescale = (timeInSeconds: number, timescale: number, round = true) => {
	const value = timeInSeconds * timescale;
	return round ? Math.round(value) : value;
};

export const presentationSpan = (trackData: IsobmffTrackData) => {
	if (trackData.samples.length === 0) {
		return 0;
	}

	let minTimestamp = Infinity;
	let maxEndTimestamp = -Infinity;

	for (let i = 0; i < trackData.samples.length; i++) {
		const sample = trackData.samples[i]!;

		if (sample.timestamp < minTimestamp) {
			minTimestamp = sample.timestamp;
		}
		if (sample.timestamp + sample.duration > maxEndTimestamp) {
			maxEndTimestamp = sample.timestamp + sample.duration;
		}
	}

	if (minTimestamp === Infinity) {
		return 0;
	}

	return maxEndTimestamp - minTimestamp;
};

export class IsobmffMuxer extends Muxer {
	format: IsobmffOutputFormat;
	formatOptions: IsobmffOutputFormatOptions;
	private writer: Writer | null = null;
	private boxWriter: IsobmffBoxWriter | null = null;
	private initWriter: Writer | null = null;
	private initBoxWriter: IsobmffBoxWriter | null = null;
	private fastStart!: NonNullable<IsobmffOutputFormatOptions['fastStart']>;
	isFragmented!: boolean;

	isQuickTime: boolean;
	isCmaf: boolean;

	private auxTarget = new BufferTarget();
	private auxWriter = new Writer(this.auxTarget, false);
	private auxBoxWriter = new IsobmffBoxWriter(this.auxWriter);

	private mdat: Box | null = null;
	private ftypSize: number | null = null;

	trackDatas: IsobmffTrackData[] = [];
	private closedTracks = new Set<OutputTrack>();
	private allTracksKnown = promiseWithResolvers();

	creationTime!: number;
	private finalizedChunks: Chunk[] = [];

	private wroteFragmentedHeader = false;
	private nextFragmentNumber = 1;
	// Only relevant for fragmented files, to make sure new fragments start with the highest timestamp seen so far
	private maxWrittenTimestamp = -Infinity;
	minWrittenTimestamp = Infinity;
	maxWrittenEndTimestamp = -Infinity;
	minimumFragmentDuration: number;
	private segmentHeaderSize: number | null = null;

	constructor(output: Output, format: IsobmffOutputFormat) {
		super(output);

		this.format = format;
		this.formatOptions = { ...format._options };
		this.isQuickTime = format instanceof MovOutputFormat;
		this.isCmaf = format instanceof CmafOutputFormat;
		this.minimumFragmentDuration = this.formatOptions.minimumFragmentDuration
			?? (format instanceof CmafOutputFormat ? Infinity : 1);

		this.auxWriter.start();

		void output._canceled.promise.then(async () => {
			// Pending writes can still populate these tables. Don't block cancel() on a pending target request.
			await this.mutex.currentPromise;
			this.trackDatas.length = 0;
			this.finalizedChunks.length = 0;
		});
	}

	async start() {
		const release = await this.mutex.acquire();

		try {
			const creationDate = this.output._metadataTags.creationTime === undefined
				? new Date()
				: this.output._metadataTags.creationTime;
			this.creationTime = creationDate
				? Math.floor(creationDate.getTime() / 1000) + TIMESTAMP_OFFSET
				: 0;
			if (creationDate && this.creationTime <= 0) {
				throw new Error('creationTime must be after 1904-01-01T00:00:00Z for MP4/QuickTime files.');
			}

			if (!this.isCmaf) {
				this.writer = await this.output._getRootWriter(target => (
					this.formatOptions.fastStart !== undefined
						? this.formatOptions.fastStart === 'in-memory' || this.formatOptions.fastStart === 'fragmented'
						: target instanceof BufferTarget // Since if this is the case we'll use 'in-memory'
				));
				this.boxWriter = new IsobmffBoxWriter(this.writer);

				// If the fastStart option isn't defined, enable in-memory fast start if the target is an ArrayBuffer,
				// as the memory usage remains identical
				this.fastStart = this.formatOptions.fastStart
					?? (this.writer.target instanceof BufferTarget ? 'in-memory' : false);
				this.isFragmented = this.fastStart === 'fragmented';
			} else {
				this.fastStart = 'fragmented';
				this.isFragmented = true;
			}

			if (this.isCmaf) {
				if (!this.output._hasInitTarget()) {
					throw new Error(
						`CMAF outputs require the initTarget field in OutputOptions to be set; the init segment`
						+ ` will be written to it.`,
					);
				}

				// Set up the init writer to which we'll write the init segment
				const initTarget = await this.output._getInitTarget();
				const initWriter = new Writer(initTarget, true);
				initWriter.start();

				this.initWriter = initWriter;
				this.initBoxWriter = new IsobmffBoxWriter(initWriter);
			}

			const holdsAvc = this.output.tracks.some(x => x.isVideoTrack() && x.source._codec === 'avc');

			// Write the header
			{
				const boxWriter = this.initBoxWriter ?? this.boxWriter;
				assert(boxWriter);

				if (this.formatOptions.onFtyp) {
					boxWriter.writer.startTrackingWrites();
				}

				boxWriter.writeBox(ftyp({
					isQuickTime: this.isQuickTime,
					holdsAvc: holdsAvc,
					fragmented: this.isFragmented,
					cmaf: this.isCmaf,
				}));

				if (this.formatOptions.onFtyp) {
					const { data, start } = boxWriter.writer.stopTrackingWrites();
					this.formatOptions.onFtyp(data, start);
				}

				this.ftypSize = boxWriter.writer.getPos();

				if (this.isCmaf) {
					await this.initWriter!.flush();
				}
			}

			if (this.fastStart === 'in-memory') {
				// We're write at finalization
			} else if (this.fastStart === 'reserve') {
				// Validate that all tracks have set maximumPacketCount
				for (const track of this.output.tracks) {
					if (track.metadata.maximumPacketCount === undefined) {
						throw new Error(
							'All tracks must specify maximumPacketCount in their metadata when using'
							+ ' fastStart: \'reserve\'.',
						);
					}

					// Sample counts are stored as u32 in the sample table
					if (track.metadata.maximumPacketCount > 2 ** 32 - 1) {
						throw new Error(
							`Track #${track.id} has a maximumPacketCount of ${track.metadata.maximumPacketCount}, which`
							+ ` exceeds the maximum of ${2 ** 32 - 1} packets per track that a non-fragmented file can`
							+ ' hold.',
						);
					}
				}

				// We'll start writing once we know all tracks
			} else if (this.isFragmented) {
				// We write the moov box once we write out the first fragment to make sure we get the decoder configs
			} else {
				assert(this.writer);
				assert(this.boxWriter);

				if (this.formatOptions.onMdat) {
					this.writer.startTrackingWrites();
				}

				this.mdat = mdat(true); // Reserve large size by default, can refine this when finalizing.
				this.boxWriter.writeBox(this.mdat);
			}

			await this.writer?.flush();

			for (const track of this.output.tracks) {
				if (track.isVideoTrack() && track.metadata.decoderConfig) {
					this.getVideoTrackData(
						track,
						track.metadata.primingPacket ?? null,
						{ decoderConfig: track.metadata.decoderConfig },
					);
				} else if (track.isAudioTrack() && track.metadata.decoderConfig) {
					this.getAudioTrackData(
						track,
						track.metadata.primingPacket ?? null,
						{ decoderConfig: track.metadata.decoderConfig },
					);
				}
			}
		} finally {
			release();
		}
	}

	private allTracksAreKnown() {
		for (const track of this.output.tracks) {
			if (!this.closedTracks.has(track) && !this.trackDatas.some(x => x.track === track)) {
				return false; // We haven't seen a sample from this open track yet
			}
		}

		return true;
	}

	async getMimeType() {
		await this.allTracksKnown.promise;

		const codecStrings = this.trackDatas.map((trackData) => {
			if (trackData.type === 'video') {
				return trackData.info.decoderConfig.codec;
			} else if (trackData.type === 'audio') {
				return trackData.info.decoderConfig.codec;
			} else {
				const map: Record<SubtitleCodec, string> = {
					webvtt: 'wvtt',
				};
				return map[trackData.track.source._codec];
			}
		});

		return buildIsobmffMimeType({
			isQuickTime: this.isQuickTime,
			hasVideo: this.trackDatas.some(x => x.type === 'video'),
			hasAudio: this.trackDatas.some(x => x.type === 'audio'),
			codecStrings,
		});
	}

	private getVideoTrackData(track: OutputVideoTrack, packet: EncodedPacket | null, meta?: EncodedVideoChunkMetadata) {
		const existingTrackData = this.trackDatas.find(x => x.track === track);
		if (existingTrackData) {
			return existingTrackData as IsobmffVideoTrackData;
		}

		validateVideoChunkMetadata(meta, track.source._codec);

		assert(meta);
		assert(meta.decoderConfig);

		const decoderConfig = { ...meta.decoderConfig };
		assert(decoderConfig.codedWidth !== undefined);
		assert(decoderConfig.codedHeight !== undefined);

		let requiresAnnexBTransformation = false;

		if (track.source._codec === 'avc' && !decoderConfig.description) {
			// ISOBMFF can only hold AVC in the AVCC format, not in Annex B, but the missing description indicates
			// Annex B. This means we'll need to do some converterino.

			if (!packet) {
				throw new Error('No AVC description provided; you must therefore provide a priming packet.');
			}

			const decoderConfigurationRecord = extractAvcDecoderConfigurationRecord(packet.data);
			if (!decoderConfigurationRecord) {
				throw new Error(
					'Couldn\'t extract an AVCDecoderConfigurationRecord from the AVC packet. Make sure the packets are'
					+ ' in Annex B format (as specified in ITU-T-REC-H.264) when not providing a description, or'
					+ ' provide a description (must be an AVCDecoderConfigurationRecord as specified in ISO 14496-15)'
					+ ' and ensure the packets are in AVCC format.',
				);
			}

			decoderConfig.description = serializeAvcDecoderConfigurationRecord(decoderConfigurationRecord);
			requiresAnnexBTransformation = true;
		} else if (track.source._codec === 'hevc' && !decoderConfig.description) {
			// ISOBMFF can only hold HEVC in the HEVC format, not in Annex B, but the missing description indicates
			// Annex B. This means we'll need to do some converterino.

			if (!packet) {
				throw new Error('No HEVC description provided; you must therefore provide a priming packet.');
			}

			const decoderConfigurationRecord = extractHevcDecoderConfigurationRecord(packet.data);
			if (!decoderConfigurationRecord) {
				throw new Error(
					'Couldn\'t extract an HEVCDecoderConfigurationRecord from the HEVC packet. Make sure the packets'
					+ ' are in Annex B format (as specified in ITU-T-REC-H.265) when not providing a description, or'
					+ ' provide a description (must be an HEVCDecoderConfigurationRecord as specified in ISO 14496-15)'
					+ ' and ensure the packets are in HEVC format.',
				);
			}

			decoderConfig.description = serializeHevcDecoderConfigurationRecord(decoderConfigurationRecord);
			requiresAnnexBTransformation = true;
		}

		// The frame rate set by the user may not be an integer. Since timescale is an integer, we'll approximate the
		// frame time (inverse of frame rate) with a rational number, then use that approximation's denominator
		// as the timescale.
		const timescale = computeRationalApproximation(
			1 / (track.metadata.frameRate ?? GLOBAL_TIMESCALE),
			1e6,
		).den;

		const displayAspectWidth = decoderConfig.displayAspectWidth;
		const displayAspectHeight = decoderConfig.displayAspectHeight;
		const pixelAspectRatio = displayAspectWidth === undefined || displayAspectHeight === undefined
			? { num: 1, den: 1 }
			: simplifyRational({
					num: displayAspectWidth * decoderConfig.codedHeight,
					den: displayAspectHeight * decoderConfig.codedWidth,
				});

		// Kicks for ProRes 4444.
		const hasAlphaChannel = decoderConfig.codec === 'ap4h' || decoderConfig.codec === 'ap4x';

		const newTrackData: IsobmffVideoTrackData = {
			muxer: this,
			track,
			type: 'video',
			info: {
				width: decoderConfig.codedWidth,
				height: decoderConfig.codedHeight,
				pixelAspectRatio,
				decoderConfig: decoderConfig,
				requiresAnnexBTransformation,
				hasAlphaChannel,
			},
			timescale,
			samples: [],
			sampleQueue: [],
			timestampProcessingQueue: [],
			timeToSampleTable: [],
			compositionTimeOffsetTable: [],
			lastTimescaleUnits: null,
			lastSample: null,
			startTimestampOffset: null,
			finalizedChunks: [],
			currentChunk: null,
			tfraEntries: [],
			compactlyCodedChunkTable: [],
			avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
			maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,
		};

		this.trackDatas.push(newTrackData);
		this.trackDatas.sort((a, b) => a.track.id - b.track.id);

		if (this.allTracksAreKnown()) {
			this.allTracksKnown.resolve();
		}

		return newTrackData;
	}

	private getAudioTrackData(track: OutputAudioTrack, packet: EncodedPacket | null, meta?: EncodedAudioChunkMetadata) {
		const existingTrackData = this.trackDatas.find(x => x.track === track);
		if (existingTrackData) {
			return existingTrackData as IsobmffAudioTrackData;
		}

		validateAudioChunkMetadata(meta, track.source._codec);

		assert(meta);
		assert(meta.decoderConfig);

		const decoderConfig = { ...meta.decoderConfig };
		let requiresAdtsStripping = false;

		if (track.source._codec === 'aac' && !decoderConfig.description) {
			// ISOBMFF can only hold AAC in raw format, not ADTS, but the missing description indicates ADTS.
			// Parse the first packet to extract the AudioSpecificConfig.

			if (!packet) {
				throw new Error('No AAC description provided; you must therefore provide a priming packet.');
			}

			const adtsFrame = readAdtsFrameHeader(FileSlice.tempFromBytes(packet.data));
			if (!adtsFrame) {
				throw new Error(
					'Couldn\'t parse ADTS header from the AAC packet. Make sure the packets are in ADTS format'
					+ ' (as specified in ISO 13818-7) when not providing a description, or provide a description'
					+ ' (must be an AudioSpecificConfig as specified in ISO 14496-3) and ensure the packets'
					+ ' are raw AAC data.',
				);
			}

			let numberOfChannels: number;
			let programConfigElement: AacProgramConfigElement | null = null;
			if (adtsFrame.channelConfiguration === 0) {
				// The channel layout is described by a PCE in the frame, which has to move into the description
				const headerSize = adtsFrame.crcCheck === null
					? MIN_ADTS_FRAME_HEADER_SIZE
					: MAX_ADTS_FRAME_HEADER_SIZE;
				const result = readAdtsProgramConfigElement(packet.data.subarray(headerSize));
				if (!result) {
					throw new Error(
						'ADTS frames with channel configuration 0 must begin with a program config element.',
					);
				}

				programConfigElement = result.programConfigElement;
				numberOfChannels = getAacProgramConfigElementChannelCount(programConfigElement);
			} else {
				numberOfChannels = aacChannelMap[adtsFrame.channelConfiguration]!;
			}

			decoderConfig.description = buildAacAudioSpecificConfig({
				objectType: adtsFrame.objectType,
				outputSampleRate: aacFrequencyTable[adtsFrame.samplingFrequencyIndex]!,
				outputNumberOfChannels: numberOfChannels,
				programConfigElement,
			});
			requiresAdtsStripping = true;
		}

		if (!packet) {
			if (track.source._codec === 'ac3' || track.source._codec === 'eac3') {
				throw new Error('AC-3/E-AC-3 require a priming packet.');
			}

			if (track.source._codec === 'dts') {
				throw new Error('DTS requires a priming packet.');
			}

			if (track.source._codec === 'truehd') {
				throw new Error('TrueHD requires a priming packet.');
			}
		}

		const newTrackData: IsobmffAudioTrackData = {
			muxer: this,
			track,
			type: 'audio',
			info: {
				numberOfChannels: meta.decoderConfig.numberOfChannels,
				sampleRate: meta.decoderConfig.sampleRate,
				decoderConfig,
				requiresPcmTransformation:
					!this.isFragmented
					&& (PCM_AUDIO_CODECS as readonly string[]).includes(track.source._codec),
				expectedNextPcmPacketTimestamp: null,
				requiresAdtsStripping,
				primingPacket: packet,
				pendingEac3Packets: [],
				preroll: {
					packetCount: 0,
					accumulatedAudioSamples: 0,
					audioSampleDurationHistory: [],
				},
			},
			timescale: decoderConfig.sampleRate,
			samples: [],
			sampleQueue: [],
			timestampProcessingQueue: [],
			timeToSampleTable: [],
			compositionTimeOffsetTable: [],
			lastTimescaleUnits: null,
			lastSample: null,
			startTimestampOffset: null,
			finalizedChunks: [],
			currentChunk: null,
			tfraEntries: [],
			compactlyCodedChunkTable: [],
			avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
			maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,
		};

		this.trackDatas.push(newTrackData);
		this.trackDatas.sort((a, b) => a.track.id - b.track.id);

		if (this.allTracksAreKnown()) {
			this.allTracksKnown.resolve();
		}

		return newTrackData;
	}

	private getSubtitleTrackData(track: OutputSubtitleTrack, meta?: SubtitleMetadata) {
		const existingTrackData = this.trackDatas.find(x => x.track === track);
		if (existingTrackData) {
			return existingTrackData as IsobmffSubtitleTrackData;
		}

		validateSubtitleMetadata(meta);

		assert(meta);
		assert(meta.config);

		const newTrackData: IsobmffSubtitleTrackData = {
			muxer: this,
			track,
			type: 'subtitle',
			info: {
				config: meta.config,
			},
			timescale: 1000, // Reasonable
			samples: [],
			sampleQueue: [],
			timestampProcessingQueue: [],
			timeToSampleTable: [],
			compositionTimeOffsetTable: [],
			lastTimescaleUnits: null,
			lastSample: null,
			startTimestampOffset: null,
			finalizedChunks: [],
			currentChunk: null,
			tfraEntries: [],
			compactlyCodedChunkTable: [],
			avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
			maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,

			lastCueEndTimestamp: null,
			cueQueue: [],
			nextSourceId: 0,
			cueToSourceId: new WeakMap(),
		};

		this.trackDatas.push(newTrackData);
		this.trackDatas.sort((a, b) => a.track.id - b.track.id);

		if (this.allTracksAreKnown()) {
			this.allTracksKnown.resolve();
		}

		return newTrackData;
	}

	async addEncodedVideoPacket(track: OutputVideoTrack, packet: EncodedPacket, meta?: EncodedVideoChunkMetadata) {
		const release = await this.mutex.acquire();

		try {
			const trackData = this.getVideoTrackData(track, packet, meta);

			let packetData = packet.data;
			if (trackData.info.requiresAnnexBTransformation) {
				const nalUnits = [...iterateNalUnitsInAnnexB(packetData)]
					.map(loc => packetData.subarray(loc.offset, loc.offset + loc.length));
				if (nalUnits.length === 0) {
					// It's not valid Annex B data
					throw new Error(
						'Failed to transform packet data. Make sure all packets are provided in Annex B format, as'
						+ ' specified in ITU-T-REC-H.264 and ITU-T-REC-H.265.',
					);
				}

				// We don't strip things like SPS or PPS NALUs here, mainly because they can also appear in the middle
				// of a stream and potentially modify the parameters of it. So, let's just leave them in to be sure.
				packetData = concatNalUnitsInLengthPrefixed(nalUnits, 4);
			}

			this.validateTimestamp(
				trackData.track,
				packet.timestamp,
				packet.type === 'key',
			);
			const internalSample = this.createSampleForTrack(
				trackData,
				packetData,
				packet.timestamp,
				packet.duration,
				packet.type,
				0,
			);

			await this.registerSample(trackData, internalSample);
		} finally {
			release();
		}
	}

	async addEncodedAudioPacket(track: OutputAudioTrack, packet: EncodedPacket, meta?: EncodedAudioChunkMetadata) {
		const release = await this.mutex.acquire();

		try {
			const trackData = this.getAudioTrackData(track, packet, meta);

			let packetData = packet.data;
			if (trackData.info.requiresAdtsStripping) {
				const adtsFrame = readAdtsFrameHeader(FileSlice.tempFromBytes(packetData));
				if (!adtsFrame) {
					throw new Error('Expected ADTS frame, didn\'t get one.');
				}

				const headerLength = adtsFrame.crcCheck === null
					? MIN_ADTS_FRAME_HEADER_SIZE
					: MAX_ADTS_FRAME_HEADER_SIZE;
				packetData = packetData.subarray(headerLength);

				if (adtsFrame.channelConfiguration === 0) {
					// The description already carries the PCE
					const result = readAdtsProgramConfigElement(packetData);
					if (result) {
						packetData = packetData.subarray(result.size);
					}
				}
			}

			this.validateTimestamp(
				trackData.track,
				packet.timestamp,
				packet.type === 'key',
			);

			if (track.source._codec === 'eac3') {
				// An MP4 sample holds six blocks' worth of E-AC-3 frames (ETSI TS 102 366, Annex F), so shorter frames
				// get merged
				const frames = splitEac3AudioFrames(packetData);
				const blockCount = frames
					? frames.reduce((sum, frame) => sum + frame.blockCount, 0)
					: 6; // Unparsable data counts as a whole sample

				const pending = trackData.info.pendingEac3Packets;
				const totalBlockCount = pending.reduce((sum, x) => sum + x.blockCount, 0) + blockCount;
				if (totalBlockCount > 6) {
					throw new Error('E-AC-3 frames must add up to exactly six blocks to be muxed into MP4 samples.');
				}

				pending.push({
					packet,
					blockCount,
				});
				if (totalBlockCount === 6) {
					await this.writePendingEac3Packets(trackData);
				}

				return;
			}

			let timestamp = packet.timestamp;
			let duration = packet.duration;

			if (trackData.info.requiresPcmTransformation) {
				// Packets may have only approximate timestamp/duration information, but for our PCM logic, we need it
				// to be precise. So here, we refine the values.

				const pcmInfo = parsePcmCodec(
					trackData.info.decoderConfig.codec as PcmAudioCodec,
				);
				const frameSize = pcmInfo.sampleSize * trackData.info.numberOfChannels;

				// Compute the precise duration
				duration = packetData.byteLength / frameSize / trackData.info.sampleRate;

				if (trackData.info.expectedNextPcmPacketTimestamp !== null) {
					const diff = timestamp - trackData.info.expectedNextPcmPacketTimestamp;
					if (diff < 0.01) {
						timestamp = trackData.info.expectedNextPcmPacketTimestamp;
					} else {
						const paddedDuration = await this.padWithSilence(
							trackData,
							trackData.info.expectedNextPcmPacketTimestamp,
							diff,
						);
						timestamp = trackData.info.expectedNextPcmPacketTimestamp + paddedDuration;
					}
				}

				trackData.info.expectedNextPcmPacketTimestamp = timestamp + duration;
			}

			const { preroll } = trackData.info;

			// Let's specify how many samples (packets) worth of preroll are needed to decode audio properly, based on
			// the codec.
			let prerollSamples = 0;
			if (track.source._codec === 'aac' || track.source._codec === 'vorbis') {
				prerollSamples = -Math.min(1, preroll.packetCount);
			} else if (track.source._codec === 'mp3') {
				// One packet of overlap plus one for the bit reservoir, which usually doesn't reach back further.
				// ESTIMATE!!
				prerollSamples = -Math.min(2, preroll.packetCount);
			} else if (track.source._codec === 'opus') {
				const OPUS_PREROLL_SAMPLES = Math.round(OPUS_PRE_ROLL_DURATION * OPUS_SAMPLE_RATE);

				prerollSamples = -preroll.audioSampleDurationHistory.length;

				const toc = parseOpusTocByte(packetData);
				preroll.accumulatedAudioSamples += toc.durationInSamples;
				preroll.audioSampleDurationHistory.push(toc.durationInSamples);

				while (
					preroll.accumulatedAudioSamples - preroll.audioSampleDurationHistory[0]!
					>= OPUS_PREROLL_SAMPLES
				) {
					preroll.accumulatedAudioSamples -= preroll.audioSampleDurationHistory.shift()!;
					assert(preroll.audioSampleDurationHistory.length > 0);
				}
			}

			preroll.packetCount++;

			const internalSample = this.createSampleForTrack(
				trackData,
				packetData,
				timestamp,
				duration,
				packet.type,
				prerollSamples,
			);

			await this.registerSample(trackData, internalSample);
		} finally {
			release();
		}
	}

	private async padWithSilence(trackData: IsobmffAudioTrackData, timestamp: number, duration: number) {
		const deltaInTimescale = intoTimescale(duration, trackData.timescale);
		const { sampleSize, silentValue } = parsePcmCodec(
			trackData.info.decoderConfig.codec as PcmAudioCodec,
		);

		// Pad at most a second at a time so long gaps don't need huge allocations
		const bytesPerFrame = sampleSize * trackData.info.numberOfChannels;
		const silence = new Uint8Array(bytesPerFrame * Math.min(deltaInTimescale, trackData.timescale))
			.fill(silentValue);

		for (let offset = 0; offset < deltaInTimescale; offset += trackData.timescale) {
			const frameCount = Math.min(deltaInTimescale - offset, trackData.timescale);
			const paddingSample = this.createSampleForTrack(
				trackData,
				silence.subarray(0, bytesPerFrame * frameCount),
				timestamp + offset / trackData.timescale,
				frameCount / trackData.timescale,
				'key',
				0,
			);
			await this.registerSample(trackData, paddingSample);
		}

		return deltaInTimescale / trackData.timescale;
	}

	async addSubtitleCue(track: OutputSubtitleTrack, cue: SubtitleCue, meta?: SubtitleMetadata) {
		const release = await this.mutex.acquire();

		try {
			const trackData = this.getSubtitleTrackData(track, meta);

			this.validateTimestamp(trackData.track, cue.timestamp, true);

			if (track.source._codec === 'webvtt') {
				// Snapping to the timescale makes touching cues compare equal despite floating point error
				const start = intoTimescale(cue.timestamp, trackData.timescale) / trackData.timescale;
				const end = intoTimescale(cue.timestamp + cue.duration, trackData.timescale) / trackData.timescale;

				// Cues without duration are never visible and can't be laid out into samples, so they're dropped
				if (end > start) {
					trackData.cueQueue.push({
						cue,
						start,
						end,
					});
				}

				await this.processWebVTTCues(trackData, start);
			} else {
				// TODO
			}
		} finally {
			release();
		}
	}

	private async processWebVTTCues(trackData: IsobmffSubtitleTrackData, until: number) {
		// WebVTT cues need to undergo special processing as empty sections need to be padded out with samples, and
		// overlapping samples require special logic. The algorithm produces the format specified in ISO 14496-30.

		while (trackData.cueQueue.length > 0) {
			trackData.lastCueEndTimestamp ??= Math.min(0, trackData.cueQueue[0]!.start);

			const timestamps = new Set<number>([]);
			for (const { start, end } of trackData.cueQueue) {
				assert(start <= until);
				assert(trackData.lastCueEndTimestamp <= end);

				timestamps.add(Math.max(start, trackData.lastCueEndTimestamp)); // Start timestamp
				timestamps.add(end); // End timestamp
			}

			const sortedTimestamps = [...timestamps].sort((a, b) => a - b);

			// These are the timestamps of the next sample we'll create:
			const sampleStart = sortedTimestamps[0]!;
			const sampleEnd = sortedTimestamps[1] ?? sampleStart;

			if (until < sampleEnd) {
				break;
			}

			// We may need to pad out empty space with an vtte box
			if (trackData.lastCueEndTimestamp < sampleStart) {
				this.auxWriter.seek(0);
				const box = vtte();
				this.auxBoxWriter.writeBox(box);

				const body = this.auxTarget._getSlice(0, this.auxWriter.getPos());
				const sample = this.createSampleForTrack(
					trackData,
					body,
					trackData.lastCueEndTimestamp,
					sampleStart - trackData.lastCueEndTimestamp,
					'key',
					0,
				);

				await this.registerSample(trackData, sample);
				trackData.lastCueEndTimestamp = sampleStart;
			}

			this.auxWriter.seek(0);

			for (let i = 0; i < trackData.cueQueue.length; i++) {
				const { cue, start, end } = trackData.cueQueue[i]!;

				if (start >= sampleEnd) {
					break;
				}

				inlineTimestampRegex.lastIndex = 0;
				const containsTimestamp = inlineTimestampRegex.test(cue.text);

				let sourceId = trackData.cueToSourceId.get(cue);
				if (sourceId === undefined && sampleEnd < end) {
					// We know this cue will appear in more than one sample, therefore we need to mark it with a
					// unique ID
					sourceId = trackData.nextSourceId++;
					trackData.cueToSourceId.set(cue, sourceId);
				}

				if (cue.notes) {
					// Any notes/comments are included in a special vtta box
					const box = vtta(cue.notes);
					this.auxBoxWriter.writeBox(box);
				}

				const box = vttc(
					cue.text,
					containsTimestamp ? sampleStart : null,
					cue.identifier ?? null,
					cue.settings ?? null,
					sourceId ?? null,
				);
				this.auxBoxWriter.writeBox(box);

				if (end === sampleEnd) {
					// The cue won't appear in any future sample, so we're done with it
					trackData.cueQueue.splice(i--, 1);
				}
			}

			const body = this.auxTarget._getSlice(0, this.auxWriter.getPos());
			const sample = this.createSampleForTrack(trackData, body, sampleStart, sampleEnd - sampleStart, 'key', 0);

			await this.registerSample(trackData, sample);
			trackData.lastCueEndTimestamp = sampleEnd;
		}
	}

	private createSampleForTrack(
		trackData: IsobmffTrackData,
		data: Uint8Array,
		timestamp: number,
		duration: number,
		type: PacketType,
		prerollSamples: number,
	) {
		const sample: Sample = {
			timestamp,
			decodeTimestamp: timestamp, // This may be refined later
			duration,
			data,
			size: data.byteLength,
			type,
			timescaleUnitsToNextSample: intoTimescale(duration, trackData.timescale), // Will be refined
			prerollSamples,
		};

		return sample;
	}

	private processTimestamps(trackData: IsobmffTrackData, nextSample?: Sample) {
		if (trackData.timestampProcessingQueue.length === 0) {
			return;
		}

		if (trackData.type === 'audio' && trackData.info.requiresPcmTransformation) {
			assert(!this.isFragmented);

			// The first timestamp is the lowest
			trackData.startTimestampOffset ??= trackData.timestampProcessingQueue[0]!.timestamp;

			let totalDuration = 0;

			// Compute the total duration in the track timescale (which is equal to the amount of PCM audio samples)
			// and simply say that's how many new samples there are.

			for (let i = 0; i < trackData.timestampProcessingQueue.length; i++) {
				const sample = trackData.timestampProcessingQueue[i]!;
				const duration = intoTimescale(sample.duration, trackData.timescale);
				totalDuration += duration;
			}

			if (trackData.timeToSampleTable.length === 0) {
				trackData.timeToSampleTable.push({
					sampleCount: totalDuration,
					sampleDelta: 1,
				});
			} else {
				const lastEntry = last(trackData.timeToSampleTable)!;
				lastEntry.sampleCount += totalDuration;
			}

			trackData.timestampProcessingQueue.length = 0;
			return;
		}

		const queue = trackData.timestampProcessingQueue;
		const sortedTimestamps = queue.map(x => x.timestamp).sort((a, b) => a - b);
		const firstTimestampInTimescale = intoTimescale(sortedTimestamps[0]!, trackData.timescale);

		if (this.isFragmented) {
			trackData.startTimestampOffset ??= Math.min(sortedTimestamps[0]!, 0);
		} else {
			trackData.startTimestampOffset ??= sortedTimestamps[0]!;
		}

		// Since the user only supplies presentation time & decode order, we have to reverse-engineer from that a
		// sensible decode timestamp, which is a concept in ISOBMFF: we hand out the sorted presentation timestamps in
		// decode order. The first group starts at its lowest timestamp, every following group exactly where the
		// previous one ended, so that there are no gaps or overlaps in the decode timeline.
		let groupStartTimescaleUnits: number;
		if (trackData.lastTimescaleUnits === null) {
			groupStartTimescaleUnits = firstTimestampInTimescale;
		} else {
			assert(trackData.lastSample);
			groupStartTimescaleUnits = Math.round(trackData.lastTimescaleUnits)
				+ trackData.lastSample.timescaleUnitsToNextSample;
		}

		let lastDecodeStep = 0;

		for (let i = 0; i < queue.length; i++) {
			const sample = queue[i]!;

			const decodeTimescaleUnits = groupStartTimescaleUnits
				+ intoTimescale(sortedTimestamps[i]!, trackData.timescale)
				- firstTimestampInTimescale;
			sample.decodeTimestamp = decodeTimescaleUnits / trackData.timescale;

			const sampleCompositionTimeOffset
				= intoTimescale(sample.timestamp, trackData.timescale) - decodeTimescaleUnits;
			const durationInTimescale = intoTimescale(sample.duration, trackData.timescale);

			if (trackData.lastTimescaleUnits !== null) {
				assert(trackData.lastSample);

				const timescaleUnits = intoTimescale(sample.decodeTimestamp, trackData.timescale, false);
				const delta = Math.round(timescaleUnits - trackData.lastTimescaleUnits);
				assert(delta >= 0);

				trackData.lastTimescaleUnits += delta;
				trackData.lastSample.timescaleUnitsToNextSample = delta;
				lastDecodeStep = delta;

				if (!this.isFragmented) {
					let lastTableEntry = last(trackData.timeToSampleTable);
					assert(lastTableEntry);

					if (lastTableEntry.sampleCount === 1) {
						lastTableEntry.sampleDelta = delta;

						const entryBefore = trackData.timeToSampleTable[trackData.timeToSampleTable.length - 2];
						if (entryBefore && entryBefore.sampleDelta === delta) {
							// If the delta is the same as the previous one, merge the two entries
							entryBefore.sampleCount++;
							trackData.timeToSampleTable.pop();
							lastTableEntry = entryBefore;
						}
					} else if (lastTableEntry.sampleDelta !== delta) {
						// The delta has changed, so we need a new entry to reach the current sample
						lastTableEntry.sampleCount--;
						trackData.timeToSampleTable.push(lastTableEntry = {
							sampleCount: 1,
							sampleDelta: delta,
						});
					}

					if (lastTableEntry.sampleDelta === durationInTimescale) {
						// The sample's duration matches the delta, so we can increment the count
						lastTableEntry.sampleCount++;
					} else {
						// Add a new entry in order to maintain the last sample's true duration
						trackData.timeToSampleTable.push({
							sampleCount: 1,
							sampleDelta: durationInTimescale,
						});
					}

					const lastCompositionTimeOffsetTableEntry = last(trackData.compositionTimeOffsetTable);
					assert(lastCompositionTimeOffsetTableEntry);

					if (
						lastCompositionTimeOffsetTableEntry.sampleCompositionTimeOffset === sampleCompositionTimeOffset
					) {
						// Simply increment the count
						lastCompositionTimeOffsetTableEntry.sampleCount++;
					} else {
						// The composition time offset has changed, so create a new entry with the new composition time
						// offset
						trackData.compositionTimeOffsetTable.push({
							sampleCount: 1,
							sampleCompositionTimeOffset: sampleCompositionTimeOffset,
						});
					}
				}
			} else {
				// Decode timestamp of the first sample
				trackData.lastTimescaleUnits = intoTimescale(sample.decodeTimestamp, trackData.timescale, false);

				if (!this.isFragmented) {
					trackData.timeToSampleTable.push({
						sampleCount: 1,
						sampleDelta: durationInTimescale,
					});
					trackData.compositionTimeOffsetTable.push({
						sampleCount: 1,
						sampleCompositionTimeOffset: sampleCompositionTimeOffset,
					});
				}
			}

			trackData.lastSample = sample;
		}

		trackData.timestampProcessingQueue.length = 0;

		assert(trackData.lastSample);
		assert(trackData.lastTimescaleUnits !== null);

		if (nextSample) {
			// The last sample fills the time until the next key frame, where the next group starts. The next sample
			// will also set the last sample's duration, but the last sample may get written before that.
			const nextTimestampInTimescale = intoTimescale(nextSample.timestamp, trackData.timescale);
			const stepToNextKeyFrame = nextTimestampInTimescale - Math.round(trackData.lastTimescaleUnits);

			// With open GOPs, the last sample's decode timestamp may already lie past the next key frame. Then, it
			// still gets a regular decode step to keep decode timestamps strictly increasing, and the next group starts
			// later. If we didn't do this, we'd get duplicate DTSs.
			trackData.lastSample.timescaleUnitsToNextSample = stepToNextKeyFrame > 0
				? stepToNextKeyFrame
				: lastDecodeStep;
		}
	}

	private async registerSample(trackData: IsobmffTrackData, sample: Sample) {
		if (sample.type === 'key') {
			this.processTimestamps(trackData, sample);
		}
		trackData.timestampProcessingQueue.push(sample);

		trackData.sampleQueue.push(sample);
		await this.interleaveSamples();
	}

	private async addSampleToTrack(trackData: IsobmffTrackData, sample: Sample) {
		if (!this.isFragmented) {
			trackData.samples.push(sample);

			if (this.fastStart === 'reserve') {
				const maximumPacketCount = trackData.track.metadata.maximumPacketCount;
				assert(maximumPacketCount !== undefined);

				if (trackData.samples.length > maximumPacketCount) {
					throw new Error(
						`Track #${trackData.track.id} has already reached the maximum packet count`
						+ ` (${maximumPacketCount}). Either add fewer packets or increase the maximum packet count.`,
					);
				}
			}
		}

		let beginNewChunk = false;
		if (!trackData.currentChunk) {
			beginNewChunk = true;
		} else {
			// Timestamp don't need to be monotonic (think B-frames), so we may need to update the start timestamp of
			// the chunk
			trackData.currentChunk.startTimestamp = Math.min(
				trackData.currentChunk.startTimestamp,
				sample.timestamp,
			);

			const currentChunkDuration = sample.timestamp - trackData.currentChunk.startTimestamp;

			if (this.isFragmented) {
				// We can only finalize this fragment (and begin a new one) if we know that each track will be able to
				// start the new one with a key frame.
				const keyFrameQueuedEverywhere = this.trackDatas.every((otherTrackData) => {
					if (trackData === otherTrackData) {
						return sample.type === 'key';
					}

					const firstQueuedSample = otherTrackData.sampleQueue[0];
					if (firstQueuedSample) {
						return firstQueuedSample.type === 'key';
					}

					return this.closedTracks.has(otherTrackData.track);
				});

				// The first fragment comes with the moov box, whose edit lists need the start offset of every track
				const startOffsetsKnown = this.wroteFragmentedHeader
					|| this.trackDatas.every(x => x.startTimestampOffset !== null || this.closedTracks.has(x.track));

				if (
					currentChunkDuration >= this.minimumFragmentDuration
					&& keyFrameQueuedEverywhere
					&& sample.timestamp > this.maxWrittenTimestamp
					&& startOffsetsKnown
				) {
					beginNewChunk = true;
					await this.finalizeFragment();
				}
			} else {
				beginNewChunk = currentChunkDuration >= MIN_CHUNK_DURATION; // Chunk is long enough, we need a new one
			}
		}

		if (beginNewChunk) {
			if (!this.isFragmented) {
				// See if we can finalize the chunk of the other tracks too. We can do this because samples are added
				// interleaved by timestamp anyway. It's important that chunks are finalized and emitted in
				// chronological order because some players behave better if this is the case.
				const tracksToFinalize = this.trackDatas
					.filter(x => (
						x.currentChunk
						&& sample.timestamp - x.currentChunk.startTimestamp >= MIN_CHUNK_DURATION
					))
					.sort((a, b) => a.currentChunk!.startTimestamp - b.currentChunk!.startTimestamp);

				for (const otherTrackData of tracksToFinalize) {
					await this.finalizeCurrentChunk(otherTrackData);
				}
			}

			trackData.currentChunk = {
				startTimestamp: sample.timestamp,
				samples: [],
				offset: null,
				moofOffset: null,
			};
		}

		assert(trackData.currentChunk);
		trackData.currentChunk.samples.push(sample);

		if (this.isFragmented) {
			this.maxWrittenTimestamp = Math.max(this.maxWrittenTimestamp, sample.timestamp);
			this.maxWrittenEndTimestamp = Math.max(this.maxWrittenEndTimestamp, sample.timestamp + sample.duration);
			this.minWrittenTimestamp = Math.min(this.minWrittenTimestamp, sample.timestamp);
		}
	}

	private async finalizeCurrentChunk(trackData: IsobmffTrackData) {
		assert(!this.isFragmented);
		assert(this.writer);

		const chunk = trackData.currentChunk;
		assert(chunk);
		trackData.currentChunk = null;

		trackData.finalizedChunks.push(chunk);

		let sampleCount = chunk.samples.length;
		if (trackData.type === 'audio' && trackData.info.requiresPcmTransformation) {
			sampleCount = chunk.samples
				.reduce((acc, sample) => acc + intoTimescale(sample.duration, trackData.timescale), 0);
		}

		if (
			trackData.compactlyCodedChunkTable.length === 0
			|| last(trackData.compactlyCodedChunkTable)!.samplesPerChunk !== sampleCount
		) {
			trackData.compactlyCodedChunkTable.push({
				firstChunk: trackData.finalizedChunks.length, // 1-indexed
				samplesPerChunk: sampleCount,
			});
		}

		if (this.fastStart === 'in-memory') {
			chunk.offset = 0; // We'll compute the proper offset when finalizing
			this.finalizedChunks.push(chunk);
			return;
		}

		// Write out the data
		chunk.offset = this.writer.getPos();
		for (const sample of chunk.samples) {
			assert(sample.data);
			this.writer.write(sample.data);
			sample.data = null; // Can be GC'd
		}
		chunk.samples.length = 0; // Only the chunk's offset is needed from now on

		await this.writer.flush();
	}

	private async interleaveSamples(isFinalCall = false) {
		if (!isFinalCall && !this.allTracksAreKnown()) {
			return; // We can't interleave yet as we don't yet know how many tracks we'll truly have
		}

		if (this.fastStart === 'reserve' && !this.mdat) {
			await this.createFastStartReserveMdat();
		}

		outer:
		while (true) {
			let trackWithMinTimestamp: IsobmffTrackData | null = null;
			let minTimestamp = Infinity;

			for (const trackData of this.trackDatas) {
				if (!isFinalCall && trackData.sampleQueue.length === 0 && !this.closedTracks.has(trackData.track)) {
					break outer;
				}

				if (trackData.sampleQueue.length > 0 && trackData.sampleQueue[0]!.timestamp < minTimestamp) {
					trackWithMinTimestamp = trackData;
					minTimestamp = trackData.sampleQueue[0]!.timestamp;
				}
			}

			if (!trackWithMinTimestamp) {
				break;
			}

			const sample = trackWithMinTimestamp.sampleQueue.shift()!;
			await this.addSampleToTrack(trackWithMinTimestamp, sample);
		}
	}

	private async finalizeFragment(flushWriter = !this.isCmaf) {
		assert(this.isFragmented);

		if (!this.wroteFragmentedHeader) {
			this.wroteFragmentedHeader = true;

			const boxWriter = this.initBoxWriter ?? this.boxWriter;
			assert(boxWriter);

			if (this.formatOptions.onMoov) {
				boxWriter.writer.startTrackingWrites();
			}

			this.ensureOneEnabledTrack();

			// Write the moov box now that we have all decoder configs
			const movieBox = moov(this);
			boxWriter.writeBox(movieBox);

			if (this.formatOptions.onMoov) {
				const { data, start } = boxWriter.writer.stopTrackingWrites();
				this.formatOptions.onMoov(data, start);
			}

			if (this.isCmaf) {
				assert(this.initWriter);
				await this.initWriter.flush();
				await this.initWriter.finalize(); // Init segment is done

				// Only now, init the main writer; this way the init writer is fully done before the main writer is
				// even acquired
				this.writer = await this.output._getRootWriter(true);
				this.boxWriter = new IsobmffBoxWriter(this.writer);

				const stypSize = this.boxWriter.measureBox(styp());
				const sidxSize = this.boxWriter.measureBox(sidx(this, 0));
				this.segmentHeaderSize = stypSize + sidxSize;

				this.writer.seek(this.segmentHeaderSize); // Make room for the header to be written later
			}
		}

		assert(this.writer);
		assert(this.boxWriter);

		// Not all tracks need to be present in every fragment
		const tracksInFragment = this.trackDatas.filter(x => x.currentChunk);

		if (tracksInFragment.length === 0) {
			// Zero tracks in this fragment and thus no fragment data

			if (flushWriter) {
				await this.writer.flush();
			}

			return;
		}

		const fragmentNumber = this.nextFragmentNumber++;

		// Create an initial moof box and measure it; we need this to know where the following mdat box will begin
		const moofBox = moof(fragmentNumber, tracksInFragment);
		const moofOffset = this.writer.getPos();
		const mdatStartPos = moofOffset + this.boxWriter.measureBox(moofBox);

		let currentPos = mdatStartPos + MIN_BOX_HEADER_SIZE;
		let fragmentStartTimestamp = Infinity;
		for (let i = 0; i < tracksInFragment.length; i++) {
			const trackData = tracksInFragment[i]!;
			assert(trackData.currentChunk);
			assert(trackData.startTimestampOffset !== null);

			fragmentStartTimestamp = Math.min(fragmentStartTimestamp, trackData.currentChunk.startTimestamp);

			trackData.currentChunk.offset = currentPos;
			trackData.currentChunk.moofOffset = moofOffset;
			trackData.currentChunk.startTimestamp -= trackData.startTimestampOffset;

			for (const sample of trackData.currentChunk.samples) {
				currentPos += sample.size;

				sample.timestamp -= trackData.startTimestampOffset;
				sample.decodeTimestamp -= trackData.startTimestampOffset;
			}
		}

		let mdatSize = currentPos - mdatStartPos;
		const needsLargeMdatSize = mdatSize >= 2 ** 32;

		if (needsLargeMdatSize) {
			// Shift all offsets by 8. Previously, all chunks were shifted assuming the large box size, but due to what
			// I suspect is a bug in WebKit, it failed in Safari (when livestreaming with MSE, not for static playback).
			for (const trackData of tracksInFragment) {
				trackData.currentChunk!.offset! += MAX_BOX_HEADER_SIZE - MIN_BOX_HEADER_SIZE;
			}

			mdatSize += MAX_BOX_HEADER_SIZE - MIN_BOX_HEADER_SIZE;
		}

		// trun's data offset is a signed 32-bit integer relative to the moof
		if (last(tracksInFragment)!.currentChunk!.offset! - moofOffset >= 2 ** 31) {
			throw new Error(
				'The data of a fragment\'s track must start less than 2 GiB after its moof box; use shorter fragments.',
			);
		}

		if (this.formatOptions.onMoof) {
			this.writer.startTrackingWrites();
		}

		const newMoofBox = moof(fragmentNumber, tracksInFragment);
		this.boxWriter.writeBox(newMoofBox);

		if (this.formatOptions.onMoof) {
			const { data, start } = this.writer.stopTrackingWrites();
			this.formatOptions.onMoof(data, start, fragmentStartTimestamp);
		}

		assert(this.writer.getPos() === mdatStartPos);

		if (this.formatOptions.onMdat) {
			this.writer.startTrackingWrites();
		}

		const mdatBox = mdat(needsLargeMdatSize);
		mdatBox.size = mdatSize;
		this.boxWriter.writeBox(mdatBox);

		this.writer.seek(mdatStartPos + (needsLargeMdatSize ? MAX_BOX_HEADER_SIZE : MIN_BOX_HEADER_SIZE));

		// Write sample data
		for (const trackData of tracksInFragment) {
			for (const sample of trackData.currentChunk!.samples) {
				this.writer.write(sample.data!);
				sample.data = null; // Can be GC'd
			}
		}

		if (this.formatOptions.onMdat) {
			const { data, start } = this.writer.stopTrackingWrites();
			this.formatOptions.onMdat(data, start);
		}

		for (let i = 0; i < tracksInFragment.length; i++) {
			const trackData = tracksInFragment[i]!;
			assert(trackData.currentChunk);

			if (!this.isCmaf) {
				// tfra must point to sync samples, so skip fragments without one. This should never happen in practice
				// since all fragments begin with a sync sample for every track anyways.
				const sampleIndex = trackData.currentChunk.samples.findIndex(sample => sample.type === 'key');
				if (sampleIndex !== -1) {
					trackData.tfraEntries.push({
						timestamp: trackData.currentChunk.samples[sampleIndex]!.timestamp,
						moofOffset,
						trafIndex: i,
						sampleIndex,
					});
				}
			}

			trackData.currentChunk = null;
		}

		if (flushWriter) {
			await this.writer.flush();
		}
	}

	private async createFastStartReserveMdat() {
		assert(this.writer);
		assert(this.boxWriter);

		this.ensureOneEnabledTrack();

		// We finally know all tracks, let's reserve space for the moov box
		const moovBox = moov(this);
		const moovSize = this.boxWriter.measureBox(moovBox);

		const reservedSize = moovSize
			+ this.computeSampleTableSizeUpperBound()
			+ 4096; // Just a little extra headroom

		assert(this.ftypSize !== null);
		this.writer.seek(this.ftypSize + reservedSize);

		if (this.formatOptions.onMdat) {
			this.writer.startTrackingWrites();
		}

		this.mdat = mdat(true);
		this.boxWriter.writeBox(this.mdat);
	}

	private computeSampleTableSizeUpperBound() {
		assert(this.fastStart === 'reserve');

		let upperBound = 0;

		for (const trackData of this.trackDatas) {
			const n = trackData.track.metadata.maximumPacketCount;
			assert(n !== undefined); // We validated this earlier

			// Given the max allowed packet count, compute the space they'll take up in the Sample Table Box, assuming
			// the worst case for each individual box:

			// stts box - since it is compactly coded, the maximum length of this table will be 2/3n
			upperBound += (4 + 4) * Math.ceil(2 / 3 * n);
			// stss box - 1 entry per sample
			upperBound += 4 * n;
			// ctts box - since it is compactly coded, the maximum length of this table will be 2/3n
			upperBound += (4 + 4) * Math.ceil(2 / 3 * n);
			// stsc box - since it is compactly coded, the maximum length of this table will be 2/3n
			upperBound += (4 + 4 + 4) * Math.ceil(2 / 3 * n);
			// stsz box - 1 entry per sample
			upperBound += 4 * n;
			// co64 box - we assume 1 sample per chunk and 64-bit chunk offsets (co64 instead of stco)
			upperBound += 8 * n;

			if (trackData.type === 'audio') {
				// sgpd box - 1 roll distance per sample, in case each sample's preroll differs from the one before
				upperBound += 2 * n;
				// sbgp box - 1 entry per sample, for the same reason
				upperBound += (4 + 4) * n;
			}
		}

		return upperBound;
	}

	override async onTrackClose(track: OutputTrack) {
		const release = await this.mutex.acquire();

		try {
			const trackData = this.trackDatas.find(x => x.track === track);
			if (trackData?.type === 'subtitle' && track.source._codec === 'webvtt') {
				await this.processWebVTTCues(trackData, Infinity);
			}
			if (trackData?.type === 'audio' && trackData.info.pendingEac3Packets.length > 0) {
				await this.writePendingEac3Packets(trackData);
			}

			this.closedTracks.add(track);

			if (trackData) {
				this.processTimestamps(trackData);
			}

			if (this.allTracksAreKnown()) {
				this.allTracksKnown.resolve();
			}

			// Since a track is now closed, we may be able to write out chunks that were previously waiting
			await this.interleaveSamples();
		} finally {
			release();
		}
	}

	ensureOneEnabledTrack() {
		// If no track of a given type is enabled, force the first one to be enabled. Otherwise the video won't play in
		// players like QuickTime.
		// https://github.com/Vanilagy/mediabunny/pull/391
		for (const type of ['video', 'audio', 'subtitle'] as TrackType[]) {
			const tracks = this.trackDatas.filter(t => t.type === type);
			if (tracks.length === 0) {
				continue;
			}

			const hasEnabled = tracks.some(t => t.track.metadata.disposition?.default !== false);
			if (!hasEnabled) {
				const firstTrack = tracks[0]!;

				firstTrack.track.metadata.disposition = {
					...firstTrack.track.metadata.disposition,
					default: true,
				};
			}
		}
	}

	/** Internal function for external callers who want to full control fragment boundaries. */
	async forceFragmentFinalization() {
		assert(this.isFragmented);

		const release = await this.mutex.acquire();

		try {
			for (const trackData of this.trackDatas) {
				if (trackData.type === 'subtitle' && trackData.track.source._codec === 'webvtt') {
					await this.processWebVTTCues(trackData, Infinity);
				}

				this.processTimestamps(trackData);
			}

			await this.interleaveSamples(true);
			await this.finalizeFragment();
		} finally {
			release();
		}
	}

	private async writePendingEac3Packets(trackData: IsobmffAudioTrackData) {
		const packets = trackData.info.pendingEac3Packets.map(x => x.packet);
		trackData.info.pendingEac3Packets.length = 0;

		let data = packets[0]!.data;
		if (packets.length > 1) {
			data = new Uint8Array(packets.reduce((sum, packet) => sum + packet.data.byteLength, 0));

			let offset = 0;
			for (const packet of packets) {
				data.set(packet.data, offset);
				offset += packet.data.byteLength;
			}
		}

		const duration = packets.reduce((sum, packet) => sum + packet.duration, 0);
		const sample = this.createSampleForTrack(trackData, data, packets[0]!.timestamp, duration, 'key', 0);
		await this.registerSample(trackData, sample);
	}

	/** Finalizes the file, making it ready for use. Must be called after all video and audio chunks have been added. */
	async finalize() {
		const release = await this.mutex.acquire();

		this.allTracksKnown.resolve();
		this.ensureOneEnabledTrack();

		for (const trackData of this.trackDatas) {
			if (trackData.type === 'subtitle' && trackData.track.source._codec === 'webvtt') {
				await this.processWebVTTCues(trackData, Infinity);
			}
			if (trackData.type === 'audio' && trackData.info.pendingEac3Packets.length > 0) {
				await this.writePendingEac3Packets(trackData);
			}

			this.closedTracks.add(trackData.track);
			this.processTimestamps(trackData);
		}

		await this.interleaveSamples(true);

		if (this.isFragmented) {
			await this.finalizeFragment(false); // Don't flush the last fragment as we will flush it with the mfra box
		} else {
			const tracksToFinalize = this.trackDatas
				.filter(x => x.currentChunk)
				.sort((a, b) => a.currentChunk!.startTimestamp - b.currentChunk!.startTimestamp);

			for (const trackData of tracksToFinalize) {
				await this.finalizeCurrentChunk(trackData);
			}

			for (const trackData of this.trackDatas) {
				// Now that we have all samples, we can replace the nominal bitrates with measured ones
				const span = presentationSpan(trackData);
				if (span > 0) {
					let totalBytes = 0;
					for (const sample of trackData.samples) {
						totalBytes += sample.size;
					}

					trackData.avgBitrate = Math.round(8 * totalBytes / span);
				} else {
					trackData.avgBitrate = 0;
				}

				// Sliding one-second window over the samples in decode order
				let windowStart = 0;
				let windowBytes = 0;
				let maxWindowBytes = 0;
				for (let i = 0; i < trackData.samples.length; i++) {
					const sample = trackData.samples[i]!;
					windowBytes += sample.size;

					while (sample.decodeTimestamp - trackData.samples[windowStart]!.decodeTimestamp >= 1) {
						windowBytes -= trackData.samples[windowStart]!.size;
						windowStart++;
					}

					maxWindowBytes = Math.max(maxWindowBytes, windowBytes);
				}
				trackData.maxBitrate = 8 * maxWindowBytes;

				if (trackData.startTimestampOffset !== null) {
					// Shift all of the samples by the start offset. We'll then write out an edit list that will shift
					// them back to their proper spot in the composition.
					for (let i = 0; i < trackData.samples.length; i++) {
						const sample = trackData.samples[i]!;
						sample.timestamp -= trackData.startTimestampOffset;
						sample.decodeTimestamp -= trackData.startTimestampOffset;
					}
				}
			}
		}

		assert(this.writer);
		assert(this.boxWriter);

		if (this.fastStart === 'in-memory') {
			this.mdat = mdat(false);
			let mdatSize: number;

			// We know how many chunks there are, but computing the chunk positions requires an iterative approach:
			// In order to know where the first chunk should go, we first need to know the size of the moov box. But we
			// cannot write a proper moov box without first knowing all chunk positions, since tracks with chunks past
			// 4 GiB need the larger co64 box, and a large mdat needs a larger header. So, we measure the boxes, place
			// the chunks after them, and repeat until the measured sizes stop changing. This converges eventually:
			// boxes only ever switch to their larger variants, which pushes the chunks further back, so they can never
			// switch back.

			let previousHeaderSize: number | null = null;
			while (true) {
				const movieBoxSize = this.boxWriter.measureBox(moov(this));
				const mdatHeaderSize = this.boxWriter.measureBox(this.mdat);
				const headerSize = movieBoxSize + mdatHeaderSize;
				if (headerSize === previousHeaderSize) {
					break;
				}
				previousHeaderSize = headerSize;

				mdatSize = mdatHeaderSize;
				let currentChunkPos = this.writer.getPos() + headerSize;

				for (const chunk of this.finalizedChunks) {
					chunk.offset = currentChunkPos;
					for (const { data } of chunk.samples) {
						assert(data);
						currentChunkPos += data.byteLength;
						mdatSize += data.byteLength;
					}
				}

				if (mdatSize >= 2 ** 32) {
					this.mdat.largeSize = true;
				}
			}

			if (this.formatOptions.onMoov) {
				this.writer.startTrackingWrites();
			}

			const movieBox = moov(this);
			this.boxWriter.writeBox(movieBox);

			if (this.formatOptions.onMoov) {
				const { data, start } = this.writer.stopTrackingWrites();
				this.formatOptions.onMoov(data, start);
			}

			if (this.formatOptions.onMdat) {
				this.writer.startTrackingWrites();
			}

			this.mdat.size = mdatSize!;
			this.boxWriter.writeBox(this.mdat);

			for (const chunk of this.finalizedChunks) {
				for (const sample of chunk.samples) {
					assert(sample.data);
					this.writer.write(sample.data);
					sample.data = null;
				}

				await this.writer.flush(); // Flush now so that the target doesn't buffer excessively
			}

			if (this.formatOptions.onMdat) {
				const { data, start } = this.writer.stopTrackingWrites();
				this.formatOptions.onMdat(data, start);
			}
		} else if (this.isFragmented) {
			if (this.isCmaf) {
				const contentSize = this.segmentHeaderSize !== null
					? this.writer.getPos() - this.segmentHeaderSize
					: 0;
				if (contentSize >= 2 ** 31) {
					throw new Error(
						'CMAF segments must be smaller than 2 GiB, as their sidx box can\'t index anything larger.',
					);
				}

				this.writer.seek(0);

				// Write styp and sidx to the start; we recently made space for these
				this.boxWriter.writeBox(styp());
				this.boxWriter.writeBox(sidx(this, contentSize));
			} else {
				// Append the mfra box to the end of the file for better random access
				const startPos = this.writer.getPos();
				const mfraBox = mfra(this.trackDatas);
				this.boxWriter.writeBox(mfraBox);

				// Patch the 'size' field of the mfro box at the end of the mfra box now that we know its actual size
				const mfraBoxSize = this.writer.getPos() - startPos;
				this.writer.seek(this.writer.getPos() - 4);
				this.boxWriter.writeU32(mfraBoxSize);
			}
		} else {
			assert(this.mdat);

			const mdatPos = this.boxWriter.offsets.get(this.mdat);
			assert(mdatPos !== undefined);
			const mdatSize = this.writer.getPos() - mdatPos;
			this.mdat.size = mdatSize;
			this.mdat.largeSize = mdatSize >= 2 ** 32; // Only use the large size if we need it
			this.boxWriter.patchBox(this.mdat);

			if (this.formatOptions.onMdat) {
				const { data, start } = this.writer.stopTrackingWrites();
				this.formatOptions.onMdat(data, start);
			}

			const movieBox = moov(this);

			if (this.fastStart === 'reserve') {
				assert(this.ftypSize !== null);
				const reservedSpace = this.boxWriter.offsets.get(this.mdat)! - this.ftypSize;
				const moovSize = this.boxWriter.measureBox(movieBox);

				if (moovSize + 8 > reservedSpace) {
					throw new Error(
						`The moov box (${moovSize} bytes) plus a free box (8 bytes) exceed the space reserved for them`
						+ ` (${reservedSpace} bytes) with fastStart: 'reserve'. This is a bug; please report it.`,
					);
				}

				// The free box fills up the rest of the reserved space, behind the moov box
				this.writer.seek(this.ftypSize + moovSize);
				this.boxWriter.writeBox(free(reservedSpace - moovSize));
				this.writer.seek(this.ftypSize);
			}

			if (this.formatOptions.onMoov) {
				this.writer.startTrackingWrites();
			}

			this.boxWriter.writeBox(movieBox);

			if (this.formatOptions.onMoov) {
				const { data, start } = this.writer.stopTrackingWrites();
				this.formatOptions.onMoov(data, start);
			}
		}

		release();
	}
}
