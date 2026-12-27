/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createTemp } from '@/misc/create-temp.js';
import type { DownloadTarget } from '@/core/DownloadService.js';

const maxBytes = 4 * 1024 * 1024;
const maxInFlight = 2;
let inFlight = 0;

type DriveDownload = {
	readonly target: DownloadTarget;
	/** ダウンロードが完了した後、検査と登録に渡すパス。 */
	readonly path: string;
	/** 専用の一時領域に保存できたときだけ、同じ内容を画像処理にも使う。 */
	readonly buffered?: Buffer;
	cleanup: () => void | Promise<void>;
};

/** リンクとして登録するファイルだけ、検査中の置き場所を変えられるようにする。 */
export async function createDriveDownload(dir?: string): Promise<DriveDownload> {
	if (typeof dir !== 'string' || !isAbsolute(dir) || inFlight >= maxInFlight) {
		const [path, cleanup] = await createTemp();
		return { target: path, path, cleanup };
	}

	// ファイルの検査・登録が終わるまで枠を確保する。キューで他の取得を待たせない。
	inFlight++;
	const created: string[] = [];
	let completed: string | undefined;
	let buffered: Buffer | undefined;
	let cleaned = false;

	async function createFile(directory: string) {
		const path = join(directory, `misskey-${randomUUID()}`);
		const file = await open(path, 'wx', 0o600);
		created.push(path);
		return { file, path };
	}

	async function save(directory: string, data: Buffer) {
		const { file, path } = await createFile(directory);
		try {
			await file.writeFile(data);
		} finally {
			await file.close();
		}
		completed = path;
	}

	return {
		async target(source) {
			// Content-Length は省略や圧縮がある。実際の受信量と小さい断片の数を両方制限する。
			const prefix: Buffer[] = [];
			let bytes = 0;
			let regular: Awaited<ReturnType<typeof createFile>> | undefined;
			try {
				for await (const chunk of source) {
					if (!regular && bytes + chunk.length <= maxBytes && prefix.length < 256) {
						// 小さなスライスが大きな受信バッファ全体を保持するのを防ぐ。
						const copy = Buffer.allocUnsafeSlow(chunk.length);
						copy.set(chunk);
						prefix.push(copy);
						bytes += chunk.length;
						continue;
					}
					if (!regular) {
						regular = await createFile(tmpdir());
						await regular.file.writeFile(prefix);
						prefix.length = 0;
					}
					await regular.file.writeFile(chunk);
				}
			} finally {
				await regular?.file.close();
			}

			if (regular) {
				completed = regular.path;
				return;
			}
			const data = prefix.length === 1 ? prefix[0] : Buffer.concat(prefix, bytes);
			prefix.length = 0;
			try {
				await save(dir, data);
				buffered = data;
			} catch {
				// 作成失敗や途中の容量不足でも受信済みのバイト列を使い直す。
				await save(tmpdir(), data);
			}
		},
		get path() {
			if (completed) return completed;
			throw new Error('Drive download did not finish');
		},
		get buffered() {
			return buffered;
		},
		async cleanup() {
			if (cleaned) return;
			cleaned = true;
			buffered = undefined;
			try {
				await Promise.all(created.map(path => unlink(path)));
			} finally {
				inFlight--;
			}
		},
	};
}
