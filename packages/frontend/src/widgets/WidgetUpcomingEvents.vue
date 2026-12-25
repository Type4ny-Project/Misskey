<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkContainer data-testid="mkw-upcomingEvents">
	<template #icon><i class="ti ti-calendar-event"></i></template>
	<template #header>{{ i18n.ts._widgets.upcomingEvents }}</template>
	<MkLoading v-if="fetching"/>
	<TransitionGroup
		v-else-if="events.length > 0" tag="div" :class="$style.list"
		:name="prefer.s.animation ? 'event' : ''"
		:enterActiveClass="prefer.s.animation ? $style.active : ''"
		:leaveActiveClass="prefer.s.animation ? $style.leaveActive : ''"
		:enterFromClass="prefer.s.animation ? $style.hidden : ''"
		:leaveToClass="prefer.s.animation ? $style.hidden : ''"
		:moveClass="prefer.s.animation ? $style.active : ''"
	>
		<MkA v-for="event in events" :key="event.id" :to="`/events/${event.id}`" :class="$style.item">
			<div :class="$style.title">{{ event.title }}</div>
			<div :class="$style.when">{{ formatEventPeriod(event) }}</div>
			<div v-if="event.myParticipation" :class="$style.when"><i :class="event.myParticipation.status === 'going' ? 'ti ti-check' : 'ti ti-star'"></i> {{ event.myParticipation.status === 'going' ? i18n.ts._events.going : i18n.ts._events.interested }}</div>
		</MkA>
	</TransitionGroup>
	<div v-else :class="$style.empty">{{ i18n.ts._events.noSchedule }}</div>
</MkContainer>
</template>

<script lang="ts" setup>
import { ref } from 'vue';
import * as Misskey from 'misskey-js';
import { useInterval } from '@@/js/use-interval.js';
import type { WidgetComponentExpose, WidgetComponentProps } from '@/widgets/widget.js';
import MkContainer from '@/components/MkContainer.vue';
import { useGlobalEvent } from '@/events.js';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { formatEventPeriod } from '@/utility/event-date.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const SHOWN_LIMIT = 4;

const props = defineProps<WidgetComponentProps<Record<string, never>>>();

const events = ref<Misskey.entities.Event[]>([]);
const fetching = ref(true);

async function fetchEvents() {
	// 中止になったイベントを除いても足りるよう、少し多めに取得する
	const result = await misskeyApi('events/my-schedule', { limit: SHOWN_LIMIT * 2 }).catch(() => null);
	if (result != null) events.value = result.filter(event => !event.isCancelled).slice(0, SHOWN_LIMIT);
	fetching.value = false;
}

useInterval(fetchEvents, 1000 * 60 * 10, {
	immediate: true,
	afterMounted: true,
});

useGlobalEvent('eventUpdated', () => {
	fetchEvents();
});

defineExpose<WidgetComponentExpose>({
	name: 'upcomingEvents',
	configure: () => {},
	id: props.widget ? props.widget.id : null,
});
</script>

<style lang="scss" module>
.list {
	position: relative;
}

.item {
	display: block;
	box-sizing: border-box;
	width: 100%;
	padding: 12px 16px;

	&:not(:last-child) {
		border-bottom: solid 0.5px var(--MI_THEME-divider);
	}

	&:hover {
		text-decoration: none;
		background: var(--MI_THEME-panelHighlight);
	}
}

.title {
	font-weight: bold;
}

.when {
	font-size: 85%;
	opacity: 0.8;
}

.empty {
	padding: 16px;
	font-size: 90%;
	text-align: center;
	opacity: 0.7;
}

.active {
	transition: opacity 0.4s cubic-bezier(0.23, 1, 0.32, 1), transform 0.4s cubic-bezier(0.23, 1, 0.32, 1);
}

.leaveActive {
	position: absolute;
	transition: opacity 0.2s ease, transform 0.2s ease;
}

.hidden {
	opacity: 0;
	transform: translateX(16px);
}
</style>
