/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EventBlockedHosts1798112000000 {
	name = 'EventBlockedHosts1798112000000'

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "meta" ADD "eventBlockedHosts" character varying(1024) array NOT NULL DEFAULT '{}'`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "eventBlockedHosts"`);
	}
}
