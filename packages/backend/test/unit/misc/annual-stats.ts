/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import {
	addPostingDay,
	calculateLongestStreak,
	calculateMonthlyNotesCounts,
	countPostingDays,
	createPostingDayCounts,
} from '@/misc/annual-stats.js';

const localDate = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12, 0, 0, 0);

describe('annual-stats', () => {
	test('投稿がない年はすべて0になる', () => {
		const counts = createPostingDayCounts([]);
		expect(countPostingDays(counts)).toBe(0);
		expect(calculateLongestStreak(counts)).toBe(0);
		expect(calculateMonthlyNotesCounts(2025, counts)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
	});

	test('うるう年の2月29日を含めて連続日数と月別件数を数える', () => {
		const counts = createPostingDayCounts([
			localDate(2024, 2, 28),
			localDate(2024, 2, 29),
			localDate(2024, 3, 1),
		]);
		expect(countPostingDays(counts)).toBe(3);
		expect(calculateLongestStreak(counts)).toBe(3);
		expect(calculateMonthlyNotesCounts(2024, counts)).toEqual([0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
	});

	test('うるう年の2月29日を飛ばすと連続日数にならない', () => {
		const counts = createPostingDayCounts([
			localDate(2024, 2, 28),
			localDate(2024, 3, 1),
		]);
		expect(calculateLongestStreak(counts)).toBe(1);
	});

	test('飛び日があっても最長の連続日数を返す', () => {
		const counts = createPostingDayCounts([
			localDate(2025, 1, 1),
			localDate(2025, 1, 2),
			localDate(2025, 1, 4),
			localDate(2025, 1, 5),
			localDate(2025, 1, 6),
		]);
		expect(countPostingDays(counts)).toBe(5);
		expect(calculateLongestStreak(counts)).toBe(3);
	});

	test('年をまたぐ日付は月別を年ごとに分け、連続日数はカレンダー通りに数える', () => {
		const counts = createPostingDayCounts([
			localDate(2023, 12, 31),
			localDate(2024, 1, 1),
		]);
		expect(countPostingDays(counts)).toBe(2);
		expect(calculateLongestStreak(counts)).toBe(2);
		expect(calculateMonthlyNotesCounts(2023, counts)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
		expect(calculateMonthlyNotesCounts(2024, counts)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
	});

	test('同じ日の複数投稿は投稿日数1日として数え、月別件数には加算する', () => {
		const counts = createPostingDayCounts([
			localDate(2025, 4, 10),
			localDate(2025, 4, 10),
			localDate(2025, 4, 10),
		]);
		expect(countPostingDays(counts)).toBe(1);
		expect(calculateLongestStreak(counts)).toBe(1);
		expect(calculateMonthlyNotesCounts(2025, counts)).toEqual([0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
	});

	test('値が0以下の日や不正なキーは集計から除外する', () => {
		const counts = new Map<string, number>();
		addPostingDay(counts, localDate(2025, 5, 1));
		counts.set('2025-05-02', 0);
		counts.set('invalid', 3);
		expect(countPostingDays(counts)).toBe(1);
		expect(calculateLongestStreak(counts)).toBe(1);
		expect(calculateMonthlyNotesCounts(2025, counts)).toEqual([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
	});
});
