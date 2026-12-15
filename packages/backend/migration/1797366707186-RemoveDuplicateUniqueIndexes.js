/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Only indexes from the migrated schema of active chart entities and user.token.
const indexes = [
	['user', 'IDX_a854e557b1b14814750c7c7b0c', 'token'],
	['__chart__active_users', 'IDX_0ad37b7ef50f4ddc84363d7ccc', 'date'],
	['__chart_day__active_users', 'IDX_d5954f3df5e5e3bdfc3c03f390', 'date'],
	['__chart__ap_request', 'IDX_e56f4beac5746d44bc3e19c80d', 'date'],
	['__chart_day__ap_request', 'IDX_a848f66d6cec11980a5dd59582', 'date'],
	['__chart__drive', 'IDX_13565815f618a1ff53886c5b28', 'date'],
	['__chart_day__drive', 'IDX_0b60ebb3aa0065f10b0616c117', 'date'],
	['__chart__federation', 'IDX_36cb699c49580d4e6c2e6159f9', 'date'],
	['__chart_day__federation', 'IDX_617a8fe225a6e701d89e02d2c7', 'date'],
	['__chart__notes', 'IDX_42eb716a37d381cdf566192b2b', 'date'],
	['__chart_day__notes', 'IDX_1a527b423ad0858a1af5a056d4', 'date'],
	['__chart__users', 'IDX_845254b3eaf708ae8a6cac3026', 'date'],
	['__chart_day__users', 'IDX_cad6e07c20037f31cdba8a350c', 'date'],
	['__chart__instance', 'IDX_39ee857ab2f23493037c6b6631', 'date, "group"'],
	['__chart_day__instance', 'IDX_fea7c0278325a1a2492f2d6acb', 'date, "group"'],
	['__chart__per_user_drive', 'IDX_30bf67687f483ace115c5ca642', 'date, "group"'],
	['__chart_day__per_user_drive', 'IDX_62aa5047b5aec92524f24c701d', 'date, "group"'],
	['__chart__per_user_following', 'IDX_b77d4dd9562c3a899d9a286fcd', 'date, "group"'],
	['__chart_day__per_user_following', 'IDX_e4849a3231f38281280ea4c0ee', 'date, "group"'],
	['__chart__per_user_notes', 'IDX_5048e9daccbbbc6d567bb142d3', 'date, "group"'],
	['__chart_day__per_user_notes', 'IDX_c5545d4b31cdc684034e33b81c', 'date, "group"'],
	['__chart__per_user_pv', 'IDX_f2a56da57921ca8439f45c1d95', 'date, "group"'],
	['__chart_day__per_user_pv', 'IDX_f221e45cfac5bea0ce0f3149fb', 'date, "group"'],
	['__chart__per_user_reaction', 'IDX_229a41ad465f9205f1f5703291', 'date, "group"'],
	['__chart_day__per_user_reaction', 'IDX_d54b653660d808b118e36c184c', 'date, "group"'],
];

export class RemoveDuplicateUniqueIndexes1797366707186 {
	name = 'RemoveDuplicateUniqueIndexes1797366707186';

	async up(queryRunner) {
		for (const [table, index, columns] of indexes) {
			// Compare both definitions, including key order, predicates, opclasses and INCLUDE columns.
			const [duplicate] = await queryRunner.query(`
				SELECT format('%I.%I', current_schema(), idx.relname) AS qualified
				FROM pg_class idx
				JOIN pg_index i ON i.indexrelid = idx.oid
				JOIN pg_constraint c ON c.conrelid = i.indrelid AND c.contype = 'u'
				JOIN pg_index backing ON backing.indexrelid = c.conindid
				JOIN pg_class uq ON uq.oid = backing.indexrelid
				WHERE idx.relnamespace = current_schema()::regnamespace AND idx.relname = $2
					AND i.indisvalid AND NOT i.indisreplident AND NOT i.indisclustered
					AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = idx.oid)
					AND backing.indisvalid AND backing.indimmediate
					AND pg_get_indexdef(idx.oid) = format('CREATE UNIQUE INDEX %I ON %I.%I USING btree (%s)', idx.relname, current_schema(), $1::text, $3::text)
					AND pg_get_indexdef(uq.oid) = format('CREATE UNIQUE INDEX %I ON %I.%I USING btree (%s)', uq.relname, current_schema(), $1::text, $3::text)
			`, [table, index, columns]);
			if (duplicate) {
				await queryRunner.query(`DROP INDEX ${duplicate.qualified}`);
			}
		}
	}

	async down(queryRunner) {
		for (const [table, index, columns] of indexes) {
			await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${index}" ON "${table}" (${columns})`);
		}
	}
}
