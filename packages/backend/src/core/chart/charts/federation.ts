/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable, Inject } from '@nestjs/common';
import { DataSource } from 'typeorm';
import * as Redis from 'ioredis';
import type { FollowingsRepository, InstancesRepository, MiMeta } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { acquireChartInsertLock } from '@/misc/distributed-lock.js';
import Chart from '../core.js';
import { ChartLoggerService } from '../ChartLoggerService.js';
import { name, schema } from './entities/federation.js';
import type { KVs } from '../core.js';

/**
 * フェデレーションに関するチャート
 */
@Injectable()
export default class FederationChart extends Chart<typeof schema> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		private chartLoggerService: ChartLoggerService,
	) {
		super(db, (k) => acquireChartInsertLock(redisClient, k), chartLoggerService.logger, name, schema);
	}

	protected async tickMajor(): Promise<Partial<KVs<typeof schema>>> {
		return {
		};
	}

	protected async tickMinor(): Promise<Partial<KVs<typeof schema>>> {
		const blocked = this.meta.blockedHosts.flatMap(x => [x, `%.${x}`]);

		// Deduplicate hosts first (index-only scan on following.followeeHost / followerHost)
		// before evaluating NOT ILIKE ALL(blocked) and suspended host exclusions so the filter
		// runs once per unique host instead of once per following row.
		const [row] = await this.db.query<{
			sub: number;
			pub: number;
			pubsub: number;
			subActive: number;
			pubActive: number;
		}[]>(
			`WITH
			suspended_hosts AS MATERIALIZED (
				SELECT "host" FROM "instance" WHERE "suspensionState" != 'none'
			),
			raw_sub_hosts AS MATERIALIZED (
				SELECT DISTINCT "followeeHost" AS "host" FROM "following" WHERE "followeeHost" IS NOT NULL
			),
			raw_pub_hosts AS MATERIALIZED (
				SELECT DISTINCT "followerHost" AS "host" FROM "following" WHERE "followerHost" IS NOT NULL
			),
			sub_hosts AS MATERIALIZED (
				SELECT h."host" FROM raw_sub_hosts h
				WHERE (cardinality($1::text[]) = 0 OR h."host" NOT ILIKE ALL($1::text[]))
					AND NOT EXISTS (SELECT 1 FROM suspended_hosts s WHERE s."host" = h."host")
			),
			pub_hosts AS MATERIALIZED (
				SELECT h."host" FROM raw_pub_hosts h
				WHERE (cardinality($1::text[]) = 0 OR h."host" NOT ILIKE ALL($1::text[]))
					AND NOT EXISTS (SELECT 1 FROM suspended_hosts s WHERE s."host" = h."host")
			)
			SELECT
				(SELECT COUNT(*)::int FROM sub_hosts) AS "sub",
				(SELECT COUNT(*)::int FROM pub_hosts) AS "pub",
				(SELECT COUNT(*)::int FROM sub_hosts s INNER JOIN pub_hosts p ON p."host" = s."host") AS "pubsub",
				(SELECT COUNT(*)::int FROM "instance" i INNER JOIN sub_hosts s ON s."host" = i."host" WHERE i."suspensionState" = 'none' AND i."isNotResponding" = false) AS "subActive",
				(SELECT COUNT(*)::int FROM "instance" i INNER JOIN pub_hosts p ON p."host" = i."host" WHERE i."suspensionState" = 'none' AND i."isNotResponding" = false) AS "pubActive"`,
			[blocked],
		);

		return {
			'sub': Number(row?.sub ?? 0),
			'pub': Number(row?.pub ?? 0),
			'pubsub': Number(row?.pubsub ?? 0),
			'subActive': Number(row?.subActive ?? 0),
			'pubActive': Number(row?.pubActive ?? 0),
		};
	}

	@bindThis
	public async deliverd(host: string, succeeded: boolean): Promise<void> {
		await this.commit(succeeded ? {
			'deliveredInstances': [host],
		} : {
			'stalled': [host],
		});
	}

	@bindThis
	public async inbox(host: string): Promise<void> {
		await this.commit({
			'inboxInstances': [host],
		});
	}
}
