/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export const TIMELINE_THUMBNAIL_CACHE_TTL_MS = 15_000;
export const TIMELINE_THUMBNAIL_CACHE_MAX_IMAGES = 24;
const MAX_URLS = 64;
const MAX_IMAGE_PIXELS = 1_000_000;
const MAX_TOTAL_PIXELS = 4 * 1024 * 1024;

export interface TimelineThumbnailCache {
	record(url: string, width: number | null | undefined, height: number | null | undefined): void;
	clear(): void;
}

interface CachedImage {
	image: HTMLImageElement;
	pixels: number;
	expiresAt: number;
}

function isHttpUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

/**
 * 仮想スクロールで同じ画像を何度も作り直すと、Chrome の描画用キャッシュに別々の画像として残る。
 * 直近で再表示されたサムネイルだけ、元の DOM やコンポーネントを参照しない Image でリソースを共有する。
 */
export function createTimelineThumbnailCache(): TimelineThumbnailCache {
	const seenUrls = new Set<string>();
	const images = new Map<string, CachedImage>();
	let timer: number | null = null;

	function clearTimer() {
		if (timer != null) {
			window.clearTimeout(timer);
			timer = null;
		}
	}

	function scheduleExpiry() {
		clearTimer();
		if (images.size === 0) return;

		// 利用した要素は末尾に移動するので、先頭から期限切れになる。
		const earliest = images.values().next().value!.expiresAt;

		timer = window.setTimeout(() => {
			timer = null;
			const now = Date.now();
			for (const [url, entry] of images) {
				if (entry.expiresAt <= now) images.delete(url);
			}
			scheduleExpiry();
		}, Math.max(0, earliest - Date.now()));
	}

	function evictIfNeeded() {
		let totalPixels = 0;
		for (const entry of images.values()) totalPixels += entry.pixels;

		while (images.size > TIMELINE_THUMBNAIL_CACHE_MAX_IMAGES || totalPixels > MAX_TOTAL_PIXELS) {
			const oldest = images.keys().next().value;
			if (oldest == null) break;
			const entry = images.get(oldest)!;
			images.delete(oldest);
			totalPixels -= entry.pixels;
		}
	}

	function record(url: string, width: number | null | undefined, height: number | null | undefined) {
		if (url === '' || !isHttpUrl(url)) return;
		if (width == null || height == null || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
		const pixels = width * height;
		if (pixels > MAX_IMAGE_PIXELS) return;

		const wasSeen = seenUrls.has(url);
		seenUrls.delete(url);
		seenUrls.add(url);
		if (seenUrls.size > MAX_URLS) {
			const oldest = seenUrls.values().next().value;
			if (oldest != null) seenUrls.delete(oldest);
		}

		if (!wasSeen) return;

		const now = Date.now();
		const existing = images.get(url);
		if (existing != null && existing.expiresAt > now) {
			images.delete(url);
			existing.expiresAt = now + TIMELINE_THUMBNAIL_CACHE_TTL_MS;
			images.set(url, existing);
			scheduleExpiry();
			return;
		}
		if (existing != null) images.delete(url);

		const image = new Image();
		image.src = url;
		images.set(url, {
			image,
			pixels,
			expiresAt: now + TIMELINE_THUMBNAIL_CACHE_TTL_MS,
		});
		evictIfNeeded();
		scheduleExpiry();
	}

	function clear() {
		clearTimer();
		images.clear();
		seenUrls.clear();
	}

	return { record, clear };
}
