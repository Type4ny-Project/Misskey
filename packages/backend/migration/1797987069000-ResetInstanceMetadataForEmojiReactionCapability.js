/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class ResetInstanceMetadataForEmojiReactionCapability1797987069000 {
	name = 'ResetInstanceMetadataForEmojiReactionCapability1797987069000';

	async up(queryRunner) {
		// 絵文字リアクションの対応・上限フィールドを追加する前に取得されたメタデータを再取得させる
		await queryRunner.query(`UPDATE "instance" SET "infoUpdatedAt" = NULL WHERE "maxReactionsPerAccount" IS NULL AND "supportsEmojiReactions" IS NULL`);
	}

	async down(queryRunner) {
		// データ移行のみで元の値には戻せない
	}
}
