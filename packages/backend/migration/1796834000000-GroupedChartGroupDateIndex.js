/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const isConcurrentIndexMigrationEnabled = process.env.MISSKEY_MIGRATION_CREATE_INDEX_CONCURRENTLY === '1';

const GROUPED_CHART_TABLES = [
	'__chart__instance',
	'__chart_day__instance',
	'__chart__per_user_notes',
	'__chart_day__per_user_notes',
	'__chart__per_user_pv',
	'__chart_day__per_user_pv',
	'__chart__per_user_reaction',
	'__chart_day__per_user_reaction',
	'__chart__per_user_following',
	'__chart_day__per_user_following',
	'__chart__per_user_drive',
	'__chart_day__per_user_drive',
];

export class GroupedChartGroupDateIndex1796834000000 {
	name = 'GroupedChartGroupDateIndex1796834000000';
	transaction = isConcurrentIndexMigrationEnabled ? false : undefined;

	async up(queryRunner) {
		const concurrently = isConcurrentIndexMigrationEnabled ? ' CONCURRENTLY' : '';
		for (const table of GROUPED_CHART_TABLES) {
			await queryRunner.query(`CREATE INDEX${concurrently} IF NOT EXISTS "IDX_${table}_group_date" ON "${table}" ("group", "date")`);
		}
	}

	async down(queryRunner) {
		const concurrently = isConcurrentIndexMigrationEnabled ? ' CONCURRENTLY' : '';
		for (const table of GROUPED_CHART_TABLES) {
			await queryRunner.query(`DROP INDEX${concurrently} IF EXISTS "IDX_${table}_group_date"`);
		}
	}
}
