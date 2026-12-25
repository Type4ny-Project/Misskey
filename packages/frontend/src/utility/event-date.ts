/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { versatileLang } from '@@/js/intl-const.js';
import { i18n } from '@/i18n.js';

type EventPeriod = Pick<Misskey.entities.Event, 'startAt' | 'endAt' | 'isAllDay'>;

function createFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
	try {
		return new Intl.DateTimeFormat(versatileLang, options);
	} catch {
		return new Intl.DateTimeFormat('en-US', options);
	}
}

const day = { month: 'long', day: 'numeric', weekday: 'short' } as const;
const time = { hour: 'numeric', minute: '2-digit' } as const;
const year = { year: 'numeric' } as const;

const timeFormat = createFormat(time);
const dayFormat = createFormat(day);
const dayTimeFormat = createFormat({ ...day, ...time });
const yearDayFormat = createFormat({ ...year, ...day });
const yearDayTimeFormat = createFormat({ ...year, ...day, ...time });
const monthFormat = createFormat({ month: 'short' });
const weekdayFormat = createFormat({ weekday: 'short' });
const yearMonthFormat = createFormat({ ...year, month: 'long' });

const isThisYear = (...dates: Date[]) => dates.every(date => date.getFullYear() === new Date().getFullYear());

export const isSameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
export const formatMonth = (date: Date) => monthFormat.format(date);
export const formatWeekday = (date: Date) => weekdayFormat.format(date);
export const formatYearMonth = (date: Date) => yearMonthFormat.format(date);
export const formatDay = (date: Date) => (isThisYear(date) ? dayFormat : yearDayFormat).format(date);

export function getEventEnd(event: Pick<EventPeriod, 'startAt' | 'endAt'>): Date {
	return new Date(event.endAt ?? event.startAt);
}

export function isEventEnded(event: EventPeriod, now: number): boolean {
	return getEventEnd(event).getTime() < now;
}

export function isEventLive(event: EventPeriod & Pick<Misskey.entities.Event, 'isCancelled'>, now: number): boolean {
	return !event.isAllDay && !event.isCancelled && new Date(event.startAt).getTime() <= now && getEventEnd(event).getTime() > now;
}

export function isEventOnDay(event: EventPeriod, date: Date): boolean {
	const from = new Date(date.getFullYear(), date.getMonth(), date.getDate());
	const to = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
	const startAt = new Date(event.startAt);
	// 0時ちょうどに終わるイベントは、その日の予定には含めない
	return startAt < to && (startAt >= from || getEventEnd(event) > from);
}

/** 日付を別に表示している場所で使う、時刻だけの表記 */
export function formatEventHours(event: EventPeriod): string {
	const startAt = new Date(event.startAt);
	const endAt = getEventEnd(event);
	if (!isSameDay(startAt, endAt)) return formatEventPeriod(event);
	if (event.isAllDay) return i18n.ts._events.allDay;
	return event.endAt == null ? timeFormat.format(startAt) : `${timeFormat.format(startAt)} – ${timeFormat.format(endAt)}`;
}

export function formatEventPeriod(event: EventPeriod): string {
	const startAt = new Date(event.startAt);
	const endAt = getEventEnd(event);
	const thisYear = isThisYear(startAt, endAt);
	if (event.isAllDay) {
		const format = thisYear ? dayFormat : yearDayFormat;
		return isSameDay(startAt, endAt) ? `${format.format(startAt)} ${i18n.ts._events.allDay}` : format.formatRange(startAt, endAt);
	}
	const format = thisYear ? dayTimeFormat : yearDayTimeFormat;
	if (event.endAt == null) return format.format(startAt);
	// formatRangeは日本語だと「21時00分～22時00分」と長くなるため使わない
	return `${format.format(startAt)} – ${(isSameDay(startAt, endAt) ? timeFormat : format).format(endAt)}`;
}
