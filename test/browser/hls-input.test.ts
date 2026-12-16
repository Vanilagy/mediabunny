import { expect, test } from 'vitest';
import {
	ALL_FORMATS, AudioSampleSink, BufferSource, BufferTarget, CustomPathedSource, EncodedAudioPacketSource,
	EncodedPacket, Input, Mp4OutputFormat, Output,
} from 'mediabunny';

test('AAC padding does not move audio past an HLS discontinuity', async () => {
	const target = new BufferTarget();
	let offset = 0;
	const output = new Output({
		target,
		format: new Mp4OutputFormat({
			fastStart: 'fragmented',
			onMoof: (_, position) => { offset = position; },
		}),
	});
	const source = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(source);
	await output.start();

	const sampleRate = 48000;
	const decoderConfig = {
		codec: 'mp4a.40.2', sampleRate, numberOfChannels: 2, description: Uint8Array.of(0x11, 0x90),
	};
	// Each silent AAC frame decodes to 1024 samples, but only half the final frame belongs to the clip.
	const silence = Uint8Array.of(0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c);
	for (let i = 0; i < 3; i++) {
		const packet = new EncodedPacket(silence, 'key', i * 1024 / sampleRate, (i === 2 ? 512 : 1024) / sampleRate);
		await source.add(packet, { decoderConfig });
	}
	await output.finalize();

	const segment = `#EXT-X-MAP:URI="clip.m4a",BYTERANGE="${offset}@0"
#EXTINF:0.053333,
#EXT-X-BYTERANGE:${target.buffer!.byteLength - offset}@${offset}
clip.m4a`;
	const playlist = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:1
${segment}
#EXT-X-DISCONTINUITY
${segment}
#EXT-X-ENDLIST
`;
	using input = new Input({
		formats: ALL_FORMATS,
		source: new CustomPathedSource('audio.m3u8', ({ path }) =>
			new BufferSource(path === 'clip.m4a' ? target.buffer! : new TextEncoder().encode(playlist))),
	});
	const sink = new AudioSampleSink((await input.getPrimaryAudioTrack())!);
	const spans = [];
	for await (using sample of sink.samples()) {
		spans.push([Math.round(sample.timestamp * sampleRate), sample.numberOfFrames]);
	}
	expect(spans.slice(2, 5)).toEqual([[2048, 512], [2560, 1024], [3584, 1024]]);

	const starts = [];
	for await (using sample of sink.samplesAtTimestamps([0.05, 0.055, 0.08])) {
		starts.push(Math.round(sample!.timestamp * sampleRate));
	}
	expect(starts).toEqual([2048, 2560, 3584]);
});
