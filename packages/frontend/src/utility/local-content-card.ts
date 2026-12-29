/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { entities } from 'misskey-js';
import type { LocalContent } from '@/utility/url-preview.js';
import { i18n } from '@/i18n.js';
import number from '@/filters/number.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const MAX_MEMBERS = 6;
const MAX_IMAGES = 3;

export type ContentCard = {
	title: string;
	description?: string | null;
	/** 作成者 */
	user?: entities.UserLite;
	/** 作成者本人にしか見えない */
	private?: boolean;
	/** 一覧には載らないが、URLを知っていれば誰でも見られる */
	unlisted?: boolean;
	/** 画像単位ではなく、コンテンツ自体がセンシティブに設定されている */
	sensitive?: boolean;
	/** コンテンツ自体の設定とは別に、センシティブな画像が含まれている */
	hasSensitiveImage?: boolean;
	/** タイトルの下に出す補足 */
	notice?: string;
	color?: string;
	banner?: string | null;
	images?: entities.DriveFile[];
	members?: entities.UserLite[];
	stats?: { icon: string; text: string }[];
	updatedAt?: string | null;
	imageCount?: number;
	iconUrl?: string | null;
	channel?: entities.Channel;
};

export const contentKinds: Record<LocalContent['kind'], { icon: string; label: string }> = {
	clips: { icon: 'ti-paperclip', label: i18n.ts.clip },
	'timeline/list': { icon: 'ti-list', label: i18n.ts.userList },
	list: { icon: 'ti-list', label: i18n.ts.userList },
	channels: { icon: 'ti-device-tv', label: i18n.ts.channel },
	roles: { icon: 'ti-badge', label: i18n.ts.role },
	tags: { icon: 'ti-hash', label: i18n.ts.tags },
	page: { icon: 'ti-file-text', label: i18n.ts.pages },
	gallery: { icon: 'ti-photo', label: i18n.ts.gallery },
	play: { icon: 'ti-player-play', label: 'Play' },
	announcements: { icon: 'ti-speakerphone', label: i18n.ts.announcements },
};

function likes(count: number): { icon: string; text: string } {
	return { icon: 'ti-heart', text: number(count) };
}

/** 取得に失敗した理由を、見ている人に伝わる文にする */
export function describeContentError(kind: LocalContent['kind'], err: unknown): string {
	const code = typeof err === 'object' && err != null && 'code' in err && typeof err.code === 'string' ? err.code : '';
	if (code.startsWith('NO_SUCH_')) {
		// これらのAPIは、非公開と削除済みを区別せずに返す
		return ['clips', 'timeline/list', 'list', 'roles'].includes(kind) ? i18n.ts._urlContentCard.privateOrDeleted : i18n.ts.notFound;
	}
	return i18n.ts.failedToPreviewUrl;
}

export async function loadContentCard(content: LocalContent): Promise<ContentCard> {
	const { id } = content;
	switch (content.kind) {
		case 'clips': {
			const clip = await misskeyApi('clips/show', { clipId: id });
			return {
				title: clip.name,
				description: clip.description,
				user: clip.user,
				private: !clip.isPublic,
				stats: [
					...(clip.notesCount != null ? [{ icon: 'ti-pencil', text: i18n.tsx.nNotes({ n: number(clip.notesCount) }) }] : []),
					likes(clip.favoritedCount),
				],
				updatedAt: clip.lastClippedAt,
			};
		}
		case 'list':
		case 'timeline/list': {
			const list = await misskeyApi('users/lists/show', { listId: id, forPublic: content.kind === 'list' });
			const userIds = list.userIds ?? [];
			return {
				title: list.name,
				// timeline/list は公開リストでも作成者しか開けない
				private: content.kind === 'timeline/list' || !list.isPublic,
				members: userIds.length > 0 ? await misskeyApi('users/show', { userIds: userIds.slice(0, MAX_MEMBERS) }).catch(() => []) : [],
				stats: [{ icon: 'ti-users', text: i18n.tsx.nUsers({ n: number(userIds.length) }) }],
			};
		}
		case 'channels': {
			const channel = await misskeyApi('channels/show', { channelId: id });
			return {
				title: channel.name,
				description: channel.description,
				sensitive: channel.isSensitive,
				notice: channel.isArchived ? i18n.ts.thisChannelArchived : undefined,
				color: channel.color,
				banner: channel.bannerUrl,
				channel,
				stats: [
					{ icon: 'ti-users', text: i18n.tsx._channel.usersCount({ n: number(channel.usersCount) }) },
					{ icon: 'ti-pencil', text: i18n.tsx._channel.notesCount({ n: number(channel.notesCount) }) },
				],
				updatedAt: channel.lastNotedAt,
			};
		}
		case 'roles': {
			const role = await misskeyApi('roles/show', { roleId: id });
			return {
				title: role.name,
				description: role.description,
				iconUrl: role.iconUrl,
				stats: role.target === 'manual' ? [{ icon: 'ti-users', text: i18n.tsx.nUsers({ n: number(role.usersCount) }) }] : [],
			};
		}
		case 'tags': {
			return { title: '#' + id };
		}
		case 'page': {
			const page = await misskeyApi('pages/show', { username: content.username, name: id });
			return {
				title: page.title,
				description: page.summary,
				user: page.user,
				hasSensitiveImage: page.eyeCatchingImage?.isSensitive,
				images: page.eyeCatchingImage != null ? [page.eyeCatchingImage] : [],
				stats: [likes(page.likedCount)],
				updatedAt: page.updatedAt,
			};
		}
		case 'gallery': {
			const post = await misskeyApi('gallery/posts/show', { postId: id });
			return {
				title: post.title,
				description: post.description,
				user: post.user,
				sensitive: post.isSensitive,
				hasSensitiveImage: post.files?.some(file => file.isSensitive),
				images: (post.files ?? []).slice(0, MAX_IMAGES),
				imageCount: post.files?.length ?? 0,
				stats: [likes(post.likedCount)],
			};
		}
		case 'play': {
			const flash = await misskeyApi('flash/show', { flashId: id });
			return {
				title: flash.title,
				description: flash.summary,
				user: flash.user,
				unlisted: flash.visibility === 'private',
				stats: [likes(flash.likedCount)],
				updatedAt: flash.updatedAt,
			};
		}
		case 'announcements': {
			const announcement = await misskeyApi('announcements/show', { announcementId: id });
			return {
				title: announcement.title,
				description: announcement.text,
				banner: announcement.imageUrl,
				updatedAt: announcement.updatedAt ?? announcement.createdAt,
			};
		}
	}
}
