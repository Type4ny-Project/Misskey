/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import * as Misskey from 'misskey-js';
import { cloneNoteForView } from '@/utility/clone-note.js';

function makeNote(overrides: Record<string, unknown> = {}): Misskey.entities.Note {
	return {
		id: 'note',
		text: 'original',
		user: { id: 'user', name: 'alice' },
		files: [{ id: 'file' }],
		renote: {
			id: 'renote',
			text: 'nested',
			user: { id: 'renote-user', name: 'bob' },
		},
		reply: {
			id: 'reply',
			text: 'reply text',
			user: { id: 'reply-user', name: 'carol' },
		},
		...overrides,
	} as unknown as Misskey.entities.Note;
}

describe('cloneNoteForView', () => {
	test('shallow-copies the note and nested notes while sharing read-only data', () => {
		const original = makeNote();
		const clone = cloneNoteForView(original);

		expect(clone).not.toBe(original);
		expect(clone.user).toBe(original.user);
		expect(clone.files).toBe(original.files);
		expect(clone.renote).not.toBe(original.renote);
		expect(clone.renote?.user).toBe(original.renote?.user);
		expect(clone.reply).not.toBe(original.reply);
		expect(clone.reply?.user).toBe(original.reply?.user);

		clone.text = 'changed';
		clone.renote!.text = 'changed';
		clone.reply!.text = 'changed';

		expect(original.text).toBe('original');
		expect(original.renote!.text).toBe('nested');
		expect(original.reply!.text).toBe('reply text');
	});

	test('handles notes without renote or reply', () => {
		const original = makeNote({ renote: undefined, reply: undefined });
		const clone = cloneNoteForView(original);

		expect(clone).not.toBe(original);
		expect(clone.renote).toBeUndefined();
		expect(clone.reply).toBeUndefined();
	});

	test('isolates a pure renote target while sharing its read-only user', () => {
		const original = makeNote({
			text: null,
			renoteId: 'renote',
			renote: {
				id: 'renote',
				text: 'nested',
				user: { id: 'renote-user', name: 'bob' },
			},
		});
		const clone = cloneNoteForView(original);

		expect(Misskey.note.isPureRenote(clone)).toBe(true);
		expect(clone.renote).not.toBe(original.renote);
		expect(clone.renote!.user).toBe(original.renote!.user);

		clone.renote!.text = 'changed';
		expect(original.renote!.text).toBe('nested');
	});
});
