/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isConcurrentIndexMigrationEnabled } from './js/migration-config.js';

const concurrently = isConcurrentIndexMigrationEnabled() ? ' CONCURRENTLY' : '';

export class ReactionUserPagination1797367975034 {
	name = 'ReactionUserPagination1797367975034';
	transaction = concurrently ? false : undefined;

	async up(queryRunner) {
		await queryRunner.query(`CREATE INDEX${concurrently} "IDX_note_reaction_userId_id" ON "note_reaction" ("userId", "id")`);
		await queryRunner.query(`DROP INDEX${concurrently} IF EXISTS "IDX_13761f64257f40c5636d0ff95e"`);
	}

	async down(queryRunner) {
		// TypeORM は migration:revert では transaction = false でもトランザクションを開始する。
		const mode = queryRunner.isTransactionActive ? '' : concurrently;
		await queryRunner.query(`CREATE INDEX${mode} "IDX_13761f64257f40c5636d0ff95e" ON "note_reaction" ("userId")`);
		await queryRunner.query(`DROP INDEX${mode} IF EXISTS "IDX_note_reaction_userId_id"`);
	}
}
