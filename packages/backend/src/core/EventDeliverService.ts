/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { IsNull, Not } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { ChannelsRepository, EventParticipationsRepository, MiMeta, UsersRepository } from '@/models/_.js';
import type { MiEvent } from '@/models/Event.js';
import type { MiEventParticipation } from '@/models/EventParticipation.js';
import type { MiLocalUser, MiRemoteUser } from '@/models/User.js';
import type { IActivity, IJoin } from '@/core/activitypub/type.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { ApDeliverManagerService } from '@/core/activitypub/ApDeliverManagerService.js';
import { bindThis } from '@/decorators.js';

/** このサーバーのイベントと参加を、他のサーバーへ届ける */
@Injectable()
export class EventDeliverService {
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.eventParticipationsRepository)
		private eventParticipationsRepository: EventParticipationsRepository,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private apRendererService: ApRendererService,
		private apDeliverManagerService: ApDeliverManagerService,
	) {
	}

	/** 他のサーバーに公開してよいイベントか */
	@bindThis
	public async isFederated(event: MiEvent): Promise<boolean> {
		if (event.uri != null) return false;
		if (event.status !== 'approved') return false;
		if (!event.isListed || event.localOnly) return false;
		if (this.meta.federation === 'none') return false;

		if (event.channelId != null) {
			const channel = await this.channelsRepository.findOneBy({ id: event.channelId });
			if (channel != null && (channel.isUnlisted || channel.isLocalOnly)) return false;
		}

		return true;
	}

	/**
	 * イベントの変更を届ける。変更の前後で公開してよいかを比べ、Create / Update / Delete のどれを送るか決める。
	 * 作成時はbeforeを、削除時はafterをnullにする。削除はデータベースから消す前に呼ぶ。
	 */
	@bindThis
	public async deliverChange(before: MiEvent | null, after: MiEvent | null): Promise<void> {
		const was = before != null && await this.isFederated(before);
		const now = after != null && await this.isFederated(after);
		if (!was && !now) return;

		const event = now ? after! : before!;

		// 変更した人ではなく、イベントの主催者として届ける
		const creator = await this.usersRepository.findOneBy({ id: event.createdById });
		if (creator == null || creator.host != null) return;

		let activity: IActivity;
		if (!was && now) {
			activity = await this.apRendererService.renderEventCreate(event);
		} else if (was && now) {
			activity = this.apRendererService.renderUpdate(await this.apRendererService.renderEvent(event), { id: creator.id });
		} else {
			activity = this.apRendererService.renderDelete(
				this.apRendererService.renderTombstone(`${this.config.url}/events/${event.id}`),
				{ id: creator.id, host: null },
			);
		}

		const dm = this.apDeliverManagerService.createDeliverManager(
			{ id: creator.id, host: null },
			this.apRendererService.addContext(activity),
		);

		dm.addFollowersRecipe();

		const participations = await this.eventParticipationsRepository.find({
			where: { eventId: event.id, user: { host: Not(IsNull()) } },
			relations: { user: true },
		});
		for (const participation of participations) {
			if (participation.user != null && participation.user.host != null) {
				dm.addDirectRecipe(participation.user as MiRemoteUser);
			}
		}

		await dm.execute();
	}

	@bindThis
	public async deliverJoin(event: MiEvent, user: MiLocalUser, participationId: MiEventParticipation['id']): Promise<void> {
		if (event.uri == null) return;

		const creator = await this.usersRepository.findOneBy({ id: event.createdById });
		if (creator == null || creator.host == null) return;

		const activity = this.apRendererService.addContext(this.apRendererService.renderJoin({
			participationId,
			userId: user.id,
			eventUri: event.uri,
		}));
		await this.apDeliverManagerService.deliverToUser({ id: user.id, host: null }, activity, creator as MiRemoteUser);
	}

	@bindThis
	public async deliverLeave(event: MiEvent, user: MiLocalUser, participationId: MiEventParticipation['id']): Promise<void> {
		if (event.uri == null) return;

		const creator = await this.usersRepository.findOneBy({ id: event.createdById });
		if (creator == null || creator.host == null) return;

		const activity = this.apRendererService.addContext(this.apRendererService.renderLeave({
			participationId,
			userId: user.id,
			eventUri: event.uri,
		}));
		await this.apDeliverManagerService.deliverToUser({ id: user.id, host: null }, activity, creator as MiRemoteUser);
	}

	/** 他のサーバーの人の参加に返事をする */
	@bindThis
	public async replyToJoin(event: MiEvent, user: MiRemoteUser, activity: IJoin, accepted: boolean): Promise<void> {
		const creator = await this.usersRepository.findOneBy({ id: event.createdById });
		if (creator == null || creator.host != null) return;

		// 受け取ったactivityの余計なフィールドは持ち込まない
		const join: IJoin = {
			type: 'Join',
			id: activity.id,
			actor: activity.actor,
			object: activity.object,
		};

		const response = accepted
			? this.apRendererService.renderAccept(join, { id: creator.id, host: null })
			: this.apRendererService.renderReject(join, { id: creator.id });

		await this.apDeliverManagerService.deliverToUser(
			{ id: creator.id, host: null },
			this.apRendererService.addContext(response),
			user,
		);
	}
}
