/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';

async function openStream(init = async () => {}) {
	const stream = { init, listen: vi.fn(), dispose: vi.fn() };
	const streaming = new StreamingApiServerService(
		new EventEmitter() as never,
		{ registerRequestByContextId: vi.fn(), create: async () => stream } as never,
		{ authenticate: async () => [null, null] } as never,
		{} as never,
	);
	const server = createServer();
	streaming.attach(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (address == null || typeof address === 'string') throw new Error('Expected a TCP listener');
	const client = new WebSocket(`ws://127.0.0.1:${address.port}/streaming`);
	return { stream, streaming, client, server };
}

describe('StreamingApiServerService shutdown', () => {
	test('sends Going Away and releases a connected stream', async () => {
		const { stream, streaming, client, server } = await openStream();
		try {
			await once(client, 'open');
			const closed = once(client, 'close');
			await streaming.detach();
			expect((await closed)[0]).toBe(1001);
			expect(stream.dispose).toHaveBeenCalledOnce();
		} finally {
			client.terminate();
			server.close();
		}
	});

	test('rejects an upgrade that finishes initialization during shutdown', async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { stream, streaming, client, server } = await openStream(async () => {
			started.resolve();
			await release.promise;
		});
		const rejected = once(client, 'error');
		try {
			await started.promise;
			await streaming.detach();
			release.resolve();
			expect((await rejected)[0].message).toContain('503');
			expect(stream.listen).not.toHaveBeenCalled();
			expect(stream.dispose).toHaveBeenCalledOnce();
		} finally {
			release.resolve();
			client.terminate();
			server.close();
		}
	});

	test('does not wait indefinitely for a peer that ignores the closing handshake', async () => {
		const { stream, streaming, client, server } = await openStream();
		try {
			await once(client, 'open');
			client.pause();
			await streaming.detach();
			expect(stream.dispose).toHaveBeenCalledOnce();
		} finally {
			client.resume();
			client.terminate();
			server.close();
		}
	});
});
