import { expect, test } from 'vitest';
import {
	ALL_FORMATS,
	BufferSource,
	Input,
	QTFF,
} from '../../src/index.js';
import { Reader } from '../../src/reader.js';
import { isLegacyQuickTime } from '../../src/isobmff/legacy-quicktime.js';

const concat = (...parts: Uint8Array[]) => {
	const result = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.byteLength;
	}
	return result;
};

const u32 = (value: number) => {
	const buf = new Uint8Array(4);
	new DataView(buf.buffer).setUint32(0, value, false);
	return buf;
};

const u64 = (value: number) => {
	const buf = new Uint8Array(8);
	new DataView(buf.buffer).setBigUint64(0, BigInt(value), false);
	return buf;
};

const ascii = (str: string) => new TextEncoder().encode(str);

test('Detects legacy QuickTime with wide + mdat at offset 0 as QTFF', async () => {
	const wide = concat(u32(8), ascii('wide'));
	const mdat = concat(u32(16), ascii('mdat'), new Uint8Array(8));
	const moov = concat(u32(8), ascii('moov'));
	const bytes = concat(wide, mdat, moov);

	using input = new Input({
		source: new BufferSource(bytes),
		formats: ALL_FORMATS,
	});
	expect(await input.getFormat()).toBe(QTFF);
});

test('Detects legacy QuickTime with 64-bit largesize mdat at offset 0 as QTFF', async () => {
	const mdat = concat(u32(1), ascii('mdat'), u64(24), new Uint8Array(8));
	const moov = concat(u32(8), ascii('moov'));
	const bytes = concat(mdat, moov);

	using input = new Input({
		source: new BufferSource(bytes),
		formats: ALL_FORMATS,
	});
	expect(await input.getFormat()).toBe(QTFF);
});

test('Rejects non-matching headers in isLegacyQuickTime', async () => {
	// 32-bit mdat directly at offset 0 is rejected to avoid false positives
	const mdat32 = concat(u32(16), ascii('mdat'), new Uint8Array(8));
	expect(await isLegacyQuickTime(new Reader(new BufferSource(mdat32)))).toBe(false);

	// wide atom with size != 8 is rejected
	const badWide = concat(u32(12), ascii('wide'), new Uint8Array(4), u32(8), ascii('mdat'));
	expect(await isLegacyQuickTime(new Reader(new BufferSource(badWide)))).toBe(false);

	// mdat extending past file size is rejected
	const overflow = concat(u32(8), ascii('wide'), u32(1024), ascii('mdat'), new Uint8Array(8));
	expect(await isLegacyQuickTime(new Reader(new BufferSource(overflow)))).toBe(false);
});
