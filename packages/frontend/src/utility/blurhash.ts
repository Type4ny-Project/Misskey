/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { WorkerMultiDispatch } from '@@/js/worker-multi-dispatch.js';

export type BlurhashWork = WorkerMultiDispatch | HTMLCanvasElement;

export type BlurhashWorkOptions = {
	createTestWorker: () => Worker;
	createDrawWorker: () => Worker;
	createFallbackCanvas: () => HTMLCanvasElement;
	timeoutMs?: number;
	hardwareConcurrency?: number;
};

type BlurhashHandler = (bitmap: ImageBitmap) => void;

const handlers = new Map<string, BlurhashHandler>();

export function registerBlurhashHandler(id: string, handler: BlurhashHandler): void {
	handlers.set(id, handler);
}

export function unregisterBlurhashHandler(id: string): void {
	handlers.delete(id);
}

function closeBitmap(bitmap: ImageBitmap | undefined) {
	if (bitmap != null && typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) {
		bitmap.close();
	}
}

function onWorkerMessage(event: MessageEvent) {
	const id = event.data?.id;
	const bitmap = event.data?.bitmap as ImageBitmap | undefined;
	const handler = typeof id === 'string' ? handlers.get(id) : undefined;
	if (typeof id === 'string') handlers.delete(id);
	try {
		if (handler != null && bitmap != null) handler(bitmap);
	} finally {
		closeBitmap(bitmap);
	}
}

export function getBlurhashConcurrency(hardwareConcurrency: number | undefined): number {
	const cores = hardwareConcurrency != null && Number.isFinite(hardwareConcurrency) && hardwareConcurrency > 0
		? hardwareConcurrency
		: 2;
	return Math.max(1, Math.min(Math.floor(cores) - 1, 4));
}

export function createBlurhashWork(options: BlurhashWorkOptions): Promise<BlurhashWork> {
	const {
		createTestWorker,
		createDrawWorker,
		createFallbackCanvas,
		timeoutMs = 5000,
		hardwareConcurrency,
	} = options;

	return new Promise<BlurhashWork>(resolve => {
		let settled = false;
		let testWorker: Worker | null = null;
		let timeoutId: number | undefined;

		const cleanup = () => {
			if (timeoutId != null) {
				window.clearTimeout(timeoutId);
				timeoutId = undefined;
			}
			if (testWorker != null) {
				testWorker.removeEventListener('message', onMessage);
				testWorker.removeEventListener('error', onError);
				testWorker.removeEventListener('messageerror', onError);
				testWorker.terminate();
				testWorker = null;
			}
		};

		const resolveWork = (work: BlurhashWork) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(work);
		};

		const fallback = () => {
			resolveWork(createFallbackCanvas());
		};

		function onMessage(event: MessageEvent) {
			if (settled) return;
			if (event.data?.result === true) {
				let workers: WorkerMultiDispatch;
				const createdWorkers: Worker[] = [];
				try {
					workers = new WorkerMultiDispatch(() => {
						const createdWorker = createDrawWorker();
						createdWorkers.push(createdWorker);
						return createdWorker;
					}, getBlurhashConcurrency(hardwareConcurrency));
				} catch (error) {
					for (const createdWorker of createdWorkers) {
						createdWorker.terminate();
					}
					console.error('Error occurred during creating blurhash workers', error);
					fallback();
					return;
				}
				workers.addListener(onWorkerMessage);
				resolveWork(workers);
			} else {
				fallback();
			}
		}

		function onError() {
			fallback();
		}

		try {
			testWorker = createTestWorker();
		} catch (error) {
			console.error('Error occurred during creating test webgl2 worker', error);
			fallback();
			return;
		}

		testWorker.addEventListener('message', onMessage);
		testWorker.addEventListener('error', onError);
		testWorker.addEventListener('messageerror', onError);
		timeoutId = window.setTimeout(() => {
			fallback();
		}, timeoutMs);
	});
}
