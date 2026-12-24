/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EventFederation1798099200000 {
	name = 'EventFederation1798099200000'

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "event" ADD "uri" character varying(512)`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."uri" IS 'The URI of the Event. it will be null when the event is local.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "remoteGoingCount" integer`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."remoteGoingCount" IS 'The number of participants reported by the remote server.'`);
		await queryRunner.query(`CREATE UNIQUE INDEX "IDX_event_uri" ON "event" ("uri")`);
	}

	async down(queryRunner) {
		await queryRunner.query(`DROP INDEX "public"."IDX_event_uri"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "remoteGoingCount"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "uri"`);
	}
}
