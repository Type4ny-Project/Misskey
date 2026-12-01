/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { markRaw } from 'vue';
import { Pizzax } from '@/lib/pizzax.js';

export type CallsParticipantVolumeStore = Pizzax<{
	participantVolumes: {
		where: 'account';
		default: Record<string, number>;
	};
}>;

let callsParticipantVolumeStore: CallsParticipantVolumeStore | null = null;

export function getCallsParticipantVolumeStore(): CallsParticipantVolumeStore {
	if (callsParticipantVolumeStore != null) return callsParticipantVolumeStore;

	callsParticipantVolumeStore = markRaw(new Pizzax('calls', {
		participantVolumes: {
			where: 'account',
			default: {} as Record<string, number>,
		},
	}));
	return callsParticipantVolumeStore;
}
