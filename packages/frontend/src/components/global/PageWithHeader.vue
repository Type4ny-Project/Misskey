<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div ref="rootEl" :class="reversed ? '_pageScrollableReversed' : '_pageScrollable'">
	<MkStickyContainer>
		<template #header>
			<MkPageHeader v-if="prefer.s.showPageTabBarBottom && (props.tabs?.length ?? 0) > 0" v-bind="pageHeaderPropsWithoutTabs" @scrollToTop="notifyScrollToTop"/>
			<MkPageHeader v-else v-model:tab="tab" v-bind="pageHeaderProps" @scrollToTop="notifyScrollToTop"/>
		</template>
		<div :class="[$style.body, { [$style.withPinned]: shouldUseSwiper && slots.pinned != null }]">
			<!-- MkSwiperはタブを切り替えるたびに中身を作り直すので、作り直したくないものはここに置く -->
			<slot name="pinned"></slot>
			<MkSwiper v-if="shouldUseSwiper" v-model:tab="tab" :class="$style.swiper" :tabs="props.tabs ?? []" :animateTabChanges="props.animateTabChanges" :swipable="props.swipable">
				<slot></slot>
			</MkSwiper>
			<slot v-else></slot>
		</div>
		<template #footer>
			<slot name="footer"></slot>
			<div v-if="prefer.s.showPageTabBarBottom && (props.tabs?.length ?? 0) > 0" :class="$style.footerTabs">
				<MkTabs v-model:tab="tab" :tabs="props.tabs" :centered="true" :tabHighlightUpper="true" @tabReselect="scrollToTop"/>
			</div>
		</template>
	</MkStickyContainer>
</div>
</template>

<script lang="ts" setup>
import { computed, useTemplateRef, watch } from 'vue';
import { scrollInContainer } from '@@/js/scroll.js';
import { globalEvents, useGlobalEvent } from '@/events.js';
import type { PageHeaderProps } from './MkPageHeader.vue';
import { useScrollPositionKeeper } from '@/composables/use-scroll-position-keeper.js';
import MkSwiper from '@/components/MkSwiper.vue';
import { useRouter } from '@/router.js';
import { prefer } from '@/preferences.js';
import MkTabs from '@/components/MkTabs.vue';

const props = withDefaults(defineProps<PageHeaderProps & {
	reversed?: boolean;
	swipable?: boolean;
	animateTabChanges?: boolean;
}>(), {
	reversed: false,
	swipable: true,
	animateTabChanges: false,
});

const shouldUseSwiper = computed(() => {
	if ((props.tabs?.length ?? 1) <= 1) return false;
	return (props.swipable && prefer.r.enableHorizontalSwipe.value) || (props.animateTabChanges && prefer.r.animation.value);
});

const pageHeaderProps = computed(() => {
	const { reversed, tab, swipable, animateTabChanges, ...rest } = props;
	return rest;
});

const pageHeaderPropsWithoutTabs = computed(() => {
	const { reversed, tabs, swipable, animateTabChanges, ...rest } = props;
	return rest;
});

const slots = defineSlots<{
	default?: () => unknown;
	/** タブを切り替えても維持され、横スワイプでも動かない、本文の上の領域 */
	pinned?: () => unknown;
	footer?: () => unknown;
}>();

const tab = defineModel<string>('tab');
const rootEl = useTemplateRef('rootEl');

const cancelRestore = useScrollPositionKeeper(rootEl, {
	restoreAfterReflow: props.animateTabChanges && Boolean(prefer.s.skipNoteRender),
	cancelOnInput: props.animateTabChanges,
});

if (props.animateTabChanges) {
	watch(tab, () => {
		cancelRestore();
		if (!shouldUseSwiper.value && rootEl.value) {
			scrollInContainer(rootEl.value, { top: 0 });
		}
	});

	useGlobalEvent('scrollToTop', (container) => {
		if (container === rootEl.value) cancelRestore();
	});
}

const router = useRouter();

router.useListener('same', () => {
	scrollToTop();
});

function notifyScrollToTop() {
	const el = rootEl.value;
	if (el?.isConnected) globalEvents.emit('scrollToTop', el);
}

function scrollToTop() {
	if (rootEl.value) scrollInContainer(rootEl.value, { top: 0, behavior: 'smooth' });
	notifyScrollToTop();
}

defineExpose({
	scrollToTop,
});
</script>

<style lang="scss" module>
.body, .swiper {
	min-height: calc(100cqh - (var(--MI-stickyTop, 0px) + var(--MI-stickyBottom, 0px)));
}

.withPinned {
	display: flex;
	flex-direction: column;

	> .swiper {
		flex: 1;
		min-height: auto;
	}
}

.footerTabs {
	background: color(from var(--MI_THEME-pageHeaderBg) srgb r g b / 0.75);
	-webkit-backdrop-filter: var(--MI-blur, blur(15px));
	backdrop-filter: var(--MI-blur, blur(15px));
	border-top: solid 0.5px var(--MI_THEME-divider);
}
</style>
