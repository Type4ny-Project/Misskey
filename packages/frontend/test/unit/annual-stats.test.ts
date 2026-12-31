/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import AnnualStats from '@/pages/user/activity.annual-stats.vue';
import { drawReactionRanking } from '@/utility/stats-image.js';
import { preferState } from '../setup.unit.js';

const fixture = vi.hoisted(() => ({
	api: vi.fn(),
	post: vi.fn(),
	upload: vi.fn(),
}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: fixture.api }));
vi.mock('@/os.js', () => ({ post: fixture.post, promiseDialog: (promise: Promise<unknown>) => promise, toast: vi.fn() }));
vi.mock('@/utility/drive.js', () => ({ uploadFile: fixture.upload }));
vi.mock('@/components/MkButton.vue', () => ({ default: { props: ['disabled'], template: '<button :disabled="disabled"><slot/></button>' } }));

const deviceYear = new Date().getFullYear();
const registeredYear = deviceYear - 5;
let serverYear = deviceYear;

function makeStats(year = serverYear, overrides: Record<string, unknown> = {}) {
	return {
		year,
		currentYear: serverYear,
		minYear: registeredYear,
		sinceDate: new Date(year, 0, 1).toISOString(),
		periodEndDate: new Date(year + 1, 0, 1).toISOString(),
		notesCount: year === serverYear ? 1234 : 777,
		reactionsCount: 42,
		receivedReactionsCount: 56,
		postingDaysCount: 120,
		longestStreakDays: 17,
		monthlyNotesCounts: [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 0],
		topReactions: [{ reaction: ':blobcat_modoki_02@.:', count: 20 }, { reaction: '❤', count: 10 }],
		topReceivedReactions: [{ reaction: ':blobcatyes@remote.example:', count: 30 }],
		topPostedChannel: { id: 'channel', name: 'My channel', notesCount: 8 },
		mostReactedNote: { id: 'note123', reactionsCount: 25 },
		...overrides,
	};
}

const images: HTMLImageElement[] = [];
const ctx = {
	scale: vi.fn(), fillRect: vi.fn(), fill: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), arcTo: vi.fn(), closePath: vi.fn(),
	fillText: vi.fn(), drawImage: vi.fn(), textAlign: 'start', fillStyle: '', font: '',
};
const stubs = {
	MkButton: { props: ['disabled'], template: '<button :disabled="disabled"><slot/></button>' },
	MkNumber: { props: ['value'], template: '<span>{{ value }}</span>' },
	MkReactionIcon: true,
	MkLoading: true,
	MkError: { emits: ['retry'], template: '<button @click="$emit(\'retry\')">retry</button>' },
};

beforeEach(() => {
	vi.clearAllMocks();
	images.length = 0;
	serverYear = deviceYear;
	preferState.emojiStyle = 'twemoji';
	fixture.api.mockImplementation((_endpoint: string, data?: { year?: number }) => Promise.resolve(makeStats(data?.year ?? serverYear)));
	fixture.upload.mockReturnValue({ filePromise: Promise.resolve({ id: 'image' }) });
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
	vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['image'], { type: 'image/png' })));
	vi.stubGlobal('Image', class {
		crossOrigin = '';
		naturalWidth = 128;
		naturalHeight = 64;
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		imageSrc = '';
		get src() { return this.imageSrc; }
		set src(value: string) {
			this.imageSrc = value;
			images.push(this as unknown as HTMLImageElement);
		}
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function openStats() {
	const view = render(AnnualStats, {
		global: { stubs },
	});
	await waitFor(() => expect((view.getByRole('button', { name: /ノートで共有/ }) as HTMLButtonElement).disabled).toBe(false));
	return view;
}

function loadImages() {
	for (const image of images) image.onload?.(new Event('load'));
}

test('loads the server year once without sending the device year and shows yearly metrics', async () => {
	const view = await openStats();

	expect(fixture.api).toHaveBeenCalledTimes(1);
	expect(fixture.api).toHaveBeenCalledWith('i/annual-stats', {});
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(fixture.api).toHaveBeenCalledTimes(1);

	const select = view.getByRole('combobox', { name: '年を選択' }) as HTMLSelectElement;
	expect(select.value).toBe(String(serverYear));
	expect(Array.from(select.options).map(option => Number(option.value))).toEqual(
		Array.from({ length: serverYear - registeredYear + 1 }, (_, index) => serverYear - index),
	);
	expect(view.getByText('途中経過')).toBeTruthy();
	expect(view.getByText('投稿数')).toBeTruthy();
	expect(view.getByText('1234')).toBeTruthy();
	expect(view.getByText('17')).toBeTruthy();
	expect(view.getByText('投稿日数').parentElement?.textContent).toContain('120日');
	expect(view.getByText('もらったリアクションは、その年に投稿したノートに付いた数です。')).toBeTruthy();
	expect(view.getByText('よく使った絵文字 TOP 5')).toBeTruthy();
	expect(view.getByText('もらった絵文字 TOP 5')).toBeTruthy();
	expect(view.getByRole('img', { name: '1月: 100件' })).toBeTruthy();
	expect(view.getByRole('img', { name: '12月: 0件' })).toBeTruthy();
	expect(view.queryByText('My channel')).toBeNull();
	expect(view.getByText('25件のリアクション')).toBeTruthy();
	const link = view.getByRole('link', { name: /ノートを見る/ });
	expect(link.getAttribute('href')).toBe('/notes/note123');
});

test('shows loading until the initial response determines the year', async () => {
	let resolveInitial: (value: unknown) => void = () => {};
	fixture.api.mockImplementationOnce(() => new Promise(resolve => {
		resolveInitial = resolve;
	}));
	const view = render(AnnualStats, {
		global: { stubs: { ...stubs, MkLoading: { template: '<div>loading</div>' } } },
	});
	expect(view.queryByRole('combobox')).toBeNull();
	expect(view.getByText('loading')).toBeTruthy();
	resolveInitial(makeStats(serverYear));
	await waitFor(() => expect(view.getByRole('combobox')).toBeTruthy());
	expect(fixture.api).toHaveBeenCalledTimes(1);
	expect(fixture.api).toHaveBeenCalledWith('i/annual-stats', {});
});

test.each([
	['端末の年がサーバーより1年進んでいる', -1],
	['端末の年がサーバーより1年遅れている', 1],
])('%s場合もサーバーの年を選択肢と途中経過判定に使う', async (_label, offset) => {
	serverYear = deviceYear + offset;
	const view = await openStats();

	expect(fixture.api).toHaveBeenCalledTimes(1);
	expect(fixture.api).toHaveBeenCalledWith('i/annual-stats', {});
	const select = view.getByRole('combobox', { name: '年を選択' }) as HTMLSelectElement;
	expect(select.value).toBe(String(serverYear));
	expect(Array.from(select.options).map(option => Number(option.value))).toEqual(
		Array.from({ length: serverYear - registeredYear + 1 }, (_, index) => serverYear - index),
	);
	expect(view.getByText('途中経過')).toBeTruthy();

	await fireEvent.update(select, String(serverYear - 1));
	await waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith('i/annual-stats', { year: serverYear - 1 }));
	await waitFor(() => expect(view.getByText('777')).toBeTruthy());
	expect(view.queryByText('途中経過')).toBeNull();
});

test('1月の既定年とサーバー基準の登録年を使い、今年だけ途中経過と表示する', async () => {
	fixture.api.mockResolvedValueOnce(makeStats(serverYear - 1, { minYear: serverYear - 2 }));
	const view = await openStats();
	const select = view.getByRole('combobox') as HTMLSelectElement;
	expect(Array.from(select.options, option => Number(option.value))).toEqual([serverYear, serverYear - 1, serverYear - 2]);
	expect(select.value).toBe(String(serverYear - 1));
	expect(view.queryByText('途中経過')).toBeNull();
	expect(fixture.api).toHaveBeenCalledOnce();
	await fireEvent.update(select, String(serverYear));
	await waitFor(() => expect(view.getByText('途中経過')).toBeTruthy());
});

test.each(['画像を保存', '共有', 'ノートで共有'])('%s の描画中に年と公開設定を変えても開始時点の内容だけを使う', async button => {
	const share = vi.fn();
	vi.stubGlobal('navigator', { share, canShare: () => true });
	const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	const view = await openStats();
	await fireEvent.click(view.getByRole('button', { name: button }));
	await waitFor(() => expect(images).toHaveLength(3));
	await fireEvent.update(view.getByRole('combobox'), String(serverYear - 1));
	await waitFor(() => expect(view.getByText('777')).toBeTruthy());
	await fireEvent.click(view.getByRole('button', { name: '表示する' }));
	loadImages();
	const action = button === '画像を保存' ? download : button === '共有' ? share : fixture.post;
	await waitFor(() => expect(action).toHaveBeenCalledOnce());
	const drawn = ctx.fillText.mock.calls.map(call => call[0]).join('\n');
	expect(drawn).toContain(`${serverYear}年のまとめ · 途中経過`);
	expect(drawn).not.toContain('My channel');
	if (button !== '画像を保存') {
		const text = button === '共有' ? share.mock.calls[0][0].text : fixture.post.mock.calls[0][0].initialText;
		expect(text).toContain(`${serverYear}年のまとめ`);
		expect(text).toContain('1,234件');
		expect(text).not.toContain('My channel');
	}
});

test.each([[100, 100], [undefined, 240]])('横長の絵文字を年間・週間それぞれの幅上限に収める (%s)', async (maxReactionWidth, expected) => {
	const draw = drawReactionRanking(ctx as unknown as CanvasRenderingContext2D, [{ reaction: ':wide:', count: 3 }], 0, 40, { maxReactionWidth });
	Object.defineProperty(images[0], 'naturalWidth', { value: 1280 });
	loadImages();
	await draw;
	expect(ctx.drawImage.mock.calls[0][3]).toBe(expected);
});

test('switches year and hides the channel until shown', async () => {
	const view = await openStats();
	const select = view.getByRole('combobox', { name: '年を選択' });
	await fireEvent.update(select, String(serverYear - 1));
	await waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith('i/annual-stats', { year: serverYear - 1 }));
	await waitFor(() => expect(view.getByText('777')).toBeTruthy());
	expect(view.queryByText('途中経過')).toBeNull();
	expect(view.queryByText('My channel')).toBeNull();
	await fireEvent.click(view.getByRole('button', { name: '表示する' }));
	expect(view.getByText('My channel')).toBeTruthy();
});

test('ignores an older response that arrives after a newer year response', async () => {
	const view = await openStats();
	const pending = new Map<number, (value: unknown) => void>();
	fixture.api.mockImplementation((_endpoint: string, data: { year?: number }) => new Promise(resolve => {
		pending.set(data.year!, resolve);
	}));
	const select = view.getByRole('combobox', { name: '年を選択' });
	const olderYear = serverYear - 2;
	const newerYear = serverYear - 1;
	await fireEvent.update(select, String(olderYear));
	await waitFor(() => expect(pending.has(olderYear)).toBe(true));
	await fireEvent.update(select, String(newerYear));
	await waitFor(() => expect(pending.has(newerYear)).toBe(true));
	pending.get(newerYear)!(makeStats(newerYear, { notesCount: 222 }));
	await waitFor(() => expect(view.getByText('222')).toBeTruthy());
	pending.get(olderYear)!(makeStats(olderYear, { notesCount: 111 }));
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(view.getByText('222')).toBeTruthy();
	expect(view.queryByText('111')).toBeNull();
});

test('keeps the channel name and note link out of the share text by default', async () => {
	const view = await openStats();
	await fireEvent.click(view.getByRole('button', { name: /ノートで共有/ }));
	await waitFor(() => expect(images).toHaveLength(3));
	loadImages();
	await waitFor(() => expect(fixture.post).toHaveBeenCalledOnce());
	const text = fixture.post.mock.calls[0][0].initialText as string;
	expect(text).toContain(`📊 ${serverYear}年のまとめ · Annual Stats`);
	expect(text).toContain('投稿：1,234件（120日）');
	expect(text).toContain('送ったリアクション：42回');
	expect(text).toContain('もらったリアクション：56回');
	expect(text).toContain('最長連続投稿：17日');
	expect(text).toContain('よく使った絵文字 TOP 5');
	expect(text).toContain('もらった絵文字 TOP 5');
	expect(text).not.toContain('My channel');
	expect(text).not.toContain('note123');
	expect(text).not.toContain('/notes/');
	const drawnTexts = ctx.fillText.mock.calls.map(call => String(call[0]));
	expect(drawnTexts.some(value => value.includes('途中経過'))).toBe(true);
	expect(drawnTexts.some(value => value.includes('今年は途中経過です'))).toBe(false);
	expect(drawnTexts).toContain('よく使った絵文字 TOP 5');
	expect(drawnTexts).toContain('もらった絵文字 TOP 5');
	expect(drawnTexts.some(value => value.includes('120日'))).toBe(true);
	expect(drawnTexts.some(value => value.includes('17日'))).toBe(true);

	fixture.post.mockClear();
	images.length = 0;
	ctx.fillText.mockClear();
	await fireEvent.click(view.getByRole('button', { name: '表示する' }));
	await fireEvent.click(view.getByRole('button', { name: /ノートで共有/ }));
	await waitFor(() => expect(images).toHaveLength(3));
	loadImages();
	await waitFor(() => expect(fixture.post).toHaveBeenCalledOnce());
	const withChannel = fixture.post.mock.calls[0][0].initialText as string;
	expect(withChannel).toContain('一番投稿したチャンネル');
	expect(withChannel).not.toContain('今年一番投稿したチャンネル');
	expect(withChannel).toContain('My channel（8件）');
	expect(withChannel).not.toContain('note123');
	const withChannelDrawnTexts = ctx.fillText.mock.calls.map(call => String(call[0]));
	expect(withChannelDrawnTexts).toContain('一番投稿したチャンネル: My channel');
	expect(withChannelDrawnTexts.some(value => value.includes('今年一番投稿したチャンネル'))).toBe(false);
});

test('uses year-neutral wording on past years in screen, share text and image', async () => {
	const view = await openStats();
	const select = view.getByRole('combobox', { name: '年を選択' });
	const pastYear = serverYear - 1;
	fixture.api.mockResolvedValue(makeStats(pastYear, {
		notesCount: 0,
		reactionsCount: 0,
		receivedReactionsCount: 0,
		postingDaysCount: 0,
		longestStreakDays: 0,
		monthlyNotesCounts: Array(12).fill(0),
		topReactions: [],
		topReceivedReactions: [],
		topPostedChannel: null,
		mostReactedNote: null,
	}));
	await fireEvent.update(select, String(pastYear));
	await waitFor(() => expect(view.getByText('この年は投稿がありません')).toBeTruthy());
	expect(view.getByText('一番投稿したチャンネル')).toBeTruthy();
	expect(view.getByText('チャンネルへの投稿はありません')).toBeTruthy();
	expect(view.getByText('送ったリアクションはありません')).toBeTruthy();
	expect(view.getByText('もらったリアクションはありません')).toBeTruthy();
	expect(view.queryByText(/今年/)).toBeNull();

	await fireEvent.click(view.getByRole('button', { name: /ノートで共有/ }));
	await waitFor(() => expect(fixture.post).toHaveBeenCalledOnce());
	const text = fixture.post.mock.calls[0][0].initialText as string;
	expect(text).toContain(`${pastYear}年のまとめ`);
	expect(text).toContain('よく使った絵文字 TOP 5');
	expect(text).not.toContain('今年');
	const drawnTexts = ctx.fillText.mock.calls.map(call => String(call[0]));
	expect(drawnTexts.some(value => value.includes('途中経過'))).toBe(false);
	expect(drawnTexts.some(value => value.includes('今年'))).toBe(false);
	expect(drawnTexts).toContain('よく使った絵文字 TOP 5');
	expect(drawnTexts).toContain('もらった絵文字 TOP 5');
});

test('shows an empty state when there are no posts', async () => {
	fixture.api.mockResolvedValue(makeStats(serverYear, {
		notesCount: 0,
		reactionsCount: 0,
		receivedReactionsCount: 0,
		postingDaysCount: 0,
		longestStreakDays: 0,
		monthlyNotesCounts: Array(12).fill(0),
		topReactions: [],
		topReceivedReactions: [],
		topPostedChannel: null,
		mostReactedNote: null,
	}));
	const view = await openStats();
	expect(view.getByText('この年は投稿がありません')).toBeTruthy();
	expect(view.getByText('送ったリアクションはありません')).toBeTruthy();
	expect(view.getByText('もらったリアクションはありません')).toBeTruthy();
	expect(view.getByText('チャンネルへの投稿はありません')).toBeTruthy();
	expect(view.getByText('リアクションをもらったノートはありません')).toBeTruthy();
});

test('shows an error and retries the initial request without a year', async () => {
	fixture.api.mockRejectedValueOnce(new Error('failed'));
	const view = render(AnnualStats, {
		global: { stubs },
	});
	await waitFor(() => expect(view.getByRole('button', { name: 'retry' })).toBeTruthy());
	await fireEvent.click(view.getByRole('button', { name: 'retry' }));
	await waitFor(() => expect(view.getByText('1234')).toBeTruthy());
	expect(fixture.api).toHaveBeenCalledTimes(2);
	expect(fixture.api.mock.calls[0][1]).toEqual({});
	expect(fixture.api.mock.calls[1][1]).toEqual({});
	expect(fixture.api.mock.calls[1][1]).not.toHaveProperty('year');
});
