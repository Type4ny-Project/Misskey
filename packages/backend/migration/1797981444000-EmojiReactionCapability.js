/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EmojiReactionCapability1797981444000 {
	name = 'EmojiReactionCapability1797981444000';

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "instance" ADD "maxReactionsPerAccount" integer`);
		await queryRunner.query(`COMMENT ON COLUMN "instance"."maxReactionsPerAccount" IS 'Max emoji reactions per account advertised by the Instance, or null if unknown.'`);
		await queryRunner.query(`ALTER TABLE "instance" ADD "supportsEmojiReactions" boolean`);
		await queryRunner.query(`COMMENT ON COLUMN "instance"."supportsEmojiReactions" IS 'Whether the Instance advertises emoji reaction support, or null if unknown.'`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "instance" DROP COLUMN "supportsEmojiReactions"`);
		await queryRunner.query(`ALTER TABLE "instance" DROP COLUMN "maxReactionsPerAccount"`);
	}
}
