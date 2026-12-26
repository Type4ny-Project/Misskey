/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import { EventParticipationService } from '@/core/EventParticipationService.js';

@Injectable()
export class SendEventRemindersProcessorService {
	constructor(
		private eventParticipationService: EventParticipationService,
	) {
	}

	@bindThis
	public async process(): Promise<void> {
		await this.eventParticipationService.sendDueReminders();
	}
}
