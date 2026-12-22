/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class EmojiReactionCapability1797981444000 {
	name = 'EmojiReactionCapability1797981444000';

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "instance" ADD "maxReactionsPerAccount" integer`);
		await queryRunner.query(`ALTER TABLE "instance" ADD "supportsEmojiReactions" boolean`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "instance" DROP COLUMN "supportsEmojiReactions"`);
		await queryRunner.query(`ALTER TABLE "instance" DROP COLUMN "maxReactionsPerAccount"`);
	}
}
