<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="hasDisconnected && prefer.s.serverDisconnectedBehavior === 'quiet'" :class="$style.root" class="_panel _shadow" @click="resetDisconnected">
	<div><i class="ti ti-alert-triangle"></i> {{ i18n.ts.disconnectedFromServer }}</div>
	<div :class="$style.command" class="_buttons">
		<MkButton small primary @click="reload">{{ i18n.ts.reload }}</MkButton>
		<MkButton small>{{ i18n.ts.doNothing }}</MkButton>
	</div>
</div>
</template>

<script lang="ts" setup>
import { onUnmounted, ref } from 'vue';
import { useStream } from '@/stream.js';
import { i18n } from '@/i18n.js';
import MkButton from '@/components/MkButton.vue';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { store } from '@/store.js';

const DISCONNECTED_WARNING_DELAY = 150;

const zIndex = os.claimZIndex('high');

const hasDisconnected = ref(false);
let disconnectedTimer: number | null = null;

function clearDisconnectedTimer() {
	if (disconnectedTimer == null) return;
	window.clearTimeout(disconnectedTimer);
	disconnectedTimer = null;
}

function onDisconnected() {
	clearDisconnectedTimer();
	disconnectedTimer = window.setTimeout(() => {
		if (useStream().state !== 'reconnecting') return;
		hasDisconnected.value = true;
		disconnectedTimer = null;
	}, DISCONNECTED_WARNING_DELAY);
}

function onConnected() {
	clearDisconnectedTimer();
	// 再接続できたら警告は不要なので閉じる
	hasDisconnected.value = false;
}

function resetDisconnected() {
	hasDisconnected.value = false;
}

function reload() {
	window.location.reload();
}

if (store.s.realtimeMode) {
	const stream = useStream();
	stream.on('_connected_', onConnected);
	stream.on('_disconnected_', onDisconnected);

	onUnmounted(() => {
		clearDisconnectedTimer();
		stream.off('_connected_', onConnected);
		stream.off('_disconnected_', onDisconnected);
	});
}
</script>

<style lang="scss" module>
.root {
	position: fixed;
	z-index: v-bind(zIndex);
	bottom: calc(var(--MI-minBottomSpacing) + var(--MI-margin));
	right: var(--MI-margin);
	margin: 0;
	padding: 12px;
	font-size: 0.9em;
	max-width: 320px;
}

.command {
	margin-top: 8px;
}
</style>
