<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<div class="_panel">
		<div :class="$style.header">
			<button class="_button" :class="$style.nav" :aria-label="i18n.ts._events.previousMonth" @click="move(-1)"><i class="ti ti-chevron-left"></i></button>
			<div :class="$style.title">{{ formatYearMonth(month) }}</div>
			<button class="_button" :class="$style.nav" :aria-label="i18n.ts._events.nextMonth" @click="move(1)"><i class="ti ti-chevron-right"></i></button>
			<MkButton small rounded :class="$style.today" @click="goToday">{{ i18n.ts._events.today }}</MkButton>
		</div>
		<div :class="$style.weekdays" aria-hidden="true"><div v-for="name in weekdays" :key="name">{{ name }}</div></div>
		<div :class="$style.viewport">
			<Transition
				:name="prefer.s.animation ? 'month' : ''"
				:enterActiveClass="prefer.s.animation ? $style.slideActive : ''"
				:leaveActiveClass="prefer.s.animation ? $style.slideLeaveActive : ''"
				:enterFromClass="prefer.s.animation ? (direction > 0 ? $style.right : $style.left) : ''"
				:leaveToClass="prefer.s.animation ? (direction > 0 ? $style.left : $style.right) : ''"
			>
				<div :key="month.getTime()" :class="$style.grid">
					<button
						v-for="cell in cells" :key="cell.date.getTime()"
						class="_button"
						:class="[$style.cell, { [$style.outside]: cell.date.getMonth() !== month.getMonth(), [$style.selected]: isSameDay(cell.date, selected) }]"
						:aria-label="i18n.tsx._events.dayWithCount({ day: formatDay(cell.date), n: cell.events.length })"
						:aria-pressed="isSameDay(cell.date, selected)"
						@click="selected = cell.date"
					>
						<span :class="[$style.number, { [$style.isToday]: isSameDay(cell.date, today) }]">{{ cell.date.getDate() }}</span>
						<span :class="$style.chips">
							<span v-for="event in cell.events.slice(0, 3)" :key="event.id" :class="[$style.chip, { [$style.going]: event.myParticipation?.status === 'going' }]"><span>{{ event.title }}</span></span>
						</span>
					</button>
				</div>
			</Transition>
		</div>
	</div>

	<MkFoldableSection>
		<template #header>{{ formatDay(selected) }}</template>
		<MkEventList v-if="selectedEvents.length > 0" :key="selected.getTime()" :events="selectedEvents"/>
		<MkResult v-else-if="!fetching" type="empty" :text="i18n.ts._events.noEventsOnThisDay"/>
	</MkFoldableSection>
</div>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import MkEventList from '@/components/MkEventList.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';
import { useGlobalEvent } from '@/events.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { formatDay, formatYearMonth, isEventOnDay, isSameDay } from '@/utility/event-date.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const FETCH_LIMIT = 100;

const { sun, mon, tue, wed, thu, fri, sat } = i18n.ts._events;
const weekdays = [sun, mon, tue, wed, thu, fri, sat];

const now = new Date();
const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
const month = ref(new Date(now.getFullYear(), now.getMonth(), 1));
const selected = ref(today);
const direction = ref(1);
const events = ref<Misskey.entities.Event[]>([]);
const fetching = ref(true);

const days = computed(() => {
	const first = month.value;
	const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
	const length = Math.ceil((first.getDay() + daysInMonth) / 7) * 7;
	return Array.from({ length }, (_, i) => new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay() + i));
});

const cells = computed(() => days.value.map(date => ({
	date,
	events: events.value.filter(event => !event.isCancelled && isEventOnDay(event, date)),
})));

const selectedEvents = computed(() => events.value.filter(event => isEventOnDay(event, selected.value)));

async function fetchAll(sinceDate: number, untilDate: number): Promise<Misskey.entities.Event[]> {
	const result: Misskey.entities.Event[] = [];
	while (true) {
		const page = await misskeyApi('events/list', {
			limit: FETCH_LIMIT,
			offset: result.length,
			sinceDate,
			untilDate,
			includeChannelEvents: true,
		});
		result.push(...page);
		if (page.length < FETCH_LIMIT) return result;
	}
}

watch(days, async (current) => {
	const last = current[current.length - 1];
	fetching.value = true;
	try {
		const result = await fetchAll(current[0].getTime(), new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime() - 1);
		// 読み込み中に別の月へ移動していたら捨てる
		if (days.value === current) events.value = result;
	} catch {
		if (days.value === current) os.toast(i18n.ts._events.unknownError);
	} finally {
		if (days.value === current) fetching.value = false;
	}
}, { immediate: true });

useGlobalEvent('eventUpdated', updated => {
	events.value = events.value.map(event => event.id === updated.id ? updated : event);
});

function move(offset: number) {
	direction.value = offset;
	month.value = new Date(month.value.getFullYear(), month.value.getMonth() + offset, 1);
	selected.value = month.value.getMonth() === today.getMonth() && month.value.getFullYear() === today.getFullYear() ? today : month.value;
}

function goToday() {
	direction.value = month.value > today ? -1 : 1;
	month.value = new Date(today.getFullYear(), today.getMonth(), 1);
	selected.value = today;
}
</script>

<style lang="scss" module>
.header {
	display: flex;
	align-items: center;
	gap: 4px;
	padding: 10px 12px;
}

.title {
	min-width: 7.5em;
	text-align: center;
	font-weight: bold;
	font-variant-numeric: tabular-nums;
}

.nav {
	width: 36px;
	height: 36px;
	border-radius: 100%;

	&:hover {
		background: var(--MI_THEME-buttonHoverBg);
	}
}

.today {
	margin-left: auto;
}

.weekdays {
	display: grid;
	grid-template-columns: repeat(7, minmax(0, 1fr));
	padding-bottom: 6px;
	text-align: center;
	font-size: 85%;
	opacity: 0.7;
}

.viewport {
	position: relative;
	overflow: clip;
}

.grid {
	display: grid;
	grid-template-columns: repeat(7, minmax(0, 1fr));
}

.cell {
	display: flex;
	flex-direction: column;
	gap: 3px;
	min-width: 0;
	height: 88px;
	padding: 5px;
	border-top: solid 0.5px var(--MI_THEME-divider);
	text-align: left;
	transition: background 0.15s ease;

	&:hover {
		background: var(--MI_THEME-panelHighlight);
	}

	&:focus-visible {
		outline-offset: -2px;
	}

	&.selected {
		background: var(--MI_THEME-accentedBg);
	}
}

.outside > * {
	opacity: 0.4;
}

.number {
	display: grid;
	place-items: center;
	width: 24px;
	height: 24px;
	border-radius: 100%;
	font-size: 90%;

	&.isToday {
		font-weight: bold;
		color: var(--MI_THEME-fgOnAccent);
		background: var(--MI_THEME-accent);
	}
}

.chips {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
}

.chip {
	overflow: hidden;
	padding: 1px 5px;
	border-radius: 4px;
	font-size: 75%;
	white-space: nowrap;
	text-overflow: ellipsis;
	background: var(--MI_THEME-buttonBg);

	&.going {
		color: var(--MI_THEME-fgOnAccent);
		background: var(--MI_THEME-accent);
	}
}

.slideActive,
.slideLeaveActive {
	transition: opacity 0.35s cubic-bezier(0.23, 1, 0.32, 1), transform 0.35s cubic-bezier(0.23, 1, 0.32, 1);
}

.slideLeaveActive {
	position: absolute;
	top: 0;
	left: 0;
	width: 100%;
}

.right {
	opacity: 0;
	transform: translateX(40px);
}

.left {
	opacity: 0;
	transform: translateX(-40px);
}

@container (max-width: 500px) {
	.cell {
		align-items: center;
		height: 54px;
	}

	.chips {
		flex-direction: row;
		gap: 3px;
	}

	.chip {
		width: 6px;
		height: 6px;
		padding: 0;
		border-radius: 100%;
		background: var(--MI_THEME-fg);

		> span {
			display: none;
		}
	}
}
</style>
