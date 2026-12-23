/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import type { MiNoteReaction } from '@/models/NoteReaction.js';

function createRenderer() {
	const localEmojis = new Map<string, any>([
		['blob', { name: 'blob', host: null, uri: null, localOnly: false, updatedAt: null, type: 'image/png', publicUrl: 'https://local.example/files/blob.png', originalUrl: 'https://local.example/files/blob.png', license: null }],
		['secret', { name: 'secret', host: null, uri: null, localOnly: true, updatedAt: null, type: 'image/png', publicUrl: 'https://local.example/files/secret.png', originalUrl: 'https://local.example/files/secret.png', license: null }],
	]);
	const emojisRepository = {
		findOneBy: vi.fn(async ({ host, name }: { host: string; name: string }) => {
			if (host === 'remote.example' && name === 'cat') {
				return {
					name: 'cat', host: 'remote.example', uri: 'https://remote.example/emojis/cat', updatedAt: null, type: 'image/webp',
					publicUrl: 'https://remote.example/files/cat.webp', originalUrl: 'https://remote.example/files/cat.webp', license: null,
				};
			}
			return null;
		}),
	};
	const renderer: ApRendererService = Object.assign(Object.create(ApRendererService.prototype), {
		config: { url: 'https://local.example' },
		customEmojiService: { localEmojisCache: { fetch: async () => localEmojis } },
		emojisRepository,
		utilityService: { toPuny: (host: string) => host.toLowerCase() },
	});
	return { renderer, emojisRepository };
}

const note = { uri: 'https://local.example/notes/1' };
const reaction = (value: string): MiNoteReaction => ({ id: 'r1', noteId: 'n1', userId: 'u1', reaction: value } as MiNoteReaction);

describe('ApRendererService (FEP-c0e0)', () => {
	test('sends unicode reactions as Like with content', async () => {
		const { renderer } = createRenderer();
		const like = await renderer.renderLike(reaction('👍'), note);
		expect(like.type).toBe('Like');
		expect(like.content).toBe('👍');
		expect(like.tag).toBeUndefined();
	});

	test('attaches an Emoji tag to local custom emoji reactions', async () => {
		const { renderer } = createRenderer();
		const like = await renderer.renderLike(reaction(':blob:'), note);
		expect(like.content).toBe(':blob:');
		expect(like.tag).toHaveLength(1);
		const tag = (Array.isArray(like.tag) ? like.tag[0] : like.tag) as any;
		expect(tag.type).toBe('Emoji');
		expect(tag.name).toBe(':blob:');
	});

	test('omits the tag for local-only emoji', async () => {
		const { renderer } = createRenderer();
		const like = await renderer.renderLike(reaction(':secret:'), note);
		expect(like.tag).toBeUndefined();
	});

	test('attaches an Emoji tag to remote custom emoji reactions', async () => {
		const { renderer, emojisRepository } = createRenderer();
		const like = await renderer.renderLike(reaction(':cat@remote.example:'), note);
		expect(emojisRepository.findOneBy).toHaveBeenCalledWith({ host: 'remote.example', name: 'cat' });
		expect(like.content).toBe(':cat@remote.example:');
		expect(like.tag).toHaveLength(1);
		const tag = (Array.isArray(like.tag) ? like.tag[0] : like.tag) as any;
		expect(tag.id).toBe('https://remote.example/emojis/cat');
		expect(tag.name).toBe(':cat:');
		expect(tag.icon.url).toBe('https://remote.example/files/cat.webp');
	});
});

describe('capability discovery (FEP-844e)', () => {
	test('defines the implements term with the FEP-844e IRI', () => {
		const extension = CONTEXT.find(x => typeof x === 'object') as Record<string, any>;
		expect(extension.implements).toEqual({
			'@id': 'https://w3id.org/fep/844e/implements',
			'@type': '@id',
			'@container': '@set',
		});
	});
});
