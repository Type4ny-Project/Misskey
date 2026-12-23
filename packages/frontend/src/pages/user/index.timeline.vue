<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkStickyContainer>
	<template #header>
		<MkTab
			v-model="tab"
			:tabs="[
				{ key: 'featured', label: i18n.ts.featured },
				{ key: 'notes', label: i18n.ts.notes },
				{ key: 'all', label: i18n.ts.all },
				{ key: 'files', label: i18n.ts.withFiles },
			]"
			:class="$style.tab"
		>
		</MkTab>
	</template>
	<MkNotesTimeline v-if="tab === 'featured'" :noGap="true" :paginator="featuredPaginator" :pullToRefresh="false" :class="$style.tl"/>
	<div v-else-if="backfillStatus === 'running'" :class="[$style.tl, $style.fetching]">
		<MkLoading/>
		<div>{{ i18n.ts.fetchingRemoteNotes }}</div>
	</div>
	<MkNotesTimeline v-else :noGap="true" :paginator="notesPaginator" :pullToRefresh="false" :emptyText="emptyText" :class="$style.tl"/>
</MkStickyContainer>
</template>

<script lang="ts" setup>
import { ref, computed, markRaw, onUnmounted } from 'vue';
import * as Misskey from 'misskey-js';
import MkNotesTimeline from '@/components/MkNotesTimeline.vue';
import MkTab from '@/components/MkTab.vue';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{
	user: Misskey.entities.UserDetailed;
}>();

const tab = ref<'featured' | 'notes' | 'all' | 'files'>('all');

const featuredPaginator = markRaw(new Paginator('users/featured-notes', {
	limit: 10,
	params: {
		userId: props.user.id,
	},
}));

const notesPaginator = markRaw(new Paginator('users/notes', {
	limit: 10,
	computedParams: computed(() => ({
		userId: props.user.id,
		withRenotes: tab.value === 'all',
		withReplies: tab.value === 'all',
		withChannelNotes: tab.value === 'all',
		withFiles: tab.value === 'files',
	})),
}));

// ノートが無いリモートユーザーは、サーバーが過去の投稿を取得し終えるまで待つ。
// 一覧は表示し直す時に読み込み直されるので、取得中は一覧を出さない。
const shouldWaitForBackfill = $i != null && props.user.host != null && props.user.notesCount === 0;
const backfillStatus = ref<'running' | 'done' | 'failed' | null>(shouldWaitForBackfill ? 'running' : null);
const emptyText = computed(() => {
	if (backfillStatus.value === 'done') return i18n.ts.noRemoteNotesYet;
	if (backfillStatus.value === 'failed') return i18n.ts.failedToFetchRemoteNotes;
	return undefined;
});

let disposed = false;
onUnmounted(() => {
	disposed = true;
});

async function waitForBackfill() {
	for (let i = 0; i < 30 && !disposed; i++) {
		const { status } = await misskeyApi('users/outbox-backfill-status', { userId: props.user.id });
		if (status !== 'running') {
			backfillStatus.value = status;
			return;
		}
		await new Promise(resolve => window.setTimeout(resolve, 2000));
	}
	// 1分待っても終わらなければ、取得済みの分だけ表示する。
	backfillStatus.value = null;
}

if (shouldWaitForBackfill) {
	waitForBackfill().catch(() => {
		backfillStatus.value = null;
	});
}

defineExpose({
	reload: () => (tab.value === 'featured' ? featuredPaginator : notesPaginator).reload(),
});
</script>

<style lang="scss" module>
.tab {
	padding: calc(var(--MI-margin) / 2) 0;
	background: var(--MI_THEME-bg);
}

.tl {
	background: var(--MI_THEME-bg);
	border-radius: var(--MI-radius);
	overflow: clip;
}

.fetching {
	padding: 32px;
	text-align: center;
	opacity: 0.7;
}
</style>
