/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import type { Config } from '@/config.js';
import { IdService } from '@/core/IdService.js';

describe('IdService.genMin', () => {
	const methods = ['aid', 'aidx', 'meid', 'meidg', 'ulid', 'objectid'] as const;
	const start = new Date(2025, 0, 1, 0, 0, 0, 0).getTime();
	const end = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();

	test.each(methods)('%s は境界時刻を含み、直前と翌年のIDを分ける', method => {
		const idService = new IdService({ id: method } as Config);
		const startMin = idService.genMin(start);
		const endMin = idService.genMin(end);
		const lastMs = idService.gen(end - 1);
		const generated = idService.gen(start);

		expect(idService.parse(startMin).date.getTime()).toBe(start);
		expect(startMin <= generated).toBe(true);
		expect(startMin > idService.gen(start - 1)).toBe(true);
		expect(endMin > lastMs).toBe(true);
	});
});
