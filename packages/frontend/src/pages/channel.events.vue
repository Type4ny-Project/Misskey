<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<MkButton v-if="$i" primary rounded :class="$style.create" type="routerLink" :to="`/channels/${channelId}/events/new`"><i class="ti ti-plus"></i> {{ i18n.ts._events.createEvent }}</MkButton>
	<MkPagination :paginator="paginator">
		<template #empty><MkResult type="empty" :text="i18n.ts._events.noEvents"/></template>
		<template #default="{ items }"><MkEventList :events="items" hideChannel/></template>
	</MkPagination>
</div>
</template>

<script lang="ts" setup>
import { computed, markRaw } from 'vue';
import MkButton from '@/components/MkButton.vue';
import MkEventList from '@/components/MkEventList.vue';
import MkPagination from '@/components/MkPagination.vue';
import { useGlobalEvent } from '@/events.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{
	channelId: string;
}>();

const paginator = markRaw(new Paginator('events/list', {
	limit: 30,
	offsetMode: true,
	canFetchDetection: 'limit',
	params: () => ({ sinceDate: Date.now() }),
	computedParams: computed(() => ({ channelId: props.channelId })),
}));

useGlobalEvent('eventUpdated', updated => {
	paginator.updateItem(updated.id, () => updated);
});
</script>

<style lang="scss" module>
.create {
	margin: 0 auto;
}
</style>
