/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { GalleryLikesRepository, GalleryPostsRepository, UsersRepository } from '@/models/_.js';
import type { MiUser, MiRemoteUser } from '@/models/User.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import { MiGalleryPost } from '@/models/GalleryPost.js';
import type { MiGalleryLike } from '@/models/GalleryLike.js';
import { IdService } from '@/core/IdService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { UserBlockingService } from '@/core/UserBlockingService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { ApDeliverManagerService } from '@/core/activitypub/ApDeliverManagerService.js';
import { ApImageService } from '@/core/activitypub/models/ApImageService.js';
import { ApMfmService } from '@/core/activitypub/ApMfmService.js';
import { extractApHashtags } from '@/core/activitypub/models/tag.js';
import { getApType, type ILike, type IPost } from '@/core/activitypub/type.js';
import { toArray } from '@/misc/prelude/array.js';
import { bindThis } from '@/decorators.js';

@Injectable()
export class GalleryPostService {
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.galleryPostsRepository)
		private galleryPostsRepository: GalleryPostsRepository,

		@Inject(DI.galleryLikesRepository)
		private galleryLikesRepository: GalleryLikesRepository,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private idService: IdService,
		private userEntityService: UserEntityService,
		private userBlockingService: UserBlockingService,
		private apRendererService: ApRendererService,
		private apDeliverManagerService: ApDeliverManagerService,
		private apImageService: ApImageService,
		private apMfmService: ApMfmService,
	) {
	}

	@bindThis
	public getUri(post: MiGalleryPost): string {
		return post.uri ?? `${this.config.url}/gallery/posts/${post.id}`;
	}

	@bindThis
	public async findByUri(uri: string): Promise<MiGalleryPost | null> {
		const localPrefix = `${this.config.url}/gallery/posts/`;
		if (uri.startsWith(localPrefix)) {
			const id = uri.slice(localPrefix.length).split(/[/?#]/)[0];
			if (id.length > 0) {
				const post = await this.galleryPostsRepository.findOneBy({ id });
				if (post != null) return post;
			}
		}

		return await this.galleryPostsRepository.findOneBy({ uri });
	}

	@bindThis
	public async deliverCreate(user: MiUser, post: MiGalleryPost): Promise<void> {
		if (user.host != null) return;

		const activity = this.apRendererService.addContext(await this.apRendererService.renderGalleryCreate(post));
		await this.apDeliverManagerService.deliverToFollowers({ id: user.id, host: null }, activity);
	}

	@bindThis
	public async deliverUpdate(user: MiUser, post: MiGalleryPost): Promise<void> {
		if (user.host != null) return;

		const object = await this.apRendererService.renderGalleryPost(post);
		const activity = this.apRendererService.addContext(this.apRendererService.renderUpdate(object, { id: user.id }));
		await this.apDeliverManagerService.deliverToFollowers({ id: user.id, host: null }, activity);
	}

	@bindThis
	public async deliverDelete(user: MiUser, post: MiGalleryPost): Promise<void> {
		if (user.host != null) return;

		const uri = this.getUri(post);
		const activity = this.apRendererService.addContext(this.apRendererService.renderDelete(
			this.apRendererService.renderTombstone(uri),
			{ id: user.id, host: null },
		));
		await this.apDeliverManagerService.deliverToFollowers({ id: user.id, host: null }, activity);
	}

	@bindThis
	public async deliverLike(user: MiUser, post: MiGalleryPost, like: Pick<MiGalleryLike, 'id' | 'userId'>): Promise<void> {
		if (user.host != null || post.uri == null) return;

		const author = await this.usersRepository.findOneBy({ id: post.userId });
		if (author == null || !this.userEntityService.isRemoteUser(author)) return;

		const activity = this.apRendererService.addContext(this.apRendererService.renderGalleryLike(like, post));
		await this.apDeliverManagerService.deliverToUser({ id: user.id, host: null }, activity, author);
	}

	@bindThis
	public async deliverUndoLike(user: MiUser, post: MiGalleryPost, like: Pick<MiGalleryLike, 'id' | 'userId'>): Promise<void> {
		if (user.host != null || post.uri == null) return;

		const author = await this.usersRepository.findOneBy({ id: post.userId });
		if (author == null || !this.userEntityService.isRemoteUser(author)) return;

		const activity = this.apRendererService.addContext(this.apRendererService.renderUndo(
			this.apRendererService.renderGalleryLike(like, post),
			{ id: user.id },
		));
		await this.apDeliverManagerService.deliverToUser({ id: user.id, host: null }, activity, author);
	}

	@bindThis
	private extractDescription(note: IPost): string | null {
		let text: string | null = null;
		if (note.source?.mediaType === 'text/x.misskeymarkdown' && typeof note.source.content === 'string') {
			text = note.source.content;
		} else if (typeof note._misskey_content !== 'undefined') {
			text = note._misskey_content;
		} else if (typeof note.content === 'string') {
			text = this.apMfmService.htmlToMfm(note.content, { tag: note.tag });
		}
		return text != null && text.length > 0 ? text : null;
	}

	@bindThis
	private extractTags(note: IPost): string[] {
		return extractApHashtags(note.tag).map(tag => tag.slice(0, 128));
	}

	@bindThis
	private async resolveFiles(actor: MiRemoteUser, note: IPost): Promise<MiDriveFile[]> {
		const files: MiDriveFile[] = [];
		for (const attach of toArray(note.attachment)) {
			attach.sensitive ??= note.sensitive;
			const file = await this.apImageService.resolveImage(actor, attach);
			if (file != null) files.push(file);
		}
		return files;
	}

	@bindThis
	public async createFromAp(actor: MiRemoteUser, note: IPost): Promise<MiGalleryPost | null> {
		if (note._misskey_gallery !== true) return null;
		if (getApType(note) !== 'Note') return null;
		if (typeof note.id !== 'string') return null;

		const title = (note.name ?? '').slice(0, 256);
		if (title.length === 0) return null;

		const description = this.extractDescription(note);
		const files = await this.resolveFiles(actor, note);
		if (files.length === 0) return null;

		const published = note.published ? new Date(note.published) : null;
		const updatedAt = note.updated ? new Date(note.updated) : (published ?? new Date());

		return await this.galleryPostsRepository.insertOne(new MiGalleryPost({
			id: this.idService.gen(published?.getTime()),
			uri: note.id,
			updatedAt,
			title,
			description: description?.slice(0, 2048) ?? null,
			userId: actor.id,
			fileIds: files.map(file => file.id),
			isSensitive: note.sensitive === true || files.some(file => file.isSensitive),
			tags: this.extractTags(note),
			likedCount: 0,
		}));
	}

	@bindThis
	public async updateFromAp(actor: MiRemoteUser, note: IPost): Promise<MiGalleryPost | null> {
		if (typeof note.id !== 'string') return null;

		const post = await this.galleryPostsRepository.findOneBy({ uri: note.id });
		if (post == null) return null;
		if (post.userId !== actor.id) return null;

		const files = await this.resolveFiles(actor, note);
		const title = note.name != null ? note.name.slice(0, 256) : post.title;
		if (title.length === 0) return null;

		await this.galleryPostsRepository.update({ id: post.id }, {
			updatedAt: note.updated ? new Date(note.updated) : new Date(),
			title,
			description: this.extractDescription(note)?.slice(0, 2048) ?? null,
			fileIds: files.length > 0 ? files.map(file => file.id) : post.fileIds,
			isSensitive: note.sensitive === true || files.some(file => file.isSensitive),
			tags: note.tag != null ? this.extractTags(note) : post.tags,
		});

		return await this.galleryPostsRepository.findOneByOrFail({ id: post.id });
	}

	@bindThis
	public async deleteFromAp(actor: MiRemoteUser, uri: string): Promise<boolean> {
		const post = await this.galleryPostsRepository.findOneBy({ uri });
		if (post == null) return false;
		if (post.userId !== actor.id) return false;

		await this.galleryPostsRepository.delete(post.id);
		return true;
	}

	@bindThis
	public async likeFromAp(actor: MiRemoteUser, post: MiGalleryPost, _activity: ILike): Promise<void> {
		if (post.userId === actor.id) return;
		if (await this.userBlockingService.checkBlocked(post.userId, actor.id)) return;

		const exist = await this.galleryLikesRepository.exists({
			where: { postId: post.id, userId: actor.id },
		});
		if (exist) return;

		await this.galleryLikesRepository.insert({
			id: this.idService.gen(),
			postId: post.id,
			userId: actor.id,
		});
		await this.galleryPostsRepository.increment({ id: post.id }, 'likedCount', 1);
	}

	@bindThis
	public async undoLikeFromAp(actor: MiRemoteUser, post: MiGalleryPost): Promise<void> {
		const exist = await this.galleryLikesRepository.findOneBy({
			postId: post.id,
			userId: actor.id,
		});
		if (exist == null) return;

		const result = await this.galleryLikesRepository.delete(exist.id);
		if (result.affected) {
			await this.galleryPostsRepository.decrement({ id: post.id }, 'likedCount', 1);
		}
	}
}
