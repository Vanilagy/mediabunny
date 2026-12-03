/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { readAscii, Reader, readU32Be, readU64Be } from '../reader';

/**
 * Whether the file is legacy QuickTime without an ftyp box. QTFF claims these files, MP4 leaves them to it, and the
 * ISOBMFF demuxer reads them as QuickTime.
 */
export const isLegacyQuickTime = async (reader: Reader) => {
	// Legacy QuickTime files may not have an ftyp box. Detect them by checking for either:
	//   (a) a 'wide' padding atom at the start, immediately followed by 'mdat', or
	//   (b) an 'mdat' box directly at the start using 64-bit largesize. Some cameras write
	//       recordings >4 GB with this layout: they omit the 'wide' padding because the
	//       file already requires largesize, so there's nothing to promote in-place.
	// Be strict in both branches so that other raw-camera streams without these structures
	// don't get mis-identified as QuickTime/ISOBMFF.
	let slice = reader.requestSliceRange(0, 16, 24);
	if (slice instanceof Promise) {
		slice = await slice;
	}
	if (!slice) {
		return false;
	}

	const firstSize = readU32Be(slice);
	const firstBoxType = readAscii(slice, 4);

	if (firstBoxType === 'wide') {
		// 'wide' should be a tiny padding atom. Be strict to avoid false positives.
		if (firstSize !== 8) {
			return false;
		}

		const mdatSize = readU32Be(slice);
		const secondBoxType = readAscii(slice, 4);
		if (secondBoxType !== 'mdat') {
			return false;
		}

		if (mdatSize === 1) {
			if (slice.remainingLength < 8) {
				return false;
			}
			const mdatSize64 = readU64Be(slice);
			if (mdatSize64 < 16) {
				return false;
			}

			if (
				reader.fileSize !== null
				&& firstSize + mdatSize64 > reader.fileSize
			) {
				return false;
			}
		} else {
			if (mdatSize !== 0 && mdatSize < 8) {
				return false;
			}
			if (
				reader.fileSize !== null
				&& mdatSize !== 0
				&& firstSize + mdatSize > reader.fileSize
			) {
				return false;
			}
		}

		return true;
	}

	if (firstBoxType === 'mdat') {
		// 'mdat' directly at offset 0. Require 64-bit largesize so we don't mis-detect
		// arbitrary streams that happen to begin with the bytes 'mdat'.
		if (firstSize !== 1) {
			return false;
		}
		if (slice.remainingLength < 8) {
			return false;
		}
		const mdatSize64 = readU64Be(slice);
		if (mdatSize64 < 16) {
			return false;
		}
		if (reader.fileSize !== null && mdatSize64 > reader.fileSize) {
			return false;
		}

		return true;
	}

	return false;
};
