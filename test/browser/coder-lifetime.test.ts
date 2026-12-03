import { expect, test, vi } from 'vitest';
import { AudioCodec } from '../../src/codec.js';
import {
	CustomAudioDecoder,
	CustomAudioEncoder,
	registerDecoder,
	registerEncoder,
	unregisterDecoder,
} from '../../src/custom-coder.js';
import { AudioPacketDecoder, ExtendedAudioDecoderConfig, VideoPacketDecoder } from '../../src/decode.js';
import { AudioSampleEncoder, Quality, SampleEncoder, VideoSampleEncoder } from '../../src/encode.js';
import { ALL_FORMATS } from '../../src/input-format.js';
import { Input } from '../../src/input.js';
import { Logging, LogLevel } from '../../src/logging.js';
import { EncodedPacketSink, VideoSampleSink } from '../../src/media-sink.js';
import { assert, isThenable, last, THROW_ON_LEAK } from '../../src/misc.js';
import { EncodedPacket } from '../../src/packet.js';
import { AudioSample, VideoSample } from '../../src/sample.js';
import { UrlSource } from '../../src/source.js';

test('Abandoned video decoder', () => testAbandonedDecoder('video'));
test('Abandoned audio decoder', () => testAbandonedDecoder('audio'));

const testAbandonedDecoder = async (type: 'video' | 'audio') => {
	const packets = await getPackets(type, 3);

	const errors = await withLeaksLogged(async () => {
		const { collected, codec, samples } = await abandonDecoder(type, packets);
		expect(samples.length).toBeGreaterThan(0);

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(true);
		expect(codec.state).toBe('closed');
		expect(samples.every(x => x._closed)).toBe(true);
	});
	expect(errors).toEqual([expect.stringContaining('A decoder was garbage collected')]);
};

const getPackets = async (type: 'video' | 'audio', count: number) => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const track = type === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
	assert(track);

	const packets: EncodedPacket[] = [];
	for await (const packet of new EncodedPacketSink(track).packets()) {
		packets.push(packet);
		if (packets.length === count) {
			break;
		}
	}

	return packets;
};

const abandonDecoder = async (type: 'video' | 'audio', packets: EncodedPacket[]) => {
	const decoder = type === 'video' ? new VideoPacketDecoder() : new AudioPacketDecoder();
	for (const packet of packets) {
		void decoder.push(packet);
	}
	void decoder.push(null);
	while (!decoder._results.includes(null)) {
		await tick();
	}

	assert(decoder._decoder);

	return {
		collected: observeCollection(decoder),
		codec: decoder._decoder,
		samples: decoder._results.filter(x => x !== null) as AudioSample[],
	};
};

test('Abandoned sample iterator', async () => {
	const errors = await withLeaksLogged(async () => {
		await abandonSampleIterator();
		await collectGarbage(() => false);
	});
	expect(errors).toEqual([expect.stringContaining('A decoder was garbage collected')]);
});

const abandonSampleIterator = async () => {
	// The input is abandoned as well, since disposing it would end the iteration
	const input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const track = await input.getPrimaryVideoTrack();
	assert(track);

	const iterator = new VideoSampleSink(track).samples();
	const { value } = await iterator.next();
	assert(value);
	value.close();

	// The sink keeps decoding until the decoder is full
	await wait(200);
};

const controlledDecoders: ControlledAudioDecoder[] = [];

test('Abandoned decoder with a custom decoder', async () => {
	registerDecoder(ControlledAudioDecoder);

	try {
		const errors = await withLeaksLogged(async () => {
			const collected = abandonCustomDecoder();

			await collectGarbage(() => collected.value);
			expect(collected.value).toBe(true);
			await vi.waitFor(() => expect(last(controlledDecoders)!.closed).toBe(true));
		});
		expect(errors).toEqual([expect.stringContaining('A decoder was garbage collected')]);
	} finally {
		unregisterDecoder(ControlledAudioDecoder);
	}
});

const abandonCustomDecoder = () => {
	const decoder = new AudioPacketDecoder();
	void decoder.push(createMp3Packet(0));

	return observeCollection(decoder);
};

test('Decoder with a pending pull', async () => {
	registerDecoder(ControlledAudioDecoder);

	try {
		const errors = await withLeaksLogged(async () => {
			const { collected, pull } = startDecoderPull();

			await collectGarbage(() => collected.value);
			expect(collected.value).toBe(false);

			last(controlledDecoders)!.onSample(createSample('audio', 0) as AudioSample);
			const sample = await pull;
			assert(sample);
			sample.close();

			await collectGarbage(() => collected.value);
			expect(collected.value).toBe(true);
		});
		expect(errors).toEqual([expect.stringContaining('A decoder was garbage collected')]);
	} finally {
		unregisterDecoder(ControlledAudioDecoder);
	}
});

const startDecoderPull = () => {
	const decoder = new AudioPacketDecoder();
	void decoder.push(createMp3Packet(0));

	const pull = decoder.pull();
	assert(isThenable(pull));

	return {
		collected: observeCollection(decoder),
		pull,
	};
};

// Decodes nothing; the test hands out its samples
class ControlledAudioDecoder extends CustomAudioDecoder {
	closed = false;

	static override supports(codec: AudioCodec) {
		return codec === 'mp3';
	}

	init() {
		controlledDecoders.push(this);
	}

	decode() {}

	flush() {}

	close() {
		this.closed = true;
	}
}

test('Decoder with backpressure', async () => {
	vi.stubGlobal('AudioDecoder', StalledAudioDecoder);

	try {
		const errors = await withLeaksLogged(async () => {
			const { collected, backpressure } = startBackpressure();

			await collectGarbage(() => collected.value);
			expect(collected.value).toBe(false);

			stalledDecoders[0]!.dequeueAll();
			await backpressure;

			await collectGarbage(() => collected.value);
			expect(collected.value).toBe(true);
		});
		expect(errors).toEqual([expect.stringContaining('A decoder was garbage collected')]);
	} finally {
		vi.unstubAllGlobals();
	}
});

const startBackpressure = () => {
	const decoder = new AudioPacketDecoder();

	let backpressure: Promise<void> | null = null;
	for (let i = 0; !backpressure; i++) {
		backpressure = decoder.push(createMp3Packet(i));
	}

	return {
		collected: observeCollection(decoder),
		backpressure,
	};
};

const MP3_DECODER_CONFIG: ExtendedAudioDecoderConfig = {
	type: 'audio',
	codec: 'mp3',
	numberOfChannels: 1,
	sampleRate: 48000,
};

const createMp3Packet = (index: number) => new EncodedPacket({
	// An MPEG-1 Layer III frame header at 48 kHz in mono
	data: new Uint8Array([0xff, 0xfb, 0x94, 0xc0]),
	type: 'key',
	timestamp: index / 10,
	duration: 0.1,
	decoderConfig: MP3_DECODER_CONFIG,
});

const stalledDecoders: StalledAudioDecoder[] = [];

// Decodes nothing, and only takes chunks off its queue when told to
class StalledAudioDecoder extends EventTarget {
	state: CodecState = 'unconfigured';
	decodeQueueSize = 0;

	constructor() {
		super();
		stalledDecoders.push(this);
	}

	configure() {
		this.state = 'configured';
	}

	decode() {
		this.decodeQueueSize++;
	}

	dequeueAll() {
		this.decodeQueueSize = 0;
		this.dispatchEvent(new Event('dequeue'));
	}

	close() {
		this.state = 'closed';
	}
}

test('Abandoned video encoder', () => testAbandonedEncoder('video'));
test('Abandoned audio encoder', () => testAbandonedEncoder('audio'));

const testAbandonedEncoder = async (type: 'video' | 'audio') => {
	const errors = await withLeaksLogged(async () => {
		const { collected, codec, frameRateSample } = await abandonEncoder(type);

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(true);
		expect(codec.state).toBe('closed');
		expect(frameRateSample?._closed ?? true).toBe(true);
	});
	expect(errors).toEqual([expect.stringContaining('An encoder was garbage collected')]);
};

const abandonEncoder = async (type: 'video' | 'audio') => {
	const encoder = createEncoder(type);
	for (let i = 0; i < 2; i++) {
		using sample = createSample(type, i);
		void encoder.push(sample);
	}
	while (encoder._processing) {
		await tick();
	}

	const codec = (encoder as unknown as { _encoder: VideoEncoder | AudioEncoder | null })._encoder;
	assert(codec);

	return {
		collected: observeCollection(encoder),
		codec,
		frameRateSample: encoder instanceof VideoSampleEncoder ? encoder._frameRateLastSample : null,
	};
};

test('Abandoned video encoder with waiting samples', () => testAbandonedEncoderWithWaitingSamples('video'));
test('Abandoned audio encoder with waiting samples', () => testAbandonedEncoderWithWaitingSamples('audio'));

const testAbandonedEncoderWithWaitingSamples = async (type: 'video' | 'audio') => {
	const errors = await withLeaksLogged(async () => {
		const { collected, codec, waitingSamples } = await abandonEncoderWithWaitingSamples(type);
		expect(waitingSamples.length).toBeGreaterThan(0);

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(true);
		expect(codec.state).toBe('closed');
		expect(waitingSamples.every(x => x._closed)).toBe(true);
	});
	expect(errors).toEqual([expect.stringContaining('An encoder was garbage collected')]);
};

const abandonEncoderWithWaitingSamples = async (type: 'video' | 'audio') => {
	const encoder = createEncoder(type);

	// Feed the encoder until it runs out of room, then have some more samples wait in line
	let index = 0;
	while (!encoder._room) {
		using sample = createSample(type, index++);
		void encoder.push(sample);
		await tick();
	}
	for (let i = 0; i < 2; i++) {
		using sample = createSample(type, index++);
		void encoder.push(sample);
	}

	const codec = (encoder as unknown as { _encoder: VideoEncoder | AudioEncoder | null })._encoder;
	assert(codec);
	while (codec.encodeQueueSize > 0) {
		await tick();
	}

	return {
		collected: observeCollection(encoder),
		codec,
		waitingSamples: encoder._pendingInputs.map(x => x!),
	};
};

const createEncoder = (type: 'video' | 'audio') => {
	const encoder = type === 'video'
		? new VideoSampleEncoder({ codec: 'vp8', quality: new Quality('medium'), transform: { frameRate: 30 } })
		: new AudioSampleEncoder({ codec: 'opus', quality: new Quality('medium') });

	return encoder as SampleEncoder<VideoSample | AudioSample>;
};

const controlledEncoders: ControlledAudioEncoder[] = [];

test('Abandoned encoder with a custom encoder', async () => {
	const errors = await withLeaksLogged(async () => {
		const collected = await abandonCustomEncoder();

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(true);
		await vi.waitFor(() => expect(controlledEncoders[0]!.closed).toBe(true));
	});
	expect(errors).toEqual([expect.stringContaining('An encoder was garbage collected')]);
});

const abandonCustomEncoder = async () => {
	const encoder = new AudioSampleEncoder({ codec: 'mp3', quality: new Quality('medium') });

	using sample = createSample('audio', 0) as AudioSample;
	void encoder.push(sample);
	while (encoder._processing) {
		await tick();
	}

	return observeCollection(encoder);
};

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('Encoder with a pending pull', async () => {
	const errors = await withLeaksLogged(async () => {
		const { collected, pull } = startEncoderPull();

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(false);

		last(controlledEncoders)!.onPacket(new EncodedPacket({
			data: new Uint8Array(4),
			type: 'key',
			timestamp: 0,
			duration: 0.02,
		}), {
			decoderConfig: {
				codec: 'mp3',
				numberOfChannels: 1,
				sampleRate: 48000,
			},
		});
		expect(await pull).toBeInstanceOf(EncodedPacket);

		await collectGarbage(() => collected.value);
		expect(collected.value).toBe(true);
	});
	expect(errors).toEqual([expect.stringContaining('An encoder was garbage collected')]);
});

const withLeaksLogged = async (fn: () => Promise<void>) => {
	const errors: unknown[] = [];
	const removeListener = Logging.on('error', ([message]) => errors.push(message));
	const level = Logging.level;
	Logging.level = LogLevel.Silent;
	(globalThis as Record<symbol, unknown>)[THROW_ON_LEAK] = false;

	try {
		await fn();
	} finally {
		removeListener();
		Logging.level = level;
		(globalThis as Record<symbol, unknown>)[THROW_ON_LEAK] = true;
	}

	return errors;
};

const startEncoderPull = () => {
	const encoder = new AudioSampleEncoder({ codec: 'mp3', quality: new Quality('medium') });
	using sample = createSample('audio', 0) as AudioSample;
	void encoder.push(sample);

	const pull = encoder.pull();
	assert(isThenable(pull));

	return {
		collected: observeCollection(encoder),
		pull,
	};
};

// Encodes nothing; the test hands out its packets. Claims MP3 since it can't be unregistered again, and the other
// tests need Opus.
class ControlledAudioEncoder extends CustomAudioEncoder {
	closed = false;

	static override supports(codec: AudioCodec) {
		return codec === 'mp3';
	}

	init() {
		controlledEncoders.push(this);
	}

	encode() {}

	flush() {}

	close() {
		this.closed = true;
	}
}

registerEncoder(ControlledAudioEncoder);

const createSample = (type: 'video' | 'audio', index: number): VideoSample | AudioSample => {
	if (type === 'video') {
		const canvas = new OffscreenCanvas(64, 64);
		canvas.getContext('2d')!.fillRect(0, 0, 64, 64);

		return new VideoSample(canvas, { timestamp: index / 30, duration: 1 / 30 });
	}

	return new AudioSample({
		format: 'f32',
		data: new Float32Array(4800),
		numberOfChannels: 1,
		sampleRate: 48000,
		timestamp: index / 10,
	});
};

const collectionObserver = new FinalizationRegistry<{ value: boolean }>((collected) => {
	collected.value = true;
});

const observeCollection = (target: object) => {
	const collected = { value: false };
	collectionObserver.register(target, collected);

	return collected;
};

const collectGarbage = async (isDone: () => boolean) => {
	for (let i = 0; i < 10 && !isDone(); i++) {
		(globalThis as unknown as { gc: () => void }).gc();
		await wait(10);
	}

	// The other finalization callbacks may only run in a later task
	await wait(10);
};

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
