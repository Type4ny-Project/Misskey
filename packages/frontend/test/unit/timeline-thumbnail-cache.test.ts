/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	createTimelineThumbnailCache,
	TIMELINE_THUMBNAIL_CACHE_MAX_IMAGES,
	TIMELINE_THUMBNAIL_CACHE_TTL_MS,
} from '@/utility/timeline-thumbnail-cache.js';

class FakeImage {
	static instances: FakeImage[] = [];
	public src = '';

	constructor() {
		FakeImage.instances.push(this);
	}
}

function thumbnailUrl(index: number): string {
	return `https://example.com/thumbnail-${index}.png`;
}

beforeEach(() => {
	vi.useFakeTimers();
	FakeImage.instances = [];
	vi.stubGlobal('Image', FakeImage);
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('createTimelineThumbnailCache', () => {
	test('holds a resource only after the same http(s) thumbnail is loaded again', () => {
		const cache = createTimelineThumbnailCache();
		const url = thumbnailUrl(1);

		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(0);

		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);
		expect(FakeImage.instances[0]!.src).toBe(url);

		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);
	});

	test('ignores unsupported urls, invalid sizes and oversized images', () => {
		const cache = createTimelineThumbnailCache();
		const invalidUrls = [
			'data:image/png;base64,AAAA',
			'blob:https://example.com/1',
			'ftp://example.com/1.png',
			'not a url',
		];

		for (const url of invalidUrls) {
			cache.record(url, 100, 100);
			cache.record(url, 100, 100);
		}
		for (const [width, height] of [[0, 100], [100, -1], [1001, 1000]] as const) {
			const url = thumbnailUrl(width);
			cache.record(url, width, height);
			cache.record(url, width, height);
		}

		expect(FakeImage.instances).toHaveLength(0);
	});

	test('clear drops held images and duplicate history', () => {
		const cache = createTimelineThumbnailCache();
		const url = thumbnailUrl(1);

		cache.record(url, 100, 100);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);

		cache.clear();
		expect(vi.getTimerCount()).toBe(0);

		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(2);
	});

	test('keeps only the most recent 64 urls for duplicate detection', () => {
		const cache = createTimelineThumbnailCache();

		for (let i = 0; i < 64; i++) {
			cache.record(thumbnailUrl(i), 100, 100);
		}
		cache.record(thumbnailUrl(64), 100, 100);
		expect(FakeImage.instances).toHaveLength(0);

		cache.record(thumbnailUrl(1), 100, 100);
		expect(FakeImage.instances).toHaveLength(1);

		cache.record(thumbnailUrl(0), 100, 100);
		expect(FakeImage.instances).toHaveLength(1);
	});

	test('evicts the least recently used image at 24 images', () => {
		const cache = createTimelineThumbnailCache();

		for (let i = 0; i < TIMELINE_THUMBNAIL_CACHE_MAX_IMAGES; i++) {
			cache.record(thumbnailUrl(i), 100, 100);
			cache.record(thumbnailUrl(i), 100, 100);
		}
		expect(FakeImage.instances).toHaveLength(TIMELINE_THUMBNAIL_CACHE_MAX_IMAGES);

		cache.record(thumbnailUrl(0), 100, 100);
		cache.record(thumbnailUrl(24), 100, 100);
		cache.record(thumbnailUrl(24), 100, 100);
		expect(FakeImage.instances).toHaveLength(25);

		cache.record(thumbnailUrl(0), 100, 100);
		expect(FakeImage.instances).toHaveLength(25);

		cache.record(thumbnailUrl(1), 100, 100);
		expect(FakeImage.instances).toHaveLength(26);
	});

	test('rejects images over 1 megapixel and evicts over 4 megapixels total', () => {
		const cache = createTimelineThumbnailCache();

		cache.record(thumbnailUrl(99), 1001, 1000);
		cache.record(thumbnailUrl(99), 1001, 1000);
		expect(FakeImage.instances).toHaveLength(0);

		for (let i = 0; i < 4; i++) {
			cache.record(thumbnailUrl(i), 1000, 1000);
			cache.record(thumbnailUrl(i), 1000, 1000);
		}
		expect(FakeImage.instances).toHaveLength(4);

		cache.record(thumbnailUrl(4), 1000, 1000);
		cache.record(thumbnailUrl(4), 1000, 1000);
		expect(FakeImage.instances).toHaveLength(5);

		cache.record(thumbnailUrl(0), 1000, 1000);
		expect(FakeImage.instances).toHaveLength(6);
	});

	test('expires unused images after the ttl and refreshes on reuse', () => {
		const cache = createTimelineThumbnailCache();
		const url = thumbnailUrl(1);

		cache.record(url, 100, 100);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);

		vi.advanceTimersByTime(10_000);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);

		vi.advanceTimersByTime(TIMELINE_THUMBNAIL_CACHE_TTL_MS - 1);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(1);

		vi.advanceTimersByTime(TIMELINE_THUMBNAIL_CACHE_TTL_MS);
		cache.record(url, 100, 100);
		expect(FakeImage.instances).toHaveLength(2);
	});
});
