/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { WorkerMultiDispatch } from '@@/js/worker-multi-dispatch.js';
import {
	createBlurhashWork,
	getBlurhashConcurrency,
	registerBlurhashHandler,
	unregisterBlurhashHandler,
} from '@/utility/blurhash.js';

class FakeWorker extends EventTarget {
	public terminated = false;
	public readonly messages: unknown[] = [];

	public terminate() {
		this.terminated = true;
	}

	public postMessage(message: unknown) {
		this.messages.push(message);
	}
}

class FakeImageBitmap {
	public closeCount = 0;

	public close() {
		this.closeCount++;
	}
}

function asWorker(worker: FakeWorker): Worker {
	return worker as unknown as Worker;
}

function createFallbackCanvas(): HTMLCanvasElement {
	return { tagName: 'CANVAS' } as unknown as HTMLCanvasElement;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('getBlurhashConcurrency', () => {
	test('keeps at least one worker even when hardwareConcurrency is unavailable or small', () => {
		expect(getBlurhashConcurrency(undefined)).toBe(1);
		expect(getBlurhashConcurrency(Number.NaN)).toBe(1);
		expect(getBlurhashConcurrency(0)).toBe(1);
		expect(getBlurhashConcurrency(1)).toBe(1);
		expect(getBlurhashConcurrency(2)).toBe(1);
		expect(getBlurhashConcurrency(5)).toBe(4);
	});
});

describe('createBlurhashWork', () => {
	test('falls back and cleans up when WebGL2 is unavailable', async () => {
		const testWorker = new FakeWorker();
		const drawWorker = new FakeWorker();
		const canvas = createFallbackCanvas();
		const createDrawWorker = vi.fn(() => asWorker(drawWorker));

		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker,
			createFallbackCanvas: () => canvas,
		});
		testWorker.dispatchEvent(new MessageEvent('message', { data: { result: false } }));

		expect(await promise).toBe(canvas);
		expect(testWorker.terminated).toBe(true);
		expect(createDrawWorker).not.toHaveBeenCalled();
	});

	test.each(['error', 'messageerror'] as const)('falls back and cleans up on %s', async (eventType) => {
		const testWorker = new FakeWorker();
		const canvas = createFallbackCanvas();

		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => asWorker(new FakeWorker()),
			createFallbackCanvas: () => canvas,
		});
		testWorker.dispatchEvent(new Event(eventType));

		expect(await promise).toBe(canvas);
		expect(testWorker.terminated).toBe(true);
	});

	test('falls back and cleans up when the test worker never responds', async () => {
		vi.useFakeTimers();
		const testWorker = new FakeWorker();
		const canvas = createFallbackCanvas();

		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => asWorker(new FakeWorker()),
			createFallbackCanvas: () => canvas,
			timeoutMs: 1000,
		});
		await vi.advanceTimersByTimeAsync(1000);

		expect(await promise).toBe(canvas);
		expect(testWorker.terminated).toBe(true);
	});

	test('falls back when the test worker constructor throws synchronously', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const canvas = createFallbackCanvas();

		const work = await createBlurhashWork({
			createTestWorker: () => {
				throw new Error('failed to create worker');
			},
			createDrawWorker: () => asWorker(new FakeWorker()),
			createFallbackCanvas: () => canvas,
		});

		expect(work).toBe(canvas);
		expect(errorSpy).toHaveBeenCalled();
	});

	test('falls back when the draw workers cannot be created', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const testWorker = new FakeWorker();
		const canvas = createFallbackCanvas();

		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => {
				throw new Error('failed to create worker');
			},
			createFallbackCanvas: () => canvas,
		});
		testWorker.dispatchEvent(new MessageEvent('message', { data: { result: true } }));

		expect(await promise).toBe(canvas);
		expect(testWorker.terminated).toBe(true);
		expect(errorSpy).toHaveBeenCalled();
	});

	test('terminates already created draw workers when a later worker creation throws', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const testWorker = new FakeWorker();
		const createdWorkers: FakeWorker[] = [];
		const canvas = createFallbackCanvas();

		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => {
				if (createdWorkers.length === 1) throw new Error('failed to create worker');
				const drawWorker = new FakeWorker();
				createdWorkers.push(drawWorker);
				return asWorker(drawWorker);
			},
			createFallbackCanvas: () => canvas,
			hardwareConcurrency: 8,
		});
		testWorker.dispatchEvent(new MessageEvent('message', { data: { result: true } }));

		expect(await promise).toBe(canvas);
		expect(createdWorkers).toHaveLength(1);
		expect(createdWorkers[0].terminated).toBe(true);
		expect(testWorker.terminated).toBe(true);
		expect(errorSpy).toHaveBeenCalled();
	});

	test('creates at least one draw worker when hardwareConcurrency is low', async () => {
		const testWorker = new FakeWorker();
		const drawWorkers: FakeWorker[] = [];
		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => {
				const drawWorker = new FakeWorker();
				drawWorkers.push(drawWorker);
				return asWorker(drawWorker);
			},
			createFallbackCanvas: createFallbackCanvas,
			hardwareConcurrency: 1,
		});
		testWorker.dispatchEvent(new MessageEvent('message', { data: { result: true } }));

		const work = await promise;
		expect(work).toBeInstanceOf(WorkerMultiDispatch);
		expect(drawWorkers).toHaveLength(1);
		expect(testWorker.terminated).toBe(true);

		const workers = (work as WorkerMultiDispatch).getWorkers();
		expect(workers).toHaveLength(1);
		(work as WorkerMultiDispatch).postMessage({ id: 'test', hash: 'test' });
		expect(drawWorkers[0].messages).toHaveLength(1);
		(work as WorkerMultiDispatch).terminate();
	});
});

describe('worker message handlers', () => {
	async function setupWorker() {
		vi.stubGlobal('ImageBitmap', FakeImageBitmap);
		const testWorker = new FakeWorker();
		const drawWorker = new FakeWorker();
		const promise = createBlurhashWork({
			createTestWorker: () => asWorker(testWorker),
			createDrawWorker: () => asWorker(drawWorker),
			createFallbackCanvas: createFallbackCanvas,
			hardwareConcurrency: 2,
		});
		testWorker.dispatchEvent(new MessageEvent('message', { data: { result: true } }));
		const work = await promise as WorkerMultiDispatch;
		return { drawWorker, work };
	}

	test('dispatches a message once, removes the handler, and closes the bitmap', async () => {
		const { drawWorker, work } = await setupWorker();
		const bitmap = new FakeImageBitmap();
		const handler = vi.fn();
		registerBlurhashHandler('view:1', handler);

		drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'view:1', bitmap } }));

		expect(handler).toHaveBeenCalledWith(bitmap);
		expect(bitmap.closeCount).toBe(1);

		const secondBitmap = new FakeImageBitmap();
		drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'view:1', bitmap: secondBitmap } }));
		expect(handler).toHaveBeenCalledTimes(1);
		expect(secondBitmap.closeCount).toBe(1);
		work.terminate();
	});

	test('discards stale or unregistered results and closes their bitmaps', async () => {
		const { drawWorker, work } = await setupWorker();
		const staleBitmap = new FakeImageBitmap();
		const staleHandler = vi.fn();
		const latestBitmap = new FakeImageBitmap();
		const latestHandler = vi.fn();
		registerBlurhashHandler('view:1', staleHandler);
		registerBlurhashHandler('view:2', latestHandler);
		unregisterBlurhashHandler('view:1');

		drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'view:1', bitmap: staleBitmap } }));
		expect(staleHandler).not.toHaveBeenCalled();
		expect(staleBitmap.closeCount).toBe(1);

		drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'view:2', bitmap: latestBitmap } }));
		expect(latestHandler).toHaveBeenCalledWith(latestBitmap);
		expect(latestBitmap.closeCount).toBe(1);

		const unknownBitmap = new FakeImageBitmap();
		drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'unknown', bitmap: unknownBitmap } }));
		expect(unknownBitmap.closeCount).toBe(1);
		work.terminate();
	});

	test('closes the bitmap even when the handler throws', async () => {
		const { drawWorker, work } = await setupWorker();
		const bitmap = new FakeImageBitmap();
		registerBlurhashHandler('view:error', () => {
			throw new Error('draw failed');
		});

		try {
			drawWorker.dispatchEvent(new MessageEvent('message', { data: { id: 'view:error', bitmap } }));
		} catch {
			// EventTarget の実装によっては例外を再スローする
		}

		expect(bitmap.closeCount).toBe(1);
		work.terminate();
	});
});
