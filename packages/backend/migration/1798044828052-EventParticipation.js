/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EventParticipation1798044828052 {
	name = 'EventParticipation1798044828052'

	async up(queryRunner) {
		await queryRunner.query(`CREATE TABLE "event_participation" ("id" character varying(32) NOT NULL, "eventId" character varying(32) NOT NULL, "userId" character varying(32) NOT NULL, "status" character varying(16) NOT NULL, "reminder" character varying(16) NOT NULL DEFAULT 'hour', "nextReminderAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_dad6ba1ce561d80b835e3556750" PRIMARY KEY ("id")); COMMENT ON COLUMN "event_participation"."eventId" IS 'The event ID.'; COMMENT ON COLUMN "event_participation"."userId" IS 'The participant user ID.'; COMMENT ON COLUMN "event_participation"."status" IS 'The participation status: going, interested.'; COMMENT ON COLUMN "event_participation"."reminder" IS 'When to remind the participant: none, start, hour, both.'`);
		await queryRunner.query(`CREATE INDEX "IDX_7f8c3f24f237bce73c83244034" ON "event_participation"  ("userId") `);
		await queryRunner.query(`CREATE INDEX "IDX_df88487592b807d50ce00ea98e" ON "event_participation"  ("nextReminderAt") `);
		await queryRunner.query(`CREATE UNIQUE INDEX "IDX_9f7a8f6a8bd48f506dcbe42f99" ON "event_participation"  ("eventId", "userId") `);
		await queryRunner.query(`ALTER TABLE "event" ADD "isAllDay" boolean NOT NULL DEFAULT false`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."isAllDay" IS 'Whether the Event lasts all day.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "isOnline" boolean NOT NULL DEFAULT false`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."isOnline" IS 'Whether the Event is held online.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "place" character varying(256)`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."place" IS 'Where the Event is held.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "imageId" character varying(32)`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."imageId" IS 'The ID of the image DriveFile.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "capacity" integer`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."capacity" IS 'The maximum number of participants.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "isCancelled" boolean NOT NULL DEFAULT false`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."isCancelled" IS 'Whether the Event has been cancelled by the host.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD "isListed" boolean NOT NULL DEFAULT true`);
		await queryRunner.query(`COMMENT ON COLUMN "event"."isListed" IS 'Whether the Event is shown in the event list of the server.'`);
		await queryRunner.query(`ALTER TABLE "event" ADD CONSTRAINT "FK_66f2fc2fdf2751fd00dbb7bc5a6" FOREIGN KEY ("imageId") REFERENCES "drive_file"("id") ON DELETE SET NULL ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "event_participation" ADD CONSTRAINT "FK_f30c26df0e032cbe0b2e2eee909" FOREIGN KEY ("eventId") REFERENCES "event"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "event_participation" ADD CONSTRAINT "FK_7f8c3f24f237bce73c832440340" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "event_participation" DROP CONSTRAINT "FK_7f8c3f24f237bce73c832440340"`);
		await queryRunner.query(`ALTER TABLE "event_participation" DROP CONSTRAINT "FK_f30c26df0e032cbe0b2e2eee909"`);
		await queryRunner.query(`ALTER TABLE "event" DROP CONSTRAINT "FK_66f2fc2fdf2751fd00dbb7bc5a6"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "isListed"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "isCancelled"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "capacity"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "imageId"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "place"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "isOnline"`);
		await queryRunner.query(`ALTER TABLE "event" DROP COLUMN "isAllDay"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_9f7a8f6a8bd48f506dcbe42f99"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_df88487592b807d50ce00ea98e"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_7f8c3f24f237bce73c83244034"`);
		await queryRunner.query(`DROP TABLE "event_participation"`);
	}
}
