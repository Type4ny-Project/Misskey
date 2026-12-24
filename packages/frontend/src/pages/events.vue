<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :actions="headerActions" :tabs="headerTabs" :swipable="true">
	<div class="_spacer" style="--MI_SPACER-w: 700px;">
		<div v-if="tab === 'list'" class="_gaps">
			<MkTab v-model="scope" :tabs="scopes"/>
			<MkPagination :key="scope" :paginator="listPaginator">
				<template #empty><MkResult type="empty" :text="scope === 'following' ? i18n.ts._events.noEventsInFollowingChannels : i18n.ts._events.noEvents"/></template>
				<template #default="{ items }">
					<div class="_gaps">
						<MkFoldableSection v-for="group in groupEvents(items)" :key="group.title">
							<template #header>{{ group.title }}</template>
							<MkEventList :events="group.events"/>
						</MkFoldableSection>
					</div>
				</template>
			</MkPagination>
		</div>
		<XCalendar v-else-if="tab === 'calendar'"/>
		<MkPagination v-else-if="$i" :paginator="minePaginator">
			<template #empty><MkResult type="empty" :text="i18n.ts._events.noSchedule"/></template>
			<template #default="{ items }">
				<MkEventList v-if="filterMine(items).length > 0" :events="filterMine(items)"/>
				<MkResult v-else type="empty" :text="i18n.ts._events.noSchedule"/>
			</template>
		</MkPagination>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, markRaw, ref } from 'vue';
import * as Misskey from 'misskey-js';
import { useLowresTime } from '@@/js/use-lowres-time.js';
import XCalendar from './events.calendar.vue';
import MkEventList from '@/components/MkEventList.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';
import MkPagination from '@/components/MkPagination.vue';
import MkTab from '@/components/MkTab.vue';
import { useGlobalEvent } from '@/events.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { useRouter } from '@/router.js';
import { isEventLive, isEventOnDay } from '@/utility/event-date.js';
import { Paginator } from '@/utility/paginator.js';

const router = useRouter();

const tab = ref('list');
const scope = ref<'all' | 'local' | 'following'>('all');
const scopes = computed(() => [
	{ key: 'all' as const, label: i18n.ts.all },
	{ key: 'local' as const, label: i18n.ts.local },
	...($i != null ? [{ key: 'following' as const, label: i18n.ts._events.followingChannels }] : []),
]);

const now = useLowresTime();

const allPaginator = markRaw(new Paginator('events/list', {
	limit: 30,
	offsetMode: true,
	canFetchDetection: 'limit',
	params: () => ({ sinceDate: Date.now(), includeChannelEvents: true }),
}));

const localPaginator = markRaw(new Paginator('events/list', {
	limit: 30,
	offsetMode: true,
	canFetchDetection: 'limit',
	params: () => ({ sinceDate: Date.now(), includeChannelEvents: true, origin: 'local' }),
}));

const followingPaginator = markRaw(new Paginator('events/list', {
	limit: 30,
	offsetMode: true,
	canFetchDetection: 'limit',
	params: () => ({ sinceDate: Date.now(), followingChannelsOnly: true }),
}));

const minePaginator = markRaw(new Paginator('events/my-schedule', {
	limit: 30,
	offsetMode: true,
	canFetchDetection: 'limit',
}));

const listPaginator = computed(() => scope.value === 'all' ? allPaginator : scope.value === 'local' ? localPaginator : followingPaginator);

useGlobalEvent('eventUpdated', updated => {
	for (const paginator of [allPaginator, localPaginator, followingPaginator, minePaginator]) {
		paginator.updateItem(updated.id, () => updated);
	}
});

function groupEvents(events: Misskey.entities.Event[]) {
	const today = new Date(now.value);
	const weekLater = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
	const groups = {
		live: { title: i18n.ts._events.live, events: [] as Misskey.entities.Event[] },
		today: { title: i18n.ts._events.today, events: [] as Misskey.entities.Event[] },
		week: { title: i18n.ts._events.withinAWeek, events: [] as Misskey.entities.Event[] },
		later: { title: i18n.ts._events.later, events: [] as Misskey.entities.Event[] },
	};
	for (const event of events) {
		const group = isEventLive(event, now.value) ? groups.live
			: isEventOnDay(event, today) ? groups.today
			: new Date(event.startAt) < weekLater ? groups.week
			: groups.later;
		group.events.push(event);
	}
	return Object.values(groups).filter(group => group.events.length > 0);
}

/** 参加を取り消したイベントを、一覧からすぐに外す */
function filterMine(events: Misskey.entities.Event[]) {
	return events.filter(event => event.myParticipation != null || event.createdById === $i?.id);
}

const headerActions = computed(() => $i == null ? [] : [{
	icon: 'ti ti-plus',
	text: i18n.ts._events.createEvent,
	handler: () => router.push('/events/new'),
}]);

const headerTabs = computed(() => [{
	key: 'list',
	title: i18n.ts._events.list,
	icon: 'ti ti-list',
}, {
	key: 'calendar',
	title: i18n.ts._events.calendar,
	icon: 'ti ti-calendar-month',
}, ...($i != null ? [{
	key: 'mine',
	title: i18n.ts._events.mySchedule,
	icon: 'ti ti-user-check',
}] : [])]);

definePage(() => ({
	title: i18n.ts._events.events,
	icon: 'ti ti-calendar-event',
}));
</script>
