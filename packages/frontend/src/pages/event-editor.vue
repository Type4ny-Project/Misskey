<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="[]" :tabs="[]">
	<div class="_spacer" style="--MI_SPACER-w: 700px;">
		<MkLoading v-if="loading"/>
		<div v-else class="_gaps_m">
			<MkInput v-model="title" :max="128" autofocus>
				<template #label>{{ i18n.ts._events.title }}</template>
			</MkInput>

			<div class="_gaps_s">
				<div :class="$style.times">
					<MkInput :key="`start-${isAllDay}`" v-model="start" :type="isAllDay ? 'date' : 'datetime-local'">
						<template #label>{{ i18n.ts._events.startAt }}</template>
					</MkInput>
					<MkInput :key="`end-${isAllDay}`" v-model="end" :type="isAllDay ? 'date' : 'datetime-local'">
						<template #label>{{ i18n.ts._events.endAt }}</template>
						<template v-if="isEndBeforeStart" #caption><span :class="$style.error" role="alert">{{ i18n.ts._events.endBeforeStart }}</span></template>
					</MkInput>
				</div>
				<MkSwitch v-model="isAllDay"><template #label>{{ i18n.ts._events.allDay }}</template></MkSwitch>
			</div>

			<MkRadios v-model="venue" :options="venues">
				<template #label>{{ i18n.ts._events.venue }}</template>
			</MkRadios>

			<MkInput v-model="place" :max="256" :placeholder="venue === 'online' ? i18n.ts._events.placeholderOnline : i18n.ts._events.placeholderOnsite">
				<template #label>{{ i18n.ts._events.place }}</template>
				<template #prefix><i :class="venue === 'online' ? 'ti ti-device-desktop' : 'ti ti-map-pin'"></i></template>
			</MkInput>

			<MkSelect v-model="selectedChannelId" :items="channelItems">
				<template #label>{{ i18n.ts.channel }}</template>
			</MkSelect>

			<MkTextarea v-model="description" :max="2048" mfmAutocomplete :mfmPreview="true">
				<template #label>{{ i18n.ts.description }}</template>
			</MkTextarea>

			<div>
				<MkButton v-if="image == null" @click="chooseImage"><i class="ti ti-photo-plus"></i> {{ i18n.ts._events.setImage }}</MkButton>
				<div v-else class="_gaps_s">
					<img v-if="image.url" :src="image.url" alt="" :class="$style.image"/>
					<MkButton @click="image = null"><i class="ti ti-trash"></i> {{ i18n.ts._events.removeImage }}</MkButton>
				</div>
			</div>

			<MkFolder>
				<template #label>{{ i18n.ts.options }}</template>
				<div class="_gaps_m">
					<MkInput v-model="capacity" type="number" :min="1" :max="100000">
						<template #label>{{ i18n.ts._events.capacity }}</template>
						<template #caption>{{ i18n.ts._events.capacityCaption }}</template>
					</MkInput>
					<MkInput v-model="eventUrl" type="url" :max="512">
						<template #label>{{ i18n.ts._events.url }}</template>
					</MkInput>
					<MkInput v-model="tags">
						<template #label>{{ i18n.ts._events.tags }}</template>
						<template #caption>{{ i18n.ts._events.tagsCaption }}</template>
					</MkInput>
				</div>
			</MkFolder>

			<MkSwitch v-if="eventId == null" v-model="announce">
				<template #label>{{ i18n.ts._events.announce }}</template>
				<template #caption>{{ selectedChannel ? i18n.tsx._events.announceToChannel({ name: selectedChannel.name }) : i18n.ts._events.announceToTimeline }}</template>
			</MkSwitch>

			<MkSwitch v-model="isListed">
				<template #label>{{ i18n.ts._events.addToList }}</template>
				<template #caption>{{ isListed ? i18n.ts._events.listedCaption : selectedChannelId != null ? i18n.ts._events.unlistedInChannelCaption : i18n.ts._events.unlistedCaption }}</template>
			</MkSwitch>

			<MkSwitch v-if="isListed" v-model="localOnly">
				<template #label>{{ i18n.ts.localOnly }}</template>
				<template #caption>{{ localOnly ? i18n.ts._events.localOnlyCaption : i18n.ts._events.federatedCaption }}</template>
			</MkSwitch>

			<div class="_buttons">
				<MkButton primary rounded :disabled="!canSubmit" @click="submit"><i class="ti ti-check"></i> {{ eventId != null ? i18n.ts.save : i18n.ts.create }}</MkButton>
			</div>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { url } from '@@/js/config.js';
import { favoritedChannelsCache, userChannelFollowingsCache, userChannelsCache } from '@/cache.js';
import MkButton from '@/components/MkButton.vue';
import MkFolder from '@/components/MkFolder.vue';
import MkInput from '@/components/MkInput.vue';
import MkRadios from '@/components/MkRadios.vue';
import MkSelect from '@/components/MkSelect.vue';
import MkSwitch from '@/components/MkSwitch.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import { globalEvents } from '@/events.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { definePage } from '@/page.js';
import { useRouter } from '@/router.js';
import { selectFile } from '@/utility/drive.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const props = defineProps<{
	eventId?: string;
	channelId?: string;
}>();

const router = useRouter();

const pad = (n: number) => String(n).padStart(2, '0');
const toDateInput = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const toDateTimeInput = (date: Date) => `${toDateInput(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
const now = new Date();
const tomorrow = toDateInput(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));

const loading = ref(props.eventId != null);
const title = ref('');
const isAllDay = ref(false);
const start = ref(`${tomorrow}T21:00`);
const end = ref(`${tomorrow}T22:00`);
const venue = ref<'online' | 'onsite'>('online');
const venues = [
	{ value: 'online' as const, label: i18n.ts._events.online, icon: 'ti ti-device-desktop' },
	{ value: 'onsite' as const, label: i18n.ts._events.onsite, icon: 'ti ti-map-pin' },
];
const place = ref('');
const selectedChannelId = ref<string | null>(props.channelId ?? null);
const channels = ref<{ id: string; name: string }[]>([]);
const description = ref('');
const image = ref<{ id: string; url: string | null } | null>(null);
const capacity = ref<number | null>(null);
const eventUrl = ref('');
const tags = ref('');
const announce = ref(true);
const isListed = ref(true);
const localOnly = ref(false);

const channelItems = computed(() => [
	{ value: null, label: i18n.ts._events.noChannel },
	...channels.value.map(channel => ({ value: channel.id, label: channel.name })),
]);
const selectedChannel = computed(() => channels.value.find(channel => channel.id === selectedChannelId.value) ?? null);

const startAt = computed(() => new Date(isAllDay.value ? `${start.value}T00:00` : start.value).getTime());
const endAt = computed(() => end.value === '' ? null : new Date(isAllDay.value ? `${end.value}T23:59` : end.value).getTime());
const isEndBeforeStart = computed(() => endAt.value != null && endAt.value < startAt.value);
const canSubmit = computed(() => title.value.trim() !== '' && !Number.isNaN(startAt.value) && !Number.isNaN(endAt.value) && !isEndBeforeStart.value);

function addChannels(list: { id: string; name: string }[]) {
	channels.value = [...channels.value, ...list]
		.filter((channel, i, all) => all.findIndex(x => x.id === channel.id) === i)
		.toSorted((a, b) => a.name.localeCompare(b.name));
}

function onChangeAllDay(value: boolean) {
	const [startDay, endDay] = [start.value.slice(0, 10), end.value.slice(0, 10)];
	start.value = value ? startDay : `${startDay}T21:00`;
	// 終日のイベントは、終わりの日を省略すると開始日だけになるように埋めておく
	end.value = value ? (endDay || startDay) : endDay && `${endDay}T22:00`;
}

async function load(eventId: string) {
	const event = await misskeyApi('events/show', { eventId });
	title.value = event.title;
	isAllDay.value = event.isAllDay;
	const toInput = event.isAllDay ? toDateInput : toDateTimeInput;
	start.value = toInput(new Date(event.startAt));
	end.value = event.endAt != null ? toInput(new Date(event.endAt)) : '';
	venue.value = event.isOnline ? 'online' : 'onsite';
	place.value = event.place ?? '';
	if (event.channel != null) addChannels([event.channel]);
	selectedChannelId.value = event.channelId;
	description.value = event.description ?? '';
	image.value = event.imageId != null ? { id: event.imageId, url: event.imageUrl } : null;
	capacity.value = event.capacity;
	eventUrl.value = event.url ?? '';
	tags.value = event.tags.join(', ');
	isListed.value = event.isListed;
	localOnly.value = event.localOnly;
}

async function init() {
	if (props.eventId != null) {
		try {
			await load(props.eventId);
		} catch {
			await os.alert({ type: 'error', text: i18n.ts._events.eventNotFound });
			router.push('/events');
			return;
		}
	}
	loading.value = false;
	// 読み込んだ値で日時の欄が書き換わらないよう、ここから監視する
	watch(isAllDay, onChangeAllDay);

	if (props.channelId != null) {
		misskeyApi('channels/show', { channelId: props.channelId }).then(channel => addChannels([channel])).catch(() => {});
	}
	for (const cache of [userChannelsCache, userChannelFollowingsCache, favoritedChannelsCache]) {
		cache.fetch().then(addChannels).catch(() => {});
	}
}

init();

async function chooseImage(ev: PointerEvent) {
	const file = await selectFile({ anchorElement: ev.currentTarget ?? ev.target, multiple: false });
	if (!file.type.startsWith('image/') || file.isSensitive) {
		os.alert({ type: 'error', text: i18n.ts._events.unusableImage });
		return;
	}
	image.value = { id: file.id, url: file.url };
}

async function submit() {
	if (!canSubmit.value) return;

	const params = {
		title: title.value.trim(),
		startAt: startAt.value,
		endAt: endAt.value,
		isAllDay: isAllDay.value,
		isOnline: venue.value === 'online',
		place: place.value.trim() || null,
		channelId: selectedChannelId.value,
		description: description.value.trim() || null,
		imageId: image.value?.id ?? null,
		capacity: capacity.value || null,
		url: eventUrl.value.trim() || null,
		tags: [...new Set(tags.value.split(',').map(tag => tag.trim()).filter(tag => tag !== ''))],
		isListed: isListed.value,
		localOnly: localOnly.value,
	};

	const customErrors = {
		'a3c7d6e1-8b2f-4d5e-9a1c-3f7e8b2d4a6c': { title: i18n.ts.error, text: i18n.ts._events.rateLimitReached },
	};

	const event = props.eventId != null
		? await os.apiWithDialog('events/update', { eventId: props.eventId, ...params })
		: await os.apiWithDialog('events/create', params, undefined, customErrors);
	globalEvents.emit('eventUpdated', event);

	if (props.eventId == null && announce.value) {
		await os.apiWithDialog('notes/create', {
			text: `${event.title}\n${url}/events/${event.id}`,
			channelId: event.channelId,
			// 一覧に載せたイベントは Event として連合されるため、告知ノートは連合させない
			localOnly: isListed.value || localOnly.value,
		}).catch(() => {}); // イベントは作成済みなので、告知に失敗しても詳細へ進む
	}

	router.push('/events/:eventId', { params: { eventId: event.id } });
}

definePage(() => ({
	title: props.eventId != null ? i18n.ts._events.editEvent : i18n.ts._events.createEvent,
	icon: 'ti ti-calendar-event',
}));
</script>

<style lang="scss" module>
.times {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
	gap: 16px;
}

.image {
	display: block;
	width: 100%;
	max-height: 240px;
	object-fit: cover;
	border-radius: var(--MI-radius);
}

.error {
	color: var(--MI_THEME-error);
}
</style>
