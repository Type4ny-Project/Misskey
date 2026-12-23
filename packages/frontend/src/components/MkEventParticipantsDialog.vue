<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkModalWindow ref="dialog" :width="400" :height="500" @close="dialog?.close()" @closed="emit('closed')">
	<template #header>{{ i18n.ts._events.participants }}</template>
	<div class="_spacer" style="--MI_SPACER-min: 16px; --MI_SPACER-max: 20px;">
		<MkPagination v-slot="{ items }" :paginator="paginator" :pullToRefresh="false">
			<div class="_gaps_s">
				<MkA v-for="item in items" :key="item.id" :to="userPage(item.user)" @click="dialog?.close()">
					<MkUserCardMini :user="item.user" :withChart="false"/>
				</MkA>
			</div>
		</MkPagination>
	</div>
</MkModalWindow>
</template>

<script lang="ts" setup>
import { markRaw, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import { userPage } from '@@/js/user.js';
import MkModalWindow from '@/components/MkModalWindow.vue';
import MkPagination from '@/components/MkPagination.vue';
import MkUserCardMini from '@/components/MkUserCardMini.vue';
import { i18n } from '@/i18n.js';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{
	eventId: Misskey.entities.Event['id'];
}>();

const emit = defineEmits<{
	(ev: 'closed'): void;
}>();

const dialog = useTemplateRef('dialog');

const paginator = markRaw(new Paginator('events/participants', {
	limit: 30,
	params: { eventId: props.eventId },
}));
</script>
