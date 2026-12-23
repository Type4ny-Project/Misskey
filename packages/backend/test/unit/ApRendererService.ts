/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import type { MiNoteReaction } from '@/models/NoteReaction.js';
import type { MiGalleryPost } from '@/models/GalleryPost.js';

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
	const files = [
		{ id: 'f1', type: 'image/png', webpublicType: null, comment: 'alt', isSensitive: false, properties: { width: 640, height: 480 } },
		{ id: 'f2', type: 'image/jpeg', webpublicType: null, comment: null, isSensitive: true, properties: null },
	];
	const renderer: ApRendererService = Object.assign(Object.create(ApRendererService.prototype), {
		config: { url: 'https://local.example' },
		customEmojiService: { localEmojisCache: { fetch: async () => localEmojis } },
		emojisRepository,
		utilityService: { toPuny: (host: string) => host.toLowerCase() },
		driveFilesRepository: {
			findBy: vi.fn(async () => files),
		},
		driveFileEntityService: {
			getPublicUrl: (file: { id: string }) => `https://local.example/files/${file.id}.png`,
		},
		userEntityService: {
			genLocalUserUri: (id: string) => `https://local.example/users/${id}`,
		},
		apMfmService: {
			getNoteHtml: (note: { text: string | null }) => ({
				content: note.text != null ? `<p>${note.text}</p>` : null,
				noMisskeyContent: note.text == null,
			}),
		},
		idService: {
			parse: () => ({ date: new Date('2026-01-01T00:00:00.000Z') }),
		},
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

describe('ApRendererService (Gallery)', () => {
	const post = {
		id: 'g1',
		uri: null,
		updatedAt: new Date('2026-01-02T00:00:00.000Z'),
		title: 'My gallery',
		description: 'A **description**',
		userId: 'u1',
		fileIds: ['f1', 'f2'],
		isSensitive: false,
		likedCount: 0,
		tags: ['art', 'photo'],
	} as unknown as MiGalleryPost;

	test('renders a gallery post as an extended Note', async () => {
		const { renderer } = createRenderer();
		const object = await renderer.renderGalleryPost(post);

		expect(object.id).toBe('https://local.example/gallery/posts/g1');
		expect(object.type).toBe('Note');
		expect(object.attributedTo).toBe('https://local.example/users/u1');
		expect(object.name).toBe('My gallery');
		expect(object._misskey_gallery).toBe(true);
		expect(object._misskey_content).toBe('A **description**');
		expect(object.content).toBe('<p>A **description**</p>');
		expect(object.to).toEqual(['https://www.w3.org/ns/activitystreams#Public']);
		expect(object.cc).toEqual(['https://local.example/users/u1/followers']);
		expect(object.sensitive).toBe(true);
		expect(object.attachment).toHaveLength(2);
		expect(object.tag).toHaveLength(2);
		expect(object.updated).toBe('2026-01-02T00:00:00.000Z');
	});

	test('wraps a gallery post in Create', async () => {
		const { renderer } = createRenderer();
		const activity = await renderer.renderGalleryCreate(post);

		expect(activity.type).toBe('Create');
		expect(activity.id).toBe('https://local.example/gallery/posts/g1/activity');
		expect(activity.actor).toBe('https://local.example/users/u1');
		expect(activity.object).toMatchObject({
			id: 'https://local.example/gallery/posts/g1',
			type: 'Note',
			_misskey_gallery: true,
		});
	});

	test('renders a like targeting the gallery post', () => {
		const { renderer } = createRenderer();
		const like = renderer.renderGalleryLike({ id: 'l1', userId: 'u2' }, post);

		expect(like.type).toBe('Like');
		expect(like.id).toBe('https://local.example/likes/l1');
		expect(like.actor).toBe('https://local.example/users/u2');
		expect(like.object).toBe('https://local.example/gallery/posts/g1');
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
