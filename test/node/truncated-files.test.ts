import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
	ALL_FORMATS,
	BufferSource,
	BufferTarget,
	Conversion,
	EncodedPacket,
	EncodedPacketSink,
	FilePathSource,
	Input,
	InputTrack,
	MkvOutputFormat,
	MovOutputFormat,
	Mp4OutputFormat,
	MpegTsOutputFormat,
	Output,
	OutputFormat,
	ReadableStreamSource,
} from '../../src/index.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

test('Truncated MP4', async () => {
	await testTruncatedFile(await convertFile('demo.mp4', new Mp4OutputFormat({ fastStart: 'in-memory' })));
});

test('Truncated fragmented MP4', async () => {
	await testTruncatedFile(await convertFile('demo.mp4', new Mp4OutputFormat({ fastStart: 'fragmented' })));
});

test('Truncated MOV', async () => {
	await testTruncatedFile(await convertFile('demo.mp4', new MovOutputFormat({ fastStart: 'in-memory' })));
});

test('Truncated Matroska', async () => {
	await testTruncatedFile(await convertFile('demo.mp4', new MkvOutputFormat()));
});

test('Truncated MPEG-TS', async () => {
	await testTruncatedFile(await convertFile('demo.mp4', new MpegTsOutputFormat()));
});

test('Truncated MP3', async () => {
	await testTruncatedFile(readFixture('Toothsome-Meme.VBRv2.mp3'));
});

test('Truncated ADTS', async () => {
	// The whole file has thousands of packets to query, so the start of it will do
	await testTruncatedFile(readFixture('sample3.aac').subarray(0, 2 ** 18));
});

test('Truncated FLAC', async () => {
	await testTruncatedFile(readFixture('sample.flac'));
});

test('Truncated WAVE', async () => {
	await testTruncatedFile(readFixture('glitch-hop-is-dead.wav'));
});

test('Truncated Ogg', async () => {
	await testTruncatedFile(readFixture('preroll-test.opus'));
});

const testTruncatedFile = async (file: Uint8Array) => {
	using fullInput = new Input({
		source: new BufferSource(file),
		formats: ALL_FORMATS,
	});
	const fullTracks = await fullInput.getTracks();

	for (const length of [Math.floor(0.5 * file.byteLength), Math.floor(0.75 * file.byteLength)]) {
		const truncatedFile = file.slice(0, length);

		using referenceInput = new Input({
			source: new BufferSource(truncatedFile),
			formats: ALL_FORMATS,
		});
		const referenceTracks = await referenceInput.getTracks();
		expect(referenceTracks.length).toBe(fullTracks.length);

		for (const source of [new BufferSource(truncatedFile), streamedSource(truncatedFile)]) {
			using input = new Input({
				source,
				formats: ALL_FORMATS,
			});
			const tracks = await input.getTracks();
			expect(tracks.length).toBe(fullTracks.length);

			for (let i = 0; i < tracks.length; i++) {
				const fullPackets = await getAllPackets(fullTracks[i]!, false);
				const packets = await getAllPackets(referenceTracks[i]!, false);
				expect(packets.length).toBeLessThan(fullPackets.length);

				// Query the packets lost to the truncation first, so that the streamed source doesn't know its size yet
				const timestamps = [
					Infinity,
					...fullPackets.slice(packets.length).map(x => x.timestamp),
					...packets.map(x => x.timestamp),
				];

				const sink = new EncodedPacketSink(tracks[i]!);
				for (const metadataOnly of [false, true]) {
					for (const timestamp of timestamps) {
						const expectedPacket = findLast(packets, x => x.timestamp <= timestamp);
						const expectedKeyPacket = findLast(packets, x => x.type === 'key' && x.timestamp <= timestamp);

						const packet = await sink.getPacket(timestamp, { metadataOnly });
						expect(packet && getPacketInfo(packet))
							.toEqual(expectedPacket && getPacketInfo(expectedPacket));

						const keyPacket = await sink.getKeyPacket(timestamp, { metadataOnly });
						expect(keyPacket && getPacketInfo(keyPacket))
							.toEqual(expectedKeyPacket && getPacketInfo(expectedKeyPacket));
					}
				}

				for (const metadataOnly of [false, true]) {
					expect((await getAllPackets(tracks[i]!, metadataOnly)).map(getPacketInfo))
						.toEqual(packets.map(getPacketInfo));
				}
			}
		}
	}
};

// Hands out the file in chunks, so its size stays unknown until the stream has been read to the end
const streamedSource = (file: Uint8Array) => {
	let offset = 0;

	return new ReadableStreamSource(new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(file.subarray(offset, offset + 2 ** 16));
			offset += 2 ** 16;

			if (offset >= file.byteLength) {
				controller.close();
			}
		},
	}));
};

const getAllPackets = async (track: InputTrack, metadataOnly: boolean) => {
	const packets: EncodedPacket[] = [];
	for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly })) {
		packets.push(packet);
	}

	return packets;
};

const getPacketInfo = (packet: EncodedPacket) => ({
	timestamp: packet.timestamp,
	type: packet.type,
	sequenceNumber: packet.sequenceNumber,
});

// The packet with the greatest timestamp, and among those, the last one in decode order
const findLast = (packets: EncodedPacket[], predicate: (packet: EncodedPacket) => boolean) => {
	let best: EncodedPacket | null = null;
	for (const packet of packets) {
		if (predicate(packet) && (!best || packet.timestamp >= best.timestamp)) {
			best = packet;
		}
	}

	return best;
};

const convertFile = async (fileName: string, format: OutputFormat) => {
	using input = new Input({
		source: new FilePathSource(path.join(__dirname, '../public', fileName)),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format,
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	await conversion.execute();

	return new Uint8Array(output.target.buffer!);
};

const readFixture = (fileName: string) => {
	return new Uint8Array(readFileSync(path.join(__dirname, '../public', fileName)));
};
