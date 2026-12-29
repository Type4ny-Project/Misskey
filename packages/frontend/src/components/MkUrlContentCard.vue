<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_panel" :class="$style.root" :style="{ '--card-accent': card?.color ?? 'var(--MI_THEME-accent)' }" @click.stop>
	<MkA :to="content.path" :class="$style.link">
		<div v-if="showImages && !concealed && card?.images?.length" :class="[$style.images, { [$style.gallery]: content.kind === 'gallery' }]">
			<div v-for="image in card.images" :key="image.id" :class="$style.image">
				<MkImgWithBlurhash :src="image.thumbnailUrl" :hash="image.blurhash" :forceBlurhash="hidesImage(image)" :alt="image.comment ?? ''" cover/>
			</div>
			<div v-if="card.imageCount" :class="$style.imageCount"><i class="ti ti-photo" aria-hidden="true"></i> {{ card.imageCount }}</div>
		</div>
		<div v-else-if="showImages && !concealed && card?.banner && prefer.s.nsfw !== 'force'" :class="$style.banner" :style="{ backgroundImage: `url(${JSON.stringify(card.banner)})` }"></div>
		<div v-else-if="card?.channel" :class="[$style.banner, $style.plainBanner]"></div>
		<div :class="$style.body">
			<div :class="$style.head">
				<div :class="[$style.icon, { [$style.unavailable]: error }]">
					<img v-if="card?.iconUrl" :src="card.iconUrl" :class="$style.iconImage" alt=""/>
					<i v-else class="ti" :class="error ? 'ti-lock' : kind.icon" aria-hidden="true"></i>
				</div>
				<div :class="$style.headText">
					<div :class="$style.meta">
						<span :class="$style.kind">{{ kind.label }}</span>
						<span v-if="card?.private"><i class="ti ti-lock" aria-hidden="true"></i> {{ i18n.ts._urlContentCard.onlyYou }}</span>
						<span v-if="card?.unlisted"><i class="ti ti-link" aria-hidden="true"></i> {{ i18n.ts._urlContentCard.unlisted }}</span>
						<span v-if="card?.sensitive || card?.hasSensitiveImage" :class="$style.sensitive"><i class="ti ti-eye-exclamation" aria-hidden="true"></i> {{ card.sensitive ? i18n.ts._urlContentCard.sensitive : i18n.ts._urlContentCard.sensitiveImage }}</span>
					</div>
					<div :class="$style.title">
						<template v-if="card">{{ card.title }}</template>
						<template v-else-if="error">{{ error }}</template>
						<MkEllipsis v-else/>
					</div>
				</div>
			</div>
			<template v-if="card">
				<div v-if="card.notice" :class="$style.notice">{{ card.notice }}</div>
				<div v-if="card.description && !concealed" :class="$style.description">{{ card.description }}</div>
				<div v-if="card.members?.length" :class="$style.members">
					<MkAvatar v-for="member in card.members" :key="member.id" :user="member" :class="$style.member"/>
				</div>
				<div v-if="card.user" :class="$style.user">
					<MkAvatar :user="card.user" :class="$style.avatar"/>
					<MkUserName :user="card.user" :class="$style.userName"/>
				</div>
				<div v-if="card.stats?.length || card.updatedAt" :class="$style.footer">
					<span v-for="stat in card.stats" :key="stat.icon"><i class="ti" :class="stat.icon" aria-hidden="true"></i> {{ stat.text }}</span>
					<span v-if="card.updatedAt" :class="$style.updatedAt"><i class="ti ti-clock" aria-hidden="true"></i> <MkTime :time="card.updatedAt"/></span>
				</div>
			</template>
		</div>
	</MkA>
	<div v-if="$i && card?.channel && !card.channel.isArchived" :class="$style.follow">
		<MkChannelFollowButton :channel="card.channel" full/>
	</div>
</div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowRef, watch } from 'vue';
import type { entities } from 'misskey-js';
import type { LocalContent } from '@/utility/url-preview.js';
import type { ContentCard } from '@/utility/local-content-card.js';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import { contentKinds, describeContentError, loadContentCard } from '@/utility/local-content-card.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';

// MkMfmとの循環参照を避けて遅延読み込みする
const MkChannelFollowButton = defineAsyncComponent(() => import('@/components/MkChannelFollowButton.vue'));

const props = defineProps<{ content: LocalContent }>();

const kind = computed(() => contentKinds[props.content.kind]);
const showImages = computed(() => !prefer.s.dataSaver.urlPreviewThumbnail);
const card = shallowRef<ContentCard | null>(null);
const error = ref<string | null>(null);
// チャンネルやギャラリー自体がセンシティブなときは、画像だけでなく概要も隠す
const concealed = computed(() => card.value?.sensitive === true && prefer.s.nsfw !== 'ignore');

function hidesImage(image: entities.DriveFile): boolean {
	return prefer.s.nsfw === 'force' || (image.isSensitive && prefer.s.nsfw !== 'ignore');
}

watch(() => props.content.path, (_path, _, onCleanup) => {
	card.value = null;
	error.value = null;
	let disposed = false;
	// Avoid requests for partial URLs while composing a note.
	const timer = window.setTimeout(async () => {
		try {
			const result = await loadContentCard(props.content);
			if (!disposed) card.value = result;
		} catch (err) {
			if (!disposed) error.value = describeContentError(props.content.kind, err);
		}
	}, 200);
	onCleanup(() => {
		disposed = true;
		window.clearTimeout(timer);
	});
}, { immediate: true });
</script>

<style lang="scss" module>
.root {
	position: relative;
	max-width: 640px;
	margin-block: 8px;
	border: 1px solid var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
	overflow: clip;
	white-space: normal;
}

.link {
	display: block;
	color: var(--MI_THEME-fg);

	&:hover {
		text-decoration: none;

		.title {
			text-decoration: underline;
		}
	}

	&:focus-visible {
		outline-offset: -2px;
	}
}

.banner {
	height: 120px;
	background: var(--MI_THEME-bg) center / cover;
}

.plainBanner {
	height: 56px;
	background: color-mix(in srgb, var(--card-accent) 30%, var(--MI_THEME-panel));
}

.images {
	position: relative;
	display: flex;
	gap: 2px;
	height: 200px;
}

.image {
	position: relative;
	flex: 1;
	min-width: 0;
	height: 100%;

}

.gallery {
	display: grid;
	grid-auto-flow: column;
	grid-auto-columns: 1fr;
	height: 280px;

	// 3枚のときは大きな1枚と、縦に並ぶ2枚
	&:has(> .image:nth-child(3)) {
		grid-template: 1fr 1fr / 2fr 1fr;

		> .image:first-child {
			grid-row: span 2;
		}
	}

	> .image {
		min-height: 0;
	}
}

.imageCount {
	position: absolute;
	top: 10px;
	right: 10px;
	padding: 2px 10px;
	border-radius: 999px;
	font-size: 0.8em;
	color: #fff;
	background: rgb(0 0 0 / 60%);
}

.body {
	display: flex;
	flex-direction: column;
	gap: 12px;
	padding: 16px;
}

.head {
	display: flex;
	align-items: center;
	gap: 12px;
}

.icon {
	display: grid;
	place-items: center;
	flex-shrink: 0;
	width: 44px;
	height: 44px;
	border-radius: 10px;
	font-size: 22px;
	color: var(--card-accent);
	background: color-mix(in srgb, var(--card-accent) 14%, transparent);
}

.iconImage {
	width: 28px;
	height: 28px;
	object-fit: contain;
}

.unavailable {
	color: inherit;
	background: var(--MI_THEME-buttonBg);
}

.headText {
	flex: 1;
	min-width: 0;
}

.meta {
	display: flex;
	flex-wrap: wrap;
	gap: 0 12px;
	font-size: 0.8em;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.7);
}

.kind {
	font-weight: bold;
	color: var(--card-accent);
}

.sensitive {
	color: var(--MI_THEME-warn);
}

.title {
	font-size: 1.1em;
	font-weight: bold;
	line-height: 1.4;
	overflow-wrap: anywhere;
}

.notice {
	font-size: 0.9em;
	opacity: 0.8;
}

.description {
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 4;
	overflow: hidden;
	font-size: 0.9em;
	white-space: pre-line;
	overflow-wrap: anywhere;
}

.members {
	display: flex;
	padding-left: 8px;
}

.member {
	width: 36px;
	height: 36px;
	margin-left: -8px;
	border: 2px solid var(--MI_THEME-panel);
}

.user {
	display: flex;
	align-items: center;
	gap: 8px;
	min-width: 0;
	font-size: 0.9em;
}

.avatar {
	flex-shrink: 0;
	width: 28px;
	height: 28px;
}

.userName {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.footer {
	display: flex;
	flex-wrap: wrap;
	gap: 4px 16px;
	padding-top: 12px;
	border-top: solid 0.5px var(--MI_THEME-divider);
	font-size: 0.85em;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.7);
}

.updatedAt {
	margin-left: auto;
}

.follow {
	position: absolute;
	top: 12px;
	right: 12px;
}

@container (max-width: 450px) {
	.banner {
		height: 90px;
	}

	.plainBanner {
		height: 56px;
	}

	.images {
		height: 140px;
	}

	.gallery {
		height: auto;
		aspect-ratio: 3 / 2;
	}

	.body {
		gap: 10px;
		padding: 12px;
	}

	.head {
		gap: 10px;
	}

	.icon {
		width: 36px;
		height: 36px;
		border-radius: 8px;
		font-size: 18px;
	}

	.iconImage {
		width: 24px;
		height: 24px;
	}

	.meta {
		gap: 0 8px;
		font-size: 0.75em;
	}

	.title {
		font-size: 1em;
	}

	.description {
		-webkit-line-clamp: 3;
	}

	.member {
		width: 30px;
		height: 30px;
	}

	.footer {
		gap: 4px 12px;
		padding-top: 10px;
		font-size: 0.8em;
	}

	// 折り返したときに時刻だけが右端に離れないようにする
	.updatedAt {
		margin-left: 0;
	}
}
</style>
