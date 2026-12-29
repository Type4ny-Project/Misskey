/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { effectScope } from 'vue';
import type { EffectScope } from 'vue';

/**
 * ノートの状態 (リアクション、CWの開閉など) と購読を、ノートのコンポーネントより長く保持する。
 *
 * バーチャルスクロールでは描画範囲から外れたノートのコンポーネントが破棄されるため、
 * 状態をコンポーネントに持たせると、範囲外にある間の更新や操作の結果が失われる。
 */
export class NoteStateStore {
	private entries = new Map<string, { scope: EffectScope; state: unknown; }>();

	public has(id: string): boolean {
		return this.entries.has(id);
	}

	/**
	 * 保持している状態を返す。なければ create で作る。
	 * create 内の watch や onScopeDispose は、コンポーネントではなく状態の寿命に従う。
	 */
	public getOrCreate<T>(id: string, create: () => T): T {
		const entry = this.entries.get(id);
		if (entry != null) return entry.state as T;

		const scope = effectScope(true);
		const state = scope.run(create) as T;
		this.entries.set(id, { scope, state });
		return state;
	}

	/**
	 * ids に含まれないノートの状態を破棄する
	 */
	public retain(ids: ReadonlySet<string>): void {
		for (const [id, { scope }] of this.entries) {
			if (ids.has(id)) continue;
			this.entries.delete(id);
			scope.stop();
		}
	}

	public dispose(): void {
		this.retain(new Set());
	}
}
