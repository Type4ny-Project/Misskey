/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EventLocalOnly1798160000000 {
	name = 'EventLocalOnly1798160000000'

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "event" ADD "localOnly" boolean NOT NULL DEFAULT false`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."localOnly" IS 'Whether the Event is not federated.'`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "localOnly"`);
	}
}
