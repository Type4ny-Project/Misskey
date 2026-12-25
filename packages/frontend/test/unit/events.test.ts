/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import MkEventCard from '@/components/MkEventCard.vue';
import MkEventJoinButton from '@/components/MkEventJoinButton.vue';
import MkUrlEventCard from '@/components/MkUrlEventCard.vue';
import { globalEvents } from '@/events.js';
import EventPage from '@/pages/event.vue';
import EventEditor from '@/pages/event-editor.vue';
import { i18n } from '@/i18n.js';
import { formatEventHours, isEventLive, isEventOnDay } from '@/utility/event-date.js';

const fixture = vi.hoisted(() => ({ api: vi.fn(), push: vi.fn(), alert: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: fixture.api }));
vi.mock('@/utility/please-login.js', () => ({ pleaseLogin: async () => true }));
vi.mock('@/utility/drive.js', () => ({}));
vi.mock('@/utility/haptic.js', () => ({ haptic: () => {} }));
vi.mock('@/router.js', () => ({ useRouter: () => ({ push: fixture.push }) }));
vi.mock('@/os.js', () => ({ alert: fixture.alert, apiWithDialog: fixture.api, popup: () => ({ dispose: () => {} }) }));
vi.mock('@/i.js', () => ({ $i: null, iAmModerator: false }));
vi.mock('@/cache.js', () => {
	const cache = { fetch: async () => [] };
	return { userChannelsCache: cache, userChannelFollowingsCache: cache, favoritedChannelsCache: cache };
});
vi.mock('@/instance.js', () => ({ instance: {} }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { animation: false }, r: {} } }));

const event = {
	id: 'event', title: 'Existing event', status: 'approved',
	startAt: '2126-10-04T10:00:00', endAt: '2126-10-04T11:00:00', isAllDay: false, isOnline: false, place: null,
	description: null, url: null, tags: [], channelId: null, channel: null, imageId: null, imageUrl: null,
	capacity: null, isCancelled: false, isListed: true, localOnly: false, goingCount: 0, interestedCount: 0, participants: [], myParticipation: null,
	createdById: 'creator', createdBy: { id: 'creator', username: 'creator' },
	uri: null,
} as unknown as Misskey.entities.Event;

const remoteEvent = {
	...event,
	id: 'remote-event', title: 'Remote event',
	goingCount: 3,
	createdById: 'remote-creator', createdBy: { id: 'remote-creator', username: 'remotecreator', host: 'remote.example' },
	uri: 'https://remote.example/events/1',
} as unknown as Misskey.entities.Event;

const input = {
	props: ['modelValue', 'type'],
	emits: ['update:modelValue'],
	template: '<label><slot name="label"/><input :type="type" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)"/><slot name="caption"/></label>',
};

const global = { stubs: {
	PageWithHeader: { template: '<main><slot/></main>' },
	MkButton: { props: ['disabled'], template: '<button :disabled="disabled"><slot/></button>' },
	MkLoading: { template: '<div data-testid="loading"/>' },
	MkSystemIcon: { props: ['type'], template: '<div data-testid="result-icon" :data-type="type"/>' },
	MkA: { template: '<a><slot/></a>' },
	MkAvatar: true,
	MkUserName: true,
	MkAcct: true,
	Mfm: true,
	MkInput: input,
	MkSwitch: true,
	MkRadios: true,
	MkSelect: true,
	MkFolder: true,
	MkTextarea: true,
	Transition: false,
} };

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	fixture.api.mockReset();
});

describe('Event failure presentation', () => {
	test.each([['card', MkUrlEventCard], ['page', EventPage]] as const)('shows a missing event message and finishes loading (%s)', async (_, component) => {
		fixture.api.mockRejectedValue({ code: 'NO_SUCH_EVENT' });
		const view = render(component, { props: { eventId: 'missing' }, global });
		await waitFor(() => expect(view.getByText(i18n.ts._events.eventNotFound)).toBeTruthy());
		expect(view.getByTestId('result-icon').getAttribute('data-type')).toBe('question');
		expect(view.queryByTestId('loading')).toBeNull();
		expect(fixture.api).toHaveBeenCalledWith('events/show', { eventId: 'missing' });
	});

	test.each([['card', MkUrlEventCard], ['page', EventPage]] as const)('shows a general error for a failed request (%s)', async (_, component) => {
		fixture.api.mockRejectedValue(new Error('Network error'));
		const view = render(component, { props: { eventId: 'event' }, global });
		await waitFor(() => expect(view.getByText(i18n.ts._events.unknownError)).toBeTruthy());
		expect(view.getByTestId('result-icon').getAttribute('data-type')).toBe('error');
		expect(view.queryByText(i18n.ts._events.eventNotFound)).toBeNull();
		expect(view.queryByTestId('loading')).toBeNull();
	});

	test.each([['card', MkUrlEventCard], ['page', EventPage]] as const)('still renders an existing event (%s)', async (_, component) => {
		fixture.api.mockImplementation(async endpoint => endpoint === 'events/show' ? event : []);
		const view = render(component, { props: { eventId: 'event' }, global });
		await waitFor(() => expect(view.getByText('Existing event')).toBeTruthy());
		expect(view.queryByTestId('loading')).toBeNull();
	});
});

describe('Event join button', () => {
	test('joins, and shares the updated event with the other views', async () => {
		const updated = { ...event, goingCount: 1, myParticipation: { status: 'going', reminder: 'hour' } } as Misskey.entities.Event;
		fixture.api.mockResolvedValue(updated);
		const onUpdated = vi.fn();
		globalEvents.once('eventUpdated', onUpdated);
		const view = render(MkEventJoinButton, { props: { event }, global });
		await fireEvent.click(view.getByRole('button'));
		await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(updated));
		expect(fixture.api).toHaveBeenCalledWith('events/join', { eventId: 'event', status: 'going' });

		await view.rerender({ event: updated });
		expect(view.getByRole('button').getAttribute('aria-pressed')).toBe('true');
		await fireEvent.click(view.getByRole('button'));
		await waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith('events/leave', { eventId: 'event' }));
	});

	test('is disabled when full, except for those who have already joined', async () => {
		const full = { ...event, capacity: 1, goingCount: 1 } as Misskey.entities.Event;
		const view = render(MkEventJoinButton, { props: { event: full }, global });
		expect((view.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
		await view.rerender({ event: { ...full, myParticipation: { status: 'going', reminder: 'hour' } } });
		expect((view.getByRole('button') as HTMLButtonElement).disabled).toBe(false);
	});

	test('explains the failure and refreshes when the event became full', async () => {
		fixture.api.mockRejectedValueOnce({ code: 'EVENT_FULL' }).mockResolvedValueOnce(event);
		const view = render(MkEventJoinButton, { props: { event }, global });
		await fireEvent.click(view.getByRole('button'));
		await waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith('events/show', { eventId: 'event' }));
		expect(fixture.alert).toHaveBeenCalledWith({ type: 'error', text: i18n.ts._events.fullDescription });
	});
});

describe('Remote events', () => {
	test('shows the origin host on an event card', () => {
		const cardGlobal = { stubs: { ...global.stubs, MkEventJoinButton: true, MkEventParticipants: true } };
		const view = render(MkEventCard, { props: { event: remoteEvent }, global: cardGlobal });
		expect(view.getByText('remote.example')).toBeTruthy();
	});

	test('does not offer to open all participants on the event page', async () => {
		fixture.api.mockImplementation(async endpoint => endpoint === 'events/show' ? remoteEvent : []);
		const view = render(EventPage, { props: { eventId: 'remote-event' }, global });
		await waitFor(() => expect(view.getByText('Remote event')).toBeTruthy());
		const others = view.getByText('+3');
		expect(others.closest('button')).toBeNull();
		expect(view.queryByText(i18n.ts._events.showAll)).toBeNull();
	});
});

describe('Event dates', () => {
	const at = (startAt: string, endAt: string | null, isAllDay = false) => ({ startAt, endAt, isAllDay, isCancelled: false });

	test('an event ending at midnight does not appear on the next day', () => {
		const target = at('2026-10-04T22:00:00', '2026-10-05T00:00:00');
		expect(isEventOnDay(target, new Date(2026, 9, 4))).toBe(true);
		expect(isEventOnDay(target, new Date(2026, 9, 5))).toBe(false);
	});

	test('an event without an end appears on its start day', () => {
		expect(isEventOnDay(at('2026-10-04T00:00:00', null), new Date(2026, 9, 4))).toBe(true);
	});

	test('an all-day event is shown without hours and never as live', () => {
		const target = at('2026-10-04T00:00:00', '2026-10-04T23:59:00', true);
		expect(formatEventHours(target)).toBe(i18n.ts._events.allDay);
		expect(isEventLive(target, new Date(2026, 9, 4, 12).getTime())).toBe(false);
	});
});

describe('Event editor time range validation', () => {
	test.each([false, true])('prevents submission until the end is at or after the start (edit: %s)', async edit => {
		fixture.api.mockImplementation(async endpoint => endpoint === 'events/show' ? { ...event, title: 'Event', endAt: null } : event);
		const view = render(EventEditor, { props: edit ? { eventId: 'event' } : {}, global });
		const title = await view.findByLabelText(i18n.ts._events.title);
		if (edit) expect((title as HTMLInputElement).value).toBe('Event');
		const start = view.getByLabelText(i18n.ts._events.startAt);
		const end = view.getByLabelText(i18n.ts._events.endAt);
		const submit = view.getByRole('button', { name: edit ? i18n.ts.save : i18n.ts.create }) as HTMLButtonElement;
		await fireEvent.update(title, 'Event');
		await fireEvent.update(start, '2026-10-04T10:00');
		await fireEvent.update(end, '2026-10-04T09:00');
		expect(submit.disabled).toBe(true);
		expect(view.getByRole('alert').textContent).toBe(i18n.ts._events.endBeforeStart);
		await fireEvent.click(submit);
		expect(fixture.api.mock.calls.some(([endpoint]) => endpoint === 'events/create' || endpoint === 'events/update')).toBe(false);
		await fireEvent.update(end, '2026-10-04T10:00');
		expect(submit.disabled).toBe(false);
		expect(view.queryByRole('alert')).toBeNull();
		await fireEvent.update(end, '');
		expect(submit.disabled).toBe(false);
	});
});
