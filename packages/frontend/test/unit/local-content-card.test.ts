/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/vue';
import { url as local } from '@@/js/config.js';
import { getLocalContent } from '@/utility/url-preview.js';
import MkUrlContentCard from '@/components/MkUrlContentCard.vue';
import Mfm from '@/components/global/MkMfm.js';
import { instance } from '@/instance.js';
import { i18n } from '@/i18n.js';

const api = vi.hoisted(() => vi.fn<(endpoint: string, params: unknown) => Promise<unknown>>(async () => []));
vi.mock('@/utility/misskey-api.js', () => ({
	// 設定の同期など、読み込み時に走るアカウント系の通信は検証対象から除く
	misskeyApi: (endpoint: string, params: unknown) => endpoint.startsWith('i/') ? Promise.resolve([]) : api(endpoint, params),
}));
vi.mock('@/i.js', () => ({ $i: { id: 'viewer', mutedWords: [['mute']], policies: {} } }));
vi.mock('@/components/global/MkA.vue', () => ({ default: {} }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { dataSaver: {} }, r: { enableInfiniteScroll: { value: false }, dataSaver: { value: {} } } } }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/router.js', () => ({ mainRouter: {}, useRouter: () => ({}) }));
const global = {
	stubs: {
		MkA: { props: ['to'], template: '<a :href="to"><slot/></a>' },
		MkAvatar: true, MkUserName: true, MkAcct: true, MkTime: true, MkLoading: true, MkEllipsis: true,
	},
	directives: { appear: {} },
};

afterEach(() => {
	cleanup();
	api.mockReset();
});

test.each(['clips/a', 'timeline/list/a', 'list/a', 'roles/a', 'gallery/a', 'play/a', 'announcements/a', 'channels/a', '@alice/pages/a', 'tags/海'])('only previews local %s', path => {
	expect(getLocalContent(`${local}/${path}/?q=1#test`)?.path).toBe(encodeURI(`/${path}/?q=1#test`));
	expect(getLocalContent(`https://other.invalid/${path}`)).toBeNull();
});

test.each(['/gallery/new', '/play/new', '/channels/new', '/clips/a/edit', '/clips/a%2Fb', '/my/antennas/create', '/@alice@other.invalid', '/calls/a', '/events/a', '/notes/a', '/timeline/antenna/a', '/@alice', 'javascript:alert(1)'])('ignores %s', path => {
	expect(getLocalContent(path)).toBeNull();
});

test('explains and links to a clip the viewer cannot access', async () => {
	api.mockRejectedValueOnce({ code: 'NO_SUCH_CLIP' });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/clips/private')! }, global });
	await waitFor(() => expect(view.container.textContent).toContain(i18n.ts._urlContentCard.privateOrDeleted));
	expect(view.getByRole('link').getAttribute('href')).toBe('/clips/private');
	expect(api).toHaveBeenCalledTimes(1);
});

test.each([
	['channels/a', 'NO_SUCH_CHANNEL', i18n.ts.notFound],
	['clips/a', 'INTERNAL_ERROR', i18n.ts.failedToPreviewUrl],
])('explains why %s failed with %s', async (path, code, message) => {
	api.mockRejectedValueOnce({ code });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/' + path)! }, global });
	await waitFor(() => expect(view.container.textContent).toContain(message));
});

test.each([
	['channels/a', i18n.ts.channel, { name: 'Travel', isArchived: true, bannerUrl: 'https://example.com/hidden.png', usersCount: 1, notesCount: 1 }],
	['gallery/a', i18n.ts.gallery, { title: 'Travel', files: [{ id: 'f', isSensitive: false, thumbnailUrl: 'https://example.com/hidden.png' }], likedCount: 0 }],
])('treats a sensitive %s as sensitive as a whole', async (path, kind, content) => {
	api.mockResolvedValueOnce({ ...content, id: 'a', isSensitive: true, description: 'secret' });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/' + path)! }, global });
	await waitFor(() => expect(view.container.textContent).toContain(i18n.ts._urlContentCard.sensitive));
	expect(view.getByText(kind)).toBeTruthy();
	expect(view.container.innerHTML).not.toContain('hidden.png');
	expect(view.container.textContent).not.toContain('secret');
});

test('does not mark a whole gallery post sensitive because of one file', async () => {
	api.mockResolvedValueOnce({ title: 'Sea', isSensitive: false, files: [{ id: 'f', isSensitive: true }], likedCount: 0 });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/gallery/a')! }, global });
	await view.findByText(i18n.ts._urlContentCard.sensitiveImage);
	expect(view.container.textContent).not.toContain(i18n.ts._urlContentCard.sensitive);
});

test('tells a private Play is still visible to anyone with its URL', async () => {
	api.mockResolvedValueOnce({ title: 'Map', visibility: 'private', likedCount: 0 });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/play/a')! }, global });
	await waitFor(() => expect(view.container.textContent).toContain(i18n.ts._urlContentCard.unlisted));
	expect(view.container.textContent).not.toContain(i18n.ts._urlContentCard.onlyYou);
});

test('shows channel overview', async () => {
	api.mockResolvedValueOnce({ id: 'a', name: 'Travel', description: 'About trips', isArchived: true, color: '#123456', usersCount: 12, notesCount: 34 });
	const view = render(MkUrlContentCard, { props: { content: getLocalContent('/channels/a')! }, global });
	await view.findByText('About trips');
	expect(view.getByText(i18n.tsx._channel.usersCount({ n: '12' }))).toBeTruthy();
	expect(view.getByText(i18n.tsx._channel.notesCount({ n: '34' }))).toBeTruthy();
});

test('replaces a bare local URL with a card and keeps it across rerenders', async () => {
	instance.enableUrlPreview = true;
	api.mockResolvedValue({ name: 'Trips', favoritedCount: 0 });
	const view = render(Mfm, { props: { text: `look ${local}/clips/a` }, global });
	await view.findByText('Trips');
	expect(view.container.textContent).not.toContain('clips/a');
	await view.rerender({ text: `look! ${local}/clips/a` });
	expect(view.getByText('Trips')).toBeTruthy();
	expect(api).toHaveBeenCalledTimes(1);
});
