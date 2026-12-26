<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="event" class="_panel" :class="$style.root">
	<i class="ti ti-calendar-event" :class="$style.icon"></i>
	<div :class="$style.body">
		<div :class="$style.when"><b v-if="isEventLive(event, now)" :class="$style.live">{{ i18n.ts._events.live }}</b><template v-else>{{ i18n.ts._events.nextEvent }}</template> · {{ formatEventPeriod(event) }}</div>
		<MkA :to="`/events/${event.id}`" :class="$style.title">{{ event.title }}</MkA>
	</div>
	<div :class="$style.footer">
		<MkEventParticipants :event="event" :limit="3"/>
		<MkEventJoinButton :event="event"/>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { useLowresTime } from '@@/js/use-lowres-time.js';
import MkEventJoinButton from '@/components/MkEventJoinButton.vue';
import MkEventParticipants from '@/components/MkEventParticipants.vue';
import { useGlobalEvent } from '@/events.js';
import { i18n } from '@/i18n.js';
import { formatEventPeriod, isEventEnded, isEventLive } from '@/utility/event-date.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const props = defineProps<{
	channelId: string;
}>();

const now = useLowresTime();
const events = ref<Misskey.entities.Event[]>([]);
const event = computed(() => events.value.find(x => !x.isCancelled && !isEventEnded(x, now.value)) ?? null);

watch(() => props.channelId, async channelId => {
	events.value = [];
	const result = await misskeyApi('events/list', { channelId, sinceDate: Date.now(), limit: 10 }).catch(() => []);
	if (channelId === props.channelId) events.value = result;
}, { immediate: true });

useGlobalEvent('eventUpdated', updated => {
	events.value = events.value.map(x => x.id === updated.id ? updated : x);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px 14px;
	padding: 14px 16px;
}

.icon {
	font-size: 150%;
	color: var(--MI_THEME-accent);
}

.body {
	flex: 1 1 calc(100% - 60px);
	min-width: 0;
}

.when {
	font-size: 85%;
}

.live {
	color: var(--MI_THEME-accent);
}

.title {
	font-weight: bold;
	color: var(--MI_THEME-fgHighlighted);
}

.footer {
	display: flex;
	flex: 1;
	align-items: center;
	justify-content: space-between;
	gap: 14px;
}

@container (min-width: 650px) {
	.body {
		flex-basis: 0;
	}

	.footer {
		flex: none;
	}
}
</style>
