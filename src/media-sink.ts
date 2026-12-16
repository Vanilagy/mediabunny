/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { parsePcmCodec, PCM_AUDIO_CODECS, PcmAudioCodec, VideoCodec, AudioCodec, OPUS_SAMPLE_RATE } from './codec';
import {
	addAvcBitstreamRestriction,
	AvcNalUnitType,
	concatAvcNalUnits,
	countShownVideoFrames,
	deserializeAvcDecoderConfigurationRecord,
	determineVideoPacketType,
	extractNalUnitTypeForAvc,
	extractNalUnitTypeForHevc,
	HevcNalUnitType,
	iterateAvcNalUnits,
	iterateHevcNalUnits,
	parseAvcSps,
	parseOpusIdentificationHeader,
	sanitizeHevcPacketForChromium,
	serializeAvcDecoderConfigurationRecord,
} from './codec-data';
import { CustomVideoDecoder, customVideoDecoders, CustomAudioDecoder, customAudioDecoders } from './custom-coder';
import { InputDisposedError } from './input';
import { InputAudioTrack, InputTrack, InputVideoTrack } from './input-track';
import {
	AnyIterable,
	assert,
	assertNever,
	CallSerializer,
	clamp,
	colorSpaceIsComplete,
	createWorker,
	getInt24,
	getUint24,
	insertSorted,
	isAndroid,
	isChromium,
	isFirefox,
	isNumber,
	isWebKit,
	last,
	mapAsyncGenerator,
	missingWebCodecsClassMessage,
	promiseWithResolvers,
	removeItem,
	Rotation,
	roundToDivisor,
	toAsyncIterator,
	toDataView,
	toUint8Array,
	validateAnyIterable,
} from './misc';
import { EncodedPacket } from './packet';
import { fromAlaw, fromUlaw } from './pcm';
import {
	AudioSample,
	clampCropRectangle,
	CropRectangle,
	validateCropRectangle,
	VideoSample,
	VideoSamplePixelFormat,
} from './sample';

/**
 * Additional options for controlling packet retrieval.
 * @group Media sinks
 * @public
 */
export type PacketRetrievalOptions = {
	/**
	 * When set to `true`, only packet metadata (like timestamp) will be retrieved - the actual packet data will not
	 * be loaded.
	 */
	metadataOnly?: boolean;

	/**
	 * When set to `true`, key packets will be verified upon retrieval by looking into the packet's bitstream.
	 * If not enabled, the packet types will be determined solely by what's stored in the containing file and may be
	 * incorrect, potentially leading to decoder errors. Since determining a packet's actual type requires looking into
	 * its data, this option cannot be enabled together with `metadataOnly`.
	 */
	verifyKeyPackets?: boolean;

	/**
	 * When querying packets in live media that are in the future relative to the current live edge, Mediabunny will,
	 * by default, wait for the stream to advance until the query can be satisfied. In a sense, Mediabunny simply treats
	 * live streams as media files that are still being written, and any read that depends on future information will
	 * wait until it can be fulfilled.
	 *
	 * If you want to query packets based only on the currently known information, set this field to `true` - this way,
	 * Mediabunny will never wait for the live stream to catch up.
	 *
	 * For non-live media, this field has no effect.
	 */
	skipLiveWait?: boolean;
};

const validatePacketRetrievalOptions = (options: PacketRetrievalOptions) => {
	if (!options || typeof options !== 'object') {
		throw new TypeError('options must be an object.');
	}
	if (options.metadataOnly !== undefined && typeof options.metadataOnly !== 'boolean') {
		throw new TypeError('options.metadataOnly, when defined, must be a boolean.');
	}
	if (options.verifyKeyPackets !== undefined && typeof options.verifyKeyPackets !== 'boolean') {
		throw new TypeError('options.verifyKeyPackets, when defined, must be a boolean.');
	}
	if (options.verifyKeyPackets && options.metadataOnly) {
		throw new TypeError('options.verifyKeyPackets and options.metadataOnly cannot be enabled together.');
	}
	if (options.skipLiveWait !== undefined && typeof options.skipLiveWait !== 'boolean') {
		throw new TypeError('options.skipLiveWait, when defined, must be a boolean.');
	}
};

const validateTimestamp = (timestamp: number) => {
	if (!isNumber(timestamp)) {
		throw new TypeError('timestamp must be a number.'); // It can be non-finite, that's fine
	}
};

const maybeFixPacketType = (
	track: InputTrack,
	promise: Promise<EncodedPacket | null>,
	options: PacketRetrievalOptions,
) => {
	if (options.verifyKeyPackets) {
		return promise.then(async (packet) => {
			if (!packet || packet.type === 'delta') {
				return packet;
			}

			const determinedType = await track.determinePacketType(packet);
			if (determinedType) {
				// @ts-expect-error Technically readonly
				packet.type = determinedType;
			}

			return packet;
		});
	} else {
		return promise;
	}
};

/**
 * Sink for retrieving encoded packets from an input track.
 * @group Media sinks
 * @public
 */
export class EncodedPacketSink {
	/** @internal */
	_track: InputTrack;

	/** Creates a new {@link EncodedPacketSink} for the given {@link InputTrack}. */
	constructor(track: InputTrack) {
		if (!(track instanceof InputTrack)) {
			throw new TypeError('track must be an InputTrack.');
		}

		this._track = track;
	}

	/**
	 * Retrieves the track's first packet (in decode order), or null if it has no packets. The first packet is very
	 * likely to be a key packet, but it doesn't have to be.
	 */
	async getFirstPacket(options: PacketRetrievalOptions = {}) {
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		return maybeFixPacketType(this._track, this._track._backing.getFirstPacket(options), options);
	}

	/** Retrieves the track's first key packet (in decode order), or null if it has no key packets. */
	async getFirstKeyPacket(options: PacketRetrievalOptions = {}) {
		validatePacketRetrievalOptions(options);

		const firstPacket = await this.getFirstPacket(options);
		if (!firstPacket) {
			return null;
		}

		if (firstPacket.type === 'key') {
			// Great
			return firstPacket;
		}

		return this.getNextKeyPacket(firstPacket, options);
	}

	/**
	 * Retrieves the packet corresponding to the given timestamp, in seconds. More specifically, returns the last packet
	 * (in presentation order) with a start timestamp less than or equal to the given timestamp. This method can be
	 * used to retrieve a track's last packet using `getPacket(Infinity)`. The method returns null if the timestamp
	 * is before the first packet in the track.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 */
	async getPacket(timestamp: number, options: PacketRetrievalOptions = {}) {
		validateTimestamp(timestamp);
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		return maybeFixPacketType(this._track, this._track._backing.getPacket(timestamp, options), options);
	}

	/**
	 * Retrieves the packet following the given packet (in decode order), or null if the given packet is the
	 * last packet.
	 */
	async getNextPacket(packet: EncodedPacket, options: PacketRetrievalOptions = {}) {
		if (!(packet instanceof EncodedPacket)) {
			throw new TypeError('packet must be an EncodedPacket.');
		}
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		return maybeFixPacketType(this._track, this._track._backing.getNextPacket(packet, options), options);
	}

	/**
	 * Retrieves the key packet corresponding to the given timestamp, in seconds. More specifically, returns the last
	 * key packet (in presentation order) with a start timestamp less than or equal to the given timestamp. A key packet
	 * is a packet that doesn't require previous packets to be decoded. This method can be used to retrieve a track's
	 * last key packet using `getKeyPacket(Infinity)`. The method returns null if the timestamp is before the first
	 * key packet in the track.
	 *
	 * To ensure that the returned packet is guaranteed to be a real key frame, enable `options.verifyKeyPackets`.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 */
	async getKeyPacket(timestamp: number, options: PacketRetrievalOptions = {}): Promise<EncodedPacket | null> {
		validateTimestamp(timestamp);
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		if (!options.verifyKeyPackets) {
			return this._track._backing.getKeyPacket(timestamp, options);
		}

		let packet = await this._track._backing.getKeyPacket(timestamp, options);
		while (packet) {
			assert(packet.type === 'key');

			const determinedType = await this._track.determinePacketType(packet);
			if (determinedType !== 'delta') {
				return packet;
			}

			// Try the previous key packet instead (in hopes that it's actually a key packet)
			let step = 1 / await this._track.getTimeResolution();
			let previousPacket: EncodedPacket | null;
			while (true) {
				previousPacket = await this._track._backing.getKeyPacket(packet.timestamp - step, options);
				if (!previousPacket || previousPacket.timestamp < packet.timestamp) {
					break;
				}

				// Huge timestamps, the step wasn't enough to move us, try again
				step *= 2;
			}

			packet = previousPacket;
		}

		return null;
	}

	/**
	 * Retrieves the key packet following the given packet (in decode order), or null if the given packet is the last
	 * key packet.
	 *
	 * To ensure that the returned packet is guaranteed to be a real key frame, enable `options.verifyKeyPackets`.
	 */
	async getNextKeyPacket(packet: EncodedPacket, options: PacketRetrievalOptions = {}): Promise<EncodedPacket | null> {
		if (!(packet instanceof EncodedPacket)) {
			throw new TypeError('packet must be an EncodedPacket.');
		}
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		if (!options.verifyKeyPackets) {
			return this._track._backing.getNextKeyPacket(packet, options);
		}

		let nextPacket = await this._track._backing.getNextKeyPacket(packet, options);
		while (nextPacket) {
			assert(nextPacket.type === 'key');

			const determinedType = await this._track.determinePacketType(nextPacket);
			if (determinedType !== 'delta') {
				return nextPacket;
			}

			// Try the next key packet instead (in hopes that it's actually a key packet)
			nextPacket = await this._track._backing.getNextKeyPacket(nextPacket, options);
		}

		return null;
	}

	/**
	 * Creates an async iterator that yields the packets in this track in decode order. To enable fast iteration, this
	 * method will intelligently preload packets based on the speed of the consumer.
	 *
	 * @param startPacket - (optional) The packet from which iteration should begin. This packet will also be yielded.
	 * @param endPacket - (optional) The packet at which iteration should end. This packet will _not_ be yielded.
	 */
	packets(
		startPacket?: EncodedPacket,
		endPacket?: EncodedPacket,
		options: PacketRetrievalOptions = {},
	): AsyncGenerator<EncodedPacket, void, unknown> {
		if (startPacket !== undefined && !(startPacket instanceof EncodedPacket)) {
			throw new TypeError('startPacket must be an EncodedPacket.');
		}
		if (startPacket !== undefined && startPacket.isMetadataOnly && !options?.metadataOnly) {
			throw new TypeError('startPacket can only be metadata-only if options.metadataOnly is enabled.');
		}
		if (endPacket !== undefined && !(endPacket instanceof EncodedPacket)) {
			throw new TypeError('endPacket must be an EncodedPacket.');
		}
		validatePacketRetrievalOptions(options);

		if (this._track.input._disposed) {
			throw new InputDisposedError();
		}

		const packetQueue: EncodedPacket[] = [];

		let { promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers();
		let { promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers();
		let ended = false;
		let terminated = false;

		// This stores errors that are "out of band" in the sense that they didn't occur in the normal flow of this
		// method but instead in a different context. This error should not go unnoticed and must be bubbled up to
		// the consumer.
		let outOfBandError = null as unknown;
		let hasOutOfBandError = false;

		// Read ahead by about 1 second of media time which smooths over high-latency sources like networks
		const isQueueFull = () => {
			if (packetQueue.length >= 128) {
				return true;
			} else if (packetQueue.length < 8) {
				return false;
			}

			let minTimestamp = Infinity;
			let maxTimestamp = -Infinity;
			for (const packet of packetQueue) {
				minTimestamp = Math.min(minTimestamp, packet.timestamp);
				maxTimestamp = Math.max(maxTimestamp, packet.timestamp);
			}

			return maxTimestamp - minTimestamp >= 1;
		};

		// The following is the "pump" process that keeps pumping packets into the queue
		(async () => {
			let packet = startPacket ?? await this.getFirstPacket(options);

			while (packet && !terminated && !this._track.input._disposed) {
				if (endPacket && packet.sequenceNumber >= endPacket?.sequenceNumber) {
					break;
				}

				if (isQueueFull()) {
					({ promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers());
					await queueDequeue;
					continue;
				}

				packetQueue.push(packet);

				onQueueNotEmpty();
				({ promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers());

				packet = await this.getNextPacket(packet, options);
			}

			ended = true;
			onQueueNotEmpty();
		})().catch((error) => {
			if (!hasOutOfBandError) {
				outOfBandError = error;
				hasOutOfBandError = true;
				onQueueNotEmpty();
			}
		});

		const track = this._track;

		return {
			async next() {
				while (true) {
					if (track.input._disposed) {
						throw new InputDisposedError();
					} else if (terminated) {
						return { value: undefined, done: true };
					} else if (hasOutOfBandError) {
						throw outOfBandError;
					} else if (packetQueue.length > 0) {
						const value = packetQueue.shift()!;
						onQueueDequeue();

						return { value, done: false };
					} else if (ended) {
						return { value: undefined, done: true };
					} else {
						await queueNotEmpty;
					}
				}
			},
			async return() {
				terminated = true;
				onQueueDequeue();
				onQueueNotEmpty();

				return { value: undefined, done: true };
			},
			async throw(error) {
				throw error;
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}
}

const MAX_QUEUE_SIZE = 4;

abstract class DecoderWrapper<
	MediaSample extends VideoSample | AudioSample,
> {
	onDequeue: (() => unknown) | null = null;

	constructor(
		public onSample: (sample: MediaSample) => unknown,
		public onError: (error: unknown) => unknown,
	) {}

	abstract getDecodeQueueSize(): number;
	abstract decode(packet: EncodedPacket): void;
	abstract flush(): Promise<void>;
	abstract close(): void;
}

/**
 * Base class for decoded media sample sinks.
 * @group Media sinks
 * @public
 */
export abstract class BaseMediaSampleSink<
	MediaSample extends VideoSample | AudioSample,
> {
	/** @internal */
	abstract _track: InputTrack;

	/** @internal */
	abstract _createDecoder(
		onSample: (sample: MediaSample) => unknown,
		onError: (error: unknown) => unknown
	): Promise<DecoderWrapper<MediaSample>>;
	/** @internal */
	abstract _createPacketSink(): EncodedPacketSink;
	/** @internal */
	abstract _getPreRollDuration(): Promise<number>;

	/** @internal */
	protected mediaSamplesInRange(
		startTimestamp = -Infinity,
		endTimestamp = Infinity,
		options: PacketRetrievalOptions,
	): AsyncGenerator<MediaSample, void, unknown> {
		validateTimestamp(startTimestamp);
		validateTimestamp(endTimestamp);

		const sampleQueue: MediaSample[] = [];
		let firstSampleQueued = false;
		let lastSample: MediaSample | null = null;
		let { promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers();
		let { promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers();
		let decoderIsFlushed = false;
		let ended = false;
		let terminated = false;
		let decoder: DecoderWrapper<MediaSample> | null = null;

		// This stores errors that are "out of band" in the sense that they didn't occur in the normal flow of this
		// method but instead in a different context. This error should not go unnoticed and must be bubbled up to
		// the consumer.
		let outOfBandError = null as unknown;
		let hasOutOfBandError = false;

		const packetRetrievalOptions: PacketRetrievalOptions = {
			...options,
			verifyKeyPackets: true,
			metadataOnly: false,
		};

		const track = this._track;
		const closeSamples = () => {
			lastSample?.close();
			lastSample = null;
			for (const sample of sampleQueue) {
				sample.close();
			}
			sampleQueue.length = 0;
		};
		const terminate = () => {
			terminated = true;
			ended = true;
			onQueueDequeue();
			onQueueNotEmpty();
		};

		// Disposal must wake an idle pump even if the consumer never advances the iterator again.
		if (!track.input._disposed) {
			track.input._disposeCallbacks.add(terminate);
		}

		// The following is the "pump" process that keeps pumping packets into the decoder
		(async () => {
			decoder = await this._createDecoder((sample) => {
				onQueueDequeue();
				if (sample.timestamp >= endTimestamp) {
					ended = true;
				}

				if (ended) {
					sample.close();
					return;
				}

				if (lastSample) {
					if (sample.timestamp > startTimestamp) {
						// We don't know ahead of time what the first first is. This is because the first first is the
						// last first whose timestamp is less than or equal to the start timestamp. Therefore we need to
						// wait for the first first after the start timestamp, and then we'll know that the previous
						// first was the first first.
						sampleQueue.push(lastSample);
						firstSampleQueued = true;
					} else {
						lastSample.close();
					}
				}

				if (sample.timestamp >= startTimestamp) {
					sampleQueue.push(sample);
					firstSampleQueued = true;
				}

				lastSample = firstSampleQueued ? null : sample;

				if (sampleQueue.length > 0) {
					onQueueNotEmpty();
					({ promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers());
				}
			}, (error) => {
				if (!terminated) {
					outOfBandError = error;
					hasOutOfBandError = true;
					terminate();
					closeSamples();
				}
			});
			decoder.onDequeue = () => onQueueDequeue();

			const packetSink = this._createPacketSink();
			const preRollDuration = await this._getPreRollDuration();

			const { keyPacket: startKeyPacket } = await getTargetAndKeyPacket(
				packetSink,
				startTimestamp,
				preRollDuration,
				packetRetrievalOptions,
			);
			const keyPacket = startKeyPacket ?? await packetSink.getFirstKeyPacket(packetRetrievalOptions);

			let currentPacket: EncodedPacket | null = keyPacket;

			// B-frames make it exceedingly difficult to properly define an upper bound for packet iteration if an end
			// timestamp is set, so we just don't do it. The case that makes it especially tricky is when the frames
			// following a key frame have a lower timestamp than the keyframe; something that quite frequently happens
			// in HEVC streams. The price to pay for not upper-bounding the packet iterator is a slight increase in
			// decoder work at the end of the range, but the added correctness and reliability makes this tradeoff worth
			// it.
			const endPacket = undefined;

			const packets = packetSink.packets(keyPacket ?? undefined, endPacket, packetRetrievalOptions);
			await packets.next(); // Skip the start packet as we already have it

			while (currentPacket && !ended && !this._track.input._disposed) {
				if (sampleQueue.length + decoder.getDecodeQueueSize() >= MAX_QUEUE_SIZE) {
					({ promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers());
					await queueDequeue;
					continue;
				}

				decoder.decode(currentPacket);

				const packetResult = await packets.next();
				if (packetResult.done) {
					break;
				}

				currentPacket = packetResult.value;
			}

			await packets.return();

			if (!terminated && !this._track.input._disposed) {
				await decoder.flush();
			}

			if (!firstSampleQueued && lastSample) {
				sampleQueue.push(lastSample);
				lastSample = null;
			}

			decoderIsFlushed = true;
			onQueueNotEmpty(); // To unstuck (unstick?) the generator
		})().catch((error) => {
			if (!terminated) {
				outOfBandError = error;
				hasOutOfBandError = true;
				terminate();
				closeSamples();
			}
		}).finally(() => {
			track.input._disposeCallbacks.delete(terminate);
			decoder?.close();
			if (track.input._disposed) {
				closeSamples();
			}
		});

		return {
			async next() {
				while (true) {
					if (track.input._disposed) {
						// Once next() throws, the consumer will never call return(), so terminate the
						// iteration here - otherwise, the pump keeps queueing decoded samples that
						// nothing can ever close.
						terminate();
						closeSamples();
						throw new InputDisposedError();
					} else if (hasOutOfBandError) {
						hasOutOfBandError = false;
						throw outOfBandError;
					} else if (terminated) {
						return { value: undefined, done: true };
					} else if (sampleQueue.length > 0) {
						const value = sampleQueue.shift()!;
						onQueueDequeue();
						return { value, done: false };
					} else if (!decoderIsFlushed) {
						await queueNotEmpty;
					} else {
						return { value: undefined, done: true };
					}
				}
			},
			async return() {
				terminate();
				closeSamples();

				return { value: undefined, done: true };
			},
			async throw(error) {
				await this.return(); // Like a generator function, a throw() ends the iteration
				throw error;
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}

	/** @internal */
	protected mediaSamplesAtTimestamps(
		timestamps: AnyIterable<number>,
		options: PacketRetrievalOptions,
		singleVideoSeek = false,
	): AsyncGenerator<MediaSample | null, void, unknown> {
		validateAnyIterable(timestamps);
		const timestampIterator = toAsyncIterator(timestamps);
		const timestampsOfInterest: number[] = [];

		const sampleQueue: (MediaSample | null)[] = [];
		let { promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers();
		let { promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers();
		let decoderIsFlushed = false;
		let terminated = false;
		let { promise: terminatedPromise, resolve: onTerminated } = promiseWithResolvers();
		let decoder: DecoderWrapper<MediaSample> | null = null;

		// This stores errors that are "out of band" in the sense that they didn't occur in the normal flow of this
		// method but instead in a different context. This error should not go unnoticed and must be bubbled up to
		// the consumer.
		let outOfBandError = null as unknown;
		let hasOutOfBandError = false;

		const pushToQueue = (sample: MediaSample | null) => {
			sampleQueue.push(sample);
			onQueueNotEmpty();
			({ promise: queueNotEmpty, resolve: onQueueNotEmpty } = promiseWithResolvers());
		};

		// The answer to a query timestamp is the last sample starting at or before it, but we only know a sample is the
		// last one once the next one comes in (or the decoder is flushed). So, we hold on to the most recent one until
		// then.
		let heldSample: MediaSample | null = null;

		const emitHeldSample = (count: number) => {
			for (let i = 0; i < count; i++) {
				// Clone the sample if we need to emit it multiple times
				pushToQueue(heldSample && (i < count - 1 ? heldSample.clone() : heldSample) as MediaSample);
			}

			if (count === 0) {
				heldSample?.close();
			}
			heldSample = null;
		};

		const retrievalOptions: PacketRetrievalOptions = {
			...options,
			verifyKeyPackets: true,
			metadataOnly: false,
		};

		const track = this._track;
		const closeSamples = () => {
			heldSample?.close();
			heldSample = null;
			for (const sample of sampleQueue) {
				sample?.close();
			}
			sampleQueue.length = 0;
		};
		const terminate = () => {
			terminated = true;
			onTerminated();
			onQueueDequeue();
			onQueueNotEmpty();
		};

		// Disposal must wake an idle pump even if the consumer never advances the iterator again.
		if (!track.input._disposed) {
			track.input._disposeCallbacks.add(terminate);
		}

		// The following is the "pump" process that keeps pumping packets into the decoder
		(async () => {
			decoder = await this._createDecoder((sample) => {
				onQueueDequeue();

				if (terminated) {
					sample.close();
					return;
				}

				// Every query timestamp this sample starts after is answered by the sample before it
				let heldSampleUses = 0;
				while (
					timestampsOfInterest.length > 0
					&& sample.timestamp - timestampsOfInterest[0]! > 1e-10 // Give it a little epsilon
				) {
					heldSampleUses++;
					timestampsOfInterest.shift();
				}

				emitHeldSample(heldSampleUses);
				heldSample = sample;
			}, (error) => {
				if (!terminated) {
					outOfBandError = error;
					hasOutOfBandError = true;
					terminate();
					closeSamples();
				}
			});
			decoder.onDequeue = () => onQueueDequeue();

			const packetSink = this._createPacketSink();
			const preRollDuration = await this._getPreRollDuration();
			let lastPacket: EncodedPacket | null = null;
			let lastTimestamp = -Infinity;
			let lastKeyPacket: EncodedPacket | null = null;
			let lastDecodedPacket: EncodedPacket | null = null;

			// The end sequence number (inclusive) of the current batch of packets. The batch starts at the last key
			// frame and goes until this sequence number.
			let maxSequenceNumber = -1;

			// A batch may still need an earlier picture in presentation order. Only skip pre-roll for getSample().
			const hevcDecoder = singleVideoSeek && decoder instanceof VideoDecoderWrapper
				&& decoder.decoder && decoder.codec === 'hevc' && decoder.decoderConfig.description
				&& decoder.decoderConfig.description.byteLength >= 23
				&& this._track instanceof InputVideoTrack && !await this._track.canBeTransparent()
				? decoder
				: null;

			const decodePackets = async () => {
				assert(lastKeyPacket);
				assert(decoder);

				// Continue where we left off, or start at the current key packet
				let currentPacket = lastDecodedPacket;

				while (!currentPacket || currentPacket.sequenceNumber < maxSequenceNumber) {
					while (sampleQueue.length + decoder.getDecodeQueueSize() >= MAX_QUEUE_SIZE && !terminated) {
						({ promise: queueDequeue, resolve: onQueueDequeue } = promiseWithResolvers());
						await queueDequeue;
					}

					if (terminated) {
						break;
					}

					const nextPacket = currentPacket
						? await packetSink.getNextPacket(currentPacket, retrievalOptions)
						: lastKeyPacket;
					if (!nextPacket) {
						throw new Error('Internal error: couldn\'t get next packet when one was expected.');
					}

					if (
						!hevcDecoder || nextPacket.sequenceNumber >= maxSequenceNumber
						|| nextPacket.type !== 'delta' || nextPacket.sideData.alpha
						|| !hevcDecoder.isHevcNonReferencePicture(nextPacket.data)
					) {
						decoder.decode(nextPacket);
					}
					currentPacket = nextPacket;
				}

				lastDecodedPacket = currentPacket;
			};

			const flushDecoder = async () => {
				assert(decoder);
				await decoder.flush();

				// No sample starts after the remaining query timestamps, so the last one answers all of them
				emitHeldSample(timestampsOfInterest.length);
				timestampsOfInterest.length = 0;
			};

			try {
				while (true) {
					// The timestamps may take arbitrarily long to come in, so stop waiting on them once terminated
					const nextTimestamp = timestampIterator.next();
					nextTimestamp.catch(() => {}); // It may lose the race and reject later on
					const result = await Promise.race([nextTimestamp, terminatedPromise]);

					// Promise.race attaches listeners to every subpromise, so if this promise were singular
					// (long-lived), we'd slowly be leaking memory until the whole thing is closed.
					({ promise: terminatedPromise, resolve: onTerminated } = promiseWithResolvers());

					if (!result || result.done) {
						break;
					}

					const timestamp = result.value;
					validateTimestamp(timestamp);

					if (terminated || this._track.input._disposed) {
						break;
					}

					const lookup = await getTargetAndKeyPacket(
						packetSink,
						timestamp,
						preRollDuration,
						retrievalOptions,
					);
					const targetPacket = lookup.targetPacket;
					let keyPacket = lookup.keyPacket;
					if (targetPacket && !keyPacket) {
						// The track doesn't reach back far enough for the full pre-roll, so this is the best we can do
						const firstKeyPacket = await packetSink.getFirstKeyPacket(retrievalOptions);
						if (firstKeyPacket && firstKeyPacket.timestamp <= targetPacket.timestamp) {
							keyPacket = firstKeyPacket;
						}
					}

					if (!targetPacket || !keyPacket) {
						if (lastPacket) {
							await flushDecoder();
						}

						pushToQueue(null);
						lastPacket = null;
						continue;
					}

					// Keep extending the current batch as long as it reaches the key packet anyway (always the case for
					// an unchanged key packet), so that consecutive timestamps don't redo their pre-roll. Otherwise, or
					// if we're going back in time, start a new batch at the key packet. The query timestamps within a
					// batch must not decrease, since the sample matching relies on that.
					if (
						!lastPacket
						|| keyPacket.sequenceNumber > maxSequenceNumber + 1
						|| timestamp < lastTimestamp
					) {
						if (lastPacket) {
							await flushDecoder(); // Always flush here, improves decoder compatibility
						}

						lastKeyPacket = keyPacket;
						lastDecodedPacket = null;
						maxSequenceNumber = -1;
					}

					timestampsOfInterest.push(timestamp);
					maxSequenceNumber = Math.max(targetPacket.sequenceNumber, maxSequenceNumber);

					lastPacket = targetPacket;
					lastTimestamp = timestamp;

					// Decode right away so that samples come out while the timestamps are still coming in
					await decodePackets();
				}
			} finally {
				timestampIterator.return().catch(() => {});
			}

			if (!terminated && !this._track.input._disposed) {
				await flushDecoder();
			}

			decoderIsFlushed = true;
			onQueueNotEmpty(); // To unstuck the generator
		})().catch((error) => {
			if (!terminated) {
				outOfBandError = error;
				hasOutOfBandError = true;
				terminate();
				closeSamples();
			}
		}).finally(() => {
			track.input._disposeCallbacks.delete(terminate);
			decoder?.close();
			if (track.input._disposed) {
				closeSamples();
			}
		});

		return {
			async next() {
				while (true) {
					if (track.input._disposed) {
						// Once next() throws, the consumer will never call return(), so terminate the
						// iteration here - otherwise, the pump keeps queueing decoded samples that
						// nothing can ever close.
						terminate();
						closeSamples();
						throw new InputDisposedError();
					} else if (hasOutOfBandError) {
						hasOutOfBandError = false;
						throw outOfBandError;
					} else if (terminated) {
						return { value: undefined, done: true };
					} else if (sampleQueue.length > 0) {
						const value = sampleQueue.shift();
						assert(value !== undefined);
						onQueueDequeue();
						return { value, done: false };
					} else if (!decoderIsFlushed) {
						await queueNotEmpty;
					} else {
						return { value: undefined, done: true };
					}
				}
			},
			async return() {
				terminate();
				closeSamples();

				return { value: undefined, done: true };
			},
			async throw(error) {
				await this.return();
				throw error;
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}
}

const getTargetAndKeyPacket = async (
	packetSink: EncodedPacketSink,
	timestamp: number,
	preRollDuration: number,
	options: PacketRetrievalOptions,
) => {
	// We look these up at the same time to avoid a serial dependency
	const [targetPacket, keyPacket] = await Promise.all([
		packetSink.getPacket(timestamp, options),
		packetSink.getKeyPacket(timestamp - preRollDuration, options),
	]);

	if (targetPacket && keyPacket && keyPacket.timestamp > targetPacket.timestamp - preRollDuration) {
		// It doesn't cover the target's full pre-roll, so look it up again properly
		return {
			targetPacket,
			keyPacket: await packetSink.getKeyPacket(targetPacket.timestamp - preRollDuration, options),
		};
	}

	return {
		targetPacket,
		keyPacket,
	};
};

class VideoDecoderWrapper extends DecoderWrapper<VideoSample> {
	decoder: VideoDecoder | null = null;

	customDecoder: CustomVideoDecoder | null = null;
	customDecoderCallSerializer = new CallSerializer();
	customDecoderQueueSize = 0;

	inputTimestamps: number[] = []; // Timestamps input into the decoder, sorted.
	sampleQueue: VideoSample[] = []; // Safari-specific thing, check usage.
	currentPacketIndex = 0;
	raslSkipped = false; // For HEVC stuff

	// Alpha stuff
	alphaDecoder: VideoDecoder | null = null;
	alphaHadKeyframe = false;
	colorQueue: VideoFrame[] = [];
	alphaQueue: (VideoFrame | null)[] = [];
	merger: ColorAlphaMerger | null = null;
	decodedAlphaChunkCount = 0;
	alphaDecoderQueueSize = 0;
	/** Each value is the number of decoded alpha chunks at which a null alpha frame should be added. */
	nullAlphaFrameQueue: number[] = [];
	currentAlphaPacketIndex = 0;
	alphaRaslSkipped = false; // For HEVC stuff
	finalSamples: { sample: VideoSample | null }[] = [];
	mergeAlphaPromises: Promise<void>[] = [];
	flushing = false;

	// Needed for a Chromium for Android workaround
	frameCopyContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

	constructor(
		onSample: (sample: VideoSample) => unknown,
		onError: (error: unknown) => unknown,
		public codec: VideoCodec,
		public decoderConfig: VideoDecoderConfig,
		public rotation: Rotation,
		public flip: boolean,
		public timeResolution: number,
	) {
		super(onSample, onError);

		const MatchingCustomDecoder = customVideoDecoders.find(x => x.supports(codec, decoderConfig));
		if (MatchingCustomDecoder) {
			// @ts-expect-error "Can't create instance of abstract class 🤓"
			this.customDecoder = new MatchingCustomDecoder() as CustomVideoDecoder;
			// @ts-expect-error It's technically readonly
			this.customDecoder.codec = codec;
			// @ts-expect-error It's technically readonly
			this.customDecoder.config = decoderConfig;
			// @ts-expect-error It's technically readonly
			this.customDecoder.onSample = (sample) => {
				if (!(sample instanceof VideoSample)) {
					throw new TypeError('The argument passed to onSample must be a VideoSample.');
				}

				this.finalizeAndEmitSample(sample);
			};
			// @ts-expect-error It's technically readonly
			this.customDecoder.onError = (error) => {
				onError(error);
			};

			void this.customDecoderCallSerializer
				.call(() => this.customDecoder!.init())
				.catch(error => onError(error));
		} else {
			const colorHandler = (frame: VideoFrame) => {
				if (this.alphaQueue.length > 0) {
					// Even when no alpha data is present (most of the time), there will be nulls in this queue
					const alphaFrame = this.alphaQueue.shift();
					assert(alphaFrame !== undefined);

					void this.mergeAlpha(frame, alphaFrame);
				} else {
					this.colorQueue.push(frame);
				}
			};

			if (isChromium()) {
				if (codec === 'avc' && this.decoderConfig.description) {
					const record = deserializeAvcDecoderConfigurationRecord(
						toUint8Array(this.decoderConfig.description),
					);
					if (record && record.sequenceParameterSets.length > 0) {
						const firstSps = parseAvcSps(record.sequenceParameterSets[0]!);
						if (firstSps && firstSps.frameMbsOnlyFlag === 0) {
							// Chromium has/had a bug with playing interlaced AVC
							// (https://issues.chromium.org/issues/456919096) which can be worked around by
							// requesting that software decoding be used. So, here we peek into the AVC description,
							// if present, and switch to software decoding if we find interlaced content.
							this.decoderConfig = {
								...this.decoderConfig,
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
							this.decoderConfig = {
								...this.decoderConfig,
								description: serializeAvcDecoderConfigurationRecord(record),
							};
						}
					}
				}

				if (!colorSpaceIsComplete(this.decoderConfig.colorSpace)) {
					// Found via https://github.com/remotion-dev/remotion/issues/10841.
					// If the color space is incomplete (which is often that it's just partially filled), Chromium has
					// some nasty logic where it doesn't pass that information along to the GPU at all. The result is
					// that information is genuinely lost, like the color matrix for example. Chromium has other code
					// paths where it just fills the missing values with a hardcoded default, so we do the exact same
					// thing here, with the same hardcoded defaults:
					this.decoderConfig = {
						...this.decoderConfig,
						colorSpace: {
							primaries: this.decoderConfig.colorSpace?.primaries ?? 'bt709',
							matrix: this.decoderConfig.colorSpace?.matrix ?? 'bt709',
							transfer: this.decoderConfig.colorSpace?.transfer ?? 'bt709',
							fullRange: this.decoderConfig.colorSpace?.fullRange ?? false,
						},
					};
				}
			}

			const stack = new Error('Decoding error').stack;

			this.decoder = new VideoDecoder({
				output: (frame) => {
					try {
						colorHandler(this.copyFrameIfNeeded(frame));
					} catch (error) {
						this.onError(error);
					}
				},
				error: (error) => {
					error.stack = stack; // Provide a more useful stack trace, the default one sucks
					this.onError(error);
				},
			});
			this.decoder.addEventListener('dequeue', () => {
				this.onDequeue?.();
			});
			this.decoder.configure(this.decoderConfig);
		}
	}

	getDecodeQueueSize() {
		if (this.customDecoder) {
			return this.customDecoderQueueSize;
		} else {
			assert(this.decoder);

			return Math.max(
				this.decoder.decodeQueueSize,
				this.alphaDecoder?.decodeQueueSize ?? 0,
			) + this.finalSamples.length;
		}
	}

	decode(packet: EncodedPacket) {
		if (this.codec === 'hevc' && this.currentPacketIndex > 0 && !this.raslSkipped) {
			if (this.hasHevcRaslPicture(packet.data)) {
				return; // Drop
			}

			this.raslSkipped = true;
		}

		if (this.customDecoder) {
			this.customDecoderQueueSize++;
			void this.customDecoderCallSerializer
				.call(() => this.customDecoder!.decode(packet))
				.catch(error => this.onError(error))
				.finally(() => {
					this.customDecoderQueueSize--;
					this.onDequeue?.();
				});
		} else {
			assert(this.decoder);

			if (!isWebKit()) {
				// It is important that we don't add timestamps for packets that won't produce a frame. If we did, it
				// would offset everything. See https://github.com/Vanilagy/mediabunny/issues/642.
				const shownFrameCount = countShownVideoFrames(this.codec, packet.data);
				for (let i = 0; i < shownFrameCount; i++) {
					insertSorted(this.inputTimestamps, packet.timestamp, x => x);
				}
			}

			if (isChromium() && this.currentPacketIndex === 0) {
				const fixedData = this.fixFirstPacketDataForChromium(packet.data);
				if (fixedData) {
					packet = packet.clone({ data: fixedData });
				}
			}

			this.decoder.decode(packet.toEncodedVideoChunk());
			this.decodeAlphaData(packet);
		}

		this.currentPacketIndex++;
	}

	decodeAlphaData(packet: EncodedPacket) {
		if (!packet.sideData.alpha) {
			// No alpha side data in the packet, most common case
			this.pushNullAlphaFrame();
			return;
		}

		if (!this.merger) {
			this.merger = new ColorAlphaMerger();
		}

		// Check if we need to set up the alpha decoder
		if (!this.alphaDecoder) {
			const alphaHandler = (frame: VideoFrame) => {
				if (this.colorQueue.length > 0) {
					const colorFrame = this.colorQueue.shift();
					assert(colorFrame !== undefined);

					void this.mergeAlpha(colorFrame, frame);
				} else {
					this.alphaQueue.push(frame);
				}

				// Check if any null frames have been queued for this point
				this.decodedAlphaChunkCount++;
				while (
					this.nullAlphaFrameQueue.length > 0
					&& this.nullAlphaFrameQueue[0] === this.decodedAlphaChunkCount
				) {
					this.nullAlphaFrameQueue.shift();

					if (this.colorQueue.length > 0) {
						const colorFrame = this.colorQueue.shift();
						assert(colorFrame !== undefined);

						void this.mergeAlpha(colorFrame, null);
					} else {
						this.alphaQueue.push(null);
					}
				}

				this.alphaDecoderQueueSize--;
			};

			const stack = new Error('Decoding error').stack;

			this.alphaDecoder = new VideoDecoder({
				output: (frame) => {
					try {
						alphaHandler(this.copyFrameIfNeeded(frame));
					} catch (error) {
						this.onError(error);
					}
				},
				error: (error) => {
					error.stack = stack; // Provide a more useful stack trace, the default one sucks
					this.onError(error);
				},
			});
			this.alphaDecoder.addEventListener('dequeue', () => {
				this.onDequeue?.();
			});
			this.alphaDecoder.configure({
				...this.decoderConfig,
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

		const type = determineVideoPacketType(this.codec, this.decoderConfig, packet.sideData.alpha);

		// Alpha packets might follow a different key frame rhythm than the main packets. Therefore, before we start
		// decoding, we must first find a packet that's actually a key frame. Until then, we treat the image as opaque.
		if (!this.alphaHadKeyframe) {
			this.alphaHadKeyframe = type === 'key';
		}

		if (this.alphaHadKeyframe) {
			// Same RASL skipping logic as for color, unlikely to be hit (since who uses HEVC with separate alpha??) but
			// here for symmetry.
			if (this.codec === 'hevc' && this.currentAlphaPacketIndex > 0 && !this.alphaRaslSkipped) {
				if (this.hasHevcRaslPicture(packet.sideData.alpha)) {
					this.pushNullAlphaFrame();
					return;
				}

				this.alphaRaslSkipped = true;
			}

			// The alpha decoder is a decoder of its own, so its first packet needs the same treatment
			if (isChromium() && this.currentAlphaPacketIndex === 0) {
				const fixedData = this.fixFirstPacketDataForChromium(packet.sideData.alpha);
				if (fixedData) {
					packet = packet.clone({
						sideData: {
							...packet.sideData,
							alpha: fixedData,
						},
					});
				}
			}

			this.currentAlphaPacketIndex++;
			this.alphaDecoder.decode(packet.alphaToEncodedVideoChunk(type ?? packet.type));
			this.alphaDecoderQueueSize++;
		} else {
			this.pushNullAlphaFrame();
		}
	}

	fixFirstPacketDataForChromium(data: Uint8Array) {
		if (this.codec === 'avc') {
			// Workaround for https://issues.chromium.org/issues/470109459
			const filteredNalUnits: Uint8Array[] = [];
			let hasFrameData = false;

			for (const loc of iterateAvcNalUnits(data, this.decoderConfig)) {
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

			if (!this.decoderConfig.description) {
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

			return concatAvcNalUnits(filteredNalUnits, this.decoderConfig);
		} else if (this.codec === 'hevc') {
			// Workaround for https://issues.chromium.org/issues/507611247
			return sanitizeHevcPacketForChromium(data, this.decoderConfig);
		} else {
			return null;
		}
	}

	pushNullAlphaFrame() {
		if (this.alphaDecoderQueueSize === 0) {
			// Easy
			this.alphaQueue.push(null);
		} else {
			// There are still alpha chunks being decoded, so pushing `null` immediately would result in out-of-order
			// data and be incorrect. Instead, we need to enqueue a "null frame" for when the current decoder workload
			// has finished.
			this.nullAlphaFrameQueue.push(this.decodedAlphaChunkCount + this.alphaDecoderQueueSize);
		}
	}

	/**
	 * If we're using HEVC, we need to make sure to skip any RASL slices that follow a non-IDR key frame such as
	 * CRA_NUT. This is because RASL slices cannot be decoded without data before the CRA_NUT. Browsers behave
	 * differently here: Chromium drops the packets, Safari throws a decoder error. Either way, it's not good
	 * and causes bugs upstream. So, let's take the dropping into our own hands.
	 */
	hasHevcRaslPicture(packetData: Uint8Array) {
		for (const loc of iterateHevcNalUnits(packetData, this.decoderConfig)) {
			const type = extractNalUnitTypeForHevc(packetData[loc.offset]!);
			if (type === HevcNalUnitType.RASL_N || type === HevcNalUnitType.RASL_R) {
				return true;
			}
		}

		return false;
	}

	// Only skip complete length-prefixed packets made entirely of base-layer TRAIL_N slices.
	// Keep parameter sets, supplemental information, leading pictures and mixed packets.
	isHevcNonReferencePicture(data: Uint8Array) {
		let end = 0;
		for (const { offset, length } of iterateHevcNalUnits(data, this.decoderConfig)) {
			end = offset + length;
			if (length < 3 || end > data.length) {
				return false;
			}

			// forbidden_zero_bit, nal_unit_type and nuh_layer_id must be zero. nuh_temporal_id_plus1 must not.
			if (data[offset] !== 0 || data[offset + 1]! < 1 || data[offset + 1]! > 7) {
				return false;
			}
		}
		return end > 0 && end === data.length;
	}

	/** Handler for the WebCodecs VideoDecoder for ironing out browser differences. */
	sampleHandler(sample: VideoSample) {
		if (isWebKit()) {
			// For correct B-frame handling, we don't just hand over the frames directly but instead add them to
			// a queue, because we want to ensure frames are emitted in presentation order. We flush the queue
			// each time we receive a frame with a timestamp larger than the highest we've seen so far, as we
			// can sure that is not a B-frame. Typically, WebCodecs automatically guarantees that frames are
			// emitted in presentation order, but Safari doesn't always follow this rule.
			if (this.sampleQueue.length > 0 && (sample.timestamp >= last(this.sampleQueue)!.timestamp)) {
				for (const sample of this.sampleQueue) {
					this.finalizeAndEmitSample(sample);
				}

				this.sampleQueue.length = 0;
			}

			insertSorted(this.sampleQueue, sample, x => x.timestamp);
		} else {
			// Assign it the next earliest timestamp from the input. We do this because browsers, by spec, are
			// required to emit decoded frames in presentation order *while* retaining the timestamp of their
			// originating EncodedVideoChunk. For files with B-frames but no out-of-order timestamps (like a
			// missing ctts box, for example), this causes a mismatch. We therefore fix the timestamps and
			// ensure they are sorted by doing this.
			const timestamp = this.inputTimestamps.shift();

			// There's no way we'd have more decoded frames than encoded packets we passed in. Actually, the
			// correspondence should be 1:1.
			assert(timestamp !== undefined);

			sample.setTimestamp(timestamp);
			this.finalizeAndEmitSample(sample);
		}
	}

	finalizeAndEmitSample(sample: VideoSample) {
		// Round the timestamps to the time resolution
		sample.setTimestamp(Math.round(sample.timestamp * this.timeResolution) / this.timeResolution);
		sample.setDuration(Math.round(sample.duration * this.timeResolution) / this.timeResolution);
		sample.setRotation(this.rotation);
		sample.setFlip(this.flip);

		this.onSample(sample);
	}

	async mergeAlpha(color: VideoFrame, alpha: VideoFrame | null) {
		const resolver = promiseWithResolvers();
		this.mergeAlphaPromises.push(resolver.promise);

		// Alpha merging is concurrent but the samples must still be emitted in the same order in which the merging
		// began. Therefore, serialize the results in an array.
		const result: { sample: VideoSample | null } = { sample: null };
		this.finalSamples.push(result);

		try {
			if (!alpha) {
				// Nothing needs to be merged
				result.sample = new VideoSample(color);
			} else {
				assert(this.merger);

				// The merger takes ownership of the frames, so no need to close them ourselves
				const finalFrame = await this.merger.merge(color, alpha);
				result.sample = new VideoSample(finalFrame);
			}

			// Emit any leading samples that are ready, preserving input order
			while (this.finalSamples.length > 0 && this.finalSamples[0]!.sample !== null) {
				const next = this.finalSamples.shift()!;
				this.sampleHandler(next.sample!);
			}
		} catch (error) {
			removeItem(this.finalSamples, result);

			// Samples that finished merging after this one were waiting on it and would be stuck forever otherwise
			while (this.finalSamples.length > 0 && this.finalSamples[0]!.sample !== null) {
				this.finalSamples.shift()!.sample!.close();
			}

			this.onError(error);
		} finally {
			removeItem(this.mergeAlphaPromises, resolver.promise);
			resolver.resolve();
		}
	}

	/**
	 * This is a workaround for https://issues.chromium.org/issues/579043455. It circumvents the problem by instantly
	 * drawing a frame to a new region of GPU memory (a canvas), which we know for certain won't get fucked up by
	 * other draws.
	 * Also see: https://github.com/Vanilagy/mediabunny/issues/573
	 */
	copyFrameIfNeeded(frame: VideoFrame) {
		if (!isChromium() || !isAndroid()) {
			return frame;
		}

		const visibleRect = frame.visibleRect!;
		const width = visibleRect.width;
		const height = visibleRect.height;

		if (!this.frameCopyContext) {
			let context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
			if (typeof OffscreenCanvas !== 'undefined') {
				context = new OffscreenCanvas(width, height).getContext('2d', { alpha: false });
			} else {
				context = document.createElement('canvas').getContext('2d', { alpha: false });
			}

			if (!context) {
				throw new Error('The \'2d\' canvas context is required to decode video on Chromium for Android.');
			}

			this.frameCopyContext = context;
		}

		const canvas = this.frameCopyContext.canvas;
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}

		// TODO: might need to make this more sophisticated once `rotation` and `flip` on VideoFrame are handled
		this.frameCopyContext.drawImage(frame, 0, 0, width, height);
		if (this.flushing) {
			// The draw only runs on the GPU later, so a codec reset could beat it and leave us copying a stale picture.
			// Reading back a pixel forces the draw to complete right now.
			this.frameCopyContext.getImageData(0, 0, 1, 1);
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

	async flush() {
		if (this.customDecoder) {
			await this.customDecoderCallSerializer.call(() => this.customDecoder!.flush());
		} else {
			assert(this.decoder);
			this.flushing = true;
			await Promise.all([
				this.decoder.flush(),
				this.alphaDecoder?.flush(),
			]);
			this.flushing = false;
			await Promise.all(this.mergeAlphaPromises);

			this.inputTimestamps.length = 0;

			this.colorQueue.forEach(x => x.close());
			this.colorQueue.length = 0;
			this.alphaQueue.forEach(x => x?.close());
			this.alphaQueue.length = 0;

			this.alphaHadKeyframe = false;
			this.decodedAlphaChunkCount = 0;
			this.alphaDecoderQueueSize = 0;
			this.nullAlphaFrameQueue.length = 0;
			this.currentAlphaPacketIndex = 0;
			this.alphaRaslSkipped = false;
		}

		if (isWebKit()) {
			for (const sample of this.sampleQueue) {
				this.finalizeAndEmitSample(sample);
			}

			this.sampleQueue.length = 0;
		}

		this.currentPacketIndex = 0;
		this.raslSkipped = false;
	}

	close() {
		if (this.customDecoder) {
			void this.customDecoderCallSerializer.call(() => this.customDecoder!.close())
				.catch(error => this.onError(error));
		} else {
			assert(this.decoder);

			if (this.decoder.state !== 'closed') {
				this.decoder.close();
			}
			if (this.alphaDecoder && this.alphaDecoder.state !== 'closed') {
				this.alphaDecoder.close();
			}

			this.colorQueue.forEach(x => x.close());
			this.colorQueue.length = 0;
			this.alphaQueue.forEach(x => x?.close());
			this.alphaQueue.length = 0;

			this.merger?.close();
		}

		for (const sample of this.sampleQueue) {
			sample.close();
		}
		this.sampleQueue.length = 0;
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

/**
 * Describes additional decoder preferences for video sinks.
 * @group Media sinks
 * @public
 */
export type VideoSinkDecoderOptions = {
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

const validateVideoSinkDecoderOptions = (decoderOptions: VideoSinkDecoderOptions) => {
	if (!decoderOptions || typeof decoderOptions !== 'object') {
		throw new TypeError('decoderOptions must be an object.');
	}
	if (
		decoderOptions.hardwareAcceleration !== undefined
		&& !['no-preference', 'prefer-hardware', 'prefer-software'].includes(decoderOptions.hardwareAcceleration)
	) {
		throw new TypeError(
			'decoderOptions.hardwareAcceleration, when provided, must be \'no-preference\', \'prefer-hardware\' or'
			+ ' \'prefer-software\'.',
		);
	}
	if (decoderOptions.optimizeForLatency !== undefined && typeof decoderOptions.optimizeForLatency !== 'boolean') {
		throw new TypeError('decoderOptions.optimizeForLatency, when provided, must be a boolean.');
	}
};

/**
 * A sink that retrieves decoded video samples (video frames) from a video track.
 * @group Media sinks
 * @public
 */
export class VideoSampleSink extends BaseMediaSampleSink<VideoSample> {
	/** @internal */
	_track: InputVideoTrack;
	/** @internal */
	_decoderOptions: VideoSinkDecoderOptions;

	/** Creates a new {@link VideoSampleSink} for the given {@link InputVideoTrack}. */
	constructor(videoTrack: InputVideoTrack, decoderOptions: VideoSinkDecoderOptions = {}) {
		if (!(videoTrack instanceof InputVideoTrack)) {
			throw new TypeError('videoTrack must be an InputVideoTrack.');
		}
		validateVideoSinkDecoderOptions(decoderOptions);

		super();

		this._track = videoTrack;
		this._decoderOptions = decoderOptions;
	}

	/** @internal */
	async _createDecoder(
		onSample: (sample: VideoSample) => unknown,
		onError: (error: unknown) => unknown,
	) {
		if (!(await this._track.canDecode())) {
			if (typeof VideoDecoder === 'undefined') {
				throw new Error(missingWebCodecsClassMessage('VideoDecoder'));
			}

			throw new Error(
				'This video track cannot be decoded in this environment. Make sure to check decodability before using'
				+ ' a track.',
			);
		}

		const codec = await this._track.getCodec();
		const rotation = await this._track.getRotation();
		const flip = await this._track.getFlip();
		let decoderConfig = await this._track.getDecoderConfig();
		const timeResolution = await this._track.getTimeResolution();
		assert(codec && decoderConfig);

		decoderConfig = {
			...decoderConfig,
			hardwareAcceleration: this._decoderOptions.hardwareAcceleration,
			optimizeForLatency: this._decoderOptions.optimizeForLatency,
		};

		return new VideoDecoderWrapper(onSample, onError, codec, decoderConfig, rotation, flip, timeResolution);
	}

	/** @internal */
	_createPacketSink() {
		return new EncodedPacketSink(this._track);
	}

	/** @internal */
	async _getPreRollDuration() {
		return 0;
	}

	/**
	 * Retrieves the video sample (frame) corresponding to the given timestamp, in seconds. More specifically, returns
	 * the last video sample (in presentation order) with a start timestamp less than or equal to the given timestamp.
	 * Returns null if the timestamp is before the track's first timestamp.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	async getSample(timestamp: number, options: PacketRetrievalOptions = {}) {
		validateTimestamp(timestamp);

		for await (const sample of this.mediaSamplesAtTimestamps([timestamp], options, true)) {
			return sample;
		}
		throw new Error('Internal error: Iterator returned nothing.');
	}

	/**
	 * Creates an async iterator that yields the video samples (frames) of this track in presentation order. This method
	 * will intelligently pre-decode a few frames ahead to enable fast iteration.
	 *
	 * @param startTimestamp - The timestamp in seconds at which to start yielding samples (inclusive).
	 * @param endTimestamp - The timestamp in seconds at which to stop yielding samples (exclusive).
	 * @param options - Options used for the underlying packet retrieval.
	 */
	samples(startTimestamp?: number, endTimestamp?: number, options: PacketRetrievalOptions = {}) {
		return this.mediaSamplesInRange(startTimestamp, endTimestamp, options);
	}

	/**
	 * Creates an async iterator that yields a video sample (frame) for each timestamp in the argument. This method
	 * uses an optimized decoding pipeline if these timestamps are monotonically sorted, decoding each packet at most
	 * once, and is therefore more efficient than manually getting the sample for every timestamp. The iterator may
	 * yield null if no frame is available for a given timestamp.
	 *
	 * This method is good for sparse access of media data. If you want primarily sequential media access, prefer
	 * {@link VideoSampleSink.samples} instead.
	 *
	 * @param timestamps - An iterable or async iterable of timestamps in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	samplesAtTimestamps(timestamps: AnyIterable<number>, options: PacketRetrievalOptions = {}) {
		return this.mediaSamplesAtTimestamps(timestamps, options);
	}
}

/**
 * A canvas with additional timing information (timestamp & duration).
 * @group Media sinks
 * @public
 */
export type WrappedCanvas = {
	/** A canvas element or offscreen canvas. */
	canvas: HTMLCanvasElement | OffscreenCanvas;
	/** The timestamp of the corresponding video sample, in seconds. */
	timestamp: number;
	/** The duration of the corresponding video sample, in seconds. */
	duration: number;
};

/**
 * Options for constructing a CanvasSink.
 * @group Media sinks
 * @public
 */
export type CanvasSinkOptions = {
	/**
	 * Whether the output canvases should have transparency instead of a black background. Defaults to `false`. Set
	 * this to `true` when using this sink to read transparent videos.
	 */
	alpha?: boolean;
	/**
	 * The width of the output canvas in pixels, defaulting to the display width of the video track. If height is not
	 * set, it will be deduced automatically based on aspect ratio.
	 */
	width?: number;
	/**
	 * The height of the output canvas in pixels, defaulting to the display height of the video track. If width is not
	 * set, it will be deduced automatically based on aspect ratio.
	 */
	height?: number;
	/**
	 * The fitting algorithm in case both width and height are set.
	 *
	 * - `'fill'` will stretch the image to fill the entire box, potentially altering aspect ratio.
	 * - `'contain'` will contain the entire image within the box while preserving aspect ratio. This may lead to
	 * letterboxing.
	 * - `'cover'` will scale the image until the entire box is filled, while preserving aspect ratio.
	 */
	fit?: 'fill' | 'contain' | 'cover';
	/**
	 * The clockwise rotation by which to rotate the raw video frame. Defaults to the rotation set in the file metadata.
	 * Rotation is applied before flipping.
	 */
	rotation?: Rotation;
	/**
	 * Whether to flip the raw video frame horizontally (about the vertical axis). Defaults to the flip set in the file
	 * metadata. The flip is applied after rotation but before cropping and resizing.
	 */
	flip?: boolean;
	/**
	 * Specifies the rectangular region of the input video to crop to. The crop region will automatically be clamped to
	 * the dimensions of the input video track. Cropping is performed after rotation and flip but before resizing. The
	 * crop region is in the _display pixel space_ of the underlying video data.
	 */
	crop?: CropRectangle;
	/**
	 * When set, specifies the number of canvases in the pool. These canvases will be reused in a ring buffer /
	 * round-robin type fashion. This keeps the amount of allocated VRAM constant and relieves the browser from
	 * constantly allocating/deallocating canvases. A pool size of 0 or `undefined` disables the pool and means a new
	 * canvas is created each time.
	 */
	poolSize?: number;
	/** Additional preferences for the underlying video decoder. */
	decoderOptions?: VideoSinkDecoderOptions;
};

/**
 * A sink that renders video samples (frames) of the given video track to canvases. This is often more useful than
 * directly retrieving frames, as it comes with common preprocessing steps such as resizing or applying rotation and
 * flip metadata.
 *
 * This sink will yield `HTMLCanvasElement`s when in a DOM context, and `OffscreenCanvas`es otherwise.
 *
 * @group Media sinks
 * @public
 */
export class CanvasSink {
	/** @internal */
	_videoTrack: InputVideoTrack;
	/** @internal */
	_alpha: boolean;
	/** @internal */
	_width!: number;
	/** @internal */
	_height!: number;
	/** @internal */
	_options: CanvasSinkOptions;
	/** @internal */
	_fit: 'fill' | 'contain' | 'cover';
	/** @internal */
	_rotation: Rotation = 0;
	/** @internal */
	_flip = false;
	/** @internal */
	_crop?: { left: number; top: number; width: number; height: number };
	/** @internal */
	_initPromise: Promise<void> | null = null;
	/** @internal */
	_videoSampleSink: VideoSampleSink;
	/** @internal */
	_canvasPool: (HTMLCanvasElement | OffscreenCanvas | null)[];
	/** @internal */
	_nextCanvasIndex = 0;

	/** Creates a new {@link CanvasSink} for the given {@link InputVideoTrack}. */
	constructor(videoTrack: InputVideoTrack, options: CanvasSinkOptions = {}) {
		if (!(videoTrack instanceof InputVideoTrack)) {
			throw new TypeError('videoTrack must be an InputVideoTrack.');
		}
		if (options && typeof options !== 'object') {
			throw new TypeError('options must be an object.');
		}
		if (options.alpha !== undefined && typeof options.alpha !== 'boolean') {
			throw new TypeError('options.alpha, when provided, must be a boolean.');
		}
		if (options.width !== undefined && (!Number.isInteger(options.width) || options.width <= 0)) {
			throw new TypeError('options.width, when defined, must be a positive integer.');
		}
		if (options.height !== undefined && (!Number.isInteger(options.height) || options.height <= 0)) {
			throw new TypeError('options.height, when defined, must be a positive integer.');
		}
		if (options.fit !== undefined && !['fill', 'contain', 'cover'].includes(options.fit)) {
			throw new TypeError('options.fit, when provided, must be one of "fill", "contain", or "cover".');
		}
		if (
			options.width !== undefined
			&& options.height !== undefined
			&& options.fit === undefined
		) {
			throw new TypeError(
				'When both options.width and options.height are provided, options.fit must also be provided.',
			);
		}
		if (options.rotation !== undefined && ![0, 90, 180, 270].includes(options.rotation)) {
			throw new TypeError('options.rotation, when provided, must be 0, 90, 180 or 270.');
		}
		if (options.flip !== undefined && typeof options.flip !== 'boolean') {
			throw new TypeError('options.flip, when provided, must be a boolean.');
		}
		if (options.crop !== undefined) {
			validateCropRectangle(options.crop, 'options.');
		}
		if (
			options.poolSize !== undefined
			&& (typeof options.poolSize !== 'number' || !Number.isInteger(options.poolSize) || options.poolSize < 0)
		) {
			throw new TypeError('poolSize must be a non-negative integer.');
		}
		if (options.decoderOptions !== undefined) {
			validateVideoSinkDecoderOptions(options.decoderOptions);
		}

		this._videoTrack = videoTrack;
		this._alpha = options.alpha ?? false;
		this._options = options;
		this._fit = options.fit ?? 'fill';
		this._videoSampleSink = new VideoSampleSink(videoTrack, options.decoderOptions);
		this._canvasPool = Array.from({ length: options.poolSize ?? 0 }, () => null);
	}

	/** @internal */
	_ensureInit() {
		return this._initPromise ??= (async () => {
			const options = this._options;
			const videoTrack = this._videoTrack;

			const rotation = options.rotation ?? await videoTrack.getRotation();
			const flip = options.flip ?? await videoTrack.getFlip();
			const squarePixelWidth = await videoTrack.getSquarePixelWidth();
			const squarePixelHeight = await videoTrack.getSquarePixelHeight();

			const [rotatedWidth, rotatedHeight] = rotation % 180 === 0
				? [squarePixelWidth, squarePixelHeight]
				: [squarePixelHeight, squarePixelWidth];

			let crop = options.crop;
			if (crop) {
				crop = clampCropRectangle(crop, rotatedWidth, rotatedHeight);
			}

			let [width, height] = crop
				? [crop.width, crop.height]
				: [rotatedWidth, rotatedHeight];
			const originalAspectRatio = width / height;

			// If width and height aren't defined together, deduce the missing value using the aspect ratio
			if (options.width !== undefined && options.height === undefined) {
				width = options.width;
				height = Math.round(width / originalAspectRatio);
			} else if (options.width === undefined && options.height !== undefined) {
				height = options.height;
				width = Math.round(height * originalAspectRatio);
			} else if (options.width !== undefined && options.height !== undefined) {
				width = options.width;
				height = options.height;
			}

			this._width = width;
			this._height = height;
			this._rotation = rotation;
			this._flip = flip;
			this._crop = crop;
		})();
	}

	/** @internal */
	async _videoSampleToWrappedCanvas(sample: VideoSample): Promise<WrappedCanvas> {
		try {
			await this._ensureInit();

			const width = this._width;
			const height = this._height;
			let canvas = this._canvasPool[this._nextCanvasIndex];
			let canvasIsNew = false;

			if (!canvas) {
				if (typeof document !== 'undefined') {
					// Prefer an HTMLCanvasElement
					canvas = document.createElement('canvas');
					canvas.width = width;
					canvas.height = height;
				} else {
					canvas = new OffscreenCanvas(width, height);
				}

				if (this._canvasPool.length > 0) {
					this._canvasPool[this._nextCanvasIndex] = canvas;
				}

				canvasIsNew = true;
			}

			if (this._canvasPool.length > 0) {
				this._nextCanvasIndex = (this._nextCanvasIndex + 1) % this._canvasPool.length;
			}

			const context = canvas.getContext('2d', {
				alpha: this._alpha || isFirefox(), // Firefox has VideoFrame glitches with opaque canvases
			}) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
			assert(context);

			sample._drawWithFitAndMipmapping(canvas, context, {
				fit: this._fit,
				rotation: this._rotation,
				flip: this._flip,
				crop: this._crop,
				targetIsFresh: canvasIsNew,
				fillBlack: !this._alpha && isFirefox(),
			});

			return {
				canvas,
				timestamp: sample.timestamp,
				duration: sample.duration,
			};
		} finally {
			sample.close();
		}
	}

	/**
	 * Retrieves a canvas with the video frame corresponding to the given timestamp, in seconds. More specifically,
	 * returns the last video frame (in presentation order) with a start timestamp less than or equal to the given
	 * timestamp. Returns null if the timestamp is before the track's first timestamp.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	async getCanvas(timestamp: number, options?: PacketRetrievalOptions) {
		validateTimestamp(timestamp);
		await this._ensureInit();

		const sample = await this._videoSampleSink.getSample(timestamp, options);
		return sample && this._videoSampleToWrappedCanvas(sample);
	}

	/**
	 * Creates an async iterator that yields canvases with the video frames of this track in presentation order. This
	 * method will intelligently pre-decode a few frames ahead to enable fast iteration.
	 *
	 * @param startTimestamp - The timestamp in seconds at which to start yielding canvases (inclusive).
	 * @param endTimestamp - The timestamp in seconds at which to stop yielding canvases (exclusive).
	 * @param options - Options used for the underlying packet retrieval.
	 */
	canvases(startTimestamp?: number, endTimestamp?: number, options?: PacketRetrievalOptions) {
		return mapAsyncGenerator(
			this._videoSampleSink.samples(startTimestamp, endTimestamp, options),
			sample => this._videoSampleToWrappedCanvas(sample),
		);
	}

	/**
	 * Creates an async iterator that yields a canvas for each timestamp in the argument. This method uses an optimized
	 * decoding pipeline if these timestamps are monotonically sorted, decoding each packet at most once, and is
	 * therefore more efficient than manually getting the canvas for every timestamp. The iterator may yield null if
	 * no frame is available for a given timestamp.
	 *
	 * This method is good for sparse access of media data. If you want primarily sequential media access, prefer
	 * {@link CanvasSink.canvases} instead.
	 *
	 * @param timestamps - An iterable or async iterable of timestamps in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	canvasesAtTimestamps(timestamps: AnyIterable<number>, options?: PacketRetrievalOptions) {
		return mapAsyncGenerator(
			this._videoSampleSink.samplesAtTimestamps(timestamps, options),
			sample => sample && this._videoSampleToWrappedCanvas(sample),
		);
	}
}

class AudioDecoderWrapper extends DecoderWrapper<AudioSample> {
	decoder: AudioDecoder | null = null;

	customDecoder: CustomAudioDecoder | null = null;
	customDecoderCallSerializer = new CallSerializer();
	customDecoderQueueSize = 0;

	// Internal state to accumulate a precise current timestamp based on audio durations, not the (potentially
	// inaccurate) packet timestamps.
	currentTimestamp: number | null = null;
	// Chromium does not respect negative packet timestamps, so we must do the fixin' ourselves
	expectedFirstTimestamp: number | null = null;
	timestampOffset = 0;
	// Index of the packet, since the last flush, whose timestamp the first decoded audio sample has
	referencePacketIndex: number;
	packetsSinceFlush = 0;
	inputTimestampShift = 0;

	constructor(
		onSample: (sample: AudioSample) => unknown,
		onError: (error: unknown) => unknown,
		codec: AudioCodec,
		decoderConfig: AudioDecoderConfig,
	) {
		super(onSample, onError);

		// A Vorbis decoder outputs nada for the first packet it receives
		this.referencePacketIndex = codec === 'vorbis' ? 1 : 0;

		// WebCodecs impls discards the preskip (correct) but doesn't advance the timestamp (incorrect)
		const opusPreSkip = codec === 'opus' && decoderConfig.description
			? parseOpusIdentificationHeader(toUint8Array(decoderConfig.description)).preSkip / OPUS_SAMPLE_RATE
			: 0;

		const sampleHandler = (sample: AudioSample) => {
			if (sample.numberOfFrames === 0) {
				// We skip zero-data (empty) AudioSamples. These are sometimes emitted, for example, by Firefox when it
				// decodes Vorbis (at the start). Skip them before they can anchor the timestamp offset.
				sample.close();
				return;
			}

			let sampleTimestamp = sample.timestamp;

			if (this.expectedFirstTimestamp !== null && this.currentTimestamp === null) {
				this.timestampOffset = this.expectedFirstTimestamp + opusPreSkip - sampleTimestamp;
			}

			sampleTimestamp += this.timestampOffset;

			if (
				this.currentTimestamp === null
				|| Math.abs(sampleTimestamp - this.currentTimestamp) >= sample.duration
			) {
				// We need to sync with the sample timestamp again
				this.currentTimestamp = sampleTimestamp;
			}

			const preciseTimestamp = this.currentTimestamp;
			this.currentTimestamp += sample.duration;

			// Round the timestamp to the sample rate
			const sampleRate = decoderConfig.sampleRate;
			sample.setTimestamp(Math.round(preciseTimestamp * sampleRate) / sampleRate);

			onSample(sample);
		};

		const MatchingCustomDecoder = customAudioDecoders.find(x => x.supports(codec, decoderConfig));
		if (MatchingCustomDecoder) {
			// @ts-expect-error "Can't create instance of abstract class 🤓"
			this.customDecoder = new MatchingCustomDecoder() as CustomAudioDecoder;
			// @ts-expect-error It's technically readonly
			this.customDecoder.codec = codec;
			// @ts-expect-error It's technically readonly
			this.customDecoder.config = decoderConfig;
			// @ts-expect-error It's technically readonly
			this.customDecoder.onSample = (sample) => {
				if (!(sample instanceof AudioSample)) {
					throw new TypeError('The argument passed to onSample must be an AudioSample.');
				}

				sampleHandler(sample);
			};
			// @ts-expect-error It's technically readonly
			this.customDecoder.onError = (error) => {
				onError(error);
			};

			void this.customDecoderCallSerializer
				.call(() => this.customDecoder!.init())
				.catch(error => onError(error));
		} else {
			const stack = new Error('Decoding error').stack;

			this.decoder = new AudioDecoder({
				output: (data) => {
					try {
						sampleHandler(new AudioSample(data));
					} catch (error) {
						this.onError(error);
					}
				},
				error: (error) => {
					error.stack = stack; // Provide a more useful stack trace, the default one sucks
					this.onError(error);
				},
			});
			this.decoder.addEventListener('dequeue', () => {
				this.onDequeue?.();
			});
			this.decoder.configure(decoderConfig);
		}
	}

	getDecodeQueueSize() {
		if (this.customDecoder) {
			return this.customDecoderQueueSize;
		} else {
			assert(this.decoder);
			return this.decoder.decodeQueueSize;
		}
	}

	decode(packet: EncodedPacket) {
		if (this.customDecoder) {
			this.customDecoderQueueSize++;
			void this.customDecoderCallSerializer
				.call(() => this.customDecoder!.decode(packet))
				.catch(error => this.onError(error))
				.finally(() => {
					this.customDecoderQueueSize--;
					this.onDequeue?.();
				});
		} else {
			assert(this.decoder);

			if (this.packetsSinceFlush === 0) {
				this.inputTimestampShift = -packet.timestamp;
			}
			if (this.packetsSinceFlush === this.referencePacketIndex) {
				this.expectedFirstTimestamp = packet.timestamp;
			}
			this.packetsSinceFlush++;

			// Some decoders mishandle negative or otherwise unusual timestamps, so we always feed them a stream that
			// starts at zero. Their output gets rebased onto expectedFirstTimestamp anyway.
			// See https://github.com/Vanilagy/mediabunny/issues/653
			const shiftedPacket = packet.clone({ timestamp: packet.timestamp + this.inputTimestampShift });
			this.decoder.decode(shiftedPacket.toEncodedAudioChunk());
		}
	}

	async flush() {
		if (this.customDecoder) {
			await this.customDecoderCallSerializer.call(() => this.customDecoder!.flush());
		} else {
			assert(this.decoder);
			await this.decoder.flush();
		}

		this.currentTimestamp = null;
		this.expectedFirstTimestamp = null;
		this.packetsSinceFlush = 0;
		this.inputTimestampShift = 0;
		this.timestampOffset = 0;
	}

	close() {
		if (this.customDecoder) {
			void this.customDecoderCallSerializer.call(() => this.customDecoder!.close())
				.catch(error => this.onError(error));
		} else {
			assert(this.decoder);

			if (this.decoder.state !== 'closed') {
				this.decoder.close();
			}
		}
	}
}

// There are a lot of PCM variants not natively supported by the browser and by AudioData. Therefore we need a simple
// decoder that maps any input PCM format into a PCM format supported by the browser.
class PcmAudioDecoderWrapper extends DecoderWrapper<AudioSample> {
	codec: PcmAudioCodec;

	inputSampleSize: 1 | 2 | 3 | 4 | 8;
	readInputValue: (view: DataView, byteOffset: number) => number;

	outputSampleSize: 1 | 2 | 4;
	outputFormat: 'u8' | 's16' | 's32' | 'f32';
	writeOutputValue: (view: DataView, byteOffset: number, value: number) => void;

	// Internal state to accumulate a precise current timestamp based on audio durations, not the (potentially
	// inaccurate) packet timestamps.
	currentTimestamp: number | null = null;

	constructor(
		onSample: (sample: AudioSample) => unknown,
		onError: (error: unknown) => unknown,
		public decoderConfig: AudioDecoderConfig,
	) {
		super(onSample, onError);

		assert((PCM_AUDIO_CODECS as readonly string[]).includes(decoderConfig.codec));
		this.codec = decoderConfig.codec as PcmAudioCodec;

		const { dataType, sampleSize, littleEndian } = parsePcmCodec(this.codec);
		this.inputSampleSize = sampleSize;

		switch (sampleSize) {
			case 1: {
				if (dataType === 'unsigned') {
					this.readInputValue = (view, byteOffset) => view.getUint8(byteOffset) - 2 ** 7;
				} else if (dataType === 'signed') {
					this.readInputValue = (view, byteOffset) => view.getInt8(byteOffset);
				} else if (dataType === 'ulaw') {
					this.readInputValue = (view, byteOffset) => fromUlaw(view.getUint8(byteOffset));
				} else if (dataType === 'alaw') {
					this.readInputValue = (view, byteOffset) => fromAlaw(view.getUint8(byteOffset));
				} else {
					assert(false);
				}
			}; break;
			case 2: {
				if (dataType === 'unsigned') {
					this.readInputValue = (view, byteOffset) => view.getUint16(byteOffset, littleEndian) - 2 ** 15;
				} else if (dataType === 'signed') {
					this.readInputValue = (view, byteOffset) => view.getInt16(byteOffset, littleEndian);
				} else {
					assert(false);
				}
			}; break;
			case 3: {
				if (dataType === 'unsigned') {
					this.readInputValue = (view, byteOffset) => getUint24(view, byteOffset, littleEndian) - 2 ** 23;
				} else if (dataType === 'signed') {
					this.readInputValue = (view, byteOffset) => getInt24(view, byteOffset, littleEndian);
				} else {
					assert(false);
				}
			}; break;
			case 4: {
				if (dataType === 'unsigned') {
					this.readInputValue = (view, byteOffset) => view.getUint32(byteOffset, littleEndian) - 2 ** 31;
				} else if (dataType === 'signed') {
					this.readInputValue = (view, byteOffset) => view.getInt32(byteOffset, littleEndian);
				} else if (dataType === 'float') {
					this.readInputValue = (view, byteOffset) => view.getFloat32(byteOffset, littleEndian);
				} else {
					assert(false);
				}
			}; break;
			case 8: {
				if (dataType === 'float') {
					this.readInputValue = (view, byteOffset) => view.getFloat64(byteOffset, littleEndian);
				} else {
					assert(false);
				}
			}; break;
			default: {
				assertNever(sampleSize);
				assert(false);
			};
		}

		switch (sampleSize) {
			case 1: {
				if (dataType === 'ulaw' || dataType === 'alaw') {
					this.outputSampleSize = 2;
					this.outputFormat = 's16';
					this.writeOutputValue = (view, byteOffset, value) => view.setInt16(byteOffset, value, true);
				} else {
					this.outputSampleSize = 1;
					this.outputFormat = 'u8';
					this.writeOutputValue = (view, byteOffset, value) => view.setUint8(byteOffset, value + 2 ** 7);
				}
			}; break;
			case 2: {
				this.outputSampleSize = 2;
				this.outputFormat = 's16';
				this.writeOutputValue = (view, byteOffset, value) => view.setInt16(byteOffset, value, true);
			}; break;
			case 3: {
				this.outputSampleSize = 4;
				this.outputFormat = 's32';
				// From https://www.w3.org/TR/webcodecs:
				// AudioData containing 24-bit samples SHOULD store those samples in s32 or f32. When samples are
				// stored in s32, each sample MUST be left-shifted by 8 bits.
				this.writeOutputValue = (view, byteOffset, value) => view.setInt32(byteOffset, value << 8, true);
			}; break;
			case 4: {
				this.outputSampleSize = 4;

				if (dataType === 'float') {
					this.outputFormat = 'f32';
					this.writeOutputValue = (view, byteOffset, value) => view.setFloat32(byteOffset, value, true);
				} else {
					this.outputFormat = 's32';
					this.writeOutputValue = (view, byteOffset, value) => view.setInt32(byteOffset, value, true);
				}
			}; break;
			case 8: {
				this.outputSampleSize = 4;

				this.outputFormat = 'f32';
				this.writeOutputValue = (view, byteOffset, value) => view.setFloat32(byteOffset, value, true);
			}; break;
			default: {
				assertNever(sampleSize);
				assert(false);
			};
		};
	}

	getDecodeQueueSize() {
		return 0;
	}

	decode(packet: EncodedPacket) {
		const inputView = toDataView(packet.data);

		// A trailing partial frame (only in malformed files) gets dropped
		const numberOfFrames = Math.floor(
			packet.byteLength / this.decoderConfig.numberOfChannels / this.inputSampleSize,
		);
		if (numberOfFrames === 0) {
			// Skip empty samples, just like the regular decoder does
			return;
		}

		const outputBufferSize = numberOfFrames * this.decoderConfig.numberOfChannels * this.outputSampleSize;
		const outputBuffer = new ArrayBuffer(outputBufferSize);
		const outputView = new DataView(outputBuffer);

		for (let i = 0; i < numberOfFrames * this.decoderConfig.numberOfChannels; i++) {
			const inputIndex = i * this.inputSampleSize;
			const outputIndex = i * this.outputSampleSize;

			const value = this.readInputValue(inputView, inputIndex);
			this.writeOutputValue(outputView, outputIndex, value);
		}

		const preciseDuration = numberOfFrames / this.decoderConfig.sampleRate;
		if (this.currentTimestamp === null || Math.abs(packet.timestamp - this.currentTimestamp) >= preciseDuration) {
			// We need to sync with the packet timestamp again
			this.currentTimestamp = packet.timestamp;
		}

		const preciseTimestamp = this.currentTimestamp;
		this.currentTimestamp += preciseDuration;

		const sampleRate = this.decoderConfig.sampleRate;
		const audioSample = new AudioSample({
			format: this.outputFormat,
			data: outputBuffer,
			numberOfChannels: this.decoderConfig.numberOfChannels,
			sampleRate,
			numberOfFrames,
			timestamp: roundToDivisor(preciseTimestamp, sampleRate),
			_doNotCopy: true,
		});

		this.onSample(audioSample);
	}

	async flush() {
		this.currentTimestamp = null;
	}

	close() {
		// Do nothing
	}
}

/**
 * Sink for retrieving decoded audio samples from an audio track.
 * @group Media sinks
 * @public
 */
export class AudioSampleSink extends BaseMediaSampleSink<AudioSample> {
	/** @internal */
	_track: InputAudioTrack;

	/** Creates a new {@link AudioSampleSink} for the given {@link InputAudioTrack}. */
	constructor(audioTrack: InputAudioTrack) {
		if (!(audioTrack instanceof InputAudioTrack)) {
			throw new TypeError('audioTrack must be an InputAudioTrack.');
		}

		super();

		this._track = audioTrack;
	}

	/** @internal */
	async _createDecoder(
		onSample: (sample: AudioSample) => unknown,
		onError: (error: unknown) => unknown,
	) {
		if (!(await this._track.canDecode())) {
			if (typeof AudioDecoder === 'undefined') {
				throw new Error(missingWebCodecsClassMessage('AudioDecoder'));
			}

			throw new Error(
				'This audio track cannot be decoded in this environment. Make sure to check decodability before using'
				+ ' a track.',
			);
		}

		const codec = await this._track.getCodec();
		const decoderConfig = await this._track.getDecoderConfig();
		assert(codec && decoderConfig);

		if ((PCM_AUDIO_CODECS as readonly string[]).includes(decoderConfig.codec)) {
			return new PcmAudioDecoderWrapper(onSample, onError, decoderConfig);
		} else {
			return new AudioDecoderWrapper(onSample, onError, codec, decoderConfig);
		}
	}

	/** @internal */
	_createPacketSink() {
		return new EncodedPacketSink(this._track);
	}

	/** @internal */
	async _getPreRollDuration() {
		const preRollDuration = await this._track.getPreRollDuration();
		assert(preRollDuration !== null); // The decoder was created, so the codec is known

		return preRollDuration;
	}

	/**
	 * Retrieves the audio sample corresponding to the given timestamp, in seconds. More specifically, returns
	 * the last audio sample (in presentation order) with a start timestamp less than or equal to the given timestamp.
	 * Returns null if the timestamp is before the track's first timestamp.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	async getSample(timestamp: number, options: PacketRetrievalOptions = {}) {
		validateTimestamp(timestamp);

		for await (const sample of this.mediaSamplesAtTimestamps([timestamp], options)) {
			return sample;
		}
		throw new Error('Internal error: Iterator returned nothing.');
	}

	/**
	 * Creates an async iterator that yields the audio samples of this track in presentation order. This method
	 * will intelligently pre-decode a few samples ahead to enable fast iteration.
	 *
	 * @param startTimestamp - The timestamp in seconds at which to start yielding samples (inclusive).
	 * @param endTimestamp - The timestamp in seconds at which to stop yielding samples (exclusive).
	 * @param options - Options used for the underlying packet retrieval.
	 */
	samples(startTimestamp?: number, endTimestamp?: number, options: PacketRetrievalOptions = {}) {
		return this.mediaSamplesInRange(startTimestamp, endTimestamp, options);
	}

	/**
	 * Creates an async iterator that yields an audio sample for each timestamp in the argument. This method
	 * uses an optimized decoding pipeline if these timestamps are monotonically sorted, decoding each packet at most
	 * once, and is therefore more efficient than manually getting the sample for every timestamp. The iterator may
	 * yield null if no sample is available for a given timestamp.
	 *
	 * This method is good for sparse access of media data. If you want primarily sequential media access, prefer
	 * {@link AudioSampleSink.samples} instead.
	 *
	 * @param timestamps - An iterable or async iterable of timestamps in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	samplesAtTimestamps(timestamps: AnyIterable<number>, options: PacketRetrievalOptions = {}) {
		return this.mediaSamplesAtTimestamps(timestamps, options);
	}
}

/**
 * An AudioBuffer with additional timing information (timestamp & duration).
 * @group Media sinks
 * @public
 */
export type WrappedAudioBuffer = {
	/** An AudioBuffer. */
	buffer: AudioBuffer;
	/** The timestamp of the corresponding audio sample, in seconds. */
	timestamp: number;
	/** The duration of the corresponding audio sample, in seconds. */
	duration: number;
};

/**
 * A sink that retrieves decoded audio samples from an audio track and converts them to `AudioBuffer` instances. This is
 * often more useful than directly retrieving audio samples, as audio buffers can be directly used with the
 * Web Audio API.
 * @group Media sinks
 * @public
 */
export class AudioBufferSink {
	/** @internal */
	_audioSampleSink: AudioSampleSink;

	/** Creates a new {@link AudioBufferSink} for the given {@link InputAudioTrack}. */
	constructor(audioTrack: InputAudioTrack) {
		if (!(audioTrack instanceof InputAudioTrack)) {
			throw new TypeError('audioTrack must be an InputAudioTrack.');
		}

		this._audioSampleSink = new AudioSampleSink(audioTrack);
	}

	/** @internal */
	_audioSampleToWrappedArrayBuffer(sample: AudioSample): WrappedAudioBuffer {
		try {
			return {
				buffer: sample.toAudioBuffer(),
				timestamp: sample.timestamp,
				duration: sample.duration,
			};
		} finally {
			sample.close();
		}
	}

	/**
	 * Retrieves the audio buffer corresponding to the given timestamp, in seconds. More specifically, returns
	 * the last audio buffer (in presentation order) with a start timestamp less than or equal to the given timestamp.
	 * Returns null if the timestamp is before the track's first timestamp.
	 *
	 * @param timestamp - The timestamp used for retrieval, in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	async getBuffer(timestamp: number, options?: PacketRetrievalOptions) {
		validateTimestamp(timestamp);

		const data = await this._audioSampleSink.getSample(timestamp, options);
		return data && this._audioSampleToWrappedArrayBuffer(data);
	}

	/**
	 * Creates an async iterator that yields audio buffers of this track in presentation order. This method
	 * will intelligently pre-decode a few buffers ahead to enable fast iteration.
	 *
	 * @param startTimestamp - The timestamp in seconds at which to start yielding buffers (inclusive).
	 * @param endTimestamp - The timestamp in seconds at which to stop yielding buffers (exclusive).
	 * @param options - Options used for the underlying packet retrieval.
	 */
	buffers(startTimestamp?: number, endTimestamp?: number, options?: PacketRetrievalOptions) {
		return mapAsyncGenerator(
			this._audioSampleSink.samples(startTimestamp, endTimestamp, options),
			data => this._audioSampleToWrappedArrayBuffer(data),
		);
	}

	/**
	 * Creates an async iterator that yields an audio buffer for each timestamp in the argument. This method
	 * uses an optimized decoding pipeline if these timestamps are monotonically sorted, decoding each packet at most
	 * once, and is therefore more efficient than manually getting the buffer for every timestamp. The iterator may
	 * yield null if no buffer is available for a given timestamp.
	 *
	 * @param timestamps - An iterable or async iterable of timestamps in seconds.
	 * @param options - Options used for the underlying packet retrieval.
	 */
	buffersAtTimestamps(timestamps: AnyIterable<number>, options?: PacketRetrievalOptions) {
		return mapAsyncGenerator(
			this._audioSampleSink.samplesAtTimestamps(timestamps, options),
			data => data && this._audioSampleToWrappedArrayBuffer(data),
		);
	}
}
