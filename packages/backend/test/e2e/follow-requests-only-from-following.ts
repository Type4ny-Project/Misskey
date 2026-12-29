/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { api, castAsError, signup } from '../utils.js';

describe('フォローしている人からのフォローリクエストだけを受け付ける', () => {
	test('設定の初期値はfalseで、更新でき、他の人にも公開される', async () => {
		const user = await signup();
		const other = await signup();
		expect((await api('i', {}, user)).body).toMatchObject({ followRequestsOnlyFromFollowing: false });
		const updated = await api('i/update', { followRequestsOnlyFromFollowing: true }, user);
		expect(updated.status).toBe(200);
		expect(updated.body).toMatchObject({ followRequestsOnlyFromFollowing: true });
		expect((await api('users/show', { userId: user.id }, other)).body).toMatchObject({ followRequestsOnlyFromFollowing: true });
	});

	test('設定がオフなら、フォローしていない人からのリクエストも承認待ちになる', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('i/update', { isLocked: true }, receiver);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ canSendFollowRequest: true });
		expect((await api('following/create', { userId: receiver.id }, follower)).status).toBe(200);
		expect((await api('users/show', { userId: receiver.id }, follower)).body)
			.toMatchObject({ isFollowing: false, hasPendingFollowRequestFromYou: true });
	});

	test('設定がオンなら、フォローしていない人からのリクエストを拒否する', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('i/update', { isLocked: true, followRequestsOnlyFromFollowing: true }, receiver);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ canSendFollowRequest: false });
		const res = await api('following/create', { userId: receiver.id }, follower);
		expect(res.status).toBe(400);
		expect(castAsError(res.body).error.code).toBe('FOLLOW_REQUESTS_ONLY_FROM_FOLLOWING');
		expect((await api('users/show', { userId: receiver.id }, follower)).body)
			.toMatchObject({ isFollowing: false, hasPendingFollowRequestFromYou: false });
		expect((await api('following/requests/list', {}, receiver)).body).toHaveLength(0);
	});

	test('設定がオンでも、フォローしている人からのリクエストは承認待ちになる', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('following/create', { userId: follower.id }, receiver);
		await api('i/update', { isLocked: true, followRequestsOnlyFromFollowing: true, autoAcceptFollowed: false }, receiver);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ canSendFollowRequest: true });
		expect((await api('following/create', { userId: receiver.id }, follower)).status).toBe(200);
		expect((await api('users/show', { userId: receiver.id }, follower)).body)
			.toMatchObject({ isFollowing: false, hasPendingFollowRequestFromYou: true });
	});

	test('設定がオンでも、フォローしている人の自動承認は従来どおり働く', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('following/create', { userId: follower.id }, receiver);
		await api('i/update', { isLocked: true, followRequestsOnlyFromFollowing: true, autoAcceptFollowed: true }, receiver);
		expect((await api('following/create', { userId: receiver.id }, follower)).status).toBe(200);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ isFollowing: true });
	});

	test('鍵アカウントでなければ、設定がオンでもすぐにフォローできる', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('i/update', { isLocked: false, followRequestsOnlyFromFollowing: true }, receiver);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ canSendFollowRequest: true });
		expect((await api('following/create', { userId: receiver.id }, follower)).status).toBe(200);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ isFollowing: true });
	});

	test('設定をオンにする前に届いていたリクエストは残る', async () => {
		const receiver = await signup();
		const follower = await signup();
		await api('i/update', { isLocked: true }, receiver);
		await api('following/create', { userId: receiver.id }, follower);
		await api('i/update', { followRequestsOnlyFromFollowing: true }, receiver);
		expect((await api('users/show', { userId: receiver.id }, follower)).body)
			.toMatchObject({ hasPendingFollowRequestFromYou: true });
		expect((await api('following/requests/accept', { userId: follower.id }, receiver)).status).toBe(204);
		expect((await api('users/show', { userId: receiver.id }, follower)).body).toMatchObject({ isFollowing: true });
	});
});
