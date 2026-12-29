/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { FastifyInstance } from 'fastify';

/** server.close() の時点では処理中だった接続も、応答が完了したら解放する。 */
export function registerHttpDrain(fastify: FastifyInstance): void {
	let closing = false;
	fastify.addHook('preClose', done => {
		closing = true;
		done();
	});
	fastify.addHook('onResponse', (_request, _reply, done) => {
		// ストリームなど、終了開始前にヘッダーを送信した応答も対象にする。
		if (closing) fastify.server.closeIdleConnections();
		done();
	});
}
