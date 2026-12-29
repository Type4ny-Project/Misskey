<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<canvas
	v-show="show"
	ref="canvas"
	:width="canvasWidth"
	:height="canvasHeight"
	draggable="false"
	tabindex="-1"
	style="-webkit-user-drag: none;"
></canvas>
</template>

<script lang="ts">
import DrawBlurhash from '@/workers/draw-blurhash?worker';
import TestWebGL2 from '@/workers/test-webgl2?worker';
import { WorkerMultiDispatch } from '@@/js/worker-multi-dispatch.js';
import { createBlurhashWork } from '@/utility/blurhash.js';
import type { BlurhashWork } from '@/utility/blurhash.js';

// テスト環境で Web Worker インスタンスは作成できない
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-expect-error
const isTest = (import.meta.env.MODE === 'test' || window.isPlaywright);

function createFallbackCanvas(): HTMLCanvasElement {
	const canvas = window.document.createElement('canvas');
	canvas.width = 64;
	canvas.height = 64;
	return canvas;
}

let canvasPromise: Promise<BlurhashWork> | undefined;

function getCanvasPromise(): Promise<BlurhashWork> {
	if (canvasPromise != null) return canvasPromise;

	if (isTest) {
		canvasPromise = Promise.resolve(createFallbackCanvas());
	} else {
		canvasPromise = createBlurhashWork({
			createTestWorker: () => new TestWebGL2(),
			createDrawWorker: () => new DrawBlurhash(),
			createFallbackCanvas,
			hardwareConcurrency: navigator.hardwareConcurrency,
		});
	}

	return canvasPromise;
}

</script>

<script lang="ts" setup>
import { watch, ref, useTemplateRef, onMounted, onUnmounted } from 'vue';
import { genId } from '@/utility/id.js';
import { registerBlurhashHandler, unregisterBlurhashHandler } from '@/utility/blurhash.js';
import { extractAvgColorFromBlurhash } from '@@/js/extract-avg-color-from-blurhash.js';

const props = withDefaults(defineProps<{
	blurhash: string | null;
	onlyAvgColor?: boolean;
	width?: number;
	height?: number;
	// v-showが何故か動作しないため
	show?: boolean;
}>(), {
	onlyAvgColor: false,
	width: 64,
	height: 64,
	show: true,
});

const canvas = useTemplateRef('canvas');
const canvasWidth = ref(64);
const canvasHeight = ref(64);
const viewId = genId();

let disposed = false;
let drawSequence = 0;
let activeRequestId: string | undefined;

watch([() => props.width, () => props.height, canvas], () => {
	const ratio = props.width / props.height;
	if (!Number.isFinite(ratio) || ratio <= 0) {
		canvasWidth.value = 64;
		canvasHeight.value = 64;
	} else if (ratio > 1) {
		canvasWidth.value = Math.round(64 * ratio);
		canvasHeight.value = 64;
	} else {
		canvasWidth.value = 64;
		canvasHeight.value = Math.round(64 / ratio);
	}
}, {
	immediate: true,
});

watch([() => props.blurhash, () => props.onlyAvgColor], () => {
	draw();
});

function drawImage(bitmap: CanvasImageSource) {
	if (disposed || !canvas.value) return;

	const ctx = canvas.value.getContext('2d');
	if (!ctx) return;
	ctx.drawImage(bitmap, 0, 0, canvasWidth.value, canvasHeight.value);
}

function drawAvg() {
	if (disposed || !canvas.value) return;

	const color = (props.blurhash != null && extractAvgColorFromBlurhash(props.blurhash)) || '#888';

	const ctx = canvas.value.getContext('2d');
	if (!ctx) return;

	// avgColorでお茶をにごす
	ctx.beginPath();
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, canvasWidth.value, canvasHeight.value);
}

function clearActiveRequest() {
	if (activeRequestId != null) {
		unregisterBlurhashHandler(activeRequestId);
		activeRequestId = undefined;
	}
}

async function draw() {
	if (disposed || !canvas.value) return;
	clearActiveRequest();
	const sequence = ++drawSequence;

	if (isTest && props.blurhash == null) return;

	drawAvg();

	if (props.blurhash == null) return;

	if (props.onlyAvgColor) return;

	const hash = props.blurhash;
	const work = await getCanvasPromise();
	if (disposed || sequence !== drawSequence || props.blurhash !== hash || props.onlyAvgColor) return;

	if (work instanceof WorkerMultiDispatch) {
		const requestId = `${viewId}:${sequence}`;
		registerBlurhashHandler(requestId, drawImage);
		activeRequestId = requestId;
		work.postMessage(
			{
				id: requestId,
				hash,
			},
			undefined,
		);
	} else {
		try {
			const { render } = await import('buraha');
			if (disposed || sequence !== drawSequence || props.blurhash !== hash || props.onlyAvgColor) return;
			render(hash, work);
			drawImage(work);
		} catch (error) {
			console.error('Error occurred during drawing blurhash', error);
		}
	}
}

onMounted(() => {
	draw();
});

onUnmounted(() => {
	disposed = true;
	drawSequence++;
	clearActiveRequest();
});
</script>
