/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { computeOffsets, computeRange, findFirstItemEndingAfter } from '@/utility/virtual-list.js';

describe('computeOffsets', () => {
	test('uses measured heights and falls back to the estimate', () => {
		const heights = new Map([['a', 100], ['c', 50]]);
		expect(computeOffsets(['a', 'b', 'c'], heights, 200)).toEqual([0, 100, 300, 350]);
	});

	test('returns only the start offset for an empty list', () => {
		expect(computeOffsets([], new Map(), 200)).toEqual([0]);
	});
});

describe('findFirstItemEndingAfter', () => {
	const offsets = [0, 100, 300, 350];

	test.each([
		[-10, 0], [0, 0], [99, 0], [100, 1], [299, 1], [300, 2], [349, 2], [350, 3], [1000, 3],
	])('y=%i -> %i', (y, expected) => {
		expect(findFirstItemEndingAfter(offsets, y)).toBe(expected);
	});
});

describe('computeRange', () => {
	const offsets = [0, 100, 200, 300, 400, 500];

	test('includes items partially overlapping the range', () => {
		expect(computeRange(offsets, 150, 350)).toEqual({ start: 1, end: 4 });
	});

	test('clamps a range above the list to the first item', () => {
		expect(computeRange(offsets, -500, -100)).toEqual({ start: 0, end: 1 });
	});

	test('keeps the last item when the range is below the list', () => {
		expect(computeRange(offsets, 1000, 2000)).toEqual({ start: 4, end: 5 });
	});

	test('returns an empty range for an empty list', () => {
		expect(computeRange([0], 0, 100)).toEqual({ start: 0, end: 0 });
	});
});
