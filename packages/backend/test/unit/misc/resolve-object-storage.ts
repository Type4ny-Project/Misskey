/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test } from 'vitest';
import { envOption } from '@/env.js';
import { resolveObjectStorage } from '@/misc/resolve-object-storage.js';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/Meta.js';

describe('misc:resolveObjectStorage', () => {
	const originalManaged = envOption.managed;
	const meta = { useObjectStorage: false, objectStorageBaseUrl: null } as unknown as MiMeta;
	const managedStorage = { useObjectStorage: true, objectStorageBaseUrl: 'https://files.example.com' };
	const config = { objectStorage: managedStorage } as unknown as Config;

	afterEach(() => {
		envOption.managed = originalManaged;
	});

	test('uses the config object storage on managed instances', () => {
		envOption.managed = true;
		expect(resolveObjectStorage(config, meta)).toBe(managedStorage);
	});

	test('uses meta when the instance is not managed', () => {
		envOption.managed = false;
		expect(resolveObjectStorage(config, meta)).toBe(meta);
	});

	test('uses meta when the config does not enable object storage', () => {
		envOption.managed = true;
		const disabled = { objectStorage: { useObjectStorage: false } } as unknown as Config;
		expect(resolveObjectStorage(disabled, meta)).toBe(meta);
	});
});
