<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<article :class="[$style.root, { [$style.cancelled]: event.isCancelled, [$style.embedded]: embedded, [$style.animation]: prefer.s.animation }]" class="_panel">
	<MkA :to="`/events/${event.id}`" :class="$style.link" :aria-label="event.title"/>
	<div v-if="event.imageUrl" :class="$style.image"><img :src="event.imageUrl" alt="" loading="lazy" decoding="async"/></div>
	<div :class="$style.main">
		<div :class="$style.date">
			<div :class="$style.month">{{ formatMonth(startAt) }}</div>
			<div :class="$style.day">{{ startAt.getDate() }}</div>
			<div :class="$style.weekday">{{ formatWeekday(startAt) }}</div>
		</div>
		<div :class="$style.body">
			<div :class="$style.title">{{ event.title }}</div>
			<div :class="$style.meta">
				<span v-if="event.status !== 'approved'" :class="$style.hiddenLabel"><i class="ti ti-eye-off"></i> {{ getEventStatusLabel(event.status) }}</span>
				<span v-if="event.isCancelled" :class="$style.cancelledLabel"><i class="ti ti-calendar-off"></i> {{ i18n.ts._events.cancelled }}</span>
				<span v-else-if="isEventLive(event, now)" :class="$style.live"><i class="ti ti-circle-filled" :class="$style.liveIcon"></i> {{ i18n.ts._events.live }}</span>
				<span><i class="ti ti-clock"></i> {{ formatEventHours(event) }}</span>
				<span v-if="event.isOnline || event.place"><i :class="event.isOnline ? 'ti ti-device-desktop' : 'ti ti-map-pin'"></i> {{ event.place ?? i18n.ts._events.online }}</span>
				<span v-if="event.uri != null && event.createdBy.host != null"><i class="ti ti-world"></i> {{ event.createdBy.host }}</span>
				<span v-if="event.channel && !hideChannel"><i class="ti ti-device-tv"></i> {{ event.channel.name }}</span>
			</div>
			<div :class="$style.footer">
				<MkEventParticipants v-if="event.goingCount > 0" :event="event" :limit="embedded ? 3 : 5" :class="$style.front"/>
				<MkEventJoinButton v-if="!event.isCancelled && !isEventEnded(event, now)" :event="event" :class="[$style.front, $style.join]"/>
			</div>
		</div>
	</div>
</article>
</template>

<script lang="ts" setup>
import { computed } from 'vue';
import * as Misskey from 'misskey-js';
import { useLowresTime } from '@@/js/use-lowres-time.js';
import MkEventJoinButton from '@/components/MkEventJoinButton.vue';
import MkEventParticipants from '@/components/MkEventParticipants.vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { formatEventHours, formatMonth, formatWeekday, isEventEnded, isEventLive } from '@/utility/event-date.js';
import { getEventStatusLabel } from '@/utility/event-status.js';

const props = defineProps<{
	event: Misskey.entities.Event;
	embedded?: boolean;
	hideChannel?: boolean;
}>();

const now = useLowresTime();
const startAt = computed(() => new Date(props.event.startAt));
</script>

<style lang="scss" module>
.root {
	position: relative;
	container-type: inline-size;

	&:hover .image > img {
		transform: scale(1.03);
	}

	&.embedded {
		margin: 8px 0;
		border: solid 1px var(--MI_THEME-divider);
	}
}

.link {
	position: absolute;
	inset: 0;
	z-index: 1;
	border-radius: inherit;

	&:focus-visible {
		outline-offset: -2px;
	}
}

.image {
	height: 140px;
	overflow: clip;

	> img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
}

.animation .image > img {
	transition: transform 0.5s cubic-bezier(0.23, 1, 0.32, 1);
}

.main {
	display: flex;
	gap: 16px;
	padding: 16px;
}

.date {
	flex-shrink: 0;
	width: 48px;
	text-align: center;
	line-height: 1.25;
}

.month,
.weekday {
	font-size: 85%;
}

.day {
	font-size: 170%;
	font-weight: bold;
	color: var(--MI_THEME-fgHighlighted);
}

.body {
	flex: 1;
	min-width: 0;
}

.title {
	font-size: 110%;
	font-weight: bold;
	color: var(--MI_THEME-fgHighlighted);
}

.meta {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 14px;
	margin-top: 4px;
	font-size: 90%;
}

.live {
	font-weight: bold;
	color: var(--MI_THEME-accent);
}

.liveIcon {
	font-size: 70%;
}

.animation .liveIcon {
	animation: live 1.6s ease-in-out infinite alternate;
}

@keyframes live {
	from { opacity: 1; }
	to { opacity: 0.3; }
}

.footer {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px;
	margin-top: 12px;

	&:empty {
		display: none;
	}
}

/* カード全体のリンクより手前に出し、個別に押せるようにする */
.front {
	position: relative;
	z-index: 2;
}

.join {
	margin-left: auto;
}

.cancelled {
	.title {
		text-decoration: line-through;
	}

	.date,
	.title {
		opacity: 0.6;
	}
}

.hiddenLabel {
	font-weight: bold;
	color: var(--MI_THEME-warn);
}

.cancelledLabel {
	font-weight: bold;
	color: var(--MI_THEME-error);
}

@container (max-width: 450px) {
	.image {
		height: 110px;
	}

	.main {
		gap: 10px;
		padding: 14px 12px;
	}

	.date {
		width: 40px;
	}
}
</style>
