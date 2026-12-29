/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { onScopeDispose, readonly, ref, watch } from 'vue';
import type * as Misskey from 'misskey-js';
import type { Ref } from 'vue';
import { $i } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';

type OutboxBackfillStatus = Misskey.entities.UsersOutboxBackfillStatusResponse['status'];

const POLL_INTERVAL = 1000 * 2;
const TIMEOUT = 1000 * 60;

/**
 * ノートが無いリモートユーザーについて、サーバーが過去の投稿を取得し終えるまで状態を確認する。
 * ユーザーが再取得された時は確認し直す。
 */
export function useOutboxBackfill(getUser: () => Misskey.entities.UserDetailed): Readonly<Ref<OutboxBackfillStatus>> {
	const status = ref<OutboxBackfillStatus>(null);
	let stop = () => {};

	watch(getUser, (user) => {
		stop();
		if ($i == null || user.host == null || user.notesCount !== 0) {
			status.value = null;
			return;
		}

		const controller = new AbortController();
		let pollTimer: number | undefined;
		// 1分待っても終わらなければ、応答を待っている途中でも打ち切って取得済みの分だけ表示する。
		const deadlineTimer = window.setTimeout(() => finish(null), TIMEOUT);

		stop = () => {
			controller.abort();
			window.clearTimeout(pollTimer);
			window.clearTimeout(deadlineTimer);
		};

		function finish(result: OutboxBackfillStatus) {
			if (controller.signal.aborted) return;
			stop();
			status.value = result;
		}

		async function poll() {
			try {
				const res = await misskeyApi('users/outbox-backfill-status', { userId: user.id }, undefined, controller.signal);
				if (controller.signal.aborted) return;
				if (res.status === 'running') {
					pollTimer = window.setTimeout(poll, POLL_INTERVAL);
				} else {
					finish(res.status);
				}
			} catch {
				finish(null);
			}
		}

		status.value = 'running';
		void poll();
	}, { immediate: true });

	onScopeDispose(() => stop());

	return readonly(status);
}
