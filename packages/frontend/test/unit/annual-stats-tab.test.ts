/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import ActivityStats from '@/pages/user/activity.stats.vue';

vi.mock('@/pages/user/activity.weekly-stats.vue', () => ({ default: { props: ['user'], template: '<div>weekly-child</div>' } }));
vi.mock('@/pages/user/activity.annual-stats.vue', () => ({ default: { props: ['user'], template: '<div>annual-child</div>' } }));

afterEach(() => {
	cleanup();
});

test('shows weekly stats first and switches between weekly and annual', async () => {
	const view = render(ActivityStats, {
		props: { user: { id: 'user', createdAt: '2020-01-01T00:00:00Z' } as never },
	});
	const weekly = view.getByRole('tab', { name: /週間/ });
	const annual = view.getByRole('tab', { name: /年間/ });
	expect(weekly.getAttribute('aria-selected')).toBe('true');
	expect(annual.getAttribute('aria-selected')).toBe('false');
	expect(view.getByText('weekly-child')).toBeTruthy();
	await fireEvent.click(annual);
	expect(annual.getAttribute('aria-selected')).toBe('true');
	expect(view.getByText('annual-child')).toBeTruthy();
	await fireEvent.click(weekly);
	expect(view.getByText('weekly-child')).toBeTruthy();
});
