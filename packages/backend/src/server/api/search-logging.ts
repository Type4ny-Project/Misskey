/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type Logger from '@/logger.js';

/** 登録済みのエンドポイント名で判定する。検索語は入力・応答・例外のいずれにも含まれ得る。 */
export function isSearchEndpoint(name: string): boolean {
	return /(?:^|\/)search(?:-|$)/.test(name);
}

/** リクエスト本文の読み取り完了と区別するため、HTTP 接続そのものの切断を測る。 */
export function observeSearchDisconnect(socket: FastifyRequest['socket'], logger: Logger, endpoint: 'notes/search' | 'notes/search-by-tag') {
	const id = randomUUID();
	const start = performance.now();
	let disconnected: number | undefined;
	const onClose = () => { disconnected = performance.now(); };
	if (socket.destroyed) disconnected = start;
	else socket.once('close', onClose);

	return {
		id,
		finish(): void {
			socket.off('close', onClose);
			if (disconnected == null) return;
			const end = performance.now();
			logger.write({
				level: 'info',
				eventName: 'api.search.disconnected',
				message: 'The HTTP connection closed before note search finished.',
				attributes: {
					'api.endpoint': endpoint,
					'request.id': id,
					'api.duration_ms': Math.round(end - start),
					'api.after_disconnect_ms': Math.round(end - disconnected),
				},
			});
		},
	};
}
