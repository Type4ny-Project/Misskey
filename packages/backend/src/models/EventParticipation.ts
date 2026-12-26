/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { PrimaryColumn, Entity, Index, JoinColumn, Column, ManyToOne } from 'typeorm';
import { eventParticipationStatuses, eventReminders } from '@/types.js';
import { id } from './util/id.js';
import { MiUser } from './User.js';
import { MiEvent } from './Event.js';

@Entity('event_participation')
@Index(['eventId', 'userId'], { unique: true })
export class MiEventParticipation {
	@PrimaryColumn(id())
	public id: string;

	@Column({
		...id(),
		comment: 'The event ID.',
	})
	public eventId: MiEvent['id'];

	@ManyToOne(() => MiEvent, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public event: MiEvent | null;

	@Index()
	@Column({
		...id(),
		comment: 'The participant user ID.',
	})
	public userId: MiUser['id'];

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public user: MiUser | null;

	@Column('varchar', {
		length: 16,
		comment: 'The participation status: going, interested.',
	})
	public status: typeof eventParticipationStatuses[number];

	@Column('varchar', {
		length: 16,
		default: 'hour',
		comment: 'When to remind the participant: none, start, hour, both.',
	})
	public reminder: typeof eventReminders[number];

	/** 次に開催を知らせる日時。知らせるものが残っていなければnull */
	@Index()
	@Column('timestamp with time zone', {
		nullable: true,
	})
	public nextReminderAt: Date | null;
}
