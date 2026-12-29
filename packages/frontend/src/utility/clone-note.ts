/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';

/**
 * 表示用にノートのトップレベルと、ビュー側で書き換えられうるネストしたノートだけを浅く複製する。
 * user や files など読み取り専用のデータは元データと共有する。
 */
export function cloneNoteForView(note: Misskey.entities.Note): Misskey.entities.Note {
	const clone = { ...note };
	if (note.renote != null) clone.renote = { ...note.renote };
	if (note.reply != null) clone.reply = { ...note.reply };
	return clone;
}
