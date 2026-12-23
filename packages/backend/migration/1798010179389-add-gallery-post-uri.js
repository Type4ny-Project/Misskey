/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class AddGalleryPostUri1798010179389 {
    name = 'AddGalleryPostUri1798010179389'

    async up(queryRunner) {
        await queryRunner.query(`ALTER TABLE "gallery_post" ADD "uri" character varying(512)`);
        await queryRunner.query(`COMMENT ON COLUMN "gallery_post"."uri" IS 'The URI of a GalleryPost. it will be null when the post is local.'`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_gallery_post_uri" ON "gallery_post" ("uri") `);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "IDX_gallery_post_uri"`);
        await queryRunner.query(`COMMENT ON COLUMN "gallery_post"."uri" IS NULL`);
        await queryRunner.query(`ALTER TABLE "gallery_post" DROP COLUMN "uri"`);
    }
}
