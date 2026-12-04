import { expect, test } from 'vitest';
import { getAudioPreRollDuration } from '../../src/codec.js';
import { parseAacAudioSpecificConfig } from '../../shared/aac-misc.js';

const packBits = (fields: [value: number, bits: number][]): Uint8Array => {
	const totalBits = fields.reduce((sum, [, bits]) => sum + bits, 0);
	const bytes = new Uint8Array(Math.ceil(totalBits / 8));
	let bitPos = 0;

	for (const [value, bits] of fields) {
		for (let i = bits - 1; i >= 0; i--) {
			const bit = (value >> i) & 1;
			bytes[bitPos >> 3]! |= bit << (7 - (bitPos & 7));
			bitPos++;
		}
	}

	return bytes;
};

test('AAC-LC uses 1 frame of pre-roll', () => {
	// objectType=2 (AAC-LC), freqIndex=3 (48kHz), ch=2, frameLengthFlag=0 (1024)
	const asc = packBits([[2, 5], [3, 4], [2, 4], [0, 3]]);
	expect(parseAacAudioSpecificConfig(asc).sbrPresent).toBe(false);
	expect(getAudioPreRollDuration('aac', {
		codec: 'mp4a.40.2',
		numberOfChannels: 2,
		sampleRate: 48000,
		description: asc,
	})).toBeCloseTo(1024 / 48000);
});

test('Explicit hierarchical HE-AAC v1 and v2 use 3 frames of pre-roll', () => {
	// objectType=5 (SBR), coreFreqIndex=6 (24kHz), ch=2, extFreqIndex=3 (48kHz), coreObjectType=2 (AAC-LC)
	const heAacV1 = packBits([[5, 5], [6, 4], [2, 4], [3, 4], [2, 5], [0, 2]]);
	expect(parseAacAudioSpecificConfig(heAacV1).sbrPresent).toBe(true);
	expect(getAudioPreRollDuration('aac', {
		codec: 'mp4a.40.5',
		numberOfChannels: 2,
		sampleRate: 48000,
		description: heAacV1,
	})).toBeCloseTo(3 * 1024 / 24000);

	// objectType=29 (PS / HE-AAC v2), coreFreqIndex=6 (24kHz), ch=1, extFreqIndex=3 (48kHz), coreObjectType=2
	const heAacV2 = packBits([[29, 5], [6, 4], [1, 4], [3, 4], [2, 5], [0, 2]]);
	expect(parseAacAudioSpecificConfig(heAacV2).sbrPresent).toBe(true);
	expect(getAudioPreRollDuration('aac', {
		codec: 'mp4a.40.29',
		numberOfChannels: 2,
		sampleRate: 48000,
		description: heAacV2,
	})).toBeCloseTo(3 * 1024 / 24000);
});

test('Backwards-compatible sync-word HE-AAC uses 3 frames of pre-roll', () => {
	// AAC-LC 24kHz stereo (16 bits) + syncExtensionType=0x2b7 (11) + extObjectType=5 (5) + sbrPresent=1 (1)
	// + extFreqIndex=3 (4)
	const compatHeAac = packBits([
		[2, 5], [6, 4], [2, 4], [0, 3],
		[0x2b7, 11], [5, 5], [1, 1], [3, 4],
	]);
	expect(parseAacAudioSpecificConfig(compatHeAac).sbrPresent).toBe(true);
	expect(getAudioPreRollDuration('aac', {
		codec: 'mp4a.40.2',
		numberOfChannels: 2,
		sampleRate: 48000,
		description: compatHeAac,
	})).toBeCloseTo(3 * 1024 / 24000);
});
