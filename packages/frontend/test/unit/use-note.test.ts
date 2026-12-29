/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, ref } from 'vue';
import * as Misskey from 'misskey-js';

const mocks = vi.hoisted(() => ({
	pluginHandlers: [] as { handler: (note: Misskey.entities.Note) => Misskey.entities.Note | null }[],
	me: null as { id: string; mutedWords: string[]; hardMutedWords: string[] } | null,
	wordMuted: false as false | string[],
}));

vi.mock('@/plugin.js', () => ({
	getPluginHandlers: (name: string) => name === 'note_view_interruptor' ? mocks.pluginHandlers : [],
}));
vi.mock('@/i.js', () => ({
	get $i() {
		return mocks.me;
	},
}));
vi.mock('@/utility/check-word-mute.js', () => ({
	checkNoteWordMute: () => mocks.wordMuted,
}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/stream.js', () => ({
	useStream: () => ({ send: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));
vi.mock('@/store.js', () => ({ store: { s: { realtimeMode: false } } }));
vi.mock('@/os.js', () => ({
	popup: vi.fn(),
	popupMenu: vi.fn(),
	contextMenu: vi.fn(),
	confirm: vi.fn(),
	post: vi.fn(),
}));
vi.mock('@/utility/reaction-picker.js', () => ({ reactionPicker: { show: vi.fn() } }));
vi.mock('@/utility/get-note-menu.js', () => ({
	getNoteMenu: vi.fn(),
	getRenoteMenu: vi.fn(),
	getAbuseNoteMenu: vi.fn(),
	getCopyNoteLinkMenu: vi.fn(),
	getNoteClipMenu: vi.fn(),
}));
vi.mock('@/composables/use-tooltip.js', () => ({ useTooltip: vi.fn() }));
vi.mock('@/utility/please-login.js', () => ({ pleaseLogin: vi.fn() }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn() }));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/utility/show-moved-dialog.js', () => ({ showMovedDialog: vi.fn() }));
vi.mock('@/utility/url-preview.js', () => ({
	getLocalContent: () => null,
	getLocalUrlCard: () => null,
}));
vi.mock('@/components/MkUsersTooltip.vue', () => ({ default: {} }));
vi.mock('@/components/MkReactionsViewer.details.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));

const { useNote } = await import('@/composables/use-note.js');
const { noteEvents } = await import('@/composables/use-note-capture.js');
const { globalEvents } = await import('@/events.js');
const os = await import('@/os.js');
const { getNoteMenu } = await import('@/utility/get-note-menu.js');

function makeNote(overrides: Record<string, unknown> = {}): Misskey.entities.Note {
	const now = new Date().toISOString();
	return {
		id: 'note-1',
		createdAt: now,
		userId: 'user-1',
		user: {
			id: 'user-1',
			name: 'alice',
			host: null,
			instance: null,
		},
		text: 'original text',
		cw: null,
		visibility: 'public',
		localOnly: false,
		reactionAcceptance: null,
		reactionLimit: null,
		reactions: { '👍': 1 },
		reactionEmojis: { custom: 'https://example.com/custom.png' },
		reactionCount: 1,
		myReaction: null,
		repliesCount: 0,
		renoteCount: 0,
		files: [],
		fileIds: [],
		poll: {
			multiple: false,
			expiresAt: null,
			choices: [
				{ text: 'A', votes: 1, isVoted: false },
				{ text: 'B', votes: 2, isVoted: false },
			],
		},
		renote: undefined,
		renoteId: null,
		reply: undefined,
		replyId: null,
		...overrides,
	} as unknown as Misskey.entities.Note;
}

function renderUseNote(note: Misskey.entities.Note, options: { mock?: boolean; els?: Parameters<typeof useNote>[1] } = {}) {
	let state!: ReturnType<typeof useNote>;
	render(defineComponent({
		setup() {
			state = useNote({ note, mock: options.mock ?? true }, options.els ?? {}, {});
			return () => h('div');
		},
	}));
	return state;
}

describe('useNote', () => {
	beforeEach(() => {
		mocks.pluginHandlers = [];
		mocks.me = null;
		mocks.wordMuted = false;
	});
	afterEach(() => {
		cleanup();
		globalEvents.removeAllListeners();
		vi.restoreAllMocks();
	});

	test('does not mutate the source note when the view state is updated', () => {
		const source = makeNote();
		const state = renderUseNote(source);

		expect(state.note).not.toBe(source);
		expect(state.appearNote).not.toBe(source);
		expect(state.note.user).toBe(source.user);

		state.note.text = 'changed';
		state.appearNote.text = 'changed again';

		expect(source.text).toBe('original text');
	});

	test('updates a pure renote target without modifying the source nested note', () => {
		const nested = makeNote({ id: 'nested-1', text: 'nested original' });
		const source = makeNote({
			id: 'renote-1',
			text: null,
			renoteId: nested.id,
			renote: nested,
			poll: null,
			fileIds: [],
		});
		const state = renderUseNote(source);

		expect(state.appearNote).not.toBe(nested);
		expect(state.appearNote.id).toBe('nested-1');

		state.appearNote.text = 'changed';
		expect(nested.text).toBe('nested original');

		globalEvents.emit('noteUpdated', makeNote({ id: 'nested-1', text: 'edited' }));
		expect(state.appearNote.text).toBe('edited');
		expect(nested.text).toBe('nested original');
		expect(source.renote!.text).toBe('nested original');
	});

	test('does not mutate source reactions or poll choices on stream events', () => {
		const source = makeNote();
		const state = renderUseNote(source);

		noteEvents.emit(`reacted:${source.id}`, {
			userId: 'other-user',
			reaction: '🎉',
			emoji: { name: 'party', url: 'https://example.com/party.png' },
		});

		expect(state.$appearNote.reactions['🎉']).toBe(1);
		expect(state.$appearNote.reactionEmojis.party).toBe('https://example.com/party.png');
		expect(source.reactions).toEqual({ '👍': 1 });
		expect(source.reactionEmojis).toEqual({ custom: 'https://example.com/custom.png' });
		expect(source.reactionCount).toBe(1);

		noteEvents.emit(`pollVoted:${source.id}`, { userId: 'other-user', choice: 0 });

		expect(state.$appearNote.pollChoices[0].votes).toBe(2);
		expect(source.poll!.choices[0].votes).toBe(1);
		expect(source.poll!.choices[1].votes).toBe(2);
	});

	test('keeps myReactions independent from a source note array', () => {
		const source = { ...makeNote({ myReaction: '👍' }), myReactions: ['👍'] };
		const state = renderUseNote(source);

		state.$appearNote.myReactions.push('🎉');

		expect(source.myReactions).toEqual(['👍']);
		expect(state.$appearNote.myReactions).toEqual(['👍', '🎉']);
	});

	test('reflects current myReactions in both menu paths without modifying source notes', () => {
		mocks.me = { id: 'me', mutedWords: [], hardMutedWords: [] };
		const nested = { ...makeNote({ id: 'nested-1', myReaction: '👍' }), myReactions: ['👍'] };
		const source = {
			...makeNote({ id: 'renote-1', text: null, renoteId: nested.id, renote: nested, poll: null }),
			myReactions: [],
		};
		const menuButton = ref(document.createElement('button'));
		const state = renderUseNote(source, { mock: false, els: { menuButton } });
		vi.mocked(getNoteMenu).mockReturnValue({ menu: [], cleanup: vi.fn() } as never);
		vi.mocked(os.popupMenu).mockResolvedValue(undefined as never);
		vi.mocked(os.contextMenu).mockResolvedValue(undefined as never);

		noteEvents.emit('reacted:nested-1', { userId: 'me', reaction: '🎉' });
		expect(state.$appearNote.myReactions).toEqual(['👍', '🎉']);

		state.showMenu();
		expect(getNoteMenu).toHaveBeenLastCalledWith(expect.objectContaining({
			note: state.note,
			myReactions: ['👍', '🎉'],
		}));

		state.onContextmenu({ preventDefault: vi.fn(), target: document.createElement('div') } as unknown as PointerEvent);
		expect(getNoteMenu).toHaveBeenLastCalledWith(expect.objectContaining({
			note: state.note,
			myReactions: ['👍', '🎉'],
		}));

		expect(state.appearNote.id).toBe('nested-1');
		expect(source.myReactions).toEqual([]);
		expect(source.renote).toBe(nested);
		expect(nested.myReactions).toEqual(['👍']);
	});

	test('uses the quote note own myReactions and preserves an empty array', () => {
		mocks.me = { id: 'me', mutedWords: [], hardMutedWords: [] };
		const nested = { ...makeNote({ id: 'quoted-1', myReaction: '❤️' }), myReactions: ['❤️'] };
		const source = {
			...makeNote({ id: 'quote-1', text: 'quote', renoteId: nested.id, renote: nested, myReaction: '👍' }),
			myReactions: [] as string[],
		};
		const menuButton = ref(document.createElement('button'));
		const state = renderUseNote(source, { mock: false, els: { menuButton } });
		vi.mocked(getNoteMenu).mockReturnValue({ menu: [], cleanup: vi.fn() } as never);
		vi.mocked(os.popupMenu).mockResolvedValue(undefined as never);

		state.showMenu();
		expect(getNoteMenu).toHaveBeenLastCalledWith(expect.objectContaining({
			note: state.note,
			myReactions: [],
		}));

		noteEvents.emit('reacted:quote-1', { userId: 'me', reaction: '🎉' });
		state.showMenu();
		expect(getNoteMenu).toHaveBeenLastCalledWith(expect.objectContaining({
			note: state.note,
			myReactions: ['🎉'],
		}));
		expect(state.appearNote.id).toBe('quote-1');
		expect(source.myReactions).toEqual([]);
		expect(nested.myReactions).toEqual(['❤️']);
	});

	test('gives plugins an independent deep copy and does not modify source data', () => {
		const nested = makeNote({ id: 'nested-plugin', text: 'nested', user: { id: 'nested-user', name: 'bob' } });
		const source = makeNote({ renote: nested, renoteId: nested.id });
		mocks.pluginHandlers = [{
			handler: (note) => {
				note.text = 'from plugin';
				note.user.name = 'plugin user';
				note.renote!.user.name = 'plugin nested user';
				return note;
			},
		}];

		const state = renderUseNote(source);

		expect(state.note.text).toBe('from plugin');
		expect(state.note.user.name).toBe('plugin user');
		expect(source.text).toBe('original text');
		expect(source.user.name).toBe('alice');
		expect(source.renote!.user.name).toBe('bob');
	});

	test('hides the note when a plugin returns null without modifying source data', () => {
		const source = makeNote();
		mocks.pluginHandlers = [{
			handler: (note) => {
				note.text = 'mutated before hide';
				return null;
			},
		}];

		const state = renderUseNote(source);

		expect(state.hideByPlugin).toBe(true);
		expect(source.text).toBe('original text');
	});
});
