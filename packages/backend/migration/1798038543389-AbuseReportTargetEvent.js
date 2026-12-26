/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class AbuseReportTargetEvent1798038543389 {
	name = 'AbuseReportTargetEvent1798038543389'

	async up(queryRunner) {
		await queryRunner.query('ALTER TABLE "abuse_user_report" ADD "targetEventId" character varying(32)');
		await queryRunner.query('CREATE INDEX "IDX_05ee2f3d746e08af9438d2a1c4" ON "abuse_user_report" ("targetEventId")');
		await queryRunner.query('ALTER TABLE "abuse_user_report" ADD CONSTRAINT "FK_05ee2f3d746e08af9438d2a1c4c" FOREIGN KEY ("targetEventId") REFERENCES "event"("id") ON DELETE SET NULL ON UPDATE NO ACTION');
	}

	async down(queryRunner) {
		await queryRunner.query('ALTER TABLE "abuse_user_report" DROP CONSTRAINT "FK_05ee2f3d746e08af9438d2a1c4c"');
		await queryRunner.query('DROP INDEX "public"."IDX_05ee2f3d746e08af9438d2a1c4"');
		await queryRunner.query('ALTER TABLE "abuse_user_report" DROP COLUMN "targetEventId"');
	}
}
