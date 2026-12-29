/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { loadConfig } from '@/config.js';
import { QueryService } from '@/core/QueryService.js';
import type { MiMeta } from '@/models/_.js';

describe('QueryService.generateBlockedHostQueryForNote', () => {
	const { db } = loadConfig();
	const source = new DataSource({
		type: 'postgres', host: db.host, port: db.port, username: db.user, password: db.pass, database: db.db,
	});

	beforeAll(async () => {
		await source.initialize();
	});

	afterAll(async () => {
		await source.destroy();
	});

	function query(blockedHosts: string[], excludeAuthor = false) {
		const service = new QueryService(mock(), mock(), mock(), mock(), mock(), mock(), mock(), mock<MiMeta>({ blockedHosts }), mock());
		// 全行を同じ SQL で評価する。テスト用 DB のテーブルには触れない。
		const rows = `(SELECT * FROM (VALUES
			(1, 1, NULL, NULL, NULL, NULL, NULL),
			(2, 1, 'BLOCKED.test', NULL, NULL, NULL, NULL),
			(3, 1, 'ok.test', 2, 'a.b.blocked.test', NULL, NULL),
			(4, 1, 'ok.test', NULL, NULL, 2, 'other.test'),
			(5, 1, 'notblocked.test', NULL, NULL, NULL, NULL),
			(6, 1, 'blocked.test', 1, 'blocked.test', 1, 'blocked.test'),
			(7, 1, 'blocked.test', 2, 'blocked.test', NULL, NULL)
		) AS sample(id, userId, userHost, replyUserId, replyUserHost, renoteUserId, renoteUserHost))`;
		const q = source.createQueryBuilder().select('note.id', 'id').from(rows, 'note').orderBy('note.id');
		service.generateBlockedHostQueryForNote(q, excludeAuthor);
		return q;
	}

	test('binds one array for all host columns and preserves domain and subdomain matching', async () => {
		const q = query(['blocked.test', 'other.test']);
		const [sql, parameters] = q.getQueryAndParameters();
		expect(parameters).toEqual([['blocked.test', '%.blocked.test', 'other.test', '%.other.test']]);
		expect(sql.match(/NOT ILIKE ALL\(\(SELECT /g)).toHaveLength(3);
		expect(await q.getRawMany()).toEqual([{ id: 1 }, { id: 5 }]);
	});

	test('exempting the author still excludes replies and renotes of other blocked users', async () => {
		const q = query(['blocked.test', 'other.test'], true);
		expect(await q.getRawMany()).toEqual([{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }]);
	});

	test('an empty list needs no array or pattern matching', async () => {
		const q = query([]);
		expect(q.getSql()).not.toContain('ILIKE');
		expect(await q.getRawMany()).toHaveLength(7);
	});
});
