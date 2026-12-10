import { expect, test, vi } from 'vitest';
import { AudioSample } from '../../src/sample.js';
import { AudioSampleSource } from '../../src/media-source.js';
import { BufferTarget } from '../../src/target.js';
import { Mp4OutputFormat } from '../../src/output-format.js';
import { Output } from '../../src/output.js';
import { canEncodeAudio } from '../../src/encode.js';

test('AAC priming falls back to Web Audio when WebCodecs decoding fails', async ({ skip }) => {
	if (!await canEncodeAudio('aac', { numberOfChannels: 1, sampleRate: 48000, bitrate: 128000 })) {
		skip();
	}

	const decodeAudioData = vi.spyOn(OfflineAudioContext.prototype, 'decodeAudioData');
	vi.spyOn(AudioDecoder.prototype, 'configure').mockImplementation(() => {
		throw new DOMException('Unsupported configuration', 'OperationError');
	});

	const target = new BufferTarget();
	const output = new Output({ format: new Mp4OutputFormat(), target });
	const source = new AudioSampleSource({ codec: 'aac', bitrate: 128000 });
	output.addAudioTrack(source);
	await output.start();

	const data = new Float32Array(8192);
	data[4096] = 1;
	using sample = new AudioSample({
		data,
		format: 'f32-planar',
		numberOfChannels: 1,
		sampleRate: 48000,
		timestamp: 0,
	});
	await source.add(sample);
	await output.finalize();

	expect(decodeAudioData).toHaveBeenCalledTimes(1);
	expect(target.buffer?.byteLength).toBeGreaterThan(0);
});
