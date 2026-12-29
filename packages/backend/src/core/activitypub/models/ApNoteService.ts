/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { forwardRef, Inject, Injectable } from '@nestjs/common';
import promiseLimit from 'promise-limit';
import { In } from 'typeorm';
import * as Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import type { PollsRepository, EmojisRepository, MiMeta, NotesRepository } from '@/models/_.js';
import type { Config } from '@/config.js';
import type { MiRemoteUser } from '@/models/User.js';
import type { MiNote } from '@/models/Note.js';
import { acquireApObjectLock } from '@/misc/distributed-lock.js';
import { toArray, toSingle, unique } from '@/misc/prelude/array.js';
import type { MiEmoji } from '@/models/Emoji.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import type Logger from '@/logger.js';
import { IdService } from '@/core/IdService.js';
import { PollService } from '@/core/PollService.js';
import { StatusError } from '@/misc/status-error.js';
import { UtilityService } from '@/core/UtilityService.js';
import { bindThis } from '@/decorators.js';
import { checkHttps } from '@/misc/check-https.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { getOneApId, getApId, getApIds, getOneApHrefNullable, validPost, isEmoji, getApType, isActor, isCreate, isPost, isOrderedCollection } from '../type.js';
import { ApLoggerService } from '../ApLoggerService.js';
import { ApMfmService } from '../ApMfmService.js';
import { ApDbResolverService } from '../ApDbResolverService.js';
import { ApResolverService } from '../ApResolverService.js';
import { ApAudienceService } from '../ApAudienceService.js';
import { ApPersonService } from './ApPersonService.js';
import { extractApHashtags } from './tag.js';
import { ApMentionService } from './ApMentionService.js';
import { ApQuestionService } from './ApQuestionService.js';
import { ApImageService } from './ApImageService.js';
import { NoteUpdateService } from '@/core/NoteUpdateService.js';
import type { Resolver } from '../ApResolverService.js';
import type { IObject, IPost, ApObject } from '../type.js';

const backfillReferenceLimit = 10;
const backfillDepthLimit = 2;
const outboxBackfillInterval = 60 * 60;
const outboxBackfillEmptyInterval = 60 * 5;
const outboxBackfillRunningTimeout = 60 * 10;
const outboxBackfillStartTimeout = 500;

// 取得枠の確保と状態の記録を同時に行い、片方だけが残らないようにする。
const claimOutboxBackfillScript = `
if not redis.call('SET', KEYS[1], '1', 'EX', ARGV[2], 'NX') then return 0 end
redis.call('SET', KEYS[2], 'running:' .. ARGV[1], 'EX', ARGV[3])
return 1
`;

// 後から始まった取得の状態を、先に始まった取得が上書きしないようにする。
const finishOutboxBackfillScript = `
local current = redis.call('GET', KEYS[1])
if current and current ~= 'running:' .. ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

export type OutboxBackfillStatus = 'running' | 'done' | 'failed';

type BackfillContext = {
	resolver: Resolver;
	attempted: Set<string>;
};

@Injectable()
export class ApNoteService {
	private logger: Logger;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.pollsRepository)
		private pollsRepository: PollsRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.emojisRepository)
		private emojisRepository: EmojisRepository,

		private idService: IdService,
		private apMfmService: ApMfmService,
		private apResolverService: ApResolverService,

		// 循環参照のため / for circular dependency
		@Inject(forwardRef(() => ApPersonService))
		private apPersonService: ApPersonService,

		private utilityService: UtilityService,
		private apAudienceService: ApAudienceService,
		private apMentionService: ApMentionService,
		private apImageService: ApImageService,
		private apQuestionService: ApQuestionService,
		private pollService: PollService,
		private noteCreateService: NoteCreateService,
		private noteUpdateService: NoteUpdateService,
		private noteEntityService: NoteEntityService,
		private apDbResolverService: ApDbResolverService,
		private apLoggerService: ApLoggerService,
	) {
		this.logger = this.apLoggerService.logger;
	}

	@bindThis
	public validateNote(object: IObject, uri: string, actor?: MiRemoteUser): Error | null {
		const expectHost = this.utilityService.extractDbHost(uri);
		const apType = getApType(object);

		if (apType == null || !validPost.includes(apType)) {
			return new IdentifiableError('d450b8a9-48e4-4dab-ae36-f4db763fda7c', `invalid Note: invalid object type ${apType ?? 'undefined'}`);
		}

		if (object.id && this.utilityService.extractDbHost(object.id) !== expectHost) {
			return new IdentifiableError('d450b8a9-48e4-4dab-ae36-f4db763fda7c', `invalid Note: id has different host. expected: ${expectHost}, actual: ${this.utilityService.extractDbHost(object.id)}`);
		}

		const actualHost = object.attributedTo && this.utilityService.extractDbHost(getOneApId(object.attributedTo));
		if (object.attributedTo && actualHost !== expectHost) {
			return new IdentifiableError('d450b8a9-48e4-4dab-ae36-f4db763fda7c', `invalid Note: attributedTo has different host. expected: ${expectHost}, actual: ${actualHost}`);
		}

		if (object.published && !this.idService.isSafeT(new Date(object.published).valueOf())) {
			return new IdentifiableError('d450b8a9-48e4-4dab-ae36-f4db763fda7c', 'invalid Note: published timestamp is malformed');
		}

		if (actor) {
			const attribution = (object.attributedTo) ? getOneApId(object.attributedTo) : actor.uri;

			if (attribution !== actor.uri) {
				return new IdentifiableError('d450b8a9-48e4-4dab-ae36-f4db763fda7c', `invalid Note: attribution does not match the actor that send it. attribution: ${attribution}, actor: ${actor.uri}`);
			}
		}

		return null;
	}

	/**
	 * Noteをフェッチします。
	 *
	 * Misskeyに対象のNoteが登録されていればそれを返します。
	 */
	@bindThis
	public async fetchNote(object: string | IObject): Promise<MiNote | null> {
		return await this.apDbResolverService.getNoteFromApId(object);
	}

	// 参照先を先に保存し、親子のノートのロックを同時に保持しない。
	@bindThis
	private async backfillPost(post: IObject, uri: string, context: BackfillContext, ancestors: string[], actor?: MiRemoteUser): Promise<MiNote | null> {
		if (!isPost(post) || post.id !== uri || !post.published || !post.attributedTo) return null;
		if (!(Date.parse(post.published) <= Date.now()) || !getApIds(post.to).some(this.apAudienceService.isPublic)) return null;
		if (this.validateNote(post, uri, actor) || !checkHttps(uri)) return null;
		const author = getOneApId(post.attributedTo);
		if (this.utilityService.isUriLocal(author) || !this.utilityService.isFederationAllowedUri(author)) return null;

		const references = unique([post.inReplyTo ? getApId(post.inReplyTo) : undefined, post._misskey_quote, post.quoteUrl].filter(x => x != null));
		for (const target of references) {
			if (!checkHttps(target) || !this.utilityService.isFederationAllowedUri(target)) return null;
			const existing = await this.fetchNote(target);
			if (existing) {
				if (existing.localOnly || existing.visibility !== 'public') return null;
				continue;
			}
			if (this.utilityService.isUriLocal(target) || target === uri || ancestors.includes(target) || ancestors.length >= backfillDepthLimit) return null;
			if (context.attempted.has(target) || context.attempted.size >= backfillReferenceLimit) return null;
			context.attempted.add(target);

			// 埋め込まれた別サーバーの投稿は信用せず、必ず参照先のURIから取得する。
			const referenced = await context.resolver.resolve(target);
			if (!await this.backfillPost(referenced, target, context, [...ancestors, uri])) return null;
		}

		return this.resolveNote(post, { sentFrom: new URL(uri), resolver: context.resolver, backfill: { actor } });
	}

	// プロフィール表示とフォロー成立時で同じ取得枠を使う。
	@bindThis
	public async backfillOutbox(user: MiRemoteUser): Promise<void> {
		const runId = await this.claimOutboxBackfill(user);
		if (runId) await this.runOutboxBackfill(user, runId);
	}

	// 取得を始めるかの判定と状態の記録までを待ち、取得自体は待たない。
	// Redisの応答が遅い時は、呼び出し元を止めないよう記録も待たずに戻る。
	@bindThis
	public async startOutboxBackfill(user: MiRemoteUser): Promise<void> {
		const started = this.claimOutboxBackfill(user).then(runId => {
			if (runId) void this.runOutboxBackfill(user, runId);
		});
		await Promise.race([started, delay(outboxBackfillStartTimeout, undefined, { ref: false })]);
	}

	@bindThis
	public async getOutboxBackfillStatus(user: MiRemoteUser): Promise<OutboxBackfillStatus | null> {
		// 取得した後に対象外になったユーザーには、以前の状態を返さない。
		if (!this.isOutboxBackfillTarget(user)) return null;
		const status = await this.redisClient.get(`outboxBackfill:status:${user.id}`);
		if (status?.startsWith('running:')) return 'running';
		return status === 'done' || status === 'failed' ? status : null;
	}

	@bindThis
	private isOutboxBackfillTarget(user: MiRemoteUser): boolean {
		if (user.isDeleted || user.isSuspended || user.movedToUri || !user.uri) return false;
		return this.utilityService.isFederationAllowedUri(user.uri) && !this.utilityService.isUriLocal(user.uri);
	}

	@bindThis
	private async claimOutboxBackfill(user: MiRemoteUser): Promise<string | null> {
		try {
			if (!this.isOutboxBackfillTarget(user)) return null;
			// ノートが1件も無い間は、取得に失敗しても早めに取り直す。
			const interval = user.notesCount === 0 ? outboxBackfillEmptyInterval : outboxBackfillInterval;
			const runId = randomUUID();
			const claimed = await this.redisClient.eval(
				claimOutboxBackfillScript,
				2,
				`outboxBackfill:${user.id}`,
				`outboxBackfill:status:${user.id}`,
				runId,
				interval,
				outboxBackfillRunningTimeout,
			);
			return claimed === 1 ? runId : null;
		} catch (err) {
			this.logger.debug(`Failed to start outbox backfill for ${user.id}: ${err}`);
			return null;
		}
	}

	@bindThis
	private async runOutboxBackfill(user: MiRemoteUser, runId: string): Promise<void> {
		const status = await this.fetchOutbox(user).catch(err => {
			this.logger.debug(`Failed to backfill outbox for ${user.id}: ${err}`);
			return 'failed' as const;
		});
		await this.redisClient.eval(finishOutboxBackfillScript, 1, `outboxBackfill:status:${user.id}`, runId, status, outboxBackfillInterval)
			.catch(err => this.logger.debug(`Failed to record outbox backfill status for ${user.id}: ${err}`));
	}

	@bindThis
	private async fetchOutbox(user: MiRemoteUser): Promise<Exclude<OutboxBackfillStatus, 'running'>> {
		if (!user.uri) return 'failed';
		const resolver = await this.apResolverService.createResolver();
		resolver.skipFeatured = true;
		const context: BackfillContext = { resolver, attempted: new Set() };
		const actorUrl = new URL(user.uri);
		const resolve = async (value: string | IObject) => {
			if (typeof value === 'string' && new URL(value).origin !== actorUrl.origin) {
				throw new IdentifiableError('fe830092-4e37-431b-8882-145fef39e8b8', 'Outbox reference has a different origin');
			}
			return await resolver.resolve(value);
		};

		const actor = await resolve(user.uri);
		if (!isActor(actor) || actor.id !== user.uri || !actor.outbox) return 'failed';
		const outbox = await resolve(actor.outbox);
		if (!isOrderedCollection(outbox)) return 'failed';

		let items = outbox.orderedItems;
		if (outbox.first) {
			const page = await resolve(outbox.first);
			if (getApType(page) !== 'OrderedCollectionPage') return 'failed';
			items = (page as IObject & { orderedItems?: ApObject }).orderedItems;
		}

		let failed = false;
		for (const item of toArray(items).slice(0, 20)) {
			try {
				const activity = await resolve(item);
				if (!isCreate(activity) || getApId(activity.actor) !== user.uri) continue;
				const uri = getApId(activity.object);
				if (new URL(uri).origin !== actorUrl.origin) continue;
				if (await this.fetchNote(uri)) continue;

				const post = await resolve(activity.object);
				await this.backfillPost(post, uri, context, [], user);
			} catch (err) {
				this.logger.debug(`Skipping outbox item for ${user.id}: ${err}`);
				// 取り込まないと判断した投稿や、削除済み・非公開の投稿は失敗に数えない。
				if (!(err instanceof IdentifiableError || (err instanceof StatusError && !err.isRetryable))) failed = true;
			}
		}

		return failed ? 'failed' : 'done';
	}

	/**
	 * Noteを作成します。
	 */
	@bindThis
	public async createNote(value: string | IObject, actor?: MiRemoteUser, resolver?: Resolver, silent: boolean | 'backfill' = false): Promise<MiNote | null> {
		// eslint-disable-next-line no-param-reassign
		if (resolver == null) resolver = await this.apResolverService.createResolver();

		const object = await resolver.resolve(value);

		const entryUri = getApId(value);
		const err = this.validateNote(object, entryUri, actor);
		if (err) {
			this.logger.error(err.message, {
				resolver: { history: resolver.getHistory() },
				value,
				object,
			});
			throw err;
		}

		const note = object as IPost;

		this.logger.debug(`Note fetched: ${JSON.stringify(note, null, 2)}`);

		if (note.id == null) {
			throw new Error('Refusing to create note without id');
		}

		if (!checkHttps(note.id)) {
			throw new Error('unexpected schema of note.id: ' + note.id);
		}

		const url = getOneApHrefNullable(note.url);

		if (url && !checkHttps(url)) {
			throw new Error('unexpected schema of note url: ' + url);
		}

		this.logger.info(`Creating the Note: ${note.id}`);

		// 投稿者をフェッチ
		if (note.attributedTo == null) {
			throw new Error('invalid note.attributedTo: ' + note.attributedTo);
		}

		const uri = getOneApId(note.attributedTo);

		// ローカルで投稿者を検索し、もし凍結されていたらスキップ
		// eslint-disable-next-line no-param-reassign
		actor ??= await this.apPersonService.fetchPerson(uri) as MiRemoteUser | undefined;
		if (actor && actor.isSuspended) {
			throw new IdentifiableError('85ab9bd7-3a41-4530-959d-f07073900109', 'actor has been suspended');
		}

		const apMentionRawCount = new Set(this.apMentionService.extractApMentionObjects(note.tag).map(x => x.href)).size;
		const apMentions = await this.apMentionService.extractApMentions(note.tag, resolver);
		const apHashtags = extractApHashtags(note.tag);

		const cw = note.summary === '' ? null : note.summary;

		// テキストのパース
		let text: string | null = null;
		if (note.source?.mediaType === 'text/x.misskeymarkdown' && typeof note.source.content === 'string') {
			text = note.source.content;
		} else if (typeof note._misskey_content !== 'undefined') {
			text = note._misskey_content;
		} else if (typeof note.content === 'string') {
			text = this.apMfmService.htmlToMfm(note.content, { tag: note.tag, hasQuote: !!(note._misskey_quote ?? note.quoteUrl) });
		}

		const poll = await this.apQuestionService.extractPollFromQuestion(note, resolver).catch(() => undefined);

		//#region Contents Check
		// 添付ファイルとユーザーをこのサーバーで登録する前に内容をチェックする
		/**
		 * 禁止ワードチェック
		 */
		const hasProhibitedWords = this.noteCreateService.checkProhibitedWordsContain({ cw, text, pollChoices: poll?.choices });
		if (hasProhibitedWords) {
			throw new IdentifiableError('689ee33f-f97c-479a-ac49-1b9f8140af99', 'Note contains prohibited words');
		}
		//#endregion

		// eslint-disable-next-line no-param-reassign
		actor ??= await this.apPersonService.resolvePerson(uri, resolver) as MiRemoteUser;
		if (silent === 'backfill' && (actor.uri !== uri || actor.isDeleted || actor.movedToUri)) return null;

		// 解決した投稿者が凍結されていたらスキップ
		if (actor.isSuspended) {
			throw new IdentifiableError('85ab9bd7-3a41-4530-959d-f07073900109', 'actor has been suspended');
		}

		const noteAudience = await this.apAudienceService.parseAudience(actor, note.to, note.cc, resolver);
		let visibility = noteAudience.visibility;
		const visibleUsers = noteAudience.visibleUsers;

		// Audience (to, cc) が指定されてなかった場合
		if (visibility === 'specified' && visibleUsers.length === 0) {
			if (typeof value === 'string') {	// 入力がstringならばresolverでGETが発生している
				// こちらから匿名GET出来たものならばpublic
				visibility = 'public';
			}
		}

		// 添付ファイル
		const files: MiDriveFile[] = [];

		for (const attach of toArray(note.attachment)) {
			attach.sensitive ??= note.sensitive;
			const file = await this.apImageService.resolveImage(actor, attach);
			if (file) files.push(file);
		}

		// Backfillの参照先は取得済み。削除・公開範囲変更があっても通常の取得に戻さない。
		const resolveReference = async (target: string | IObject, sharedResolver?: Resolver) => {
			if (silent !== 'backfill') return this.resolveNote(target, { resolver: sharedResolver });
			const existing = await this.fetchNote(getApId(target));
			return existing?.visibility === 'public' && !existing.localOnly ? existing : null;
		};

		// リプライ
		const reply: MiNote | null = note.inReplyTo
			? await resolveReference(note.inReplyTo, resolver)
				.then(async x => {
					if (x == null) {
						this.logger.warn('Specified inReplyTo, but not found');
						throw new Error('inReplyTo not found');
					}

					// ローカルのリプライ先(および投票先)をactorが閲覧できない場合は存在しないものとして扱う
					// (localOnlyのノートはリモートユーザーからは参照できない)
					// リモートのノートの公開範囲は配送元サーバーが判断するため、ここではチェックしない
					if (x.userHost === null && (x.localOnly || !(await this.noteEntityService.isVisibleForMe(x, actor.id)))) {
						this.logger.warn('Specified inReplyTo, but not visible to the actor');
						throw new StatusError('inReplyTo not found', 404, 'inReplyTo not found');
					}

					return x;
				})
				.catch(async err => {
					this.logger.warn(`Error in inReplyTo ${note.inReplyTo} - ${err.statusCode ?? err}`);
					throw err;
				})
			: null;

		// 引用
		let quote: MiNote | undefined | null = null;

		if (note._misskey_quote ?? note.quoteUrl) {
			const tryResolveNote = async (uri: string): Promise<
				| { status: 'ok'; res: MiNote }
				| { status: 'permerror' | 'temperror' }
			> => {
				if (!/^https?:/.test(uri)) return { status: 'permerror' };
				try {
					// 再帰制限を引用の連鎖全体に適用するため、同じ Resolver を引き継ぐ
					const res = await resolveReference(uri, resolver);
					if (res == null) return { status: 'permerror' };
					if (res.userHost === null && res.localOnly) return { status: 'permerror' };
					return { status: 'ok', res };
				} catch (e) {
					return {
						status: (e instanceof StatusError && !e.isRetryable) ? 'permerror' : 'temperror',
					};
				}
			};

			const uris = unique([note._misskey_quote, note.quoteUrl].filter(x => x != null));
			const results = await Promise.all(uris.map(tryResolveNote));

			quote = results.filter((x): x is { status: 'ok', res: MiNote } => x.status === 'ok').map(x => x.res).at(0);
			if (!quote) {
				if (silent === 'backfill') return null;
				if (results.some(x => x.status === 'temperror')) {
					throw new Error('quote resolve failed');
				}
			}
		}

		// vote
		if (reply && reply.hasPoll) {
			if (silent === 'backfill' && note.name) return null;
			const poll = await this.pollsRepository.findOneByOrFail({ noteId: reply.id });

			const tryCreateVote = async (name: string, index: number): Promise<null> => {
				if (poll.expiresAt && Date.now() > new Date(poll.expiresAt).getTime()) {
					this.logger.warn(`vote to expired poll from AP: actor=${actor.username}@${actor.host}, note=${note.id}, choice=${name}`);
				} else if (index >= 0) {
					this.logger.info(`vote from AP: actor=${actor.username}@${actor.host}, note=${note.id}, choice=${name}`);
					await this.pollService.vote(actor, reply, index);

					// リモートフォロワーにUpdate配信
					this.pollService.deliverQuestionUpdate(reply.id);
				}
				return null;
			};

			if (note.name) {
				return await tryCreateVote(note.name, poll.choices.findIndex(x => x === note.name));
			}
		}

		const emojis = await this.extractEmojis(note.tag ?? [], actor.host).catch(e => {
			this.logger.info(`extractEmojis: ${e}`);
			return [];
		});

		const apEmojis = emojis.map(emoji => emoji.name);

		try {
			return await this.noteCreateService.create(actor, {
				createdAt: note.published ? new Date(note.published) : null,
				files,
				reply,
				renote: quote,
				name: note.name,
				cw,
				text,
				localOnly: false,
				visibility,
				visibleUsers,
				apMentions,
				apMentionRawCount,
				apHashtags,
				apEmojis,
				poll,
				uri: note.id,
				url: url,
			}, silent);
		} catch (err: any) {
			if (err.name !== 'duplicated') {
				throw err;
			}
			this.logger.info('The note is already inserted while creating itself, reading again');
			const duplicate = await this.fetchNote(value);
			if (!duplicate) {
				throw new Error('The note creation failed with duplication error even when there is no duplication');
			}
			return duplicate;
		}
	}

	@bindThis
	public async updateNote(value: string | IObject, resolver?: Resolver, silent = false): Promise<MiNote | null> {
		if (resolver == null) resolver = await this.apResolverService.createResolver();

		const object = await resolver.resolve(value);
		const entryUri = getApId(value);

		const err = this.validateNote(object, entryUri);
		if (err) {
			this.logger.error(err.message, {
				resolver: { history: resolver.getHistory() },
				value,
				object,
			});
			throw new Error('invalid note');
		}

		const note = object as IPost;

		// 投稿者をフェッチ
		if (note.attributedTo == null) {
			throw new Error('invalid note.attributedTo: ' + note.attributedTo);
		}

		const actor = await this.apPersonService.resolvePerson(getOneApId(note.attributedTo), resolver) as MiRemoteUser;

		// 投稿者が凍結されていたらスキップ
		if (actor.isSuspended) {
			throw new Error('actor has been suspended');
		}

		const b_note = await this.notesRepository.findOneBy({
			uri: entryUri,
		}).then(x => {
			if (x == null) throw new Error('note not found');
			return x;
		});

		const limit = promiseLimit<MiDriveFile | null>(2);
		const files = (await Promise.all(toArray(note.attachment).map(attach => (
			limit(() => this.apImageService.resolveImage(actor, {
				...attach,
				sensitive: note.sensitive, // Noteがsensitiveなら添付もsensitiveにする
			}))
		)))).filter((x): x is MiDriveFile => x != null);

		const cw = note.summary === '' ? null : note.summary;

		// テキストのパース
		let text: string | null = null;
		if (note.source?.mediaType === 'text/x.misskeymarkdown' && typeof note.source.content === 'string') {
			text = note.source.content;
		} else if (typeof note._misskey_content !== 'undefined') {
			text = note._misskey_content;
		} else if (typeof note.content === 'string') {
			text = this.apMfmService.htmlToMfm(note.content, { tag: note.tag, hasQuote: !!(note._misskey_quote ?? note.quoteUrl) });
		}

		const apHashtags = extractApHashtags(note.tag);

		const emojis = await this.extractEmojis(note.tag ?? [], actor.host).catch(e => {
			this.logger.info(`extractEmojis: ${e}`);
			return [];
		});

		const apEmojis = emojis.map(emoji => emoji.name);

		const poll = await this.apQuestionService.extractPollFromQuestion(note, resolver).catch(() => undefined);

		try {
			return await this.noteUpdateService.update(actor, {
				updatedAt: note.updated ? new Date(note.updated) : null,
				files,
				cw,
				text,
				apHashtags,
				apEmojis,
				poll,
			}, b_note);
		} catch (err: any) {
			this.logger.warn(`note update failed: ${err}`);
			throw err;
		}
	}

	/**
	 * Noteを解決します。
	 *
	 * Misskeyに対象のNoteが登録されていればそれを返し、そうでなければ
	 * リモートサーバーからフェッチしてMisskeyに登録しそれを返します。
	 */
	@bindThis
	public async resolveNote(value: string | IObject, options: { sentFrom?: URL, resolver?: Resolver, skipExisting?: boolean, backfill?: { actor?: MiRemoteUser } } = {}): Promise<MiNote | null> {
		const uri = getApId(value);

		if (!this.utilityService.isFederationAllowedUri(uri)) {
			throw new StatusError('blocked host', 451);
		}

		const unlock = await acquireApObjectLock(this.redisClient, uri);

		try {
			//#region このサーバーに既に登録されていたらそれを返す
			if (options.skipExisting) {
				if (await this.apDbResolverService.hasNoteFromApId(uri)) return null;
			} else {
				const exist = await this.fetchNote(uri);
				if (exist) return exist;
			}
			//#endregion

			if (this.utilityService.isUriLocal(uri)) {
				throw new StatusError('cannot resolve local note', 400, 'cannot resolve local note');
			}

			// リモートサーバーからフェッチしてきて登録
			// ここでuriの代わりに添付されてきたNote Objectが指定されていると、サーバーフェッチを経ずにノートが生成されるが
			// 添付されてきたNote Objectは偽装されている可能性があるため、常にuriを指定してサーバーフェッチを行う。
			const createFrom = options.sentFrom?.origin === new URL(uri).origin ? value : uri;
			return await this.createNote(createFrom, options.backfill?.actor, options.resolver, options.backfill ? 'backfill' : true);
		} finally {
			unlock();
		}
	}

	@bindThis
	public async extractEmojis(tags: IObject | IObject[], host: string): Promise<MiEmoji[]> {
		// eslint-disable-next-line no-param-reassign
		host = this.utilityService.toPuny(host);

		const eomjiTags = toArray(tags).filter(isEmoji).filter(tag => {
			const url = toSingle(tag.icon)?.url;
			return typeof url === 'string' && checkHttps(url);
		});

		const existingEmojis = await this.emojisRepository.findBy({
			host,
			name: In(eomjiTags.map(tag => tag.name.replaceAll(':', ''))),
		});

		return await Promise.all(eomjiTags.map(async tag => {
			const name = tag.name.replaceAll(':', '');
			tag.icon = toSingle(tag.icon);

			const exists = existingEmojis.find(x => x.name === name);

			if (exists) {
				if ((exists.updatedAt == null)
					|| (tag.id != null && exists.uri == null)
					|| (new Date(tag.updated) > exists.updatedAt)
					|| (tag.icon.url !== exists.originalUrl)
				) {
					await this.emojisRepository.update({
						host,
						name,
					}, {
						uri: tag.id,
						originalUrl: tag.icon.url,
						publicUrl: tag.icon.url,
						updatedAt: new Date(),
						// _misskey_license が存在しなければ `null`
						license: (tag._misskey_license?.freeText ?? null)
					});

					const emoji = await this.emojisRepository.findOneBy({ host, name });
					if (emoji == null) throw new Error('emoji update failed');
					return emoji;
				}

				return exists;
			}

			this.logger.info(`register emoji host=${host}, name=${name}`);

			return await this.emojisRepository.insertOne({
				id: this.idService.gen(),
				host,
				name,
				uri: tag.id,
				originalUrl: tag.icon.url,
				publicUrl: tag.icon.url,
				updatedAt: new Date(),
				aliases: [],
				// _misskey_license が存在しなければ `null`
				license: (tag._misskey_license?.freeText ?? null)
			});
		}));
	}
}
