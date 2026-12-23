<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div ref="rootEl" :class="$style.root">
	<MkButton v-if="kind === 'going' && isFull && !active" rounded disabled>{{ i18n.ts._events.full }}</MkButton>
	<MkButton v-else rounded :primary="kind === 'going' && !active" :class="{ [$style.active]: active }" :aria-pressed="active" @click="toggle">
		<Transition :name="prefer.s.animation ? 'swap' : ''" mode="out-in" :enterActiveClass="$style.swapActive" :leaveActiveClass="$style.swapActive" :enterFromClass="$style.swapFrom" :leaveToClass="$style.swapTo">
			<span :key="String(active)" :class="$style.label"><i :class="icon"></i> {{ label }}</span>
		</Transition>
	</MkButton>
</div>
</template>

<script lang="ts" setup>
import { computed, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import MkRippleEffect from '@/components/MkRippleEffect.vue';
import { globalEvents } from '@/events.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { haptic } from '@/utility/haptic.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { pleaseLogin } from '@/utility/please-login.js';

const props = withDefaults(defineProps<{
	event: Misskey.entities.Event;
	kind?: 'going' | 'interested';
}>(), {
	kind: 'going',
});

const rootEl = useTemplateRef('rootEl');
const active = computed(() => props.event.myParticipation?.status === props.kind);
const isFull = computed(() => props.event.capacity != null && props.event.goingCount >= props.event.capacity);
const label = computed(() => props.kind === 'interested' ? i18n.ts._events.interested : active.value ? i18n.ts._events.going : i18n.ts._events.join);
const icon = computed(() => active.value ? 'ti ti-check' : props.kind === 'interested' ? 'ti ti-star' : 'ti ti-user-plus');

const bounce: Keyframe[] = [
	{ offset: 0, transform: 'scale(0.9)', easing: 'ease' },
	{ offset: 0.19, transform: 'scale(1.1)', easing: 'ease' },
	{ offset: 0.48, transform: 'scale(0.95)', easing: 'ease' },
	{ offset: 1, transform: 'scale(1)' },
];

let sending = false;

async function toggle() {
	if (sending) return;
	if (!await pleaseLogin({ path: `/events/${props.event.id}` })) return;

	sending = true;
	const eventId = props.event.id;
	const joining = !active.value;
	haptic();

	try {
		const updated = joining
			? await misskeyApi('events/join', { eventId, status: props.kind })
			: await misskeyApi('events/leave', { eventId });
		globalEvents.emit('eventUpdated', updated);
		playEffect(joining && props.kind === 'going');
	} catch (err) {
		showError(err as Misskey.api.APIError);
	} finally {
		sending = false;
	}
}

async function showError(err: Misskey.api.APIError) {
	os.alert({
		type: 'error',
		text: err.code === 'EVENT_FULL' ? i18n.ts._events.fullDescription
			: err.code === 'EVENT_CLOSED' ? i18n.ts._events.closedDescription
			: err.code === 'YOU_HAVE_BEEN_BLOCKED' ? i18n.ts._events.cannotJoin
			: i18n.ts._events.unknownError,
	});

	// 満員や中止になっていたら、表示も今の状態に合わせる
	const latest = await misskeyApi('events/show', { eventId: props.event.id }).catch(() => null);
	if (latest != null) globalEvents.emit('eventUpdated', latest);
}

function playEffect(withRipple: boolean) {
	if (rootEl.value == null || !prefer.s.animation) return;
	rootEl.value.animate(bounce, { duration: 700 });
	if (!withRipple) return;

	// リアクションしたときと同じ演出
	const rect = rootEl.value.getBoundingClientRect();
	const { dispose } = os.popup(MkRippleEffect, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, {
		end: () => dispose(),
	});
}
</script>

<style lang="scss" module>
.root {
	position: relative;
	width: max-content;
}

.active {
	color: var(--MI_THEME-accent) !important;
	background: var(--MI_THEME-accentedBg) !important;
	font-weight: bold;
}

.label {
	display: inline-block;
	white-space: nowrap;
}

.swapActive {
	transition: opacity 0.1s ease, transform 0.1s ease;
}

.swapFrom {
	opacity: 0;
	transform: translateY(6px);
}

.swapTo {
	opacity: 0;
	transform: translateY(-6px);
}
</style>
