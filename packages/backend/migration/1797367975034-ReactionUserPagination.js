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
		const [index] = await queryRunner.query(`
			SELECT indisvalid, pg_get_indexdef(indexrelid) AS definition
			FROM pg_index WHERE indexrelid = to_regclass('public."IDX_note_reaction_userId_id"')
		`);
		if (index && index.definition !== 'CREATE INDEX "IDX_note_reaction_userId_id" ON public.note_reaction USING btree ("userId", id)') {
			throw new Error('Unexpected index definition: IDX_note_reaction_userId_id');
		}
		if (!index?.indisvalid) {
			if (index) await queryRunner.query(`DROP INDEX${concurrently} "IDX_note_reaction_userId_id"`);
			await queryRunner.query(`CREATE INDEX${concurrently} "IDX_note_reaction_userId_id" ON "note_reaction" ("userId", "id")`);
		}
		await queryRunner.query(`DROP INDEX${concurrently} IF EXISTS "IDX_13761f64257f40c5636d0ff95e"`);
	}

	async down(queryRunner) {
		// TypeORM は migration:revert では transaction = false でもトランザクションを開始する。
		const mode = queryRunner.isTransactionActive ? '' : concurrently;
		await queryRunner.query(`CREATE INDEX${mode} "IDX_13761f64257f40c5636d0ff95e" ON "note_reaction" ("userId")`);
		await queryRunner.query(`DROP INDEX${mode} IF EXISTS "IDX_note_reaction_userId_id"`);
	}
}
