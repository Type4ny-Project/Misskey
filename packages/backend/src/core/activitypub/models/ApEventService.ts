/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { IsNull } from 'typeorm';
import * as Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import type { EventsRepository, MiMeta } from '@/models/_.js';
import type { MiEvent } from '@/models/Event.js';
import type { MiRemoteUser } from '@/models/User.js';
import { bindThis } from '@/decorators.js';
import { acquireApObjectLock } from '@/misc/distributed-lock.js';
import { sliceCodePoints } from '@/misc/slice-code-points.js';
import { checkHttps } from '@/misc/check-https.js';
import { UtilityService } from '@/core/UtilityService.js';
import { IdService } from '@/core/IdService.js';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import { EventDeliverService } from '@/core/EventDeliverService.js';
import { ApDbResolverService } from '../ApDbResolverService.js';
import { ApResolverService } from '../ApResolverService.js';
import { ApAudienceService } from '../ApAudienceService.js';
import { ApMfmService } from '../ApMfmService.js';
import { ApPersonService } from './ApPersonService.js';
import { ApImageService } from './ApImageService.js';
import { extractApHashtags } from './tag.js';
import { getApType, isEvent } from '../type.js';
import type { IEvent, IJoin, ILeave, IObject } from '../type.js';

const MAX_TITLE_LENGTH = 128;
const MAX_PLACE_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 2048;
const MAX_URL_LENGTH = 512;
const MAX_TAG_LENGTH = 128;
const MAX_TAGS = 32;
const MAX_ID_LENGTH = 512;
const MAX_INT32 = 0x7fffffff;

type EventFields = {
	title: string;
	startAt: Date;
	endAt: Date | null;
	isAllDay: boolean;
	isOnline: boolean;
	place: string | null;
	description: string | null;
	url: string | null;
	tags: string[];
	imageId: string | null;
	capacity: number | null;
	remoteGoingCount: number | null;
	isCancelled: boolean;
};

function parseDate(value: unknown): Date | null {
	if (typeof value !== 'string' && !(value instanceof Date)) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

function getSingleApId(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (Array.isArray(value)) return value.length === 1 ? getSingleApId(value[0]) : null;
	if (value != null && typeof value === 'object' && typeof (value as IObject).id === 'string') return (value as IObject).id!;
	return null;
}

function getApIdList(value: unknown): string[] {
	if (value == null) return [];
	if (Array.isArray(value)) return value.flatMap(getApIdList);
	if (typeof value === 'string') return [value];
	if (typeof value === 'object' && typeof (value as IObject).id === 'string') return [(value as IObject).id!];
	return [];
}

function getObjects(value: unknown): IObject[] {
	const values = Array.isArray(value) ? value : value != null ? [value] : [];
	return values.filter((x): x is IObject => x != null && typeof x === 'object' && !Array.isArray(x));
}

function isUrlString(value: string): boolean {
	try {
		new URL(value);
		return true;
	} catch {
		return false;
	}
}

function toCapacity(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isInteger(value)) return null;
	if (value <= 0 || value > MAX_INT32) return null;
	return value;
}

function toGoingCount(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isInteger(value)) return null;
	if (value < 0 || value > MAX_INT32) return null;
	return value;
}

/** 他のサーバーから届いたイベントと、その参加を扱う */
@Injectable()
export class ApEventService {
	constructor(
		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		private apDbResolverService: ApDbResolverService,
		private apResolverService: ApResolverService,
		private apPersonService: ApPersonService,
		private apAudienceService: ApAudienceService,
		private apMfmService: ApMfmService,
		private apImageService: ApImageService,
		private utilityService: UtilityService,
		private idService: IdService,
		private eventParticipationService: EventParticipationService,
		private eventDeliverService: EventDeliverService,
	) {
	}

	/** URIからイベントを探す。このサーバーのイベントのURIにも対応する */
	@bindThis
	public async getEventFromApId(uri: string): Promise<MiEvent | null> {
		if (typeof uri !== 'string' || uri.length === 0) return null;

		let parsed;
		try {
			parsed = this.apDbResolverService.parseUri(uri);
		} catch {
			return null;
		}

		if (parsed.local) {
			if (parsed.type !== 'events' || parsed.rest != null || !parsed.id) return null;
			return await this.eventsRepository.findOneBy({ id: parsed.id, uri: IsNull() });
		}

		return await this.eventsRepository.findOneBy({ uri: parsed.uri });
	}

	/** 届いたイベントを登録する。公開範囲や内容から登録できないものはnullを返す */
	@bindThis
	public async createEvent(actor: MiRemoteUser, object: IEvent): Promise<MiEvent | null> {
		const validated = this.validateEventObject(actor, object);
		if (validated == null) return null;
		if (this.utilityService.isEventBlockedHost(this.meta.eventBlockedHosts, validated.host)) return null;
		if (!this.isPublicEvent(object)) return null;

		// ノートとしても同じURIで登録されるため、ロックの名前を分ける
		const unlock = await acquireApObjectLock(this.redisClient, `event:${validated.uri}`);

		try {
			const existing = await this.eventsRepository.findOneBy({ uri: validated.uri });
			if (existing != null) return existing;

			const fields = await this.extractEventFields(actor, object);
			if (fields == null) return null;

			const now = new Date();
			const published = parseDate(object.published);
			const createdAt = published != null && published.getTime() <= now.getTime() && this.idService.isSafeT(published.valueOf())
				? published
				: now;
			const updated = parseDate(object.updated);
			const updatedAt = updated ?? now;

			return await this.eventsRepository.insertOne({
				id: this.idService.gen(createdAt.getTime()),
				uri: validated.uri,
				remoteGoingCount: fields.remoteGoingCount,
				title: fields.title,
				startAt: fields.startAt,
				endAt: fields.endAt,
				isAllDay: fields.isAllDay,
				isOnline: fields.isOnline,
				place: fields.place,
				description: fields.description,
				url: fields.url,
				color: null,
				tags: fields.tags,
				imageId: fields.imageId,
				capacity: fields.capacity,
				isCancelled: fields.isCancelled,
				isListed: !this.utilityService.isSilencedHost(this.meta.silencedHosts, validated.host),
				createdById: actor.id,
				status: 'approved',
				approvedById: null,
				channelId: null,
				createdAt,
				updatedAt,
			});
		} finally {
			await unlock();
		}
	}

	/** URIから取得して登録する。登録済みならそれを返す */
	@bindThis
	public async resolveEvent(uri: string): Promise<MiEvent | null> {
		if (typeof uri !== 'string' || uri.length === 0) return null;

		try {
			if (!this.utilityService.isUriLocal(uri)
				&& this.utilityService.isEventBlockedHost(this.meta.eventBlockedHosts, this.utilityService.extractDbHost(uri))) {
				return null;
			}
		} catch {
			return null;
		}

		const existing = await this.getEventFromApId(uri);
		if (existing != null) return existing;

		try {
			if (this.utilityService.isUriLocal(uri)) return null;
			if (!this.utilityService.isFederationAllowedUri(uri)) return null;
		} catch {
			return null;
		}

		const resolver = await this.apResolverService.createResolver();
		const resolved = await resolver.resolve(uri);
		if (!isEvent(resolved)) return null;
		if (resolved.id !== uri) return null;

		const authorUri = getSingleApId(resolved.attributedTo);
		if (authorUri == null) return null;

		let authorHost: string;
		let eventHost: string;
		try {
			authorHost = this.utilityService.extractDbHost(authorUri);
			eventHost = this.utilityService.extractDbHost(uri);
		} catch {
			return null;
		}
		if (authorHost !== eventHost) return null;

		const author = await this.apPersonService.resolvePerson(authorUri);
		if (author.isSuspended) return null;
		if (author.host == null || author.uri == null) return null;
		try {
			if (this.utilityService.extractDbHost(author.uri) !== eventHost) return null;
		} catch {
			return null;
		}

		return await this.createEvent(author as MiRemoteUser, resolved);
	}

	@bindThis
	public async updateEvent(actor: MiRemoteUser, object: IEvent): Promise<string> {
		const validated = this.validateEventObject(actor, object);
		if (validated == null) return 'skip: invalid event';
		if (!this.isPublicEvent(object)) return 'skip: not public';

		// 画像の取得を待つ間に届いた新しい更新を、古い内容で上書きしないため
		const unlock = await acquireApObjectLock(this.redisClient, `event:${validated.uri}`);
		try {
			return await this.applyUpdate(actor, object, validated.uri);
		} finally {
			await unlock();
		}
	}

	@bindThis
	private async applyUpdate(actor: MiRemoteUser, object: IEvent, uri: string): Promise<string> {
		const existing = await this.eventsRepository.findOneBy({ uri });
		if (existing == null) return 'skip: event not found';
		if (existing.createdById !== actor.id) return 'skip: not the author';

		const updatedTime = parseDate(object.updated);
		if (updatedTime != null && updatedTime.getTime() < existing.updatedAt.getTime()) {
			return 'skip: stale update';
		}

		const fields = await this.extractEventFields(actor, object);
		if (fields == null) return 'skip: invalid event';

		const updatedAt = updatedTime ?? new Date();
		await this.eventsRepository.update(existing.id, {
			title: fields.title,
			startAt: fields.startAt,
			endAt: fields.endAt,
			isAllDay: fields.isAllDay,
			isOnline: fields.isOnline,
			place: fields.place,
			description: fields.description,
			url: fields.url,
			tags: fields.tags,
			imageId: fields.imageId,
			capacity: fields.capacity,
			remoteGoingCount: fields.remoteGoingCount,
			isCancelled: fields.isCancelled,
			updatedAt,
		});

		const updated = await this.eventsRepository.findOneByOrFail({ id: existing.id });

		const isRescheduled = updated.startAt.getTime() !== existing.startAt.getTime()
			|| updated.endAt?.getTime() !== existing.endAt?.getTime()
			|| updated.isAllDay !== existing.isAllDay;
		const isCancelChanged = updated.isCancelled !== existing.isCancelled;
		const canNotify = updated.status === 'approved' && !this.eventParticipationService.isEnded(updated);

		if (isRescheduled) {
			await this.eventParticipationService.reschedule(updated);
			if (canNotify && !updated.isCancelled) {
				await this.eventParticipationService.notifyParticipants(updated.id, 'rescheduled', actor.id);
			}
		}
		if (isCancelChanged && canNotify) {
			await this.eventParticipationService.notifyParticipants(updated.id, updated.isCancelled ? 'cancelled' : 'resumed', actor.id);
		}

		return 'ok: event updated';
	}

	@bindThis
	public async deleteEvent(actor: MiRemoteUser, uri: string): Promise<string> {
		if (typeof uri !== 'string' || uri.length === 0) return 'skip: invalid uri';

		let parsed;
		try {
			parsed = this.apDbResolverService.parseUri(uri);
		} catch {
			return 'skip: invalid uri';
		}
		if (parsed.local) return 'skip: cannot delete local event';

		const event = await this.eventsRepository.findOneBy({ uri: parsed.uri });
		if (event == null) return 'skip: event not found';
		if (event.createdById !== actor.id) return 'skip: not the author';

		await this.eventsRepository.delete(event.id);
		return 'ok: event deleted';
	}

	/** 他のサーバーの人が、このサーバーのイベントに参加しようとしている */
	@bindThis
	public async join(actor: MiRemoteUser, activity: IJoin): Promise<string> {
		const activityActor = getSingleApId(activity.actor);
		if (activityActor == null || activityActor !== actor.uri) return 'skip: invalid actor';

		const target = getSingleApId(activity.object);
		if (target == null) return 'skip: invalid object';

		const event = await this.getEventFromApId(target);
		if (event == null) return 'skip: event not found';
		if (event.uri != null) return 'skip: not local event';

		if (!await this.eventDeliverService.isFederated(event)) {
			await this.eventDeliverService.replyToJoin(event, actor, activity, false);
			return 'ok: join rejected';
		}

		try {
			await this.eventParticipationService.join(event, actor, 'going');
		} catch (err) {
			if (err instanceof EventParticipationService.EventClosedError
				|| err instanceof EventParticipationService.EventFullError
				|| err instanceof EventParticipationService.BlockedError) {
				await this.eventDeliverService.replyToJoin(event, actor, activity, false);
				return 'ok: join rejected';
			}
			throw err;
		}

		await this.eventDeliverService.replyToJoin(event, actor, activity, true);
		return 'ok: joined';
	}

	@bindThis
	public async leave(actor: MiRemoteUser, activity: IJoin | ILeave): Promise<string> {
		const activityActor = getSingleApId(activity.actor);
		if (activityActor == null || activityActor !== actor.uri) return 'skip: invalid actor';

		const target = getSingleApId(activity.object);
		if (target == null) return 'skip: invalid object';

		const event = await this.getEventFromApId(target);
		if (event == null) return 'skip: event not found';
		if (event.uri != null) return 'skip: not local event';

		await this.eventParticipationService.leave(event, actor);
		return 'ok: left';
	}

	/** このサーバーの人の参加が、主催者のサーバーに断られた */
	@bindThis
	public async rejectJoin(actor: MiRemoteUser, activity: IJoin): Promise<string> {
		const activityActor = getSingleApId(activity.actor);
		if (activityActor == null) return 'skip: invalid actor';

		const user = await this.apDbResolverService.getUserFromApId(activityActor);
		if (user == null || user.host != null) return 'skip: actor is not a local user';

		const target = getSingleApId(activity.object);
		if (target == null) return 'skip: invalid object';

		const event = await this.getEventFromApId(target);
		if (event == null) return 'skip: event not found';
		if (event.uri == null) return 'skip: not a remote event';

		let actorHost: string;
		let eventHost: string;
		try {
			actorHost = this.utilityService.extractDbHost(actor.uri);
			eventHost = this.utilityService.extractDbHost(event.uri);
		} catch {
			return 'skip: invalid host';
		}
		if (actorHost !== eventHost) return 'skip: different host';

		await this.eventParticipationService.removeRejected(event, user.id);
		return 'ok: join rejected';
	}

	private validateEventObject(actor: MiRemoteUser, object: IEvent): { uri: string; host: string } | null {
		if (object == null || typeof object !== 'object' || !isEvent(object)) return null;

		const attribution = getSingleApId(object.attributedTo);
		if (attribution == null || attribution !== actor.uri) return null;

		if (typeof object.id !== 'string' || object.id.length === 0 || object.id.length > MAX_ID_LENGTH) return null;
		if (!checkHttps(object.id)) return null;

		let host: string;
		let actorHost: string;
		let uri: string;
		try {
			host = this.utilityService.extractDbHost(object.id);
			actorHost = this.utilityService.extractDbHost(actor.uri);
			if (host !== actorHost) return null;
			if (this.utilityService.isUriLocal(object.id)) return null;
			if (!this.utilityService.isFederationAllowedHost(host)) return null;
			uri = new URL(object.id).href;
		} catch {
			return null;
		}

		return { uri, host };
	}

	private isPublicEvent(object: IEvent): boolean {
		return [...getApIdList(object.to), ...getApIdList(object.cc)].some(id => this.apAudienceService.isPublic(id));
	}

	/** createとupdateで同じ変換を使う */
	private async extractEventFields(actor: MiRemoteUser, object: IEvent): Promise<EventFields | null> {
		const name = typeof object.name === 'string' ? object.name.trim() : '';
		if (name === '') return null;

		const startAt = parseDate(object.startTime);
		if (startAt == null) return null;

		const endTime = parseDate(object.endTime);
		const endAt = endTime != null && endTime.getTime() >= startAt.getTime() ? endTime : null;

		const tags = extractApHashtags(getObjects(object.tag))
			.slice(0, MAX_TAGS)
			.map(tag => sliceCodePoints(tag, MAX_TAG_LENGTH));

		const imageId = await this.extractImageId(actor, object);

		return {
			title: sliceCodePoints(name, MAX_TITLE_LENGTH),
			startAt,
			endAt,
			isAllDay: object._misskey_isAllDay === true,
			isOnline: object.isOnline === true,
			place: this.extractPlace(object.location),
			description: this.extractDescription(object),
			url: this.extractUrl(object.attachment),
			tags,
			imageId,
			capacity: toCapacity(object.maximumAttendeeCapacity),
			remoteGoingCount: toGoingCount(object.participantCount),
			isCancelled: object['ical:status'] === 'CANCELLED',
		};
	}

	private extractPlace(location: unknown): string | null {
		const locations = Array.isArray(location) ? location : [location];
		for (const value of locations) {
			if (typeof value === 'string') {
				if (value.trim() === '' || isUrlString(value)) continue;
				return sliceCodePoints(value, MAX_PLACE_LENGTH);
			}
			if (value != null && typeof value === 'object' && !Array.isArray(value)) {
				const place = value as IObject & { address?: unknown };
				if (typeof place.name === 'string' && place.name.trim() !== '') {
					return sliceCodePoints(place.name, MAX_PLACE_LENGTH);
				}
				if (typeof place.address === 'string' && place.address.trim() !== '') {
					return sliceCodePoints(place.address, MAX_PLACE_LENGTH);
				}
			}
		}
		return null;
	}

	private extractDescription(object: IEvent): string | null {
		let text: string | null = null;
		const eventDescription = (object as { _misskey_eventDescription?: unknown })._misskey_eventDescription;
		const source = object.source;
		if (typeof eventDescription === 'string') {
			text = eventDescription;
		} else if (source != null && typeof source === 'object' && !Array.isArray(source)
			&& (source as { mediaType?: unknown }).mediaType === 'text/x.misskeymarkdown'
			&& typeof (source as { content?: unknown }).content === 'string') {
			text = (source as { content: string }).content;
		} else if (typeof object.content === 'string') {
			text = this.apMfmService.htmlToMfm(object.content, { tag: getObjects(object.tag) });
		}

		if (text == null) return null;
		const cut = sliceCodePoints(text, MAX_DESCRIPTION_LENGTH);
		return cut === '' ? null : cut;
	}

	private extractUrl(attachment: unknown): string | null {
		for (const item of getObjects(attachment)) {
			if (getApType(item) !== 'Link') continue;
			const href = item.href;
			if (typeof href !== 'string') continue;
			if (!href.startsWith('http://') && !href.startsWith('https://')) continue;
			if (href.length > MAX_URL_LENGTH) continue;
			return href;
		}
		return null;
	}

	private async extractImageId(actor: MiRemoteUser, object: IEvent): Promise<string | null> {
		let candidate: unknown = null;

		for (const item of getObjects(object.attachment)) {
			const type = getApType(item);
			if (type !== 'Document' && type !== 'Image') continue;
			if (typeof item.mediaType !== 'string' || !item.mediaType.startsWith('image/')) continue;
			if (item.sensitive === true || object.sensitive === true) continue;
			candidate = item;
			break;
		}

		if (candidate == null && object.image != null) {
			const image = Array.isArray(object.image) ? object.image[0] : object.image;
			const sensitive = object.sensitive === true
				|| (image != null && typeof image === 'object' && (image as IObject).sensitive === true);
			if (!sensitive && (typeof image === 'string' || (image != null && typeof image === 'object'))) {
				candidate = image;
			}
		}

		if (candidate == null) return null;

		try {
			const file = await this.apImageService.resolveImage(actor, candidate as string | IObject);
			if (file == null || file.isSensitive) return null;
			return file.id;
		} catch {
			return null;
		}
	}
}
