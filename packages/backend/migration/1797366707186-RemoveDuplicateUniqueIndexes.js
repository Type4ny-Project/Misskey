/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DefaultNamingStrategy } from 'typeorm';

// migration:generate の差分に含まれるチャートだけを対象にする。
// 将来追加されるチャートを巻き込まないよう、現在の EntitySchema は参照しない。
const charts = ['active_users', 'ap_request', 'drive', 'federation', 'notes', 'users'];
const groupedCharts = ['instance', 'per_user_drive', 'per_user_following', 'per_user_notes', 'per_user_pv', 'per_user_reaction'];
const naming = new DefaultNamingStrategy();

function* indexes() {
	yield ['user', naming.indexName('user', ['token']), 'token'];
	for (const prefix of ['__chart__', '__chart_day__']) {
		for (const name of charts) {
			const table = prefix + name;
			yield [table, naming.indexName(table, ['date']), 'date'];
		}
		for (const name of groupedCharts) {
			const table = prefix + name;
			yield [table, naming.indexName(table, ['date', 'group']), 'date, "group"'];
		}
	}
}

export class RemoveDuplicateUniqueIndexes1797366707186 {
	name = 'RemoveDuplicateUniqueIndexes1797366707186';

	async up(queryRunner) {
		for (const [table, index, columns] of indexes()) {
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
		for (const [table, index, columns] of indexes()) {
			await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${index}" ON "${table}" (${columns})`);
		}
	}
}
