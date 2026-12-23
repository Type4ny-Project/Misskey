<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<TransitionGroup
		tag="div" :class="$style.avatars"
		:name="prefer.s.animation ? 'avatar' : ''"
		:enterActiveClass="prefer.s.animation ? $style.enterActive : ''"
		:leaveActiveClass="prefer.s.animation ? $style.leaveActive : ''"
		:enterFromClass="prefer.s.animation ? $style.hidden : ''"
		:leaveToClass="prefer.s.animation ? $style.hidden : ''"
		:moveClass="prefer.s.animation ? $style.move : ''"
	>
		<MkAvatar v-for="user in shown" :key="user.id" :user="user" :class="$style.avatar" link preview/>
	</TransitionGroup>
	<span>
		<I18n :src="i18n.ts._events.goingCount" tag="span"><template #n><b><MkNumber v-if="prefer.s.animation" :value="event.goingCount"/><template v-else>{{ event.goingCount }}</template></b></template></I18n>
		<template v-if="event.capacity != null">{{ i18n.tsx._events.capacitySuffix({ n: event.capacity }) }}</template>
	</span>
</div>
</template>

<script lang="ts" setup>
import { computed } from 'vue';
import * as Misskey from 'misskey-js';
import MkNumber from '@/components/MkNumber.vue';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';

const props = withDefaults(defineProps<{
	event: Misskey.entities.Event;
	limit?: number;
}>(), {
	limit: 5,
});

/** 自分が参加していれば先頭に置く */
const shown = computed<Misskey.entities.UserLite[]>(() => {
	const { participants, myParticipation } = props.event;
	const me = $i;
	const users = me != null && myParticipation?.status === 'going' ? [me, ...participants.filter(user => user.id !== me.id)] : participants;
	return users.slice(0, props.limit);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 90%;
}

.avatars {
	position: relative;
	display: flex;

	&:empty {
		display: none;
	}
}

.avatar {
	width: 26px;
	height: 26px;
	flex-shrink: 0;

	&:not(:first-child) {
		margin-left: -6px;
	}
}

.enterActive,
.move {
	transition: opacity 0.35s cubic-bezier(0.23, 1, 0.32, 1), transform 0.35s cubic-bezier(0.23, 1, 0.32, 1);
}

.leaveActive {
	position: absolute;
	transition: opacity 0.2s ease, transform 0.2s ease;
}

.hidden {
	opacity: 0;
	transform: scale(0.3);
}
</style>
