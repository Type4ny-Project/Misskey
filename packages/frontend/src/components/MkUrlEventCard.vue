<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkEventCard v-if="event" :event="event" embedded @click.stop/>
<div v-else :class="$style.root" role="status">
	<MkLoading v-if="loadError == null"/>
	<MkResult v-else :type="notFound ? 'notFound' : 'error'" :text="loadError"/>
</div>
</template>

<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import MkEventCard from '@/components/MkEventCard.vue';
import MkResult from '@/components/global/MkResult.vue';
import { useGlobalEvent } from '@/events.js';
import { i18n } from '@/i18n.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const props = defineProps<{
	eventId: string;
}>();

const event = ref<Misskey.entities.Event | null>(null);
const loadError = ref<string | null>(null);
const notFound = ref(false);

useGlobalEvent('eventUpdated', updated => {
	if (updated.id === event.value?.id) event.value = updated;
});

onMounted(async () => {
	try {
		event.value = await misskeyApi('events/show', { eventId: props.eventId });
	} catch (error) {
		notFound.value = (error as { code?: string }).code === 'NO_SUCH_EVENT';
		loadError.value = notFound.value ? i18n.ts._events.eventNotFound : i18n.ts._events.unknownError;
	}
});
</script>

<style lang="scss" module>
.root {
	margin: 8px 0;
	padding: 14px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
}
</style>
