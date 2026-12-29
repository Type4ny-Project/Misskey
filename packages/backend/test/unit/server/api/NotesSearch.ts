/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { request } from 'node:http';
import Fastify from 'fastify';
import { describe, expect, test, vi } from 'vitest';
import NotesSearch from '@/server/api/endpoints/notes/search.js';

describe('notes/search disconnects', () => {
	test.each(['policy', 'search'] as const)('skips the next step if disconnected during %s, then serves a new request', async phase => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const block = async () => {
			entered.resolve();
			await release.promise;
		};
		const getUserPolicies = vi.fn(async () => {
			if (phase === 'policy') await block();
			return { canSearchNotes: true };
		});
		const searchNote = vi.fn(async () => {
			if (phase === 'search') await block();
			return [{ id: 'note' }];
		});
		const packMany = vi.fn(async () => [{ id: 'packed' }]);
		const endpoint = new NotesSearch(
			{ packMany } as never, { searchNote } as never, { getUserPolicies } as never, {} as never,
		);
		const app = Fastify();
		app.post('/api/notes/search', async req => {
			req.socket.once('close', () => closed.resolve());
			try {
				return await endpoint.exec(req.body, null, null, undefined, undefined, undefined, req);
			} finally {
				finished.resolve();
			}
		});
		const url = await app.listen({ host: '127.0.0.1', port: 0 });
		const payload = { query: 'example' };
		const client = request(`${url}/api/notes/search`, { method: 'POST', headers: { 'content-type': 'application/json' } });
		const error = once(client, 'error');
		try {
			client.end(JSON.stringify(payload));
			await entered.promise;
			client.destroy();
			await Promise.all([closed.promise, error]);
			release.resolve();
			await finished.promise;
			expect(searchNote).toHaveBeenCalledTimes(phase === 'policy' ? 0 : 1);
			expect(packMany).not.toHaveBeenCalled();
			const result = await app.inject({ method: 'POST', url: '/api/notes/search', payload });
			expect(result.json()).toEqual([{ id: 'packed' }]);
			expect(packMany).toHaveBeenCalledOnce();
		} finally {
			release.resolve();
			client.destroy();
			await app.close();
		}
	});
});
