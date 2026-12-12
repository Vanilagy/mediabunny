import { expect, test } from 'vitest';
import {
	ALL_FORMATS,
	BufferSource,
	BufferTarget,
	EncodedPacket,
	EncodedPacketSink,
	EncodedVideoPacketSource,
	Input,
	Mp4OutputFormat,
	Output,
} from '../../src/index.js';
import { assert } from '../../src/misc.js';

const buildMp4 = async (fastStart: 'in-memory' | 'fragmented') => {
	const output = new Output({
		format: new Mp4OutputFormat({ fastStart }),
		target: new BufferTarget(),
	});
	const source = new EncodedVideoPacketSource('vp9');
	output.addVideoTrack(source);
	await output.start();

	const meta = {
		decoderConfig: {
			codec: 'vp09.00.10.08',
			codedWidth: 16,
			codedHeight: 16,
		},
	};
	for (let i = 0; i < 6; i++) {
		await source.add(
			new EncodedPacket(new Uint8Array(1024).fill(i + 1), 'key', i * 0.5, 0.5),
			i === 0 ? meta : undefined,
		);
	}
	await output.finalize();

	return new Uint8Array(output.target.buffer!);
};

test('Truncated regular MP4 getPacket(Infinity) and computeDuration() match last readable packet', async () => {
	const full = await buildMp4('in-memory');
	// Truncate partway through the mdat so the last few packets lie past EOF
	const truncated = full.slice(0, full.byteLength - 2500);

	using input = new Input({
		source: new BufferSource(truncated),
		formats: ALL_FORMATS,
	});
	const track = await input.getPrimaryVideoTrack();
	assert(track);

	const sink = new EncodedPacketSink(track);
	const packets: EncodedPacket[] = [];
	for await (const packet of sink.packets()) {
		packets.push(packet);
	}

	expect(packets.length).toBeGreaterThan(0);
	expect(packets.length).toBeLessThan(6);

	const lastIterated = packets[packets.length - 1]!;
	const lastPacket = await sink.getPacket(Infinity);
	expect(lastPacket).not.toBeNull();
	expect(lastPacket!.timestamp).toBe(lastIterated.timestamp);

	const duration = await track.computeDuration();
	expect(duration).toBeCloseTo(lastIterated.timestamp + lastIterated.duration);
});

test('Truncated fragmented MP4 getPacket(Infinity) and computeDuration() match last readable packet', async () => {
	const full = await buildMp4('fragmented');
	// Truncate inside the last fragment's sample data
	const truncated = full.slice(0, full.byteLength - 2500);

	using input = new Input({
		source: new BufferSource(truncated),
		formats: ALL_FORMATS,
	});
	const track = await input.getPrimaryVideoTrack();
	assert(track);

	const sink = new EncodedPacketSink(track);
	const packets: EncodedPacket[] = [];
	for await (const packet of sink.packets()) {
		packets.push(packet);
	}

	expect(packets.length).toBeGreaterThan(0);
	expect(packets.length).toBeLessThan(6);

	const lastIterated = packets[packets.length - 1]!;
	const lastPacket = await sink.getPacket(Infinity);
	expect(lastPacket).not.toBeNull();
	expect(lastPacket!.timestamp).toBe(lastIterated.timestamp);

	const duration = await track.computeDuration();
	expect(duration).toBeCloseTo(lastIterated.timestamp + lastIterated.duration);
});
