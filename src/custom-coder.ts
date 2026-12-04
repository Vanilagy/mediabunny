/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { AudioCodec, VideoCodec } from './codec';
import {
	canDecodeAudioMemo,
	canDecodeVideoMemo,
	ExtendedAudioDecoderConfig,
	ExtendedVideoDecoderConfig,
} from './decode';
import { canEncodeAudioMemo, canEncodeVideoMemo } from './encode';
import { Logging } from './logging';
import { MaybePromise, removeItem } from './misc';
import { EncodedPacket } from './packet';
import { AudioSample, VideoSample } from './sample';

/**
 * Base class for custom video decoders. To add your own custom video decoder, extend this class, implement the
 * abstract methods and static `supports` method, and register the decoder using {@link registerDecoder}.
 * @group Custom coders
 * @public
 */
export abstract class CustomVideoDecoder {
	/** The input video's codec. */
	readonly codec!: VideoCodec;
	/** The input video's decoder config. */
	readonly config!: ExtendedVideoDecoderConfig;
	/**
	 * The callback to call when a decoded VideoSample is available. Samples must be passed in presentation order, which
	 * starts over after every call to `flush()`.
	 */
	readonly onSample!: (sample: VideoSample) => unknown;
	/** The callback to call to surface out-of-band errors that can't be surfaced through the main methods. */
	readonly onError!: (error: unknown) => undefined;

	/** Returns true if and only if the decoder can decode the given codec configuration. */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	static supports(codec: VideoCodec, config: ExtendedVideoDecoderConfig): boolean {
		return false;
	}

	/** Called after decoder creation; can be used for custom initialization logic. */
	abstract init(): MaybePromise<void>;
	/** Decodes the provided encoded packet. */
	abstract decode(packet: EncodedPacket): MaybePromise<void>;
	/** Decodes all remaining packets and then resolves. */
	abstract flush(): MaybePromise<void>;
	/** Called when the decoder is no longer needed and its resources can be freed. */
	abstract close(): MaybePromise<void>;
}

/**
 * Base class for custom audio decoders. To add your own custom audio decoder, extend this class, implement the
 * abstract methods and static `supports` method, and register the decoder using {@link registerDecoder}.
 * @group Custom coders
 * @public
 */
export abstract class CustomAudioDecoder {
	/** The input audio's codec. */
	readonly codec!: AudioCodec;
	/** The input audio's decoder config. */
	readonly config!: ExtendedAudioDecoderConfig;
	/**
	 * The callback to call when a decoded AudioSample is available. Samples must be passed in presentation order, which
	 * starts over after every call to `flush()`. They must hold exactly the decoded audio, excluding any samples the
	 * codec trims. Their timestamps are ignored, since Mediabunny derives them from the packet timestamps.
	 */
	readonly onSample!: (sample: AudioSample) => unknown;
	/** The callback to call to surface out-of-band errors that can't be surfaced through the main methods. */
	readonly onError!: (error: unknown) => undefined;

	/** Returns true if and only if the decoder can decode the given codec configuration. */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	static supports(codec: AudioCodec, config: ExtendedAudioDecoderConfig): boolean {
		return false;
	}

	/** Called after decoder creation; can be used for custom initialization logic. */
	abstract init(): MaybePromise<void>;
	/** Decodes the provided encoded packet. */
	abstract decode(packet: EncodedPacket): MaybePromise<void>;
	/** Decodes all remaining packets and then resolves. */
	abstract flush(): MaybePromise<void>;
	/** Called when the decoder is no longer needed and its resources can be freed. */
	abstract close(): MaybePromise<void>;
}

/**
 * Base class for custom video encoders. To add your own custom video encoder, extend this class, implement the
 * abstract methods and static `supports` method, and register the encoder using {@link registerEncoder}.
 * @group Custom coders
 * @public
 */
export abstract class CustomVideoEncoder {
	/** The codec with which to encode the video. */
	readonly codec!: VideoCodec;
	/** Config for the encoder. */
	readonly config!: VideoEncoderConfig;
	/**
	 * The callback to call when an EncodedPacket is available. Packets must be passed in decode order, and no packet
	 * may have a smaller timestamp than the largest timestamp of the previous GOP. Both rules start over after every
	 * call to `flush()`.
	 */
	readonly onPacket!: (packet: EncodedPacket, meta?: EncodedVideoChunkMetadata) => unknown;
	/** The callback to call to surface out-of-band errors that can't be surfaced through the main methods. */
	readonly onError!: (error: unknown) => undefined;

	/** Returns true if and only if the encoder can encode the given codec configuration. */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	static supports(codec: VideoCodec, config: VideoEncoderConfig): boolean {
		return false;
	}

	/** Called after encoder creation; can be used for custom initialization logic. */
	abstract init(): MaybePromise<void>;
	/** Encodes the provided video sample. */
	abstract encode(videoSample: VideoSample, options: VideoEncoderEncodeOptions): MaybePromise<void>;
	/** Encodes all remaining video samples and then resolves. */
	abstract flush(): MaybePromise<void>;
	/** Called when the encoder is no longer needed and its resources can be freed. */
	abstract close(): MaybePromise<void>;
}

/**
 * Base class for custom audio encoders. To add your own custom audio encoder, extend this class, implement the
 * abstract methods and static `supports` method, and register the encoder using {@link registerEncoder}.
 * @group Custom coders
 * @public
 */
export abstract class CustomAudioEncoder {
	/** The codec with which to encode the audio. */
	readonly codec!: AudioCodec;
	/** Config for the encoder. */
	readonly config!: AudioEncoderConfig;
	/**
	 * The callback to call when an EncodedPacket is available. Packets must be passed in decode order, and no packet
	 * may have a smaller timestamp than the largest timestamp of the previous GOP. Both rules start over after every
	 * call to `flush()`.
	 */
	readonly onPacket!: (packet: EncodedPacket, meta?: EncodedAudioChunkMetadata) => unknown;
	/** The callback to call to surface out-of-band errors that can't be surfaced through the main methods. */
	readonly onError!: (error: unknown) => undefined;

	/** Returns true if and only if the encoder can encode the given codec configuration. */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	static supports(codec: AudioCodec, config: AudioEncoderConfig): boolean {
		return false;
	}

	/** Called after encoder creation; can be used for custom initialization logic. */
	abstract init(): MaybePromise<void>;
	/** Encodes the provided audio sample. */
	abstract encode(audioSample: AudioSample): MaybePromise<void>;
	/** Encodes all remaining audio samples and then resolves. */
	abstract flush(): MaybePromise<void>;
	/** Called when the encoder is no longer needed and its resources can be freed. */
	abstract close(): MaybePromise<void>;
}

export const customVideoDecoders: typeof CustomVideoDecoder[] = [];
export const customAudioDecoders: typeof CustomAudioDecoder[] = [];
export const customVideoEncoders: typeof CustomVideoEncoder[] = [];
export const customAudioEncoders: typeof CustomAudioEncoder[] = [];

/**
 * Registers a custom video or audio decoder. Registered decoders will automatically be used for decoding whenever
 * possible.
 * @group Custom coders
 * @public
 */
export const registerDecoder = (decoder: typeof CustomVideoDecoder | typeof CustomAudioDecoder) => {
	if (decoder.prototype instanceof CustomVideoDecoder) {
		const casted = decoder as typeof CustomVideoDecoder;

		if (customVideoDecoders.includes(casted)) {
			Logging._warn('Video decoder already registered.');
			return;
		}

		customVideoDecoders.push(casted);
		canDecodeVideoMemo.clear();
	} else if (decoder.prototype instanceof CustomAudioDecoder) {
		const casted = decoder as typeof CustomAudioDecoder;

		if (customAudioDecoders.includes(casted)) {
			Logging._warn('Audio decoder already registered.');
			return;
		}

		customAudioDecoders.push(casted);
		canDecodeAudioMemo.clear();
	} else {
		throw new TypeError('Decoder must be a CustomVideoDecoder or CustomAudioDecoder.');
	}
};

/**
 * Registers a custom video or audio encoder. Registered encoders will automatically be used for encoding whenever
 * possible.
 * @group Custom coders
 * @public
 */
export const registerEncoder = (encoder: typeof CustomVideoEncoder | typeof CustomAudioEncoder) => {
	if (encoder.prototype instanceof CustomVideoEncoder) {
		const casted = encoder as typeof CustomVideoEncoder;

		if (customVideoEncoders.includes(casted)) {
			Logging._warn('Video encoder already registered.');
			return;
		}

		customVideoEncoders.push(casted);
		canEncodeVideoMemo.clear();
	} else if (encoder.prototype instanceof CustomAudioEncoder) {
		const casted = encoder as typeof CustomAudioEncoder;

		if (customAudioEncoders.includes(casted)) {
			Logging._warn('Audio encoder already registered.');
			return;
		}

		customAudioEncoders.push(casted);
		canEncodeAudioMemo.clear();
	} else {
		throw new TypeError('Encoder must be a CustomVideoEncoder or CustomAudioEncoder.');
	}
};

// For internal use only
export const unregisterDecoder = (decoder: typeof CustomVideoDecoder | typeof CustomAudioDecoder) => {
	removeItem(customVideoDecoders, decoder as typeof CustomVideoDecoder);
	removeItem(customAudioDecoders, decoder as typeof CustomAudioDecoder);
	canDecodeVideoMemo.clear();
	canDecodeAudioMemo.clear();
};
