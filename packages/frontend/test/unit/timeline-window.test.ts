/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { getNewerTrimCount, getOlderTrimCount, shouldPrefetchNewerHistory } from '@/utility/timeline-window.js';

describe('getNewerTrimCount', () => {
	test('returns 0 while the window is within the limit', () => {
		expect(getNewerTrimCount(300, 200)).toBe(0);
		expect(getNewerTrimCount(15, 0)).toBe(0);
	});

	test('does not trim when the visible range is too close to the newer side', () => {
		expect(getNewerTrimCount(330, 0)).toBe(0);
		expect(getNewerTrimCount(330, 60)).toBe(0);
		expect(getNewerTrimCount(330, 65)).toBe(5);
	});

	test('trims the excess or the safely removable amount, whichever is smaller', () => {
		expect(getNewerTrimCount(330, 250)).toBe(30);
		expect(getNewerTrimCount(600, 100)).toBe(40);
	});
});

describe('getOlderTrimCount', () => {
	test('returns 0 while the window is within the limit', () => {
		expect(getOlderTrimCount(300, 10)).toBe(0);
	});

	test('does not trim when the visible range is too close to the older side', () => {
		expect(getOlderTrimCount(330, 330)).toBe(0);
		expect(getOlderTrimCount(330, 270)).toBe(0);
		expect(getOlderTrimCount(330, 265)).toBe(5);
	});

	test('trims the excess or the safely removable amount, whichever is smaller', () => {
		expect(getOlderTrimCount(330, 20)).toBe(30);
		expect(getOlderTrimCount(600, 500)).toBe(40);
	});
});

describe('shouldPrefetchNewerHistory', () => {
	test('prefetches only when newer history exists and is near the top', () => {
		expect(shouldPrefetchNewerHistory(0, true)).toBe(true);
		expect(shouldPrefetchNewerHistory(29, true)).toBe(true);
		expect(shouldPrefetchNewerHistory(30, true)).toBe(true);
		expect(shouldPrefetchNewerHistory(31, true)).toBe(false);
		expect(shouldPrefetchNewerHistory(0, false)).toBe(false);
	});
});
