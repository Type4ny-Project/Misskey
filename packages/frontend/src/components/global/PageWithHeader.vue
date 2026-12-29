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
		<div :class="[$style.body, { [$style.withPinned]: isSwiperEnabled && slots.pinned != null }]">
			<!-- MkSwiperはタブを切り替えるたびに中身を作り直すので、作り直したくないものはここに置く -->
			<slot name="pinned"></slot>
			<MkSwiper v-if="isSwiperEnabled" v-model:tab="tab" :class="$style.swiper" :tabs="props.tabs ?? []">
				<slot></slot>
			</MkSwiper>
			<slot v-else></slot>
		</div>
		<template #footer>
			<slot name="footer"></slot>
			<div v-if="prefer.s.showPageTabBarBottom && (props.tabs?.length ?? 0) > 0" :class="$style.footerTabs">
				<MkTabs v-model:tab="tab" :tabs="props.tabs" :centered="true" :tabHighlightUpper="true" @tabClick="key => { if (key === tab) scrollToTop(); }"/>
			</div>
		</template>
	</MkStickyContainer>
</div>
</template>

<script lang="ts" setup>
import { computed, useTemplateRef } from 'vue';
import { scrollInContainer } from '@@/js/scroll.js';
import { globalEvents } from '@/events.js';
import type { PageHeaderProps } from './MkPageHeader.vue';
import { useScrollPositionKeeper } from '@/composables/use-scroll-position-keeper.js';
import MkSwiper from '@/components/MkSwiper.vue';
import { useRouter } from '@/router.js';
import { prefer } from '@/preferences.js';
import MkTabs from '@/components/MkTabs.vue';

const props = withDefaults(defineProps<PageHeaderProps & {
	reversed?: boolean;
	swipable?: boolean;
}>(), {
	reversed: false,
	swipable: true,
});

const isSwiperEnabled = computed(() => prefer.s.enableHorizontalSwipe && props.swipable && (props.tabs?.length ?? 1) > 1);

const pageHeaderProps = computed(() => {
	const { reversed, tab, ...rest } = props;
	return rest;
});

const pageHeaderPropsWithoutTabs = computed(() => {
	const { reversed, tabs, ...rest } = props;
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

useScrollPositionKeeper(rootEl);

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
