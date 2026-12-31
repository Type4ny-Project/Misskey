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
	expect(weekly.tabIndex).toBe(0);
	expect(annual.tabIndex).toBe(-1);
	for (const tab of [weekly, annual]) {
		const panel = document.getElementById(tab.getAttribute('aria-controls')!);
		expect(panel?.getAttribute('role')).toBe('tabpanel');
		expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
	}
	weekly.focus();
	await fireEvent.keyDown(weekly, { key: 'ArrowRight' });
	expect(document.activeElement).toBe(annual);
	expect(weekly.tabIndex).toBe(-1);
	expect(annual.tabIndex).toBe(0);
	expect(view.getByRole('tabpanel').textContent).toBe('annual-child');
	await fireEvent.keyDown(annual, { key: 'ArrowLeft' });
	expect(document.activeElement).toBe(weekly);
	expect(view.getByRole('tabpanel').textContent).toBe('weekly-child');
	await fireEvent.click(annual);
	expect(annual.getAttribute('aria-selected')).toBe('true');
	expect(view.getByText('annual-child')).toBeTruthy();
	await fireEvent.click(weekly);
	expect(view.getByText('weekly-child')).toBeTruthy();
});
