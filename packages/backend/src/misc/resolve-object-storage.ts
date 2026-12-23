/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { envOption } from '@/env.js';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/Meta.js';

/**
 * Object storage settings that are actually used for drive files.
 * Managed (hosted) instances set object storage in the config file instead of the admin meta,
 * so anything that reports or uses object storage must resolve it here rather than reading meta directly.
 */
export function resolveObjectStorage(config: Config, meta: MiMeta): NonNullable<Config['objectStorage']> | MiMeta {
	return (envOption.managed && config.objectStorage?.useObjectStorage) ? config.objectStorage : meta;
}
