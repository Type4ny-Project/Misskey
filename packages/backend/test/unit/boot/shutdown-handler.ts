/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Agent, get } from 'node:http';
import { text } from 'node:stream/consumers';
import Fastify from 'fastify';
import { describe, expect, test, vi } from 'vitest';
import { registerHttpDrain } from '@/server/http-drain.js';

describe('shutdown-handler', () => {
	test('finishes an in-flight HTTP response before flushing and exiting', async () => {
		vi.resetModules();
		const { createHttpShutdown, installShutdownSignalHandlers } = await import('@/boot/shutdown-handler.js');
		const http = createHttpShutdown();
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const app = Fastify({ keepAliveTimeout: 95_000 });
		registerHttpDrain(app);
		app.get('/slow', async () => {
			entered.resolve();
			return finish.promise;
		});
		const url = await app.listen({ host: '127.0.0.1', port: 0 });
		const agent = new Agent({ keepAlive: true });
		const pending = new Promise<string>((resolve, reject) => {
			get(`${url}/slow`, { agent }, response => resolve(text(response))).once('error', reject);
		});
		const steps: string[] = [];
		http.register(async () => {
			await app.close();
			steps.push('closed');
		});
		let signal!: () => Promise<void>;
		installShutdownSignalHandlers({
			process: { once: (event, fn) => { if (event === 'SIGTERM') signal = fn; } },
			shutdownTasks: [http.run, async () => { steps.push('flushed'); }],
			exit: () => steps.push('exited'),
		});
		try {
			await entered.promise;
			const shutdown = signal();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(app.server.listening).toBe(false);
			expect(steps).toEqual([]);
			finish.resolve('complete');
			await expect(pending).resolves.toBe('complete');
			await shutdown;
			expect(steps).toEqual(['closed', 'flushed', 'exited']);
		} finally {
			finish.resolve('complete');
			agent.destroy();
			app.server.closeAllConnections();
			await app.close();
		}
	});

	test('skips HTTP shutdown without a server and bounds a stuck request below the process deadline', async () => {
		vi.resetModules();
		const { createHttpShutdown } = await import('@/boot/shutdown-handler.js');
		const http = createHttpShutdown();
		await expect(http.run()).resolves.toBeUndefined();
		vi.useFakeTimers();
		try {
			const clear = vi.spyOn(globalThis, 'clearTimeout');
			http.register(() => new Promise<void>(() => {}));
			const drained = expect(http.run()).rejects.toThrow('HTTP shutdown timed out.');
			await vi.advanceTimersByTimeAsync(7_000);
			await drained;
			expect(clear).toHaveBeenCalledOnce();
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	});

	test('runs shutdown tasks once and exits on SIGTERM or SIGINT', async () => {
		vi.resetModules();
		const { installShutdownSignalHandlers, isShutdownInProgress } = await import('@/boot/shutdown-handler.js');
		const handlers = new Map<string, () => Promise<void>>();
		const processLike = {
			once: vi.fn((event: string, handler: () => Promise<void>) => {
				handlers.set(event, handler);
				return processLike;
			}),
		};
		const calls: string[] = [];
		const shutdownTelemetry = vi.fn(async () => {
			calls.push('telemetry');
		});
		const shutdownLogging = vi.fn(async () => {
			calls.push('logging');
		});
		const exit = vi.fn();
		const onRegistered = vi.fn();

		installShutdownSignalHandlers({ process: processLike, shutdownTasks: [shutdownTelemetry, shutdownLogging], exit, onRegistered });

		expect(processLike.once).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
		expect(processLike.once).toHaveBeenCalledWith('SIGINT', expect.any(Function));
		expect(onRegistered).toHaveBeenCalledOnce();
		expect(isShutdownInProgress()).toBe(false);

		await handlers.get('SIGTERM')!();
		await handlers.get('SIGINT')!();

		expect(isShutdownInProgress()).toBe(true);
		expect(calls).toEqual(['telemetry', 'logging']);
		expect(shutdownTelemetry).toHaveBeenCalledTimes(1);
		expect(shutdownLogging).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(0);
	});

	test('continues with later shutdown tasks when an earlier task rejects', async () => {
		vi.resetModules();
		const { installShutdownSignalHandlers } = await import('@/boot/shutdown-handler.js');
		const handlers = new Map<string, () => Promise<void>>();
		const processLike = {
			once: vi.fn((event: string, handler: () => Promise<void>) => {
				handlers.set(event, handler);
				return processLike;
			}),
		};
		const exit = vi.fn();
		const shutdownLogging = vi.fn().mockResolvedValue(undefined);
		const shutdownError = new Error('flush failed');
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

		try {
			installShutdownSignalHandlers({
				process: processLike,
				shutdownTasks: [vi.fn().mockRejectedValue(shutdownError), shutdownLogging],
				exit,
			});

			await handlers.get('SIGINT')!();

			expect(exit).toHaveBeenCalledWith(0);
			expect(shutdownLogging).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalledWith('Shutdown task failed:', shutdownError);
		} finally {
			consoleError.mockRestore();
		}
	});

	test('exits after the shutdown deadline when a task remains pending', async () => {
		vi.resetModules();
		vi.useFakeTimers();
		const { installShutdownSignalHandlers } = await import('@/boot/shutdown-handler.js');
		const handlers = new Map<string, () => Promise<void>>();
		const processLike = {
			once: vi.fn((event: string, handler: () => Promise<void>) => {
				handlers.set(event, handler);
				return processLike;
			}),
		};
		const exit = vi.fn();
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

		try {
			installShutdownSignalHandlers({
				process: processLike,
				shutdownTasks: [() => new Promise<void>(() => {})],
				exit,
			});

			const signalPromise = handlers.get('SIGTERM')!();
			expect(exit).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(10_000);
			await signalPromise;

			expect(consoleError).toHaveBeenCalledWith('Shutdown tasks timed out after 10000ms.');
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			consoleError.mockRestore();
			vi.useRealTimers();
		}
	});
});
