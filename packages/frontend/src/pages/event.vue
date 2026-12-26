<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="[]">
	<div class="_spacer" style="--MI_SPACER-w: 700px;">
		<Transition :css="prefer.s.animation" :appear="prefer.s.animation" :enterActiveClass="$style.enterActive" :enterFromClass="$style.enterFrom">
			<div v-if="event" class="_gaps">
				<MkRemoteCaution v-if="event.uri != null" :href="event.uri"/>
				<MkInfo v-if="event.status === 'rejected'" warn>{{ i18n.ts._events.hiddenNotice }}</MkInfo>
				<MkInfo v-else-if="event.status === 'pending'" warn>{{ i18n.ts._events.pending }}</MkInfo>
				<MkInfo v-if="event.isCancelled" warn>{{ i18n.ts._events.cancelledNotice }}</MkInfo>
				<MkInfo v-if="!event.isListed">{{ i18n.ts._events.unlistedNotice }}</MkInfo>

				<div class="_panel">
					<img v-if="event.imageUrl" :src="event.imageUrl" alt="" :class="$style.image"/>
					<div :class="$style.main" class="_gaps">
						<div>
							<h1 :class="$style.title">{{ event.title }}</h1>
							<MkA :to="userPage(event.createdBy)" :class="$style.host">
								<MkAvatar :user="event.createdBy" :class="$style.hostAvatar"/>
								<MkUserName :user="event.createdBy"/>
								<MkAcct :user="event.createdBy" :class="$style.acct"/>
								<span v-if="event.localOnly" :title="i18n.ts.localOnly"><i class="ti ti-rocket-off"></i></span>
							</MkA>
						</div>

						<div :class="[$style.facts, { [$style.last]: !event.description && event.tags.length === 0 }]">
							<MkKeyValue>
								<template #key><i class="ti ti-clock"></i> {{ i18n.ts._events.when }}</template>
								<template #value><div :class="$style.when"><span>{{ formatEventPeriod(event) }}</span><b v-if="isEventLive(event, now)" :class="$style.live">{{ i18n.ts._events.live }}</b></div></template>
							</MkKeyValue>
							<MkKeyValue v-if="event.isOnline || event.place">
								<template #key><i :class="event.isOnline ? 'ti ti-device-desktop' : 'ti ti-map-pin'"></i> {{ i18n.ts._events.place }}</template>
								<template #value><Mfm v-if="event.place" :text="event.place" plain/><template v-else>{{ i18n.ts._events.online }}</template></template>
							</MkKeyValue>
							<MkKeyValue v-if="event.channel">
								<template #key><i class="ti ti-device-tv"></i> {{ i18n.ts.channel }}</template>
								<template #value><MkA :to="`/channels/${event.channel.id}`" class="_link">{{ event.channel.name }}</MkA></template>
							</MkKeyValue>
							<MkKeyValue v-if="event.url">
								<template #key><i class="ti ti-link"></i> {{ i18n.ts._events.url }}</template>
								<template #value><MkUrl :url="event.url" :showUrlPreview="true"/></template>
							</MkKeyValue>
						</div>

						<Mfm v-if="event.description" :text="event.description" class="_selectable"/>

						<div v-if="event.tags.length > 0" :class="$style.tags">
							<MkA v-for="tag in event.tags" :key="tag" :to="`/tags/${encodeURIComponent(tag)}`" class="_link">#{{ tag }}</MkA>
						</div>
					</div>

					<div v-if="!event.isCancelled && !isEventEnded(event, now)" :class="$style.footer">
						<div class="_buttons">
							<MkEventJoinButton :event="event"/>
							<MkEventJoinButton :event="event" kind="interested"/>
						</div>
						<Transition :enterActiveClass="prefer.s.animation ? $style.enterActive : ''" :enterFromClass="prefer.s.animation ? $style.reminderFrom : ''">
							<button v-if="event.myParticipation" class="_button" :class="$style.reminder" aria-haspopup="menu" @click="showReminderMenu">
								<i :class="event.myParticipation.reminder === 'none' ? 'ti ti-bell-off' : 'ti ti-bell'"></i>
								{{ reminderLabels[event.myParticipation.reminder] }}
								<i class="ti ti-chevron-down"></i>
							</button>
						</Transition>
					</div>
				</div>

				<MkFoldableSection v-if="event.goingCount > 0">
					<template #header>{{ i18n.tsx._events.participantsWithCount({ n: event.goingCount }) }}<template v-if="event.capacity != null"> {{ i18n.tsx._events.capacitySuffix({ n: event.capacity }) }}</template></template>
					<TransitionGroup
						tag="div" :class="$style.people"
						:name="prefer.s.animation ? 'person' : ''"
						:enterActiveClass="prefer.s.animation ? $style.enterActive : ''"
						:leaveActiveClass="prefer.s.animation ? $style.personLeaveActive : ''"
						:enterFromClass="prefer.s.animation ? $style.personHidden : ''"
						:leaveToClass="prefer.s.animation ? $style.personHidden : ''"
						:moveClass="prefer.s.animation ? $style.move : ''"
					>
						<MkA v-for="user in people" :key="user.id" :to="userPage(user)" :class="$style.person">
							<MkAvatar :user="user" :class="$style.personAvatar"/>
							<MkUserName :user="user" :class="$style.personName"/>
						</MkA>
						<div v-if="event.goingCount > people.length && event.uri != null" key="others-remote" :class="$style.person">
							<div :class="[$style.personAvatar, $style.others]">+{{ event.goingCount - people.length }}</div>
						</div>
						<button v-else-if="event.goingCount > people.length" key="others" class="_button" :class="$style.person" @click="showParticipants">
							<div :class="[$style.personAvatar, $style.others]">+{{ event.goingCount - people.length }}</div>
							<span :class="$style.personName">{{ i18n.ts._events.showAll }}</span>
						</button>
					</TransitionGroup>
				</MkFoldableSection>
			</div>
			<MkResult v-else-if="loadError != null" :type="notFound ? 'notFound' : 'error'" :text="loadError" role="status">
				<MkButton v-if="!notFound" rounded style="margin: 0 auto;" @click="fetchEvent">{{ i18n.ts.retry }}</MkButton>
			</MkResult>
			<MkLoading v-else/>
		</Transition>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { url } from '@@/js/config.js';
import { useLowresTime } from '@@/js/use-lowres-time.js';
import { userPage } from '@@/js/user.js';
import type { MenuItem } from '@/types/menu.js';
import MkButton from '@/components/MkButton.vue';
import MkEventJoinButton from '@/components/MkEventJoinButton.vue';
import MkFoldableSection from '@/components/MkFoldableSection.vue';
import MkInfo from '@/components/MkInfo.vue';
import MkKeyValue from '@/components/MkKeyValue.vue';
import MkRemoteCaution from '@/components/MkRemoteCaution.vue';
import MkResult from '@/components/global/MkResult.vue';
import { globalEvents, useGlobalEvent } from '@/events.js';
import { $i, iAmModerator } from '@/i.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { definePage } from '@/page.js';
import { prefer } from '@/preferences.js';
import { useRouter } from '@/router.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { formatEventPeriod, isEventEnded, isEventLive } from '@/utility/event-date.js';
import { misskeyApi } from '@/utility/misskey-api.js';

type Reminder = NonNullable<Misskey.entities.Event['myParticipation']>['reminder'];

const SHOWN_PARTICIPANTS_LIMIT = 24;

const props = defineProps<{
	eventId: string;
}>();

const router = useRouter();
const now = useLowresTime();

const event = ref<Misskey.entities.Event | null>(null);
const people = ref<Misskey.entities.UserLite[]>([]);
const loadError = ref<string | null>(null);
const notFound = ref(false);
const canManageChannel = ref(false);

const isHost = computed(() => $i != null && event.value?.uri == null && event.value?.createdById === $i.id);
const canHide = computed(() => (iAmModerator || canManageChannel.value) && event.value?.status !== 'rejected');
// 非公開にされたイベントは、モデレーターか非公開にした本人だけが戻せる
const canPublish = computed(() => {
	if (event.value == null || $i == null) return false;
	if (event.value.status === 'pending') return iAmModerator || canManageChannel.value;
	return event.value.status === 'rejected' && (iAmModerator || (canManageChannel.value && event.value.approvedById === $i.id));
});

const reminderLabels: Record<Reminder, string> = {
	hour: i18n.ts._events._reminder.hour,
	both: i18n.ts._events._reminder.both,
	start: i18n.ts._events._reminder.start,
	none: i18n.ts._events._reminder.none,
};

async function fetchEvent() {
	const eventId = props.eventId;
	loadError.value = null;
	try {
		const result = await misskeyApi('events/show', { eventId });
		if (eventId !== props.eventId) return;
		people.value = result.participants;
		event.value = result;
	} catch (error) {
		if (eventId !== props.eventId) return;
		event.value = null;
		notFound.value = (error as { code?: string }).code === 'NO_SUCH_EVENT';
		loadError.value = notFound.value ? i18n.ts._events.eventNotFound : i18n.ts._events.unknownError;
		return;
	}
	await Promise.all([fetchParticipants(), fetchPermission()]);
}

async function fetchParticipants() {
	const eventId = props.eventId;
	const participants = await misskeyApi('events/participants', { eventId, limit: SHOWN_PARTICIPANTS_LIMIT }).catch(() => null);
	if (participants == null || eventId !== props.eventId) return;
	people.value = participants.map(x => x.user);
}

async function fetchPermission() {
	canManageChannel.value = false;
	if ($i == null || iAmModerator || event.value?.channelId == null) return;
	const channel = await misskeyApi('channels/show', { channelId: event.value.channelId }).catch(() => null);
	if (channel == null || channel.id !== event.value.channelId) return;
	canManageChannel.value = channel.userId === $i.id || (channel.collaboratorIds ?? []).includes($i.id);
}

watch(() => props.eventId, () => {
	event.value = null;
	fetchEvent();
}, { immediate: true });

useGlobalEvent('eventUpdated', updated => {
	if (updated.id !== event.value?.id) return;
	event.value = updated;
	fetchParticipants();
});

function showReminderMenu(ev: PointerEvent) {
	os.popupMenu((Object.keys(reminderLabels) as Reminder[]).map(reminder => ({
		type: 'radioOption' as const,
		text: reminderLabels[reminder],
		active: computed(() => event.value?.myParticipation?.reminder === reminder),
		action: () => { update('events/set-reminder', { reminder }); },
	})), ev.currentTarget ?? ev.target);
}

async function showParticipants() {
	const { dispose } = await os.popupAsyncWithDialog(import('@/components/MkEventParticipantsDialog.vue').then(x => x.default), {
		eventId: props.eventId,
	}, {
		closed: () => dispose(),
	});
}

type UpdateEndpoint = 'events/set-reminder' | 'events/update' | 'events/cancel' | 'events/resume' | 'events/approve' | 'events/reject';

/** 操作を送り、返ってきた最新のイベントを開いている画面すべてに反映する */
async function update<E extends UpdateEndpoint>(endpoint: E, params: Omit<Misskey.Endpoints[E]['req'], 'eventId'>) {
	const updated = await os.apiWithDialog(endpoint, { eventId: props.eventId, ...params } as Misskey.Endpoints[E]['req']) as Misskey.entities.Event;
	globalEvents.emit('eventUpdated', updated);
}

function shareWithNote() {
	os.post({ initialText: `${url}/events/${props.eventId}`, instant: true });
}

async function toggleCancelled() {
	if (event.value == null) return;
	const { isCancelled } = event.value;
	const { canceled } = await os.confirm({
		type: 'warning',
		text: isCancelled ? i18n.ts._events.confirmResume : i18n.ts._events.confirmCancel,
	});
	if (canceled) return;
	await update(isCancelled ? 'events/resume' : 'events/cancel', {});
}

async function hideEvent() {
	const { canceled } = await os.confirm({ type: 'warning', text: i18n.ts._events.confirmHide });
	if (canceled) return;
	await update('events/reject', {});
}

async function deleteEvent() {
	const { canceled } = await os.confirm({ type: 'warning', text: i18n.ts._events.confirmDelete });
	if (canceled) return;
	await os.apiWithDialog('events/delete', { eventId: props.eventId });
	router.push('/events');
}

async function reportEvent() {
	if (event.value == null) return;
	const { dispose } = await os.popupAsyncWithDialog(import('@/components/MkEventReportWindow.vue').then(x => x.default), {
		event: event.value,
	}, {
		closed: () => dispose(),
	});
}

function showMenu(ev: PointerEvent) {
	const current = event.value;
	if (current == null) return;

	const menu: MenuItem[] = [{
		icon: 'ti ti-link',
		text: i18n.ts.copyLink,
		action: () => { copyToClipboard(`${url}/events/${props.eventId}`); },
	}];

	const remoteUri = current.uri;
	if (remoteUri != null) {
		menu.push({
			icon: 'ti ti-external-link',
			text: i18n.ts.showOnRemote,
			action: () => { window.open(remoteUri, '_blank', 'noopener'); },
		});
	}

	if (isHost.value) {
		menu.push({ type: 'divider' }, {
			icon: 'ti ti-pencil',
			text: i18n.ts.edit,
			action: () => { router.push('/events/:eventId/edit', { params: { eventId: props.eventId } }); },
		}, {
			icon: current.isListed ? 'ti ti-eye-off' : 'ti ti-eye',
			text: current.isListed ? i18n.ts._events.removeFromList : i18n.ts._events.addToList,
			action: () => { update('events/update', { isListed: !current.isListed }); },
		});
		if (!isEventEnded(current, now.value)) {
			menu.push({
				icon: 'ti ti-calendar-off',
				text: current.isCancelled ? i18n.ts._events.resumeEvent : i18n.ts._events.cancelEvent,
				danger: !current.isCancelled,
				action: () => { toggleCancelled(); },
			});
		}
	} else if ($i != null) {
		menu.push({ type: 'divider' }, {
			icon: 'ti ti-exclamation-circle',
			text: i18n.ts._events.reportEvent,
			danger: true,
			action: () => { reportEvent(); },
		});
	}

	if (canHide.value || canPublish.value) menu.push({ type: 'divider' });
	if (canPublish.value) {
		menu.push({
			icon: 'ti ti-eye',
			text: i18n.ts._events.publish,
			action: () => { update('events/approve', {}); },
		});
	}
	if (canHide.value) {
		menu.push({
			icon: 'ti ti-lock',
			text: i18n.ts._events.hide,
			danger: true,
			action: () => { hideEvent(); },
		});
	}

	if (isHost.value || iAmModerator) {
		menu.push({ type: 'divider' }, {
			icon: 'ti ti-trash',
			text: i18n.ts.delete,
			danger: true,
			action: () => { deleteEvent(); },
		});
	}

	os.popupMenu(menu, ev.currentTarget ?? ev.target);
}

const headerActions = computed(() => event.value == null ? [] : [...($i != null ? [{
	icon: 'ti ti-repeat',
	text: i18n.ts.shareWithNote,
	handler: shareWithNote,
}] : []), {
	icon: 'ti ti-dots',
	text: i18n.ts.menu,
	handler: showMenu,
}]);

definePage(() => ({
	title: event.value?.title ?? i18n.ts._events.eventDetail,
	icon: 'ti ti-calendar-event',
}));
</script>

<style lang="scss" module>
.image {
	display: block;
	width: 100%;
	height: 240px;
	object-fit: cover;
}

.main {
	padding: 24px;
}

.title {
	margin: 0;
	font-size: 150%;
	line-height: 1.35;
	color: var(--MI_THEME-fgHighlighted);
}

.host {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin-top: 10px;
}

.hostAvatar {
	width: 28px;
	height: 28px;
}

.acct {
	opacity: 0.7;
}

.facts {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
	gap: 16px;
	padding: 16px 0;
	border-top: solid 0.5px var(--MI_THEME-divider);
	border-bottom: solid 0.5px var(--MI_THEME-divider);

	&.last {
		padding-bottom: 0;
		border-bottom: none;
	}
}

.when {
	display: flex;
	flex-wrap: wrap;
	gap: 0 0.75em;
}

.live {
	color: var(--MI_THEME-accent);
}

.tags {
	display: flex;
	flex-wrap: wrap;
	gap: 4px 12px;
}

.footer {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 12px;
	padding: 16px 24px;
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.reminder {
	margin-left: auto;
	padding: 7px 4px;
	font-size: 90%;

	&:hover {
		color: var(--MI_THEME-accent);
	}
}

.reminderFrom {
	opacity: 0;
	transform: translateX(-12px);
}

.people {
	position: relative;
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
	gap: 16px 8px;
	padding: 4px 0;
}

.person {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 6px;
	min-width: 0;

	&:hover {
		text-decoration: none;
	}
}

.personAvatar {
	width: 48px;
	height: 48px;
}

.personName {
	overflow: hidden;
	max-width: 100%;
	font-size: 85%;
	white-space: nowrap;
	text-overflow: ellipsis;
}

.others {
	display: grid;
	place-items: center;
	border-radius: 100%;
	font-weight: bold;
	background: var(--MI_THEME-buttonBg);
}

.personLeaveActive {
	position: absolute;
	transition: opacity 0.2s ease, transform 0.2s ease;
}

.personHidden {
	opacity: 0;
	transform: scale(0.5);
}

.enterActive,
.move {
	transition: opacity 0.5s cubic-bezier(0.23, 1, 0.32, 1), transform 0.5s cubic-bezier(0.23, 1, 0.32, 1);
}

.enterFrom {
	opacity: 0;
	transform: translateY(16px);
}

@container (max-width: 500px) {
	.image {
		height: 160px;
	}

	.main {
		padding: 16px;
	}

	.footer {
		padding: 16px;
	}
}
</style>
