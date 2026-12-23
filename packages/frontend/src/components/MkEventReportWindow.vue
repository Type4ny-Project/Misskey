<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkWindow ref="uiWindow" :initialWidth="400" :initialHeight="500" :canResize="true" @closed="emit('closed')">
	<template #header>
		<i class="ti ti-exclamation-circle" style="margin-right: 0.5em;"></i>{{ i18n.ts._events.reportEvent }}
	</template>
	<div class="_spacer" style="--MI_SPACER-min: 20px; --MI_SPACER-max: 28px;">
		<div class="_gaps_m">
			<div :class="$style.target">
				<b>{{ event.title }}</b>
				<div :class="$style.when"><i class="ti ti-clock"></i> <MkTime :time="event.startAt" mode="absolute"/></div>
				<div :class="$style.host">
					<MkAvatar :user="event.createdBy" :class="$style.avatar"/>
					<MkUserName :user="event.createdBy"/>
					<MkAcct :user="event.createdBy" :class="$style.acct"/>
				</div>
			</div>
			<MkTextarea v-model="comment" autofocus>
				<template #label>{{ i18n.ts.details }}</template>
				<template #caption>{{ i18n.ts._events.reportEventCaption }}</template>
			</MkTextarea>
			<MkButton primary full :disabled="comment.trim() === ''" @click="send">{{ i18n.ts.send }}</MkButton>
		</div>
	</div>
</MkWindow>
</template>

<script lang="ts" setup>
import { ref, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import MkWindow from '@/components/MkWindow.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';

const props = defineProps<{
	event: Misskey.entities.Event;
}>();

const emit = defineEmits<{
	(ev: 'closed'): void;
}>();

const uiWindow = useTemplateRef('uiWindow');
const comment = ref('');

function send() {
	os.apiWithDialog('events/report', {
		eventId: props.event.id,
		comment: comment.value,
	}, undefined).then(() => {
		os.alert({ type: 'success', text: i18n.ts.abuseReported });
		uiWindow.value?.close();
	});
}
</script>

<style lang="scss" module>
.target {
	padding: 14px 16px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
}

.when {
	margin-top: 4px;
	font-size: 90%;
}

.host {
	display: flex;
	align-items: center;
	gap: 6px;
	margin-top: 10px;
	font-size: 90%;
}

.avatar {
	width: 22px;
	height: 22px;
}

.acct {
	opacity: 0.7;
}
</style>
