/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { GalleryPostService } from '@/core/GalleryPostService.js';
import type { IPost } from '@/core/activitypub/type.js';
import type { MiGalleryPost } from '@/models/GalleryPost.js';
import type { MiRemoteUser } from '@/models/User.js';

const actor = { id: 'actor1', uri: 'https://remote.example/users/alice', host: 'remote.example' } as MiRemoteUser;
const post = { id: 'g1', userId: 'author1', uri: 'https://remote.example/notes/1' } as MiGalleryPost;

describe('GalleryPostService', () => {
	test('creates a gallery post from an extended Note', async () => {
		const insertOne = vi.fn(async (post: MiGalleryPost) => post);
		const service: GalleryPostService = Object.assign(Object.create(GalleryPostService.prototype), {});
		const idGen = vi.fn(() => 'genid');
		Object.assign(service, {
			galleryPostsRepository: { insertOne },
			idService: { gen: idGen },
			apImageService: {
				resolveImage: vi.fn(async (_actor: MiRemoteUser, attach: { url: string; sensitive?: boolean }) => ({
					id: `file-${attach.url}`,
					isSensitive: attach.sensitive === true,
				})),
			},
			apMfmService: { htmlToMfm: vi.fn((html: string) => `mfm:${html}`) },
		});

		const note: IPost = {
			id: 'https://remote.example/notes/1',
			type: 'Note',
			attributedTo: actor.uri,
			name: 'My gallery',
			content: '<p>description</p>',
			sensitive: true,
			attachment: [{ url: 'https://remote.example/a.png' }],
			tag: [{ type: 'Hashtag', name: '#art' }],
			published: '2026-01-01T00:00:00.000Z',
			updated: '2026-01-02T00:00:00.000Z',
			_misskey_gallery: true,
		};

		const created = await service.createFromAp(actor, note);
		expect(created).not.toBeNull();
		expect(created!.uri).toBe(note.id);
		expect(created!.userId).toBe(actor.id);
		expect(created!.title).toBe('My gallery');
		expect(created!.description).toBe('mfm:<p>description</p>');
		expect(created!.fileIds).toEqual(['file-https://remote.example/a.png']);
		expect(created!.isSensitive).toBe(true);
		expect(created!.tags).toEqual(['art']);
		expect(created!.updatedAt.toISOString()).toBe('2026-01-02T00:00:00.000Z');
		expect(idGen).toHaveBeenCalledWith(new Date('2026-01-01T00:00:00.000Z').getTime());
		expect(insertOne).toHaveBeenCalledTimes(1);
	});

	test('ignores Notes without the gallery extension', async () => {
		const service: GalleryPostService = Object.assign(Object.create(GalleryPostService.prototype), {});
		const note: IPost = {
			id: 'https://remote.example/notes/2',
			type: 'Note',
			attributedTo: actor.uri,
			attachment: [{ url: 'https://remote.example/a.png' }],
		};

		await expect(service.createFromAp(actor, note)).resolves.toBeNull();
	});

	test('records and removes a remote like', async () => {
		const exists = vi.fn().mockResolvedValue(false);
		const insert = vi.fn().mockResolvedValue(undefined);
		const increment = vi.fn().mockResolvedValue(undefined);
		const decrement = vi.fn().mockResolvedValue(undefined);
		const deleteLike = vi.fn().mockResolvedValue({ affected: 1 });
		const service: GalleryPostService = Object.assign(Object.create(GalleryPostService.prototype), {
			userBlockingService: { checkBlocked: vi.fn().mockResolvedValue(false) },
			galleryLikesRepository: {
				exists,
				insert,
				findOneBy: vi.fn().mockResolvedValue({ id: 'like1', postId: post.id, userId: actor.id }),
				delete: deleteLike,
			},
			galleryPostsRepository: { increment, decrement },
			idService: { gen: vi.fn(() => 'like1') },
		});

		await service.likeFromAp(actor, post, { type: 'Like', actor: actor.uri, object: 'x' });
		expect(insert).toHaveBeenCalledWith({ id: 'like1', postId: post.id, userId: actor.id });
		expect(increment).toHaveBeenCalledWith({ id: post.id }, 'likedCount', 1);

		await service.undoLikeFromAp(actor, post);
		expect(deleteLike).toHaveBeenCalledWith('like1');
		expect(decrement).toHaveBeenCalledWith({ id: post.id }, 'likedCount', 1);
	});
});
