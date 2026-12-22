/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { http, HttpResponse } from 'msw';
import type { StoryObj } from '@storybook/vue3';
import MkUrlContentCard from './MkUrlContentCard.vue';
import MkUrlPreview from './MkUrlPreview.vue';
import { channel, clip, file, userLite } from '../../.storybook/fakes.js';

const user = { ...userLite(), name: 'しおり', host: null, avatarUrl: '/client-assets/fedi.jpg' };
const image = { ...file(), id: 'image1', thumbnailUrl: '/client-assets/fedi.jpg' };
const paths = ['clips/trips', 'channels/travel', 'timeline/list/friends', 'list/friends', 'tags/旅行', 'roles/photographers', '@shiori/pages/diary', 'gallery/sunset', 'play/map', 'announcements/news', 'clips/missing', 'channels/sensitive', 'gallery/sensitive', 'gallery/partial'];

export const Default = {
	// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
	render: () => ({
		components: { MkUrlPreview },
		setup: () => ({ paths }),
		template: '<div style="max-width: 640px; margin: 24px auto; padding-inline: 12px" class="_gaps"><MkUrlPreview v-for="path in paths" :key="path" :url="`/${path}`"/></div>',
	}),
	parameters: {
		layout: 'fullscreen',
		msw: {
			handlers: [
				http.post('/api/clips/show', async ({ request }) => {
					const { clipId } = await request.json() as { clipId: string };
					if (clipId === 'missing') return HttpResponse.json({ error: { code: 'NO_SUCH_CLIP' } }, { status: 400 });
					return HttpResponse.json({ ...clip(clipId, '旅の記録'), user, description: 'お気に入りの風景と、また行きたい場所。', notesCount: 6, isPublic: true, favoritedCount: 15, lastClippedAt: new Date().toISOString() });
				}),
				http.post('/api/channels/show', async ({ request }) => {
					const { channelId } = await request.json() as { channelId: string };
					return HttpResponse.json({ ...channel(), name: '週末の小旅行', color: '#2f8fd8', description: '日帰りや一泊で行ける場所を紹介しあうチャンネルです。\nおすすめの散歩道やお店、写真など気軽にどうぞ。', bannerUrl: '/client-assets/fedi.jpg', usersCount: 128, notesCount: 3456, followersCount: 240, isFollowing: false, isSensitive: channelId === 'sensitive' });
				}),
				http.post('/api/users/lists/show', () => HttpResponse.json({ name: '旅仲間', isPublic: true, userIds: Array.from({ length: 12 }, (_, i) => `friend${i}`) })),
				http.post('/api/roles/show', () => HttpResponse.json({ id: 'photographers', name: '写真部', description: '月に一度、撮影会をしています。', color: '#e08a2b', iconUrl: null, target: 'manual', usersCount: 24 })),
				http.post('/api/users/show', async ({ request }) => {
					const { userIds } = await request.json() as { userIds: string[] };
					return HttpResponse.json(userIds.map(id => ({ ...user, id })));
				}),
				http.post('/api/pages/show', () => HttpResponse.json({ title: '旅日記', summary: '北の港町をめぐった三日間の記録。', user, eyeCatchingImage: image, likedCount: 12, updatedAt: new Date().toISOString() })),
				http.post('/api/gallery/posts/show', async ({ request }) => {
					const { postId } = await request.json() as { postId: string };
					return HttpResponse.json({ title: '夕焼け', description: '海沿いの道から撮りました。', user, files: [image, { ...image, id: 'image2' }, { ...image, id: 'image3', isSensitive: postId === 'partial' }], isSensitive: postId === 'sensitive', likedCount: 34 });
				}),
				http.post('/api/flash/show', () => HttpResponse.json({ title: '旅の地図', summary: '行った場所を塗りつぶして遊べます。', user, visibility: 'public', likedCount: 8, updatedAt: new Date().toISOString() })),
				http.post('/api/announcements/show', () => HttpResponse.json({ title: '今月の撮影会', text: '次回は港に集合です。', imageUrl: null, createdAt: new Date().toISOString(), updatedAt: null })),
			],
		},
	},
} satisfies StoryObj<typeof MkUrlContentCard>;
