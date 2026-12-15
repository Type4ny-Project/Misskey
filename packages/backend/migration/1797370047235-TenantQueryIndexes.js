/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isConcurrentIndexMigrationEnabled } from './js/migration-config.js';

// migration:generate の差分を pg_get_indexdef の形式にそろえ、再実行時にも定義を照合する。
const previous = [
	['IDX_37bb9a1b4585f8a3beb24c62d6', 'drive_file USING btree (md5)'],
	['IDX_fa99d777623947a5b05f394cae', '"user" USING btree (tags)'],
];

const next = [
	['IDX_drive_file_md5_userId', 'drive_file USING btree (md5, "userId")'],
	['IDX_drive_file_userId_size_stored', 'drive_file USING btree ("userId", size) WHERE ("isLink" = false)'],
	['IDX_USER_TAGS', '"user" USING gin (tags)'],
	['IDX_user_local_id', '"user" USING btree (id) WHERE (host IS NULL)'],
	['IDX_user_profile_email', 'user_profile USING btree (email) WHERE (email IS NOT NULL)'],
	['IDX_note_user_media', `note USING btree ("userId", id) WHERE ("fileIds" <> '{}'::character varying[])`],
	['IDX_note_local_public_timeline', `note USING btree (id) WHERE (("userHost" IS NULL) AND ("channelId" IS NULL) AND (visibility = 'public'::note_visibility_enum))`],
	['IDX_following_notify_followee', 'following USING btree ("followeeId") WHERE (notify IS NOT NULL)'],
	// varchar_pattern_ops は TypeORM の @Index で指定できない。
	['IDX_hashtag_name_pattern', 'hashtag USING btree (name varchar_pattern_ops)'],
];

async function replaceIndexes(queryRunner, create, remove) {
	// migration:revert は transaction = false でもトランザクション内で実行されることがある。
	const mode = isConcurrentIndexMigrationEnabled() && !queryRunner.isTransactionActive ? ' CONCURRENTLY' : '';
	const rows = await queryRunner.query(`
		SELECT c.relname, i.indisvalid, pg_get_indexdef(i.indexrelid) AS definition
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
	`, [[...create, ...remove].map(([name]) => name)]);
	const existing = new Map(rows.map(row => [row.relname, row]));

	for (const [name, definition] of [...create, ...remove]) {
		const index = existing.get(name);
		if (index && index.definition !== `CREATE INDEX "${name}" ON public.${definition}`) {
			throw new Error(`Unexpected index definition: ${name}`);
		}
	}

	for (const [name, definition] of create) {
		const index = existing.get(name);
		if (index?.indisvalid) continue;
		// CREATE INDEX CONCURRENTLY が中断されると無効な索引が残る。
		if (index) await queryRunner.query(`DROP INDEX${mode} public."${name}"`);
		await queryRunner.query(`CREATE INDEX${mode} "${name}" ON public.${definition}`);
	}

	for (const [name] of remove) {
		if (existing.has(name)) await queryRunner.query(`DROP INDEX${mode} public."${name}"`);
	}
}

export class TenantQueryIndexes1797370047235 {
	name = 'TenantQueryIndexes1797370047235';
	transaction = isConcurrentIndexMigrationEnabled() ? false : undefined;

	async up(queryRunner) {
		await replaceIndexes(queryRunner, next, previous);
	}

	async down(queryRunner) {
		await replaceIndexes(queryRunner, previous, next);
	}
}
