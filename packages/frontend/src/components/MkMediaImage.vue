<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	:class="[isActuallyHidden ? $style.hidden : $style.visible, (image.isSensitive && prefer.s.highlightSensitiveMedia) && $style.sensitive]"
	@click="onClick"
	@contextmenu.stop="onContextmenu"
	@mousedown="onPointerDown"
	@touchstart="onPointerDown"
	@mouseup="onPointerUp"
	@mouseleave="onPointerUp"
	@touchend="onPointerUp"
	@touchcancel="onPointerUp"
>
	<component
		:is="disableImageLink ? 'div' : 'a'"
		v-bind="disableImageLink ? {
			title: image.name,
			class: $style.imageContainer,
		} : {
			title: image.name,
			class: $style.imageContainer,
			href: image.url,
			style: 'cursor: zoom-in;'
		}"
		@load.capture="onImageLoad"
	>
		<MkImgWithBlurhash
			v-if="prefer.s.enableHighQualityImagePlaceholders"
			:hash="image.blurhash"
			:src="(prefer.s.dataSaver.media && isActuallyHidden) ? null : url"
			:forceBlurhash="isActuallyHidden"
			:cover="isActuallyHidden || cover"
			:alt="image.comment || image.name"
			:title="image.comment || image.name"
			:width="image.properties.width"
			:height="image.properties.height"
			:style="isActuallyHidden ? 'filter: brightness(0.7);' : null"
			:class="$style.image"
			:marker="marker"
			:preloadable="preloadable"
		/>
		<div
			v-else-if="isActuallyHidden"
			:title="image.comment || image.name"
			style="background: #888;"
			:class="$style.image"
		></div>
		<img
			v-else
			:ref="plainImgRef"
			:src="plainImgNearViewport ? url : undefined"
			:alt="image.comment || image.name"
			:title="image.comment || image.name"
			:class="$style.image"
			:data-marker="marker"
			decoding="async"
		/>
	</component>
	<template v-if="isActuallyHidden">
		<div :class="$style.hiddenText">
			<div :class="$style.hiddenTextWrapper">
				<b v-if="image.isSensitive" style="display: block;"><i class="ti ti-eye-exclamation"></i> {{ i18n.ts.sensitive }}{{ prefer.s.dataSaver.media ? ` (${i18n.ts.image}${image.size ? ' ' + bytes(image.size) : ''})` : '' }}</b>
				<b v-else style="display: block;"><i class="ti ti-photo"></i> {{ prefer.s.dataSaver.media && image.size ? bytes(image.size) : i18n.ts.image }}</b>
				<span v-if="controls" style="display: block;">{{ i18n.ts.clickToShow }}</span>
			</div>
		</div>
	</template>
	<template v-else-if="controls">
		<div :class="$style.indicators">
			<div v-if="['image/gif', 'image/apng'].includes(image.type)" :class="$style.indicator">GIF</div>
			<div v-if="image.comment" :class="$style.indicator">ALT</div>
			<div v-if="image.isSensitive" :class="$style.indicator" style="color: var(--MI_THEME-warn);" :title="i18n.ts.sensitive"><i class="ti ti-eye-exclamation"></i></div>
		</div>
		<button :class="[$style.menu, $style.menuBottom]" class="_button" @click.stop="showMenu"><i class="ti ti-dots" style="vertical-align: middle;" aria-hidden="true"></i></button>
		<button :class="[$style.menu, $style.menuTop]" class="_button" @click.stop="hide = true"><i class="ti ti-eye-off" style="vertical-align: middle;" aria-hidden="true"></i></button>
	</template>
</div>
</template>

<script lang="ts" setup>
import { watch, ref, computed, inject, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import type { MediaComponentExposes } from '@/types/media-component.js';
import { useLazyImage } from '@/composables/use-lazy-image.js';
import { getStaticImageUrl } from '@/utility/media-proxy.js';
import bytes from '@/filters/bytes.js';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { shouldHideFileByDefault, canRevealFile } from '@/utility/sensitive-file.js';
import { getFileMenu } from '@/utility/get-file-menu.js';
import { DI } from '@/di.js';

const props = withDefaults(defineProps<{
	image: Misskey.entities.DriveFile;
	raw?: boolean;
	cover?: boolean;
	disableImageLink?: boolean;
	controls?: boolean;
	marker?: string;
}>(), {
	cover: false,
	disableImageLink: false,
	controls: true,
});

const emit = defineEmits<{
	(event: 'mediaClick', ev: PointerEvent): void;
}>();

const inTimeline = inject<boolean>('inTimeline', false);
const thumbnailCache = inject(DI.timelineThumbnailCache, null);
const hide = ref(true);
const isRevealingByTap = ref(false);
const isActuallyHidden = computed(() => hide.value && !isRevealingByTap.value);

function isThumbnailEligible(): boolean {
	const image = props.image;
	if (isActuallyHidden.value || image.isSensitive || prefer.s.dataSaver.media) return false;
	if (props.raw || prefer.s.loadRawImages || prefer.s.disableShowingAnimatedImages) return false;
	if (['image/gif', 'image/apng'].includes(image.type)) return false;
	const thumbnail = image.thumbnailUrl;
	return Boolean(thumbnail && thumbnail !== image.url);
}

const preloadable = thumbnailCache == null ? undefined : isThumbnailEligible;
const lazyPlainImg = inTimeline && !prefer.s.enableHighQualityImagePlaceholders && !prefer.s.dataSaver.media;
const plainImgRef = lazyPlainImg ? 'plainImg' : undefined;
const plainImg = lazyPlainImg ? useTemplateRef<HTMLImageElement>('plainImg') : null;
const plainImgNearViewport = plainImg != null ? useLazyImage(plainImg, true, preloadable) : true;

const url = computed(() => (props.raw || prefer.s.loadRawImages)
	? props.image.url
	: prefer.s.disableShowingAnimatedImages
		? getStaticImageUrl(props.image.url)
		: props.image.thumbnailUrl!,
);

const onImageLoad = thumbnailCache == null ? undefined : (ev: Event) => {
	const target = ev.target;
	if (!(target instanceof HTMLImageElement) || !target.isConnected || window.document.hidden) return;
	if (!isThumbnailEligible()) return;
	const thumbnail = props.image.thumbnailUrl;
	if (!thumbnail || target.getAttribute('src') !== thumbnail) return;
	// 元ファイルの寸法ではなく、実際に読み込んだサムネイルの画素数を上限に使う。
	thumbnailCache.record(target.currentSrc, target.naturalWidth, target.naturalHeight);
};

async function onClick(ev: PointerEvent) {
	if (!props.controls) {
		emit('mediaClick', ev);
		return;
	}

	if (isActuallyHidden.value) {
		ev.stopPropagation();
		if (prefer.s.revealSensitiveMediaByTapHold) {
			return;
		}
		if (!(await canRevealFile(props.image))) {
			return;
		}

		hide.value = false;
	} else {
		emit('mediaClick', ev);
	}
}

function onPointerDown() {
	if (!prefer.s.revealSensitiveMediaByTapHold) return;
	if (!hide.value) return;
	isRevealingByTap.value = true;
}

function onPointerUp() {
	if (!prefer.s.revealSensitiveMediaByTapHold) return;
	isRevealingByTap.value = false;
}

// Plugin:register_note_view_interruptor を使って書き換えられる可能性があるためwatchする
watch(() => props.image, (newImage) => {
	hide.value = shouldHideFileByDefault(newImage);
}, {
	deep: true,
	immediate: true,
});

function showMenu(ev: PointerEvent) {
	os.popupMenu(getFileMenu(props.image, (newHide) => { hide.value = newHide; }), (ev.currentTarget ?? ev.target ?? undefined) as HTMLElement | undefined);
}

function onContextmenu(ev: PointerEvent) {
	os.contextMenu(getFileMenu(props.image, (newHide) => { hide.value = newHide; }), ev);
}

defineExpose<MediaComponentExposes>({
	isRevealed: () => !hide.value,
});
</script>

<style lang="scss" module>
.hidden {
	position: relative;
}

.sensitive {
	position: relative;

	&::after {
		content: "";
		position: absolute;
		top: 0;
		left: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
		border-radius: inherit;
		box-shadow: inset 0 0 0 4px var(--MI_THEME-warn);
	}
}

.hiddenText {
	position: absolute;
	left: 0;
	top: 0;
	width: 100%;
	height: 100%;
	z-index: 1;
	display: flex;
	justify-content: center;
	align-items: center;
	cursor: pointer;
}

.hiddenTextWrapper {
	display: table-cell;
	text-align: center;
	font-size: 0.8em;
	color: #fff;
}

.visible {
	position: relative;
	//box-shadow: 0 0 0 1px var(--MI_THEME-divider) inset;
	background: var(--MI_THEME-bg);
	background-size: 16px 16px;
}

html[data-color-scheme=dark] .visible {
	--c: rgb(255 255 255 / 2%);
	background-image: linear-gradient(45deg, var(--c) 16.67%, var(--MI_THEME-bg) 16.67%, var(--MI_THEME-bg) 50%, var(--c) 50%, var(--c) 66.67%, var(--MI_THEME-bg) 66.67%, var(--MI_THEME-bg) 100%);
}

html[data-color-scheme=light] .visible {
	--c: rgb(0 0 0 / 2%);
	background-image: linear-gradient(45deg, var(--c) 16.67%, var(--MI_THEME-bg) 16.67%, var(--MI_THEME-bg) 50%, var(--c) 50%, var(--c) 66.67%, var(--MI_THEME-bg) 66.67%, var(--MI_THEME-bg) 100%);
}

.menu {
	display: block;
	position: absolute;
	background-color: rgba(0, 0, 0, 0.3);
	-webkit-backdrop-filter: var(--MI-blur, blur(15px));
	backdrop-filter: var(--MI-blur, blur(15px));
	color: #fff;
	font-size: 0.8em;
	width: 28px;
	height: 28px;
	text-align: center;
}

.menuBottom {
	border-radius: 8px 0 8px 0;
	bottom: 0;
	right: 0;
}

.menuTop {
	border-radius: 0 8px 0 8px;
	top: 0;
	right: 0;
}

.imageContainer {
	display: block;
	overflow: hidden;
	width: 100%;
	height: 100%;
	background-position: center;
	background-size: contain;
	background-repeat: no-repeat;
}

.indicators {
	display: inline-flex;
	position: absolute;
	top: 10px;
	left: 10px;
	pointer-events: none;
	opacity: .5;
	gap: 6px;
}

.indicator {
	/* Hardcode to black because either --MI_THEME-bg or --MI_THEME-fg makes it hard to read in dark/light mode */
	background-color: black;
	border-radius: 6px;
	color: hsl(from var(--MI_THEME-accent) h s calc(l + 10));
	display: inline-block;
	font-weight: bold;
	font-size: 0.8em;
	padding: 2px 5px;
}

.image {
	display: block;
	width: 100%;
	height: 100%;
	object-fit: contain;
	object-position: center;
}
</style>
