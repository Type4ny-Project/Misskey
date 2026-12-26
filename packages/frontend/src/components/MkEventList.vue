<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<TransitionGroup
	tag="div" class="_gaps_s" :class="$style.root"
	:appear="prefer.s.animation"
	:name="prefer.s.animation ? 'list' : ''"
	:enterActiveClass="prefer.s.animation ? $style.enterActive : ''"
	:leaveActiveClass="prefer.s.animation ? $style.leaveActive : ''"
	:enterFromClass="prefer.s.animation ? $style.enterFrom : ''"
	:leaveToClass="prefer.s.animation ? $style.leaveTo : ''"
	:moveClass="prefer.s.animation ? $style.move : ''"
>
	<MkEventCard v-for="(event, i) in events" :key="event.id" :event="event" :hideChannel="hideChannel" :style="{ '--delay': `${Math.min(i, 6) * 40}ms` }"/>
</TransitionGroup>
</template>

<script lang="ts" setup>
import * as Misskey from 'misskey-js';
import MkEventCard from '@/components/MkEventCard.vue';
import { prefer } from '@/preferences.js';

defineProps<{
	events: Misskey.entities.Event[];
	hideChannel?: boolean;
}>();
</script>

<style lang="scss" module>
.root {
	position: relative;
}

.enterActive {
	transition: opacity 0.5s cubic-bezier(0.23, 1, 0.32, 1), transform 0.5s cubic-bezier(0.23, 1, 0.32, 1);
	transition-delay: var(--delay);
}

.move {
	transition: transform 0.5s cubic-bezier(0.23, 1, 0.32, 1);
}

.leaveActive {
	position: absolute;
	width: 100%;
	transition: opacity 0.15s ease;
}

.enterFrom {
	opacity: 0;
	transform: translateY(16px);
}

.leaveTo {
	opacity: 0;
}
</style>
