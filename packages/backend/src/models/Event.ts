/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { PrimaryColumn, Entity, Index, JoinColumn, Column, ManyToOne } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';
import { MiChannel } from './Channel.js';
import { MiDriveFile } from './DriveFile.js';

@Entity('event')
export class MiEvent {
	@PrimaryColumn(id())
	public id: string;

	@Index('IDX_event_uri', { unique: true })
	@Column('varchar', {
		length: 512,
		nullable: true,
		comment: 'The URI of the Event. it will be null when the event is local.',
	})
	public uri: string | null;

	@Column('integer', {
		nullable: true,
		comment: 'The number of participants reported by the remote server.',
	})
	public remoteGoingCount: number | null;

	@Column('varchar', {
		length: 128,
		comment: 'The title of the Event.',
	})
	public title: string;

	@Index()
	@Column('timestamp with time zone', {
		comment: 'The start time of the Event.',
	})
	public startAt: Date;

	@Column('timestamp with time zone', {
		nullable: true,
		comment: 'The end time of the Event.',
	})
	public endAt: Date | null;

	@Column('boolean', {
		default: false,
		comment: 'Whether the Event lasts all day.',
	})
	public isAllDay: boolean;

	@Column('boolean', {
		default: false,
		comment: 'Whether the Event is held online.',
	})
	public isOnline: boolean;

	@Column('varchar', {
		length: 256,
		nullable: true,
		comment: 'Where the Event is held.',
	})
	public place: string | null;

	@Column('varchar', {
		length: 2048,
		nullable: true,
		comment: 'The description of the Event.',
	})
	public description: string | null;

	@Column('varchar', {
		length: 512,
		nullable: true,
		comment: 'The URL of the Event.',
	})
	public url: string | null;

	@Column('varchar', {
		length: 7,
		nullable: true,
		comment: 'The display color of the Event.',
	})
	public color: string | null;

	@Column('varchar', {
		array: true,
		length: 128,
		default: '{}',
		comment: 'Tags for the Event.',
	})
	public tags: string[];

	@Column({
		...id(),
		nullable: true,
		comment: 'The ID of the image DriveFile.',
	})
	public imageId: MiDriveFile['id'] | null;

	@ManyToOne(() => MiDriveFile, {
		onDelete: 'SET NULL',
	})
	@JoinColumn()
	public image: MiDriveFile | null;

	@Column('integer', {
		nullable: true,
		comment: 'The maximum number of participants.',
	})
	public capacity: number | null;

	@Column('boolean', {
		default: false,
		comment: 'Whether the Event has been cancelled by the host.',
	})
	public isCancelled: boolean;

	@Column('boolean', {
		default: true,
		comment: 'Whether the Event is shown in the event list of the server.',
	})
	public isListed: boolean;

	@Column('boolean', {
		default: false,
		comment: 'Whether the Event is not federated.',
	})
	public localOnly: boolean;

	@Index()
	@Column({
		...id(),
		comment: 'The creator user ID.',
	})
	public createdById: MiUser['id'];

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn({ name: 'createdById' })
	public createdBy: MiUser | null;

	@Index()
	@Column('varchar', {
		length: 16,
		default: 'pending',
		comment: 'The approval status: pending, approved, rejected.',
	})
	public status: 'pending' | 'approved' | 'rejected';

	@Column({
		...id(),
		nullable: true,
		comment: 'The approver/rejector user ID.',
	})
	public approvedById: MiUser['id'] | null;

	@ManyToOne(() => MiUser, {
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'approvedById' })
	public approvedBy: MiUser | null;

	@Index()
	@Column({
		...id(),
		nullable: true,
		comment: 'The linked channel ID.',
	})
	public channelId: MiChannel['id'] | null;

	@ManyToOne(() => MiChannel, {
		onDelete: 'SET NULL',
	})
	@JoinColumn()
	public channel: MiChannel | null;

	@Column('timestamp with time zone', {
		comment: 'The created date of the Event.',
	})
	public createdAt: Date;

	@Column('timestamp with time zone', {
		comment: 'The updated date of the Event.',
	})
	public updatedAt: Date;
}
