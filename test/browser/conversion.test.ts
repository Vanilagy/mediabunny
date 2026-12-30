import { ALL_FORMATS } from '../../src/input-format.js';
import { Input } from '../../src/input.js';
import {
	AdtsOutputFormat,
	CmafOutputFormat,
	FlacOutputFormat,
	HlsOutputFormat,
	MkvOutputFormat,
	Mp4OutputFormat,
	MpegTsOutputFormat,
	OggOutputFormat,
	OutputFormat,
	WavOutputFormat,
} from '../../src/output-format.js';
import { Output, OutputTrackGroup } from '../../src/output.js';
import { BufferSource, CustomPathedSource, Source, UrlSource } from '../../src/source.js';
import { expect, test, vi } from 'vitest';
import { BufferTarget, PathedTarget, StreamTarget } from '../../src/target.js';
import { Conversion, ConversionCanceledError, ConversionOptions } from '../../src/conversion.js';
import { assert, bytesToBase64, promiseWithResolvers, uint8ArraysAreEqual } from '../../src/misc.js';
import { InputVideoTrack } from '../../src/input-track.js';
import {
	AudioSampleSource, CanvasSource, EncodedAudioPacketSource, EncodedVideoPacketSource,
} from '../../src/media-source.js';
import { MetadataTags } from '../../src/metadata.js';
import { Quality } from '../../src/encode.js';
import { EncodedPacket } from '../../src/packet.js';
import { AudioSampleSink, VideoSampleSink, EncodedPacketSink } from '../../src/media-sink.js';
import { AudioSample } from '../../src/sample.js';
import { PCM_AUDIO_CODECS } from '../../src/codec.js';

test('Rotation is baked in when rerendering', async () => {
	using input = new Input({
		source: new UrlSource('/rotate-buck-bunny.mp4'),
		formats: ALL_FORMATS,
	});

	const ogTrack = await input.getPrimaryVideoTrack();
	assert(ogTrack);

	expect(await ogTrack.getRotation()).toBe(90);
	expect(await ogTrack.getCodedWidth()).toBe(1920);
	expect(await ogTrack.getCodedHeight()).toBe(1080);
	expect(await ogTrack.getDisplayWidth()).toBe(1080);
	expect(await ogTrack.getDisplayHeight()).toBe(1920);

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output, video: {
		width: 320,
	} });
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});

	const track = await newInput.getPrimaryVideoTrack();
	assert(track);

	expect(await track.getCodedWidth()).toBe(320);
	expect(await track.getCodedHeight()).toBe(570);
	expect(await track.getDisplayWidth()).toBe(320);
	expect(await track.getDisplayHeight()).toBe(570);
	expect(await track.getRotation()).toBe(0);
});

test('Flip is forwarded as metadata when copying', async () => {
	const buffer = await encodeFlippedVideo();
	using input = new Input({
		source: new BufferSource(buffer),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});
	const conversion = await Conversion.init({ input, output, copy: { mode: 'forced' } });
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const track = await newInput.getPrimaryVideoTrack();
	assert(track);

	expect(await track.getRotation()).toBe(90);
	expect(await track.getFlip()).toBe(true);
});

test('Flip is baked in when rerendering', async () => {
	const buffer = await encodeFlippedVideo();
	using input = new Input({
		source: new BufferSource(buffer),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});
	const conversion = await Conversion.init({ input, output, video: {
		width: 80,
	} });
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const track = await newInput.getPrimaryVideoTrack();
	assert(track);

	expect(await track.getRotation()).toBe(0);
	expect(await track.getFlip()).toBe(false);
	expect(await track.getCodedWidth()).toBe(80);
	expect(await track.getCodedHeight()).toBe(160);
});

test('Additional flip is composed with the input flip', async () => {
	const buffer = await encodeFlippedVideo();
	using input = new Input({
		source: new BufferSource(buffer),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});
	const conversion = await Conversion.init({
		input,
		output,
		copy: { mode: 'forced' },
		video: { flip: true },
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const track = await newInput.getPrimaryVideoTrack();
	assert(track);

	// The two flips cancel out
	expect(await track.getRotation()).toBe(90);
	expect(await track.getFlip()).toBe(false);
});

/** A short 320x160 video with rotation 90 and flip metadata. */
const encodeFlippedVideo = async () => {
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const canvas = new OffscreenCanvas(320, 160);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(0, 0, 320, 160);

	const videoSource = new CanvasSource(canvas, { codec: 'avc', quality: new Quality('high') });
	output.addVideoTrack(videoSource, {
		rotation: 90,
		flip: true,
	});

	await output.start();
	for (let i = 0; i < 4; i++) {
		await videoSource.add(i / 4, 1 / 4);
	}
	await output.finalize();

	return output.target.buffer!;
};

test('Exceeding max allowed track count', async () => {
	using input = new Input({
		source: new UrlSource('/multiple-aac-tracks.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new AdtsOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	expect(conversion.utilizedTracks).toHaveLength(1);
	expect(conversion.discardedTracks).toHaveLength(1);
	expect(conversion.discardedTracks[0]!.reason).toBe('max_track_count_reached');
});

test('Fan-out', { timeout: 30_000 }, async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: [{ height: 480 }, { height: 360 }],
		audio: [], // Identical to discarding it
		showWarnings: false,
	});
	expect(conversion.utilizedTracks).toHaveLength(2);
	expect(conversion.discardedTracks).toHaveLength(1);
	expect(conversion.discardedTracks[0]!.reason).toBe('discarded_by_user');

	await conversion.execute();

	using otherInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});

	const tracks = await otherInput.getTracks() as InputVideoTrack[];
	expect(tracks.map(x => x.type)).toEqual(['video', 'video']);

	expect(await tracks[0]!.getDisplayHeight()).toBe(480);
	expect(await tracks[1]!.getDisplayHeight()).toBe(360);
});

// eslint-disable-next-line @stylistic/max-len
const aacPacketData = new Uint8Array([255, 241, 77, 128, 3, 159, 252, 0, 208, 0, 1, 3, 64, 0, 13, 0, 0, 17, 52, 0, 0, 208, 0, 3, 6, 128, 0, 56]);
const aacMetadata: EncodedAudioChunkMetadata = {
	decoderConfig: {
		codec: 'mp4a.40.2',
		numberOfChannels: 2,
		sampleRate: 48000,
	},
};

const addAacPackets = async (source: EncodedAudioPacketSource, durationSeconds: number) => {
	const packetDuration = 1024 / 48000;
	const count = Math.ceil(durationSeconds / packetDuration);
	for (let i = 0; i < count; i++) {
		await source.add(
			new EncodedPacket(aacPacketData, 'key', i * packetDuration, packetDuration),
			i === 0 ? aacMetadata : undefined,
		);
	}
};

const sanitizeMasterPlaylist = (text: string) => {
	return text.replace(/CODECS=".+?"/g, 'CODECS="?"');
};

test('HLS track assignability is kept #1', async () => {
	const files = new Map<string, ArrayBuffer>();

	const output = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const canvas = new OffscreenCanvas(1280, 720);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(100, 100, 200, 200);

	const videoSource = new CanvasSource(canvas, { codec: 'avc', quality: new Quality('high') });
	output.addVideoTrack(videoSource);

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource);

	await output.start();

	for (let i = 0; i < 4; i++) {
		await videoSource.add(i / 2, 1 / 2);
	}

	await addAacPackets(audioSource, 2);

	await output.finalize();

	const masterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('master.m3u8')));
	expect(masterPlaylist.match(/\.m3u8/g)?.length).toBe(1);

	using input = new Input({
		formats: ALL_FORMATS,
		source: new CustomPathedSource(
			'master.m3u8',
			({ path }) => new BufferSource(files.get(path)!),
		),
	});

	const newOutput = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'new/master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const conversion = await Conversion.init({ input, output: newOutput });
	await conversion.execute();

	const newMasterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('new/master.m3u8')));
	expect(newMasterPlaylist).toBe(masterPlaylist);
});

test('HLS track assignability is kept #2', async () => {
	const files = new Map<string, ArrayBuffer>();

	const output = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const canvas = new OffscreenCanvas(1280, 720);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(100, 100, 200, 200);

	const a = new OutputTrackGroup();
	const b = new OutputTrackGroup();

	const videoSource = new CanvasSource(canvas, { codec: 'avc', quality: new Quality('high') });
	output.addVideoTrack(videoSource, { group: a });

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource, { group: b });

	await output.start();

	for (let i = 0; i < 4; i++) {
		await videoSource.add(i / 2, 1 / 2);
	}

	await addAacPackets(audioSource, 2);

	await output.finalize();

	const masterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('master.m3u8')));
	expect(masterPlaylist.match(/\.m3u8/g)?.length).toBe(2);

	using input = new Input({
		formats: ALL_FORMATS,
		source: new CustomPathedSource(
			'master.m3u8',
			({ path }) => new BufferSource(files.get(path)!),
		),
	});

	const newOutput = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'new/master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const conversion = await Conversion.init({ input, output: newOutput });
	await conversion.execute();

	const newMasterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('new/master.m3u8')));
	expect(newMasterPlaylist).toBe(masterPlaylist);
});

test('HLS track assignability can be overridden', async () => {
	const files = new Map<string, ArrayBuffer>();

	const output = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const canvas = new OffscreenCanvas(1280, 720);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(100, 100, 200, 200);

	const a = new OutputTrackGroup();
	const b = new OutputTrackGroup();

	const videoSource = new CanvasSource(canvas, { codec: 'avc', quality: new Quality('high') });
	output.addVideoTrack(videoSource, { group: a });

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource, { group: b });

	await output.start();

	for (let i = 0; i < 4; i++) {
		await videoSource.add(i / 2, 1 / 2);
	}

	await addAacPackets(audioSource, 2);

	await output.finalize();

	const masterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('master.m3u8')));
	expect(masterPlaylist.match(/\.m3u8/g)?.length).toBe(2);

	using input = new Input({
		formats: ALL_FORMATS,
		source: new CustomPathedSource(
			'master.m3u8',
			({ path }) => new BufferSource(files.get(path)!),
		),
	});

	const newOutput = new Output({
		format: new HlsOutputFormat({
			segmentFormat: new MpegTsOutputFormat(),
		}),
		target: new PathedTarget(
			'new/master.m3u8',
			({ path }) => {
				const target = new BufferTarget();
				target.on('finalized', () => {
					files.set(path, target.buffer!);
				});

				return target;
			},
		),
	});

	const conversion = await Conversion.init({
		input,
		output: newOutput,
		video: { group: newOutput.defaultTrackGroup },
		audio: { group: newOutput.defaultTrackGroup },
	});
	await conversion.execute();

	const newMasterPlaylist = sanitizeMasterPlaylist(new TextDecoder().decode(files.get('new/master.m3u8')));
	expect(newMasterPlaylist).not.toBe(masterPlaylist);
	expect(newMasterPlaylist.match(/\.m3u8/g)?.length).toBe(1);
});

test('Fractional audio sample boundary', async () => {
	using input = new Input({
		source: new UrlSource('/trim-buck-bunny-ffmpeg.ts'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new WavOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: {
			discard: true,
		},
		audio: {
			forceTranscode: true,
		},
		trim: {
			start: 0.4 / 48000,
		},
	});
	await conversion.execute();
});

test('Trim start leaving less than half a sample of padding', async () => {
	using input = new Input({
		source: new UrlSource('/glitch-hop-is-dead.wav'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new WavOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		trim: {
			start: 0.0026,
			end: 0.1026,
		},
	});
	await conversion.execute();
});

test('Non-composable conversion requires a fresh output', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	output.addAudioTrack(new EncodedAudioPacketSource('aac')); // Makes the output non-fresh

	await expect(Conversion.init({ input, output })).rejects.toThrow(/must be fresh/);
});

test('Composable init works on an output that already has a track, but not on a started one', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	output.addAudioTrack(new EncodedAudioPacketSource('aac')); // A user-added track

	const conversion = await Conversion.init({
		input,
		output,
		composable: true,
		audio: { discard: true }, // Only contribute the video track
		showWarnings: false,
	});
	expect(conversion.isValid).toBe(true);
	expect(conversion.utilizedTracks).toHaveLength(1);
	expect(conversion.utilizedTracks[0]!.type).toBe('video');

	const startedOutput = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	startedOutput.addAudioTrack(new EncodedAudioPacketSource('aac'));
	await startedOutput.start();

	await expect(Conversion.init({ input, output: startedOutput, composable: true }))
		.rejects.toThrow(/not have been started/);

	await startedOutput.cancel();
});

test('Composable conversion rejects tags', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const makeOutput = () => new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

	await expect(Conversion.init({
		input,
		output: makeOutput(),
		composable: true,
		tags: { title: 'Not allowed' },
	})).rejects.toThrow(/tags cannot be set by a composable conversion/);
});

test('Composable conversion composes with a user-added track', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

	const conversion = await Conversion.init({
		input,
		output,
		composable: true,
		audio: { discard: true }, // The user provides their own audio track
		showWarnings: false,
	});
	expect(conversion.utilizedTracks).toHaveLength(1);

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource);

	await output.start();

	await Promise.all([
		conversion.execute(),
		(async () => {
			await addAacPackets(audioSource, 5);
			audioSource.close();
		})(),
	]);

	// The composable conversion must not have finalized the output
	expect(output.state).toBe('started');

	await output.finalize();
	expect(output.state).toBe('finalized');

	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const tracks = await result.getTracks();
	expect(tracks.map(t => t.type).sort()).toEqual(['audio', 'video']);

	const videoTrack = await result.getPrimaryVideoTrack();
	const audioTrack = await result.getPrimaryAudioTrack();
	expect(videoTrack).not.toBeNull();
	expect(audioTrack).not.toBeNull();
	expect(await videoTrack!.getCodec()).toBe('avc');
	expect(await audioTrack!.getCodec()).toBe('aac');
	expect(await videoTrack!.computeDuration()).toBeGreaterThan(4);
});

test('Two composable conversions compose into one output', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

	const videoConversion = await Conversion.init({
		input,
		output,
		composable: true,
		audio: { discard: true },
		showWarnings: false,
	});
	const audioConversion = await Conversion.init({
		input,
		output,
		composable: true,
		video: { discard: true },
		showWarnings: false,
	});
	expect(videoConversion.utilizedTracks).toHaveLength(1);
	expect(videoConversion.utilizedTracks[0]!.type).toBe('video');
	expect(audioConversion.utilizedTracks).toHaveLength(1);
	expect(audioConversion.utilizedTracks[0]!.type).toBe('audio');

	await output.start();
	await Promise.all([videoConversion.execute(), audioConversion.execute()]);
	expect(output.state).toBe('started');

	await output.finalize();

	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const tracks = await result.getTracks();
	expect(tracks.map(t => t.type).sort()).toEqual(['audio', 'video']);
	expect(await (await result.getPrimaryVideoTrack())!.getCodec()).toBe('avc');
	expect(await (await result.getPrimaryAudioTrack())!.getCodec()).toBe('aac');
});

test('Composable conversion does not write metadata tags', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	// Sanity check: this input carries metadata tags that a non-composable conversion would copy over
	const inputTags = await input.getMetadataTags();
	expect(inputTags.comment).toBeDefined();

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

	const conversion = await Conversion.init({
		input,
		output,
		composable: true,
		audio: { discard: true },
		showWarnings: false,
	});

	// The conversion must not have touched the output's metadata tags
	expect(Object.keys(output._metadataTags)).toHaveLength(0);

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource);

	// The user sets their own tags; these must survive
	output.setMetadataTags({ comment: 'User-owned' });

	await output.start();
	await Promise.all([
		conversion.execute(),
		(async () => {
			await addAacPackets(audioSource, 5);
			audioSource.close();
		})(),
	]);
	await output.finalize();

	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const outTags = await result.getMetadataTags();
	// Only the user's tag is present; the input's tags were not copied
	expect(outTags.comment).toBe('User-owned');
});

test('Canceling a composable conversion leaves the output usable', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

	const conversion = await Conversion.init({
		input,
		output,
		composable: true,
		audio: { discard: true },
		showWarnings: false,
	});

	const audioSource = new EncodedAudioPacketSource('aac');
	output.addAudioTrack(audioSource);

	await output.start();

	const executePromise = conversion.execute();
	void conversion.cancel();
	expect(conversion.state).toBe('canceled');

	await expect(executePromise).rejects.toBeInstanceOf(ConversionCanceledError);

	// The output must not have been canceled by the composable conversion
	expect(output.state).toBe('started');

	// The user's own track can still finish, and the output can still be finalized
	await addAacPackets(audioSource, 2);
	audioSource.close();
	await output.finalize();
	expect(output.state).toBe('finalized');

	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const audioTrack = await result.getPrimaryAudioTrack();
	expect(audioTrack).not.toBeNull();
	expect(await audioTrack!.getCodec()).toBe('aac');
});

test('Track capacity works correctly with composable conversions', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new WavOutputFormat(), target: new BufferTarget() });
	// The user already occupies the single audio slot that WAVE allows
	output.addAudioTrack(new EncodedAudioPacketSource('pcm-s16'));

	const conversion = await Conversion.init({
		input,
		output,
		composable: true,
		showWarnings: false,
	});

	// The conversion's audio track has no room left, so it gets discarded
	expect(conversion.isValid).toBe(true);
	expect(conversion.utilizedTracks).toHaveLength(0);
	expect(conversion.discardedTracks).toHaveLength(2);
	// WAVE allows only one track in total, so the total-count check fires before the per-type one
	expect(conversion.discardedTracks[0]!.reason).toBe('max_track_count_reached');
});

test('Blank execute', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	const conversion = await Conversion.init({ input, output });
	expect(conversion.state).toBe('idle');

	const promise = conversion.execute();
	expect(conversion.state).toBe('executing');
	await promise;
	expect(conversion.state).toBe('done');
	expect(output.state).toBe('finalized');

	await conversion.execute();
	expect(conversion.state).toBe('done');
});

test('Stepwise until', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	const conversion = await Conversion.init({ input, output });

	await conversion.execute({ until: 2 });
	expect(conversion.state).toBe('idle');
	expect(output.state).toBe('started');
	await conversion.execute({ until: 4 });
	expect(conversion.state).toBe('idle');
	await conversion.execute({ until: 6 });
	expect(conversion.state).toBe('done');
	expect(output.state).toBe('finalized');

	await conversion.execute();
	expect(conversion.state).toBe('done');

	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const videoTrack = await result.getPrimaryVideoTrack();
	expect(await videoTrack!.computeDuration()).toBeGreaterThan(4);
});

test('Pause signal', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	const conversion = await Conversion.init({ input, output });

	const controller = new AbortController();
	conversion.onProgress = (progress) => {
		if (progress >= 0.5 && !controller.signal.aborted) {
			controller.abort();
		}
	};

	await conversion.execute({ pauseSignal: controller.signal });
	expect(conversion.state).toBe('idle');
	expect(output.state).toBe('started');

	await conversion.execute();
	expect(conversion.state).toBe('done');
	expect(output.state).toBe('finalized');

	await conversion.execute();
	expect(conversion.state).toBe('done');
});

test('Pre-signaled pause signal', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
	const conversion = await Conversion.init({ input, output });

	const controller = new AbortController();
	controller.abort();

	await conversion.execute({ pauseSignal: controller.signal });
	expect(conversion.state).toBe('idle');
	expect(output.state).toBe('started');

	await conversion.execute();
	expect(conversion.state).toBe('done');
	expect(output.state).toBe('finalized');

	await conversion.execute();
	expect(conversion.state).toBe('done');
});

test('Resizing at various scale factors', async () => {
	// The source is 1080p. 720p downscales by less than 2x, 240p downscales by more than 2x (which kicks in the manual
	// mipmapping path), and 1440p upscales.
	for (const height of [720, 240, 1440]) {
		using input = new Input({
			source: new UrlSource('/video.mp4'),
			formats: ALL_FORMATS,
		});

		const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
		const conversion = await Conversion.init({
			input,
			output,
			video: { height },
			trim: { end: 1 },
		});
		await conversion.execute();

		using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
		const videoTrack = await result.getPrimaryVideoTrack();
		expect(await videoTrack!.getDisplayHeight()).toBe(height);
	}
});

test('Packet copy, whole file', async () => {
	await testCopy({
		conversionOptions: {},
		expectedTimeOffset: 0,
		videoStartTimestamp: 0,
		videoEndTimestamp: 5,
		audioStartTimestamp: -1024 / 48000,
		audioEndTimestamp: 5,
	});
});

test('Packet copy, keyframe trim', async () => {
	await testCopy({
		conversionOptions: {
			trim: {
				start: 1,
				end: 2,
			},
		},
		expectedTimeOffset: 1,
		videoStartTimestamp: 0,
		videoEndTimestamp: 1,
		audioStartTimestamp: -0.04,
		audioEndTimestamp: 1.0053333333333334,
	});
});

test('Packet copy, keyframe trim, shrink', async () => {
	await testCopy({
		conversionOptions: {
			trim: {
				start: 1,
				end: 2,
			},
			copy: {
				boundaryPolicy: 'shrink',
			},
		},
		expectedTimeOffset: 1,
		videoStartTimestamp: 0,
		videoEndTimestamp: 1,
		audioStartTimestamp: -0.04 + 2 * 1024 / 48000,
		audioEndTimestamp: 1.0053333333333334 - 1024 / 48000,
	});
});

test('Packet copy, delta frame trim', async () => {
	await testCopy({
		conversionOptions: {
			trim: {
				start: 1.5,
				end: 2.5,
			},
		},
		expectedTimeOffset: 1.5,
		videoStartTimestamp: -0.5,
		videoEndTimestamp: 1.02,
		audioStartTimestamp: -0.028,
		audioEndTimestamp: 1.0173333333333334,
	});
});

test('Packet copy, delta frame trim, shrink', async () => {
	await testCopy({
		conversionOptions: {
			trim: {
				start: 1.5,
				end: 2.5,
			},
			copy: {
				boundaryPolicy: 'shrink',
			},
		},
		expectedTimeOffset: 1.5,
		videoStartTimestamp: 0.5,
		videoEndTimestamp: 1.02, // Due to MP4 not being able to express a different duration for the last packet
		audioStartTimestamp: -0.028 + 2 * 1024 / 48000,
		audioEndTimestamp: 1.0173333333333334 - 1024 / 48000,
	});
});

test('Packet copy, delta frame trim, boundary tolerance exceeded', async () => {
	await testCopy({
		conversionOptions: {
			trim: {
				start: 1.5,
				end: 2.5,
			},
			copy: {
				boundaryTolerance: 0.25,
			},
		},
		expectedTimeOffset: 1.5,
		videoStartTimestamp: 0,
		videoEndTimestamp: 1,
		audioStartTimestamp: -0.028,
		audioEndTimestamp: 1.0173333333333334,
		compareVideoPackets: false,
	});
});

test('Packet copy, whole file, Matroska', async () => {
	await testCopy({
		outputFormat: new MkvOutputFormat(),
		conversionOptions: {
			copy: {
				shiftTolerance: Infinity,
			},
		},
		expectedTimeOffset: -1024 / 48000,
		videoStartTimestamp: 0 + 1024 / 48000,
		videoEndTimestamp: 5 + 1024 / 48000,
		audioStartTimestamp: 0,
		audioEndTimestamp: 5 + 1024 / 48000,
		precision: 0.001,
	});
});

test('Packet copy, whole file, Matroska, forced', async () => {
	await testCopy({
		outputFormat: new MkvOutputFormat(),
		conversionOptions: {
			copy: {
				mode: 'forced',
			},
		},
		expectedTimeOffset: 0,
		videoStartTimestamp: 0,
		videoEndTimestamp: 5,
		audioStartTimestamp: -1024 / 48000,
		audioEndTimestamp: 5,
		precision: 0.001,
	});
});

test('Packet copy, delta frame trim, Matroska', async () => {
	await testCopy({
		outputFormat: new MkvOutputFormat(),
		conversionOptions: {
			trim: {
				start: 1.5,
				end: 2.5,
			},
			copy: {
				shiftTolerance: Infinity,
			},
		},
		expectedTimeOffset: 1,
		videoStartTimestamp: 0,
		videoEndTimestamp: 1.52,
		audioStartTimestamp: 0.472,
		audioEndTimestamp: 1.496 + 1024 / 48000,
		precision: 0.001,
	});
});

test('Packet copy, delta frame trim, video transcoded, Matroska', async () => {
	await testCopy({
		outputFormat: new MkvOutputFormat(),
		conversionOptions: {
			video: {
				forceTranscode: true,
				codec: 'vp9',
			},
			trim: {
				start: 1.5,
				end: 2.5,
			},
			copy: {
				shiftTolerance: Infinity,
			},
		},
		expectedTimeOffset: 1.472,
		videoStartTimestamp: 0.028,
		videoEndTimestamp: 1.028,
		audioStartTimestamp: 0,
		audioEndTimestamp: 1.024 + 1024 / 48000,
		precision: 0.001,
		compareVideoPackets: false,
	});
});

test('Packet copy, whole file, ADTS', async () => {
	await testCopy({
		outputFormat: new AdtsOutputFormat(),
		conversionOptions: {
			video: {
				discard: true,
			},
			copy: {
				mode: 'forced',
				shiftTolerance: Infinity,
			},
		},
		expectedTimeOffset: -1024 / 48000,
		audioStartTimestamp: 0,
		audioEndTimestamp: 5.034666666666666,
		processNewAudioPacketData: data => data.subarray(7),
	});
});

const testCopy = async (options: {
	outputFormat?: OutputFormat;
	conversionOptions: Omit<ConversionOptions, 'input' | 'output'>;
	expectedTimeOffset: number;
	videoStartTimestamp?: number;
	videoEndTimestamp?: number;
	audioStartTimestamp: number;
	audioEndTimestamp: number;
	precision?: number;
	processNewAudioPacketData?: (data: Uint8Array) => Uint8Array;
	compareVideoPackets?: boolean;
}) => {
	const precision = options.precision ?? 0.000001;

	const isCloseTo = (a: number, b: number) => {
		return Math.abs(a - b) <= precision;
	};

	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: options.outputFormat ?? new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const videoTrack = await input.getPrimaryVideoTrack();
	const audioTrack = await input.getPrimaryAudioTrack();
	assert(videoTrack);
	assert(audioTrack);
	const videoSink = new EncodedPacketSink(videoTrack);
	const audioSink = new EncodedPacketSink(audioTrack);

	const conversion = await Conversion.init({
		input,
		output,
		...options.conversionOptions,
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});

	const newVideoTrack = await newInput.getPrimaryVideoTrack();
	const newAudioTrack = await newInput.getPrimaryAudioTrack();

	if (newVideoTrack) {
		const newVideoSink = new EncodedPacketSink(newVideoTrack);

		expect(isCloseTo(await newVideoTrack.getFirstTimestamp(), options.videoStartTimestamp!)).toBe(true);
		expect(isCloseTo(await newVideoTrack.computeDuration(), options.videoEndTimestamp!)).toBe(true);

		if (options.compareVideoPackets ?? true) {
			for await (const newPacket of newVideoSink.packets()) {
				const oldPacket = await videoSink.getPacket(
					newPacket.timestamp + options.expectedTimeOffset + precision,
				);
				assert(oldPacket);

				expect(uint8ArraysAreEqual(oldPacket.data, newPacket.data)).toBe(true);
				expect(oldPacket.type).toEqual(newPacket.type);
			}
		}
	}

	if (newAudioTrack) {
		const newAudioSink = new EncodedPacketSink(newAudioTrack);

		expect(isCloseTo(await newAudioTrack.getFirstTimestamp(), options.audioStartTimestamp)).toBe(true);
		expect(isCloseTo(await newAudioTrack.computeDuration(), options.audioEndTimestamp)).toBe(true);

		for await (const newPacket of newAudioSink.packets()) {
			const oldPacket = await audioSink.getPacket(newPacket.timestamp + options.expectedTimeOffset + precision);
			assert(oldPacket);

			const process = options.processNewAudioPacketData ?? (x => x);

			expect(uint8ArraysAreEqual(oldPacket.data, process(newPacket.data))).toBe(true);
			expect(oldPacket.type).toEqual(newPacket.type);
		}
	}
};

test('Packet copy, open GOP leading packets', async () => {
	const output = new Output({
		format: new MkvOutputFormat(),
		target: new BufferTarget(),
	});
	const videoSource = new EncodedVideoPacketSource('vp8');
	const audioSource = new EncodedAudioPacketSource('pcm-s16');
	output.addVideoTrack(videoSource);
	output.addAudioTrack(audioSource);
	await output.start();

	// Like in an open GOP, the second key packet is followed by packets that display before it
	const keyTimestamps = [0, 1.5];
	for (const timestamp of [0, 0.25, 0.5, 0.75, 1.5, 1, 1.25, 1.75, 2, 2.25]) {
		const type = keyTimestamps.includes(timestamp) ? 'key' : 'delta';

		await videoSource.add(new EncodedPacket(new Uint8Array(16), type, timestamp, 0.25), {
			decoderConfig: {
				codec: 'vp8',
				codedWidth: 320,
				codedHeight: 240,
			},
		});
		await audioSource.add(new EncodedPacket(new Uint8Array(24000), type, timestamp, 0.25), {
			decoderConfig: {
				codec: 'pcm-s16',
				numberOfChannels: 1,
				sampleRate: 48000,
			},
		});
	}

	await output.finalize();

	using input = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const newOutput = new Output({
		format: new MkvOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output: newOutput,
		trim: { start: 1.5, end: 2.5 },
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(newOutput.target.buffer!),
		formats: ALL_FORMATS,
	});
	const tracks = await newInput.getTracks();
	expect(tracks).toHaveLength(2);

	for (const track of tracks) {
		const timestamps: number[] = [];
		for await (const packet of new EncodedPacketSink(track).packets()) {
			timestamps.push(packet.timestamp);
		}

		expect(timestamps).toEqual([0, 0.25, 0.5, 0.75]);
	}
});

test('Trim wholly before media data, transcode', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: {
			forceTranscode: true,
		},
		audio: {
			forceTranscode: true,
		},
		trim: {
			start: -10,
			end: -5,
		},
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	expect(await newInput.getPrimaryVideoTrack()).toBeNull(); // No video data
	expect(await newInput.getPrimaryAudioTrack()).toBeNull(); // No audio data
});

test('Trim wholly before media data, copy', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		copy: { mode: 'forced' },
		trim: {
			start: -10,
			end: -5,
		},
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	expect(await newInput.getPrimaryVideoTrack()).toBeNull(); // No video data
	expect(await newInput.getPrimaryAudioTrack()).toBeNull(); // No audio data
});

test('Trim wholly past media data, transcode', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: {
			forceTranscode: true,
		},
		audio: {
			forceTranscode: true,
		},
		trim: {
			start: 10,
			end: 15,
		},
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	expect(await newInput.getPrimaryVideoTrack()).toBeNull(); // No video data
	expect(await newInput.getPrimaryAudioTrack()).toBeNull(); // No audio data
});

test('Trim wholly past media data, copy', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		copy: { mode: 'forced' },
		trim: {
			start: 10,
			end: 15,
		},
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	// Don't test video yet; requires extensions to packet fetching logic. B-frames!!
	// expect(await newInput.getPrimaryVideoTrack()).toBeNull(); // No video data
	expect(await newInput.getPrimaryAudioTrack()).toBeNull(); // No audio data
});

test('Reserved fast start, copy', async () => {
	await testReservedFastStart({});
});

test('Reserved fast start, copy with trim', async () => {
	await testReservedFastStart({
		trim: {
			start: 1.3,
			end: 3.7,
		},
	});
});

test('Reserved fast start, transcode', async () => {
	await testReservedFastStart({
		video: {
			frameRate: 10,
			width: 320,
		},
		audio: {
			forceTranscode: true,
		},
		trim: {
			start: 1,
			end: 4,
		},
	});
});

test('Reserved fast start, PCM transcode', async () => {
	await testReservedFastStart({
		audio: {
			codec: 'pcm-s16',
		},
	});
});

test('Reserved fast start, PCM copy', async () => {
	await testReservedFastStart({ copy: { mode: 'forced' } }, '/glitch-hop-is-dead.wav');
});

test('Reserved fast start, manual maximum packet count', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat({ fastStart: 'reserve' }),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: {
			maximumPacketCount: 1000,
		},
		audio: {
			maximumPacketCount: 10,
		},
	});

	expect(output.tracks.map(x => x.metadata.maximumPacketCount)).toEqual([1000, 10]);

	// The audio track has way more packets than that
	await expect(conversion.execute()).rejects.toThrow('maximum packet count');
});

test('Maximum packet count is not set when not required', async () => {
	using input = new Input({
		source: new UrlSource('/demo.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	await Conversion.init({ input, output });

	expect(output.tracks.map(x => x.metadata.maximumPacketCount)).toEqual([undefined, undefined]);
});

const testReservedFastStart = async (
	conversionOptions: Omit<ConversionOptions, 'input' | 'output'>,
	inputUrl = '/demo.mp4',
) => {
	using input = new Input({
		source: new UrlSource(inputUrl),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat({ fastStart: 'reserve' }),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		...conversionOptions,
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const newTracks = await newInput.getTracks();
	expect(newTracks).toHaveLength(output.tracks.length);

	for (let i = 0; i < newTracks.length; i++) {
		const maximumPacketCount = output.tracks[i]!.metadata.maximumPacketCount;
		assert(maximumPacketCount !== undefined);

		if ((PCM_AUDIO_CODECS as readonly string[]).includes((await newTracks[i]!.getCodec())!)) {
			continue;
		}

		// The estimate must be an upper bound, but shouldn't be a ridiculous one
		const { packetCount } = await newTracks[i]!.computePacketStats();
		expect(maximumPacketCount).toBeGreaterThanOrEqual(packetCount);
		expect(maximumPacketCount).toBeLessThanOrEqual(2 * packetCount + 64);
	}
};

test('Zero-duration frames are kept when transcoding', async () => {
	using input = new Input({
		source: new UrlSource('/annex-b-avc.mkv'),
		formats: ALL_FORMATS,
	});

	// This frame ends the file and the file lacks a default duration, so it is left with a duration of zero
	const inputTrack = await input.getPrimaryVideoTrack();
	assert(inputTrack);
	const zeroDurationPacket = await new EncodedPacketSink(inputTrack).getPacket(35.196);
	assert(zeroDurationPacket);
	expect(zeroDurationPacket.timestamp).toBe(35.196);
	expect(zeroDurationPacket.duration).toBe(0);

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		video: { forceTranscode: true },
		audio: { discard: true },
		trim: { start: 35, end: 35.5 },
		showWarnings: false,
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const track = await newInput.getPrimaryVideoTrack();
	assert(track);

	const timestamps: number[] = [];
	for await (const packet of new EncodedPacketSink(track).packets()) {
		timestamps.push(packet.timestamp);
	}

	// The frame overlapping the trim start, the five frames following it, and the zero-duration frame
	expect(timestamps).toHaveLength(7);
	expect(timestamps.at(-1)).toBeCloseTo(35.196 - 35, 3);
});

test('Packet copy, trim, Ogg, forced', async () => {
	using input = new Input({
		source: new UrlSource('/preroll-test.opus'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new OggOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		trim: { start: 1 },
		copy: { mode: 'forced' },
	});
	await conversion.execute();

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const inputTrack = await input.getPrimaryAudioTrack();
	const newTrack = await newInput.getPrimaryAudioTrack();
	assert(inputTrack);
	assert(newTrack);

	const inputTimestamps: number[] = [];
	for await (const packet of new EncodedPacketSink(inputTrack).packets()) {
		inputTimestamps.push(Math.round(48000 * packet.timestamp));
	}

	const newTimestamps: number[] = [];
	for await (const packet of new EncodedPacketSink(newTrack).packets()) {
		newTimestamps.push(Math.round(48000 * packet.timestamp));
	}

	// The packets kept for decoder preroll lie before the trim start, which the output keeps as negative timestamps
	// instead of shifting everything forward
	expect(newTimestamps[0]).toBeLessThan(0);
	expect(newTimestamps).toEqual(inputTimestamps.filter(x => x >= newTimestamps[0]! + 48000).map(x => x - 48000));
});

test('Output start failure', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	// No initTarget, so starting the output throws
	const output = new Output({
		format: new CmafOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	await expect(conversion.execute()).rejects.toThrow(/initTarget/);

	expect(conversion.state).toBe('canceled');
	expect(output.state).toBe('canceled');
	await expect(conversion.execute()).rejects.toBeInstanceOf(ConversionCanceledError);
});

test('Cancel during startup with progress', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	conversion.onProgress = () => {};

	const promise = conversion.execute();
	void conversion.cancel();

	await expect(promise).rejects.toBeInstanceOf(ConversionCanceledError);
	expect(output.state).toBe('canceled');
});

test('Cancel from progress callback', async () => {
	using input = new Input({
		source: new UrlSource('/glitch-hop-is-dead.wav'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new WavOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({ input, output });
	conversion.onProgress = (progress) => {
		if (progress > 0) {
			void conversion.cancel();
		}
	};

	await expect(conversion.execute()).rejects.toBeInstanceOf(ConversionCanceledError);
});

test('Progress for an empty trim range', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		trim: { start: await input.computeDuration() },
	});
	const progressValues: number[] = [];
	conversion.onProgress = (progress) => {
		progressValues.push(progress);
	};
	await conversion.execute();

	expect(progressValues).toEqual([0, 1]);
});

test('Finalize failure', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget({
			onFinalize: () => {
				throw new Error('Upload failed');
			},
		}),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	await expect(conversion.execute()).rejects.toThrow('Upload failed');

	expect(conversion.state).toBe('canceled');
	await expect(conversion.execute()).rejects.toBeInstanceOf(ConversionCanceledError);
});

test('Conversion state while finalizing', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const finalizeStarted = promiseWithResolvers();
	const finalizeAllowed = promiseWithResolvers();
	const output = new Output({
		format: new Mp4OutputFormat(),
		target: new BufferTarget({
			onFinalize: () => {
				finalizeStarted.resolve();
				return finalizeAllowed.promise;
			},
		}),
	});

	const conversion = await Conversion.init({ input, output, showWarnings: false });
	const executePromise = conversion.execute();
	await finalizeStarted.promise;

	// The conversion is only done once the output is
	expect(conversion.state).toBe('executing');
	await expect(conversion.execute()).rejects.toThrow('still running');

	finalizeAllowed.resolve();
	await executePromise;
	expect(conversion.state).toBe('done');
});

test('Stream target write failure', async () => {
	using input = new Input({
		source: new UrlSource('/video.mp4'),
		formats: ALL_FORMATS,
	});

	const output = new Output({
		format: new Mp4OutputFormat({ fastStart: false }),
		target: new StreamTarget(new WritableStream({
			write: () => {
				throw new Error('Write failed');
			},
		})),
	});

	const unhandledRejections: unknown[] = [];
	const onUnhandledRejection = (event: PromiseRejectionEvent) => unhandledRejections.push(event.reason);
	window.addEventListener('unhandledrejection', onUnhandledRejection);

	try {
		const conversion = await Conversion.init({ input, output, showWarnings: false });
		await expect(conversion.execute()).rejects.toThrow('Write failed');

		// Let the cleanup run its course
		await output._cancelPromise!.catch(() => {});
		await new Promise(resolve => setTimeout(resolve));
	} finally {
		window.removeEventListener('unhandledrejection', onUnhandledRejection);
	}

	expect(unhandledRejections).toEqual([]);
});

test('PCM fallback when no compressed codec is encodable', async () => {
	using input = new Input({
		source: new UrlSource('/glitch-hop-is-dead.wav'),
		formats: ALL_FORMATS,
	});
	const inputTrack = await input.getPrimaryAudioTrack();
	assert(inputTrack);
	expect(await inputTrack.getSampleRate()).toBe(44100);

	const output = new Output({
		format: new MkvOutputFormat(),
		target: new BufferTarget(),
	});

	// Without WebCodecs, only PCM is encodable
	vi.stubGlobal('AudioEncoder', undefined);
	try {
		const conversion = await Conversion.init({
			input,
			output,
			audio: { forceTranscode: true },
			trim: { end: 1 },
			showWarnings: false,
		});
		expect(conversion.isValid).toBe(true);
		await conversion.execute();
	} finally {
		vi.unstubAllGlobals();
	}

	using newInput = new Input({
		source: new BufferSource(output.target.buffer!),
		formats: ALL_FORMATS,
	});
	const track = await newInput.getPrimaryAudioTrack();
	assert(track);

	expect(await track.getCodec()).toMatch(/^pcm-/);
	expect(await track.getSampleRate()).toBe(44100);
});

test('Options callback index for a non-first primary track', async () => {
	using input = new Input({
		source: new BufferSource(await createTwoVideoTrackFile()),
		formats: ALL_FORMATS,
	});

	const primaryTrack = await input.getPrimaryVideoTrack();
	expect(primaryTrack!.number).toBe(2);

	const output = new Output({
		format: new MkvOutputFormat(),
		target: new BufferTarget(),
	});

	const seen: [number, number][] = [];
	await Conversion.init({
		input,
		output,
		tracks: 'primary',
		video: (track, n) => {
			seen.push([track.number, n]);
			return { discard: true };
		},
		showWarnings: false,
	});

	expect(seen).toEqual([[2, 2]]);
});

const createTwoVideoTrackFile = async () => {
	const output = new Output({
		format: new MkvOutputFormat(),
		target: new BufferTarget(),
	});

	// The first track is not the default one, making the second track the primary one
	const sources = [new EncodedVideoPacketSource('avc'), new EncodedVideoPacketSource('avc')];
	output.addVideoTrack(sources[0]!, { disposition: { default: false } });
	output.addVideoTrack(sources[1]!);

	await output.start();
	for (const source of sources) {
		await source.add(new EncodedPacket(new Uint8Array(1024), 'key', 0, 1), {
			decoderConfig: {
				codec: 'avc1.64001f',
				codedWidth: 1280,
				codedHeight: 720,
			},
		});
	}
	await output.finalize();

	return output.target.buffer!;
};

test('Invalidity explanation for a codec the output format cannot contain', async () => {
	using input = new Input({
		source: new UrlSource('/glitch-hop-is-dead.wav'),
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new WavOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		audio: { codec: 'aac' },
		showWarnings: false,
	});
	expect(conversion.isValid).toBe(false);
	expect(conversion.discardedTracks[0]!.reason).toBe('no_encodable_target_codec');
	await expect(conversion.execute()).rejects.toThrow(
		/discarded because the output format cannot contain the requested codecs 'aac'\.$/,
	);
});

test('FLAC to FLAC with a picture in the Vorbis comments', async () => {
	// Some taggers put pictures into the comments the way Ogg does it, rather than into PICTURE blocks
	const picture = new Uint8Array(45);
	const pictureView = new DataView(picture.buffer);
	pictureView.setUint32(0, 3); // Front cover
	pictureView.setUint32(4, 9);
	picture.set(new TextEncoder().encode('image/png'), 8);
	pictureView.setUint32(37, 4);
	picture.set([1, 2, 3, 4], 41);

	const taggedFile = await convertFlac(new UrlSource('/sample.flac'), {
		raw: { METADATA_BLOCK_PICTURE: bytesToBase64(picture) },
	});
	const convertedFile = await convertFlac(new BufferSource(taggedFile), undefined);

	using input = new Input({
		source: new BufferSource(convertedFile),
		formats: ALL_FORMATS,
	});
	const { images } = await input.getMetadataTags();
	expect(images).toHaveLength(1);
	expect(images![0]!.data).toEqual(new Uint8Array([1, 2, 3, 4]));
});

const convertFlac = async (source: Source, tags: MetadataTags | undefined) => {
	using input = new Input({
		source,
		formats: ALL_FORMATS,
	});
	const output = new Output({
		format: new FlacOutputFormat(),
		target: new BufferTarget(),
	});

	const conversion = await Conversion.init({
		input,
		output,
		tags,
		trim: { end: 0.5 },
	});
	await conversion.execute();

	return output.target.buffer!;
};

// Both duration orders can stop native iPhone HLS at the shorter track.
test.each([
	{ shortVideo: true }, { shortVideo: false }, { shortVideo: true, start: 0.25, end: 2.75 },
])('Pad mismatched audio and video edges: %j', async ({ shortVideo, start, end }) => {
	const fixture = new Output({ format: new MkvOutputFormat(), target: new BufferTarget() });
	const canvas = new OffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d')!;
	const video = new CanvasSource(canvas, { codec: 'vp8', bitrate: 100000 });
	const audio = new AudioSampleSource({ codec: 'pcm-s16' });
	fixture.addVideoTrack(video);
	fixture.addAudioTrack(audio);
	await fixture.start();
	const videoStart = shortVideo ? 1 : 0;
	const frameDuration = shortVideo ? 0.5 : 1.5;
	for (const [i, color] of ['red', 'blue'].entries()) {
		ctx.fillStyle = color;
		ctx.fillRect(0, 0, 32, 32);
		await video.add(videoStart + i * frameDuration, frameDuration);
	}
	video.close();
	using tone = new AudioSample({
		data: new Float32Array(8000 * (shortVideo ? 3 : 1)).fill(0.5),
		format: 'f32-planar', numberOfChannels: 1, sampleRate: 8000, timestamp: shortVideo ? 0 : 1,
	});
	await audio.add(tone);
	audio.close();
	await fixture.finalize();

	using input = new Input({ source: new BufferSource(fixture.target.buffer!), formats: ALL_FORMATS });
	const output = new Output({ format: new MkvOutputFormat(), target: new BufferTarget() });
	const conversion = await Conversion.init({
		input, output, trim: { pad: true, start, end }, audio: { codec: 'pcm-s16' },
	});
	await conversion.execute();
	using result = new Input({ source: new BufferSource(output.target.buffer!), formats: ALL_FORMATS });
	const duration = (end ?? 3) - (start ?? 0);
	const picture = (await result.getPrimaryVideoTrack())!;
	const sound = (await result.getPrimaryAudioTrack())!;
	for (const track of [picture, sound]) {
		expect(await track.getFirstTimestamp()).toBeCloseTo(0, 3);
		expect(await track.computeDuration()).toBeCloseTo(duration, 2);
	}
	for (const [i, time] of [0.1, duration - 0.1].entries()) {
		using frame = await new VideoSampleSink(picture).getSample(time);
		frame!.draw(ctx, 0, 0);
		const pixel = ctx.getImageData(16, 16, 1, 1).data;
		expect(pixel[i * 2]).toBeGreaterThan(200);
		using sample = await new AudioSampleSink(sound).getSample(time);
		const value = new Float32Array(1);
		sample!.copyTo(value, { planeIndex: 0, format: 'f32-planar', frameCount: 1,
			frameOffset: Math.floor((time - sample!.timestamp) * sample!.sampleRate) });
		expect(value[0]).toBeCloseTo(shortVideo ? 0.5 : 0, 2);
	}
});
