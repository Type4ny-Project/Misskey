/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { i18n } from '@/i18n.js';

export function getEventStatusLabel(status: Misskey.entities.Event['status']): string {
	switch (status) {
		case 'approved': return i18n.ts._events.published;
		case 'rejected': return i18n.ts._events.hidden;
		case 'pending': return i18n.ts._events.pending;
	}
}
