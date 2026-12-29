/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkMediaList from '@/components/MkMediaList.vue';
import { DI } from '@/di.js';

const settings = vi.hoisted(() => ({
	mediaListWithOneImageAppearance: 'expand',
	showMediaListByGridInWideArea: false,
	dataSaver: { media: false },
}));
vi.mock('@/preferences.js', () => ({ prefer: { s: settings } }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/components/MkMediaImage.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkMediaVideo.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkMediaAudio.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkMediaBanner.vue', () => ({ default: { render: () => null } }));

function file(width?: number, height?: number, type = 'image/png'): Misskey.entities.DriveFile {
	return { id: 'f', type, properties: { width, height } } as Misskey.entities.DriveFile;
}

function reservedRatio(mediaList: Misskey.entities.DriveFile[], virtual = true): string {
	const { container } = render(MkMediaList, {
		props: { mediaList },
		global: { provide: virtual ? { [DI.timelineThumbnailCache as symbol]: {} } : {} },
	});
	// root > container > gallery
	return (container.firstElementChild!.firstElementChild!.firstElementChild as HTMLElement).style.aspectRatio;
}

describe('MkMediaList の画像の高さの予約', () => {
	afterEach(() => {
		cleanup();
		Object.assign(settings, { showMediaListByGridInWideArea: false, dataSaver: { media: false } });
	});

	test('仮想タイムラインの単一画像は、元の寸法の比率を枠に指定する', () => {
		expect(reservedRatio([file(1920, 1080)])).toBe('1920 / 1080');
	});

	// 仮想リストは行を描画した直後 (post フラッシュの watcher) に高さを測る。子の onMounted はその後に走る
	test('行を描画した直後の計測の時点で、比率が指定されている', async () => {
		const shown = ref(false);
		let measured: string | undefined;
		const { container } = render(defineComponent({
			setup() {
				watch(shown, () => {
					measured = (container.firstElementChild!.firstElementChild!.firstElementChild as HTMLElement).style.aspectRatio;
				}, { flush: 'post' });
				return () => shown.value ? h(MkMediaList, { mediaList: [file(640, 360)] }) : h('span');
			},
		}), {
			global: { provide: { [DI.timelineThumbnailCache as symbol]: {} } },
		});

		shown.value = true;
		await nextTick();

		expect(measured).toBe('640 / 360');
	});

	test.each([
		['仮想でないタイムライン', [file(640, 360)], false],
		['複数枚', [file(640, 360), file(640, 360)], true],
		['動画', [file(640, 360, 'video/mp4')], true],
		['幅が不明', [file(undefined, 360)], true],
		['高さが 0', [file(640, 0)], true],
		['無限大', [file(Infinity, 360)], true],
		['負の値', [file(-640, -360)], true],
	])('%s では指定しない', (_, mediaList, virtual) => {
		expect(reservedRatio(mediaList, virtual)).toBe('');
	});

	test.each([
		{ dataSaver: { media: true } },
		{ showMediaListByGridInWideArea: true },
	])('%o の場合は指定しない', (override) => {
		Object.assign(settings, override);
		expect(reservedRatio([file(640, 360)])).toBe('');
	});
});
