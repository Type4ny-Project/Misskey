<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<div :class="$style.switcher" role="tablist" :aria-label="i18n.ts._userStats.statsPeriod" @keydown.left.prevent="switchTab" @keydown.right.prevent="switchTab">
		<button
			:id="`${id}-weekly`"
			ref="weeklyTab"
			type="button"
			role="tab"
			:aria-controls="`${id}-weekly-panel`"
			:tabindex="mode === 'weekly' ? 0 : -1"
			:aria-selected="mode === 'weekly'"
			:class="[$style.tab, { [$style.active]: mode === 'weekly' }]"
			@click="mode = 'weekly'"
		>
			<i class="ti ti-calendar-week"></i>
			{{ i18n.ts._userStats.weekly }}
		</button>
		<button
			:id="`${id}-annual`"
			ref="annualTab"
			type="button"
			role="tab"
			:aria-controls="`${id}-annual-panel`"
			:tabindex="mode === 'annual' ? 0 : -1"
			:aria-selected="mode === 'annual'"
			:class="[$style.tab, { [$style.active]: mode === 'annual' }]"
			@click="mode = 'annual'"
		>
			<i class="ti ti-calendar-stats"></i>
			{{ i18n.ts._userStats.annual }}
		</button>
	</div>
	<div :id="`${id}-weekly-panel`" role="tabpanel" :aria-labelledby="`${id}-weekly`" :hidden="mode !== 'weekly'">
		<XWeeklyStats v-if="mode === 'weekly'" :user="user"/>
	</div>
	<div :id="`${id}-annual-panel`" role="tabpanel" :aria-labelledby="`${id}-annual`" :hidden="mode !== 'annual'">
		<XAnnualStats v-if="mode === 'annual'"/>
	</div>
</div>
</template>

<script lang="ts" setup>
import { ref, useId, useTemplateRef } from 'vue';
import type { entities } from 'misskey-js';
import { i18n } from '@/i18n.js';
import XWeeklyStats from './activity.weekly-stats.vue';
import XAnnualStats from './activity.annual-stats.vue';

defineProps<{
	user: entities.UserDetailed;
}>();

const mode = ref<'weekly' | 'annual'>('weekly');
const id = useId();
const weeklyTab = useTemplateRef('weeklyTab');
const annualTab = useTemplateRef('annualTab');

function switchTab(): void {
	mode.value = mode.value === 'weekly' ? 'annual' : 'weekly';
	(mode.value === 'weekly' ? weeklyTab : annualTab).value?.focus();
}
</script>

<style lang="scss" module>
.root {
	container-type: inline-size;
}

.switcher {
	display: inline-flex;
	gap: 2px;
	margin: 16px 16px 0;
	padding: 3px;
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.72);
	border: solid 1px color(from var(--MI_THEME-fg) srgb r g b / 0.08);
	border-radius: calc(var(--MI-radius) + 2px);
}

.tab {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 7px 14px;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.72);
	font: inherit;
	font-size: 0.9em;
	font-weight: 700;
	background: transparent;
	border: none;
	border-radius: var(--MI-radius);
	cursor: pointer;
}

.tab:hover {
	color: var(--MI_THEME-fg);
}

.tab:focus-visible {
	outline: solid 2px var(--MI_THEME-accent);
	outline-offset: 1px;
}

.active {
	color: var(--MI_THEME-accent);
	background: color(from var(--MI_THEME-accent) srgb r g b / 0.12);
}

@container (max-width: 420px) {
	.switcher {
		display: flex;
		margin: 12px 12px 0;
	}

	.tab {
		flex: 1 1 0;
		justify-content: center;
	}
}
</style>
