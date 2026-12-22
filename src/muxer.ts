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
	MediaCodec,
	SUBTITLE_CODECS,
	SubtitleCodec,
	VIDEO_CODECS,
	VideoCodec,
} from './codec';
import { AsyncMutex } from './misc';
import { Output, OutputAudioTrack, OutputSubtitleTrack, OutputTrack, OutputVideoTrack } from './output';
import type { TrackCountLimits } from './output-format';
import { EncodedPacket, PacketType } from './packet';
import { SubtitleCue, SubtitleMetadata } from './subtitles';

export abstract class Muxer {
	output: Output;
	mutex = new AsyncMutex();

	constructor(output: Output) {
		this.output = output;
	}

	abstract start(): Promise<void>;
	abstract getMimeType(): Promise<string>;
	abstract addEncodedVideoPacket(
		track: OutputVideoTrack,
		packet: EncodedPacket,
		meta?: EncodedVideoChunkMetadata
	): Promise<void>;
	abstract addEncodedAudioPacket(
		track: OutputAudioTrack,
		packet: EncodedPacket,
		meta?: EncodedAudioChunkMetadata
	): Promise<void>;
	abstract addSubtitleCue(track: OutputSubtitleTrack, cue: SubtitleCue, meta?: SubtitleMetadata): Promise<void>;
	abstract finalize(): Promise<void>;

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	async onTrackClose(track: OutputTrack) {}

	private trackPacketOrderValidators = new WeakMap<OutputTrack, PacketOrderValidator>();

	protected validateTimestamp(track: OutputTrack, timestampInSeconds: number, isKeyPacket: boolean) {
		let validator = this.trackPacketOrderValidators.get(track);
		if (!validator) {
			validator = new PacketOrderValidator();
			this.trackPacketOrderValidators.set(track, validator);
		}

		const type = isKeyPacket ? 'key' : 'delta';
		if (validator.digest(timestampInSeconds, type)) {
			return;
		}

		if (validator.maxTimestamp === null) {
			throw new Error('First packet must be a key packet.');
		}

		const largestTimestamp = type === 'key'
			? validator.maxTimestamp
			: validator.maxTimestampBeforeLastKeyPacket;
		throw new Error(
			`Timestamps cannot be smaller than the largest timestamp of the previous GOP (a GOP begins with a`
			+ ` key packet and ends right before the next key packet). Got ${timestampInSeconds}s, but largest`
			+ ` timestamp is ${largestTimestamp}s.`,
		);
	}
}

export class PacketOrderValidator {
	maxTimestamp: number | null = null;
	maxTimestampBeforeLastKeyPacket: number | null = null;

	check(timestamp: number, type: PacketType) {
		if (this.maxTimestamp === null) {
			return type === 'key';
		}

		// A key packet starts a new GOP, making the current one the previous one
		const maxTimestampOfPreviousGop = type === 'key' ? this.maxTimestamp : this.maxTimestampBeforeLastKeyPacket;
		return maxTimestampOfPreviousGop === null || timestamp >= maxTimestampOfPreviousGop;
	}

	digest(timestamp: number, type: PacketType) {
		if (!this.check(timestamp, type)) {
			return false;
		}

		if (type === 'key') {
			this.maxTimestampBeforeLastKeyPacket = this.maxTimestamp;
		}
		this.maxTimestamp = Math.max(this.maxTimestamp ?? -Infinity, timestamp);

		return true;
	}
}

export class NullMuxer extends Muxer {
	async start() {}

	async getMimeType() {
		return 'application/x-black-hole';
	}

	async addEncodedVideoPacket() {}
	async addEncodedAudioPacket() {}
	async addSubtitleCue() {}
	async finalize() {}
}

/**
 * Base class representing an output media file format.
 * @group Output formats
 * @public
 */
export abstract class OutputFormat {
	/** @internal */
	abstract _createMuxer(output: Output): Muxer;
	/** @internal */
	abstract get _name(): string;

	/** The file extension used by this output format, beginning with a dot. */
	abstract get fileExtension(): string;
	/** The base MIME type of the output format. */
	abstract get mimeType(): string;
	/** Returns a list of media codecs that this output format can contain. */
	abstract getSupportedCodecs(): MediaCodec[];
	/** Returns the number of tracks that this output format supports. */
	abstract getSupportedTrackCounts(): TrackCountLimits;
	/** Whether this output format supports video rotation and flip metadata. */
	abstract get supportsVideoTransformationMetadata(): boolean;
	/**
	 * Whether this output format supports video rotation metadata.
	 * @deprecated Use {@link OutputFormat.supportsVideoTransformationMetadata} instead.
	 */
	get supportsVideoRotationMetadata() {
		return this.supportsVideoTransformationMetadata;
	}
	/**
	 * Whether this output format's tracks store timestamped media data. When `true`, the timestamps of added packets
	 * will be respected, allowing things like gaps in media data or non-zero start times. When `false`, the format's
	 * media data implicitly starts at zero and follows an implicit sequential timing from there, using the intrinsic
	 * durations of the media data.
	 */
	abstract get supportsTimestampedMediaData(): boolean;
	/**
	 * The degree to which this output format supports writing media data with negative timestamps.
	 * - `'full'` - Negative timestamps are fully supported.
	 * - `'prefer-non-negative'` - Negative timestamps are technically supported, but their use is discouraged.
	 * - `'none'` - Negative timestamps are not supported.
	 * - `null` - Not applicable since the container doesn't support timestamped media at all.
	 */
	abstract get negativeTimestampSupport(): 'full' | 'prefer-non-negative' | 'none' | null;

	/**
	 * Whether this output format, as configured, requires {@link BaseTrackMetadata.maximumPacketCount} to be set in
	 * the metadata of every track added to it.
	 */
	get requiresMaximumPacketCount() {
		return false;
	}

	/** Returns a list of video codecs that this output format can contain. */
	getSupportedVideoCodecs(): VideoCodec[] {
		return this.getSupportedCodecs()
			.filter(codec => (VIDEO_CODECS as readonly string[]).includes(codec)) as VideoCodec[];
	}

	/** Returns a list of audio codecs that this output format can contain. */
	getSupportedAudioCodecs(): AudioCodec[] {
		return this.getSupportedCodecs()
			.filter(codec => (AUDIO_CODECS as readonly string[]).includes(codec)) as AudioCodec[];
	}

	/** Returns a list of subtitle codecs that this output format can contain. */
	getSupportedSubtitleCodecs(): SubtitleCodec[] {
		return this.getSupportedCodecs()
			.filter(codec => (SUBTITLE_CODECS as readonly string[]).includes(codec)) as SubtitleCodec[];
	}

	/** @internal */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	_codecUnsupportedHint(codec: MediaCodec) {
		return '';
	}

	/** @internal */
	_isFragmentedIsobmff() {
		return false;
	}

	/** @internal */
	_withoutXingHeader(): OutputFormat {
		return this;
	}
}
