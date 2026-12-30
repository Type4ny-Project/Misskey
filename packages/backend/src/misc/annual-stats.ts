/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type PostingDayCounts = Map<string, number>;

export function formatLocalDateKey(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

function parseDayKey(key: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
	if (match == null) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const time = Date.UTC(year, month - 1, day);
	const date = new Date(time);
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
	return Math.floor(time / 86400000);
}

export function addPostingDay(counts: PostingDayCounts, date: Date): void {
	const key = formatLocalDateKey(date);
	counts.set(key, (counts.get(key) ?? 0) + 1);
}

export function createPostingDayCounts(dates: Iterable<Date>): PostingDayCounts {
	const counts: PostingDayCounts = new Map();
	for (const date of dates) addPostingDay(counts, date);
	return counts;
}

export function countPostingDays(counts: ReadonlyMap<string, number>): number {
	let days = 0;
	for (const [key, count] of counts) {
		if (count > 0 && parseDayKey(key) != null) days++;
	}
	return days;
}

export function calculateLongestStreak(counts: ReadonlyMap<string, number>): number {
	const dayNumbers: number[] = [];
	for (const [key, count] of counts) {
		if (count <= 0) continue;
		const dayNumber = parseDayKey(key);
		if (dayNumber != null) dayNumbers.push(dayNumber);
	}

	if (dayNumbers.length === 0) return 0;
	dayNumbers.sort((a, b) => a - b);

	let longest = 1;
	let current = 1;
	for (let i = 1; i < dayNumbers.length; i++) {
		if (dayNumbers[i] === dayNumbers[i - 1]) continue;
		if (dayNumbers[i] === dayNumbers[i - 1] + 1) {
			current++;
			if (current > longest) longest = current;
		} else {
			current = 1;
		}
	}
	return longest;
}

export function calculateMonthlyNotesCounts(year: number, counts: ReadonlyMap<string, number>): number[] {
	const monthly = Array<number>(12).fill(0);
	for (const [key, count] of counts) {
		if (count <= 0) continue;
		if (parseDayKey(key) == null) continue;
		const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)!;
		if (Number(match[1]) !== year) continue;
		const month = Number(match[2]);
		if (month < 1 || month > 12) continue;
		monthly[month - 1] += count;
	}
	return monthly;
}
