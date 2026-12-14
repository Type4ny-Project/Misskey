/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { URL } from 'node:url';
import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import httpSignature from '@peertube/http-signature';
import * as Bull from 'bullmq';
import type Logger from '@/logger.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { FetchInstanceMetadataService } from '@/core/FetchInstanceMetadataService.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import ApRequestChart from '@/core/chart/charts/ap-request.js';
import FederationChart from '@/core/chart/charts/federation.js';
import { getApId, isActor, isDelete } from '@/core/activitypub/type.js';
import type { IActivity } from '@/core/activitypub/type.js';
import type { MiRemoteUser } from '@/models/User.js';
import type { MiUserPublickey } from '@/models/UserPublickey.js';
import { ApDbResolverService } from '@/core/activitypub/ApDbResolverService.js';
import { ApResolverService } from '@/core/activitypub/ApResolverService.js';
import { assertionKeys, getEd25519Proof, verifyActivity } from '@/core/activitypub/misc/ed25519.js';
import { verifyMessageSignature } from '@/core/activitypub/misc/http-message-signatures.js';
import { MemoryKVCache } from '@/misc/cache.js';
import { StatusError } from '@/misc/status-error.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { JsonLdError, JsonLdService } from '@/core/activitypub/JsonLdService.js';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import { bindThis } from '@/decorators.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { CollapsedQueue } from '@/misc/collapsed-queue.js';
import { MiNote } from '@/models/Note.js';
import { MiMeta } from '@/models/Meta.js';
import { DI } from '@/di-symbols.js';
import { QueueLoggerService } from '../QueueLoggerService.js';
import type { InboxJobData } from '../types.js';

type UpdateInstanceJob = {
	latestRequestReceivedAt: Date,
	shouldUnsuspend: boolean,
};

const JSON_LD_VALIDATION_ERROR_NAME = 'jsonld.ValidationError';
const JSON_LD_VALIDATION_ERROR_MESSAGE = 'Safe mode validation error.';

export function createUnrecoverableJsonLdError(error: unknown): Bull.UnrecoverableError | null {
	if (error instanceof JsonLdError || (
		error instanceof Error &&
		error.name === JSON_LD_VALIDATION_ERROR_NAME &&
		error.message === JSON_LD_VALIDATION_ERROR_MESSAGE
	)) {
		return new Bull.UnrecoverableError(`skip: encountered a JSON-LD error while verifying signature: ${error}`);
	}

	return null;
}

@Injectable()
export class InboxProcessorService implements OnApplicationShutdown {
	private readonly proofKeys = new MemoryKVCache<Map<string, string>>(5 * 60 * 1000, 4096);
	private logger: Logger;
	private updateInstanceQueue: CollapsedQueue<MiNote['id'], UpdateInstanceJob>;

	constructor(
		@Inject(DI.meta)
		private meta: MiMeta,

		private utilityService: UtilityService,
		private apInboxService: ApInboxService,
		private federatedInstanceService: FederatedInstanceService,
		private fetchInstanceMetadataService: FetchInstanceMetadataService,
		private jsonLdService: JsonLdService,
		private apPersonService: ApPersonService,
		private apDbResolverService: ApDbResolverService,
		private apResolverService: ApResolverService,
		private instanceChart: InstanceChart,
		private apRequestChart: ApRequestChart,
		private federationChart: FederationChart,
		private queueLoggerService: QueueLoggerService,
	) {
		this.logger = this.queueLoggerService.logger.createSubLogger('inbox');
		this.updateInstanceQueue = new CollapsedQueue(process.env.NODE_ENV !== 'test' ? 60 * 1000 * 5 : 0, this.collapseUpdateInstanceJobs, this.performUpdateInstance);
	}

	@bindThis
	private async getActorKeys(actor: string) {
		const host = this.utilityService.extractDbHost(actor);
		if (this.utilityService.isSelfHost(host) || !this.utilityService.isFederationAllowedHost(host)) {
			throw new Bull.UnrecoverableError(`Blocked proof actor: ${host}`);
		}

		// Resolve the actor, never a URL supplied by the signature itself.
		return this.proofKeys.fetch(actor, async () => {
			const resolver = await this.apResolverService.createResolver();
			const person = await resolver.resolve(actor);
			if (!isActor(person) || person.id !== actor) return new Map<string, string>();
			return assertionKeys(person);
		});
	}

	@bindThis
	private async verifyProof(activity: IActivity): Promise<IActivity | null> {
		if (!getEd25519Proof(activity)) return null;
		const keys = await this.getActorKeys(getApId(activity.actor)).catch(error => {
			if (error instanceof Bull.UnrecoverableError) throw error;
			return null;
		});
		if (keys == null) return null;
		const verified = verifyActivity(activity, keys);
		if (verified === false) throw new Bull.UnrecoverableError('skip: invalid Ed25519 proof');
		return verified;
	}

	@bindThis
	private async verifyHttpSignature(signature: InboxJobData['signature'], actor: string, key: MiUserPublickey | null) {
		if (!('rfc9421' in signature)) {
			return key != null && httpSignature.verifySignature(signature, key.keyPem);
		}
		if (signature.algorithm !== 'ed25519' && key?.keyId === signature.keyId) {
			return verifyMessageSignature(signature, 'rsa-v1_5-sha256', key.keyPem);
		}
		if (signature.algorithm === 'rsa-v1_5-sha256') return false;
		const multikey = (await this.getActorKeys(actor)).get(signature.keyId);
		return multikey != null && verifyMessageSignature(signature, 'ed25519', multikey);
	}

	@bindThis
	public async process(job: Bull.Job<InboxJobData>): Promise<string> {
		const signature = job.data.signature;	// HTTP-signature
		let activity = job.data.activity;

		if (this.logger.isLevelEnabled('debug')) {
			const info = Object.assign({}, activity);
			delete info['@context'];
			this.logger.debug(JSON.stringify(info, null, 2));
		}

		const host = this.utilityService.toPuny(new URL(signature.keyId).hostname);

		if (!this.utilityService.isFederationAllowedHost(host)) {
			return `Blocked request: ${host}`;
		}

		const keyIdLower = signature.keyId.toLowerCase();
		if (keyIdLower.startsWith('acct:')) {
			return `Old keyId is no longer supported. ${keyIdLower}`;
		}

		{
			let userExistenceCheckApId: string | null = null;

			// 存在しないActorに対するActorのDeleteアクティビティは無視する。
			// actorとobjectが同じならばそれはActorに違いない
			if (isDelete(activity) && typeof activity.object === 'object' && (isActor(activity.object) || getApId(activity.actor) === getApId(activity.object))) {
				userExistenceCheckApId = getApId(activity.object);
			}

			if (userExistenceCheckApId != null) {
				const user = await this.apDbResolverService.getUserFromApId(userExistenceCheckApId);
				if (user == null) {
					return `skip: user not found for delete activity. ${getApId(userExistenceCheckApId)}`;
				}
			}
		}

		const verifiedActivity = await this.verifyProof(activity);
		const proofVerified = verifiedActivity != null;
		activity = verifiedActivity ?? activity;
		let authUser: {
			user: MiRemoteUser;
			key: MiUserPublickey | null;
		} | null = proofVerified || 'rfc9421' in signature ? null : await this.apDbResolverService.getAuthUserFromKeyId(signature.keyId);

		// keyIdでわからなければ、activity.actorを元にDBから取得 || activity.actorを元にリモートから取得
		if (authUser == null) {
			try {
				authUser = await this.apDbResolverService.getAuthUserFromApId(getApId(activity.actor));
			} catch (err) {
				// 対象が4xxならスキップ
				if (err instanceof StatusError) {
					if (!err.isRetryable) {
						throw new Bull.UnrecoverableError(`skip: Ignored deleted actors on both ends ${getApId(activity.actor)} - ${err.statusCode}`);
					}
					throw new Error(`Error in actor ${getApId(activity.actor)} - ${err.statusCode}`);
				}
			}
		}

		// それでもわからなければ終了
		if (authUser == null) {
			throw new Bull.UnrecoverableError(`skip: failed to resolve user ${getApId(activity.actor)}`);
		}

		if ((proofVerified || 'rfc9421' in signature) && (authUser.user.host == null || authUser.user.uri !== getApId(activity.actor))) {
			throw new Bull.UnrecoverableError('skip: signature actor mismatch');
		}

		if (!proofVerified && !('rfc9421' in signature) && authUser.key == null) {
			throw new Bull.UnrecoverableError(`skip: failed to resolve user publicKey ${getApId(activity.actor)}`);
		}

		// HTTP-Signatureの検証
		const httpSignatureValidated = !proofVerified && await this.verifyHttpSignature(signature, getApId(activity.actor), authUser.key);

		// また、signatureのsignerは、activity.actorと一致する必要がある
		if (!proofVerified && (!httpSignatureValidated || authUser.user.uri !== getApId(activity.actor))) {
			// 一致しなくても、でもLD-Signatureがありそうならそっちも見る
			const ldSignature = activity.signature;
			if (ldSignature) {
				if (ldSignature.type !== 'RsaSignature2017') {
					throw new Bull.UnrecoverableError(`skip: unsupported LD-signature type ${ldSignature.type}`);
				}

				// ldSignature.creator: https://example.oom/users/user#main-key
				// みたいになっててUserを引っ張れば公開キーも入ることを期待する
				if (ldSignature.creator) {
					const candicate = ldSignature.creator.replace(/#.*/, '');
					await this.apPersonService.resolvePerson(candicate).catch(() => null);
				}

				// keyIdからLD-Signatureのユーザーを取得
				authUser = await this.apDbResolverService.getAuthUserFromKeyId(ldSignature.creator);
				if (authUser == null) {
					throw new Bull.UnrecoverableError('skip: LD-Signatureのユーザーが取得できませんでした');
				}

				if (authUser.key == null) {
					throw new Bull.UnrecoverableError('skip: LD-SignatureのユーザーはpublicKeyを持っていませんでした');
				}

				const jsonLd = this.jsonLdService.use();

				delete activity.signature;
				try {
					activity = await jsonLd.compact(activity) as IActivity;
				} catch (error) {
					throw new Bull.UnrecoverableError(`skip: failed to compact activity: ${error}`);
				}
				try {
					jsonLd.checkForForbiddenDirectives(activity);
				} catch (error) {
					throw new Bull.UnrecoverableError(`skip: ${error}`);
				}

				if (this.logger.isLevelEnabled('debug')) {
					const compactedInfo = Object.assign({}, activity);
					delete compactedInfo['@context'];
					this.logger.debug(`compacted: ${JSON.stringify(compactedInfo, null, 2)}`);
				}

				activity.signature = ldSignature;

				jsonLd.freeze();

				// LD-Signature検証
				let verified;
				try {
					verified = await jsonLd.verifyRsaSignature2017(activity, authUser.key.keyPem);
					if (!verified) {
						throw new Bull.UnrecoverableError('skip: LD-Signatureの検証に失敗しました');
					}
				} catch (error) {
					const unrecoverableError = createUnrecoverableJsonLdError(error);
					if (unrecoverableError) throw unrecoverableError;
					throw error;
				}

				// もう一度actorチェック
				if (authUser.user.uri !== getApId(activity.actor)) {
					throw new Bull.UnrecoverableError(`skip: LD-Signature user(${authUser.user.uri}) !== activity.actor(${getApId(activity.actor)})`);
				}

				const ldHost = this.utilityService.extractDbHost(authUser.user.uri);
				if (!this.utilityService.isFederationAllowedHost(ldHost)) {
					throw new Bull.UnrecoverableError(`Blocked request: ${ldHost}`);
				}
			} else {
				throw new Bull.UnrecoverableError(`skip: http-signature verification failed and no LD-Signature. keyId=${signature.keyId}`);
			}
		}

		// activity.idがあればホストが署名者のホストであることを確認する
		if (typeof activity.id === 'string') {
			const signerHost = this.utilityService.extractDbHost(authUser.user.uri!);
			const activityIdHost = this.utilityService.extractDbHost(activity.id);
			if (signerHost !== activityIdHost) {
				throw new Bull.UnrecoverableError(`skip: signerHost(${signerHost}) !== activity.id host(${activityIdHost}`);
			}
		} else {
			throw new Bull.UnrecoverableError('skip: activity id is not a string');
		}

		this.apRequestChart.inbox();
		this.federationChart.inbox(authUser.user.host);

		// Update instance stats
		process.nextTick(async () => {
			const i = await (this.meta.enableStatsForFederatedInstances
				? this.federatedInstanceService.fetchOrRegister(authUser.user.host)
				: this.federatedInstanceService.fetch(authUser.user.host));

			if (i == null) return;

			this.updateInstanceQueue.enqueue(i.id, {
				latestRequestReceivedAt: new Date(),
				shouldUnsuspend: i.suspensionState === 'autoSuspendedForNotResponding',
			});

			if (this.meta.enableChartsForFederatedInstances) {
				this.instanceChart.requestReceived(i.host);
			}

			this.fetchInstanceMetadataService.fetchInstanceMetadata(i);
		});

		// アクティビティを処理
		try {
			const result = await this.apInboxService.performActivity(authUser.user, activity, undefined, { id: job.id!, timestamp: job.timestamp });
			if (result && !result.startsWith('ok')) {
				this.logger.warn(`inbox activity ignored (maybe): id=${activity.id} reason=${result}`);
				return result;
			}
		} catch (e) {
			if (e instanceof IdentifiableError) {
				switch (e.id) {
					case '689ee33f-f97c-479a-ac49-1b9f8140af99':
						return 'blocked notes with prohibited words';
					case '85ab9bd7-3a41-4530-959d-f07073900109':
						return 'actor has been suspended';
					case 'd450b8a9-48e4-4dab-ae36-f4db763fda7c': // invalid Note
						return e.message;
					case '9f466dab-c856-48cd-9e65-ff90ff750580':
						return 'note contains too many mentions';
					case '09d79f9e-64f1-4316-9cfa-e75c4d091574': // Instance is blocked
						return 'skip: blocked instance';
				}
			}
			throw e;
		}
		return 'ok';
	}

	@bindThis
	public collapseUpdateInstanceJobs(oldJob: UpdateInstanceJob, newJob: UpdateInstanceJob) {
		const latestRequestReceivedAt = oldJob.latestRequestReceivedAt < newJob.latestRequestReceivedAt
			? newJob.latestRequestReceivedAt
			: oldJob.latestRequestReceivedAt;
		const shouldUnsuspend = oldJob.shouldUnsuspend || newJob.shouldUnsuspend;
		return {
			latestRequestReceivedAt,
			shouldUnsuspend,
		};
	}

	@bindThis
	public async performUpdateInstance(id: string, job: UpdateInstanceJob) {
		await this.federatedInstanceService.update(id, {
			latestRequestReceivedAt: new Date(),
			isNotResponding: false,
			// もしサーバーが死んでるために配信が止まっていた場合には自動的に復活させてあげる
			suspensionState: job.shouldUnsuspend ? 'none' : undefined,
		});
	}

	@bindThis
	public async dispose(): Promise<void> {
		this.proofKeys.dispose();
		await this.updateInstanceQueue.performAllNow();
	}

	@bindThis
	async onApplicationShutdown(signal?: string) {
		await this.dispose();
	}
}
