/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class FollowRequestsOnlyFromFollowing1796620133702 {
    name = 'FollowRequestsOnlyFromFollowing1796620133702';

    /**
     * @param {QueryRunner} queryRunner
     */
    async up(queryRunner) {
        await queryRunner.query(`ALTER TABLE "user" ADD "followRequestsOnlyFromFollowing" boolean NOT NULL DEFAULT false`);
        await queryRunner.query(`COMMENT ON COLUMN "user"."followRequestsOnlyFromFollowing" IS 'Whether the User accepts follow requests only from users they follow.'`);
    }

    /**
     * @param {QueryRunner} queryRunner
     */
    async down(queryRunner) {
        await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "followRequestsOnlyFromFollowing"`);
    }
};
