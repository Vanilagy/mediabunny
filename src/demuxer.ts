/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { Input } from './input';
import { InputTrackBacking } from './input-track';
import { MetadataTags } from './metadata';

/**
 * Options for retrieving media duration from metadata.
 * @group Input files & tracks
 * @public
 */
export type DurationMetadataRequestOptions = {
	/**
	 * When the underlying media is live, querying the duration will, by default, wait until the live stream has ended.
	 * Setting this field to `true` skips that wait and returns the current duration of the stream. When the media isn't
	 * live, this field has no effect.
	 *
	 * See also {@link PacketRetrievalOptions.skipLiveWait}.
	 */
	skipLiveWait?: boolean;
};

export abstract class Demuxer {
	input: Input;

	constructor(input: Input) {
		this.input = input;
	}

	abstract getTrackBackings(): Promise<InputTrackBacking[]>;
	abstract getMimeType(): Promise<string>;
	abstract getMetadataTags(): Promise<MetadataTags>;

	dispose() {
		// Can be overridden
	}
}

/**
 * Base class representing an input media file format.
 * @group Input formats
 * @public
 */
export abstract class InputFormat {
	/** @internal */
	abstract _getMatchPosition(input: Input): Promise<number | null>; // Where the format's data starts, if at all

	/** @internal */
	abstract _createDemuxer(input: Input): Demuxer;

	/** Returns the name of the input format. */
	abstract get name(): string;
	/** Returns the typical base MIME type of the input format. */
	abstract get mimeType(): string;
	/**
	 * Whether this input format's tracks store timestamped media data. When `true`, the timestamps of read packets
	 * come from the file, allowing things like gaps in media data or non-zero start times. When `false`, the format's
	 * media data implicitly starts at zero and follows an implicit sequential timing from there, using the intrinsic
	 * durations of the media data.
	 */
	abstract get supportsTimestampedMediaData(): boolean;

	/**
	 * Provided for tree-shakable checking.
	 * @internal
	 */
	_isIsobmff = false;
	/**
	 * Lets the HLS demuxer check for HLS formats without importing them, which would be a circular import.
	 * @internal
	 */
	_isHls = false;
}
