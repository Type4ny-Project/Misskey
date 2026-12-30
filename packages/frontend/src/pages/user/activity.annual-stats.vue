<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<section :class="$style.card">
		<div :class="$style.cardHeader">
			<div :class="$style.headerText">
				<div :class="$style.eyebrow">{{ i18n.ts._userStats.annualEyebrow }}</div>
				<div :class="$style.title">{{ i18n.ts._userStats.annualTitle }}</div>
				<div :class="$style.since">
					<label v-if="selectedYear != null" :class="$style.yearLabel">
						<span :class="$style.srOnly">{{ i18n.ts._userStats.yearSelect }}</span>
						<select :value="selectedYear" :class="$style.yearSelect" :aria-label="i18n.ts._userStats.yearSelect" @change="onYearChange">
							<option v-for="year in years" :key="year" :value="year">{{ i18n.tsx._userStats.yearLabel({ year }) }}</option>
						</select>
					</label>
					<span v-if="selectedYear != null && selectedYear === serverCurrentYear" :class="$style.currentBadge">{{ i18n.ts._userStats.currentYearNotice }}</span>
				</div>
			</div>
			<div :class="$style.headerIcon"><i class="ti ti-calendar-stats"></i></div>
		</div>

		<MkError v-if="error != null" @retry="retryLoad"/>
		<MkLoading v-else-if="stats == null" mini/>
		<template v-else>
			<div v-if="stats.notesCount === 0" :class="$style.emptyBanner">{{ i18n.ts._userStats.noPosts }}</div>

			<div :class="$style.stats">
				<div v-for="metric in metrics" :key="metric.key" :class="$style.stat">
					<div :class="$style.statIcon"><i :class="metric.icon"></i></div>
					<div :class="$style.statBody">
						<div :class="$style.label">{{ metric.label }}</div>
						<div :class="$style.value"><MkNumber :value="metric.value"/><span v-if="metric.unit" :class="$style.unit">{{ metric.unit }}</span></div>
					</div>
				</div>
			</div>
			<div :class="$style.metricNote">{{ i18n.ts._userStats.receivedReactionsHelp }}</div>

			<section :class="$style.monthlyPanel">
				<div :class="$style.sectionTitle">{{ i18n.ts._userStats.monthlyNotesTitle }}</div>
				<div :class="$style.chart">
					<div
						v-for="(count, index) in stats.monthlyNotesCounts"
						:key="index"
						:class="$style.monthColumn"
						role="img"
						:aria-label="i18n.tsx._userStats.monthNotesAria({ month: index + 1, count: count.toLocaleString() })"
					>
						<div :class="$style.barTrack">
							<div :class="$style.bar" :style="barStyle(count)"></div>
						</div>
						<div :class="$style.monthLabel" aria-hidden="true">{{ index + 1 }}</div>
					</div>
				</div>
			</section>

			<div :class="$style.rankings">
				<section :class="$style.rankingPanel">
					<div :class="$style.sectionTitle">{{ i18n.ts._userStats.topReactionsTitle }}</div>
					<div v-if="stats.topReactions.length === 0" :class="$style.empty">{{ i18n.ts._userStats.noReactionsSent }}</div>
					<div v-else :class="$style.reactionList">
						<div v-for="(item, index) in stats.topReactions" :key="item.reaction" :class="$style.reaction">
							<div :class="$style.rank">{{ index + 1 }}</div>
							<MkReactionIcon :reaction="item.reaction" :noStyle="true" :class="$style.reactionIcon"/>
							<div :class="$style.reactionCount"><MkNumber :value="item.count"/></div>
						</div>
					</div>
				</section>
				<section :class="$style.rankingPanel">
					<div :class="$style.sectionTitle">{{ i18n.ts._userStats.topReceivedReactionsTitle }}</div>
					<div v-if="stats.topReceivedReactions.length === 0" :class="$style.empty">{{ i18n.ts._userStats.noReactionsReceived }}</div>
					<div v-else :class="$style.reactionList">
						<div v-for="(item, index) in stats.topReceivedReactions" :key="item.reaction" :class="$style.reaction">
							<div :class="$style.rank">{{ index + 1 }}</div>
							<MkReactionIcon :reaction="item.reaction" :noStyle="true" :class="$style.reactionIcon"/>
							<div :class="$style.reactionCount"><MkNumber :value="item.count"/></div>
						</div>
					</div>
				</section>
			</div>

			<section :class="$style.topNote">
				<div :class="$style.topNoteHeader">
					<div>
						<div :class="$style.sectionTitle">{{ i18n.ts._userStats.topChannelTitle }}</div>
						<div :class="$style.help">{{ i18n.ts._userStats.topChannelPrivacyHelp }}</div>
					</div>
					<MkButton small :disabled="stats.topPostedChannel == null" @click="includeTopPostedChannel = !includeTopPostedChannel">
						{{ includeTopPostedChannel ? i18n.ts._userStats.hide : i18n.ts._userStats.show }}
					</MkButton>
				</div>
				<div v-if="stats.topPostedChannel == null" :class="$style.empty">{{ i18n.ts._userStats.noChannelPosts }}</div>
				<div v-else-if="includeTopPostedChannel" :class="$style.channelPreview">
					<div :class="$style.channelIcon"><i class="ti ti-speakerphone"></i></div>
					<div :class="$style.channelBody">
						<div :class="$style.channelName">{{ stats.topPostedChannel.name }}</div>
						<div :class="$style.help">{{ i18n.tsx._userStats.notesCountUnit({ count: stats.topPostedChannel.notesCount.toLocaleString() }) }}</div>
					</div>
				</div>
			</section>

			<section :class="$style.mostReacted">
				<div :class="$style.sectionTitle">{{ i18n.ts._userStats.mostReactedNoteTitle }}</div>
				<div v-if="stats.mostReactedNote == null" :class="$style.empty">{{ i18n.ts._userStats.noMostReactedNote }}</div>
				<div v-else :class="$style.mostReactedBody">
					<div :class="$style.mostReactedCount">{{ i18n.tsx._userStats.mostReactedNoteReactions({ count: stats.mostReactedNote.reactionsCount.toLocaleString() }) }}</div>
					<a :class="$style.noteLink" :href="`/notes/${stats.mostReactedNote.id}`" target="_blank" rel="noopener noreferrer">
						{{ i18n.ts._userStats.viewNote }} <i class="ti ti-external-link"></i>
					</a>
				</div>
			</section>
		</template>
	</section>

	<div :class="$style.actions">
		<MkButton small :disabled="stats == null" @click="saveImage"><i class="ti ti-download"></i> {{ i18n.ts._userStats.saveImage }}</MkButton>
		<MkButton small primary :disabled="stats == null" @click="shareStats"><i class="ti ti-share"></i> {{ i18n.ts._userStats.share }}</MkButton>
		<MkButton small :disabled="stats == null || isSharingWithNote" @click="shareWithNote"><i class="ti ti-pencil"></i> {{ i18n.ts._userStats.shareWithNote }}</MkButton>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed, ref } from 'vue';
import type { entities } from 'misskey-js';
import { url } from '@@/js/config.js';
import MkButton from '@/components/MkButton.vue';
import MkNumber from '@/components/MkNumber.vue';
import MkReactionIcon from '@/components/MkReactionIcon.vue';
import MkLoading from '@/components/global/MkLoading.vue';
import MkError from '@/components/global/MkError.vue';
import * as os from '@/os.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { uploadFile } from '@/utility/drive.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { prefer } from '@/preferences.js';
import { i18n } from '@/i18n.js';
import {
	canvasToBlob,
	createStatsCanvas,
	drawMetric,
	drawReactionRanking,
	drawText,
	getCanvasColor,
	roundRect,
} from '@/utility/stats-image.js';

const props = defineProps<{
	user: Pick<entities.UserDetailed, 'createdAt'>;
}>();

type ReactionRankingItem = {
	reaction: string;
	count: number;
};

type AnnualStats = {
	year: number;
	sinceDate: string;
	periodEndDate: string;
	notesCount: number;
	reactionsCount: number;
	receivedReactionsCount: number;
	postingDaysCount: number;
	longestStreakDays: number;
	monthlyNotesCounts: number[];
	topReactions: ReactionRankingItem[];
	topReceivedReactions: ReactionRankingItem[];
	topPostedChannel: {
		id: string;
		name: string;
		notesCount: number;
	} | null;
	mostReactedNote: {
		id: string;
		reactionsCount: number;
	} | null;
};

type AnnualStatsApi = (endpoint: 'i/annual-stats', data: { year?: number }) => Promise<AnnualStats>;

const fetchAnnualStats = misskeyApi as AnnualStatsApi;
const serverCurrentYear = ref<number | null>(null);
const selectedYear = ref<number | null>(null);
const registeredYear = computed(() => {
	const current = serverCurrentYear.value;
	if (current == null) return null;
	const date = new Date(props.user.createdAt);
	if (!Number.isFinite(date.getTime())) return current;
	const year = date.getFullYear();
	if (year > current) return current;
	return Math.min(current, Math.max(2000, year));
});
const years = computed(() => {
	const current = serverCurrentYear.value;
	const min = registeredYear.value;
	if (current == null || min == null) return [];
	return Array.from({ length: current - min + 1 }, (_, index) => current - index);
});
const stats = ref<AnnualStats | null>(null);
const error = ref<unknown>(null);
const includeTopPostedChannel = ref(false);
const isSharingWithNote = ref(false);
let requestId = 0;

function loadStats(year: number | null): void {
	const currentRequestId = ++requestId;
	error.value = null;
	stats.value = null;
	includeTopPostedChannel.value = false;
	const params = year == null ? {} : { year };
	fetchAnnualStats('i/annual-stats', params).then(result => {
		if (currentRequestId !== requestId) return;
		if (year == null) serverCurrentYear.value = result.year;
		if (selectedYear.value == null) selectedYear.value = result.year;
		stats.value = result;
	}).catch(err => {
		if (currentRequestId !== requestId) return;
		error.value = err;
	});
}

function onYearChange(event: Event): void {
	const year = Number((event.target as HTMLSelectElement).value);
	if (!Number.isFinite(year) || year === selectedYear.value) return;
	selectedYear.value = year;
	loadStats(year);
}

function retryLoad(): void {
	loadStats(selectedYear.value);
}

loadStats(null);

const chartMax = computed(() => Math.max(1, ...(stats.value?.monthlyNotesCounts ?? [0])));

function barStyle(count: number): Record<string, string> {
	const height = count <= 0 ? 0 : Math.max(4, (count / chartMax.value) * 100);
	return { height: `${height}%` };
}

const metrics = computed(() => {
	if (stats.value == null) return [];
	return [
		{ key: 'notes', label: i18n.ts._userStats.notesCount, value: stats.value.notesCount, icon: 'ti ti-pencil', unit: '' },
		{ key: 'reactionsSent', label: i18n.ts._userStats.reactionsSent, value: stats.value.reactionsCount, icon: 'ti ti-mood-heart', unit: '' },
		{ key: 'reactionsReceived', label: i18n.ts._userStats.reactionsReceived, value: stats.value.receivedReactionsCount, icon: 'ti ti-heart', unit: '' },
		{ key: 'postingDays', label: i18n.ts._userStats.postingDays, value: stats.value.postingDaysCount, icon: 'ti ti-calendar-stats', unit: i18n.ts._userStats.dayUnit },
		{ key: 'longestStreak', label: i18n.ts._userStats.longestStreak, value: stats.value.longestStreakDays, icon: 'ti ti-flame', unit: i18n.ts._userStats.dayUnit },
	];
});

const statsUrl = `${url}/:my/stats`;
const statsInvitation = computed(() => i18n.ts._userStats.statsInvitation);
const statsLink = computed(() => `[${statsInvitation.value}](${statsUrl})`);

const shareText = computed(() => {
	if (stats.value == null) return i18n.ts._userStats.shareTitle;
	const s = stats.value;
	const lines = [
		i18n.tsx._userStats.shareHeading({ year: s.year }),
		'',
		i18n.tsx._userStats.shareNotesLine({ notes: s.notesCount.toLocaleString(), days: s.postingDaysCount.toLocaleString() }),
		i18n.tsx._userStats.shareReactionsSentLine({ count: s.reactionsCount.toLocaleString() }),
		i18n.tsx._userStats.shareReactionsReceivedLine({ count: s.receivedReactionsCount.toLocaleString() }),
		i18n.tsx._userStats.shareLongestStreakLine({ count: s.longestStreakDays.toLocaleString() }),
		'',
		i18n.ts._userStats.topReactionsTitle,
		formatRanking(s.topReactions),
		'',
		i18n.ts._userStats.topReceivedReactionsTitle,
		formatRanking(s.topReceivedReactions),
	];

	if (includeTopPostedChannel.value && s.topPostedChannel != null) {
		lines.push('', i18n.ts._userStats.topChannelTitle, i18n.tsx._userStats.shareChannelLine({
			name: s.topPostedChannel.name,
			count: s.topPostedChannel.notesCount.toLocaleString(),
		}));
	}

	return lines.join('\n');
});

function formatRanking(items: ReactionRankingItem[]): string {
	return items.length > 0
		? items.map((item, index) => i18n.tsx._userStats.rankingLine({
			rank: index + 1,
			reaction: item.reaction.replace(/@\.:$/, ':'),
			count: item.count.toLocaleString(),
		})).join('\n')
		: i18n.ts._userStats.shareNone;
}

async function saveImage(): Promise<void> {
	const blob = await renderStatsImage();
	const anchor = window.document.createElement('a');
	const objectUrl = URL.createObjectURL(blob);
	anchor.href = objectUrl;
	anchor.download = 'annual-stats.png';
	anchor.click();
	window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
	os.toast(i18n.ts._userStats.imageSaved);
}

async function shareStats(): Promise<void> {
	const blob = await renderStatsImage();
	const file = new File([blob], 'annual-stats.png', { type: 'image/png' });
	const shareDataWithFile: ShareData = {
		title: i18n.ts._userStats.shareTitle,
		text: `${shareText.value}\n\n${statsInvitation.value}`,
		url: statsUrl,
		files: [file],
	};

	if (navigator.canShare?.(shareDataWithFile)) {
		await navigator.share(shareDataWithFile);
		return;
	}

	const shareData: ShareData = {
		title: i18n.ts._userStats.shareTitle,
		text: `${shareText.value}\n\n${statsInvitation.value}`,
		url: statsUrl,
	};

	if (navigator.share) {
		await navigator.share(shareData);
		return;
	}

	copyToClipboard(`${shareText.value}\n\n${statsLink.value}`);
}

async function shareWithNote(): Promise<void> {
	if (stats.value == null || isSharingWithNote.value) return;

	isSharingWithNote.value = true;
	try {
		const blob = await renderStatsImage();
		const file = new File([blob], 'annual-stats.png', { type: 'image/png' });
		const { filePromise } = uploadFile(file, {
			name: 'annual-stats.png',
			folderId: prefer.s.uploadFolder,
			isSensitive: false,
		});
		const driveFile = await os.promiseDialog(filePromise);

		await os.post({
			initialText: `${shareText.value}\n\n${statsLink.value}`,
			initialFiles: [driveFile],
		});
	} finally {
		isSharingWithNote.value = false;
	}
}

async function renderStatsImage(): Promise<Blob> {
	if (stats.value == null) throw new Error('Annual Stats is not loaded.');

	const s = stats.value;
	const width = 1200;
	const height = 630;
	const { canvas, ctx } = createStatsCanvas(width, height);

	ctx.fillStyle = getCanvasColor('--MI_THEME-bg', '#18191c');
	ctx.fillRect(0, 0, width, height);

	const accent = getCanvasColor('--MI_THEME-accent', '#86b300');
	ctx.fillStyle = accent;
	ctx.fillRect(0, 0, width, 12);

	ctx.fillStyle = getCanvasColor('--MI_THEME-panel', '#22242a');
	roundRect(ctx, 48, 48, width - 96, height - 96, 32);
	ctx.fill();

	ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
	drawText(ctx, i18n.ts._userStats.shareTitle, 80, 112, 48, 800, 'bold');
	const summary = i18n.tsx._userStats.annualSummary({ year: s.year });
	const subtitle = s.year === serverCurrentYear.value ? `${summary} · ${i18n.ts._userStats.currentYearNotice}` : summary;
	drawText(ctx, subtitle, 82, 150, 22, 800);

	const metricOptions = { labelSize: 18, labelMaxWidth: 190, valueSize: 42, valueMaxWidth: 190, valueYOffset: 48 };
	drawMetric(ctx, i18n.ts._userStats.notesCount, s.notesCount.toLocaleString(), 80, 196, accent, metricOptions);
	drawMetric(ctx, i18n.ts._userStats.reactionsSent, s.reactionsCount.toLocaleString(), 286, 196, accent, metricOptions);
	drawMetric(ctx, i18n.ts._userStats.reactionsReceived, s.receivedReactionsCount.toLocaleString(), 492, 196, accent, metricOptions);
	drawMetric(ctx, i18n.ts._userStats.postingDays, i18n.tsx._userStats.daysCount({ count: s.postingDaysCount.toLocaleString() }), 698, 196, accent, metricOptions);
	drawMetric(ctx, i18n.ts._userStats.longestStreak, i18n.tsx._userStats.daysCount({ count: s.longestStreakDays.toLocaleString() }), 904, 196, accent, metricOptions);

	const chartLeft = 80;
	const chartTop = 348;
	const chartBaseline = 448;
	const chartWidth = 500;
	const slotWidth = chartWidth / 12;
	const maxCount = Math.max(0, ...s.monthlyNotesCounts);

	ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
	drawText(ctx, i18n.ts._userStats.monthlyNotesTitle, 80, 318, 22, 500, 'bold');
	if (maxCount === 0) {
		drawText(ctx, i18n.ts._userStats.noPosts, 80, 400, 20, 500);
	} else {
		ctx.fillStyle = accent;
		for (let i = 0; i < 12; i++) {
			const count = s.monthlyNotesCounts[i] ?? 0;
			if (count <= 0) continue;
			const barHeight = Math.max(4, (count / maxCount) * (chartBaseline - chartTop));
			const barWidth = Math.min(26, slotWidth * 0.62);
			const x = chartLeft + slotWidth * i + (slotWidth - barWidth) / 2;
			ctx.fillRect(x, chartBaseline - barHeight, barWidth, barHeight);
		}
	}

	ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
	ctx.textAlign = 'center';
	for (let i = 0; i < 12; i++) {
		const x = chartLeft + slotWidth * i + slotWidth / 2;
		drawText(ctx, i18n.tsx._userStats.monthLabel({ month: i + 1 }), x, 472, 14, 36);
	}
	ctx.textAlign = 'start';

	const rankingOptions = {
		rowHeight: 36,
		fontSize: 20,
		iconSize: 24,
		rankWidth: 24,
		maxReactionWidth: 100,
		countXOffset: 150,
		countMaxWidth: 90,
		emptyFontSize: 20,
		emptyMaxWidth: 240,
		emptyText: i18n.ts._userStats.shareNone,
		formatCount: (item: ReactionRankingItem) => i18n.tsx._userStats.rankingCount({ count: item.count.toLocaleString() }),
	};
	ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
	drawText(ctx, i18n.ts._userStats.topReactionsTitle, 604, 318, 18, 240, 'bold');
	drawText(ctx, i18n.ts._userStats.topReceivedReactionsTitle, 868, 318, 18, 240, 'bold');
	await Promise.all([
		drawReactionRanking(ctx, s.topReactions, 604, 360, rankingOptions),
		drawReactionRanking(ctx, s.topReceivedReactions, 868, 360, rankingOptions),
	]);

	if (includeTopPostedChannel.value && s.topPostedChannel != null) {
		ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
		drawText(ctx, i18n.tsx._userStats.canvasTopChannelLine({ name: s.topPostedChannel.name }), 80, 520, 18, 500);
		drawText(ctx, i18n.tsx._userStats.notesCountUnit({ count: s.topPostedChannel.notesCount.toLocaleString() }), 80, 546, 18, 500, 'bold');
	}

	return await canvasToBlob(canvas, 'Could not render Annual Stats image.');
}
</script>

<style lang="scss" module>
.root {
	container-type: inline-size;
	padding: 16px;
}

.card {
	position: relative;
	overflow: hidden;
	padding: 18px;
	background:
		radial-gradient(circle at top right, color(from var(--MI_THEME-accent) srgb r g b / 0.18), transparent 38%),
		var(--MI_THEME-panel);
	border: solid 1px color(from var(--MI_THEME-fg) srgb r g b / 0.08);
	border-radius: calc(var(--MI-radius) + 4px);
}

.cardHeader {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 18px;
}

.headerText {
	min-width: 0;
}

.eyebrow {
	margin-bottom: 2px;
	color: var(--MI_THEME-accent);
	font-size: 0.78em;
	font-weight: 700;
	letter-spacing: 0.08em;
	text-transform: uppercase;
}

.title {
	font-size: 1.25em;
	font-weight: 800;
}

.since {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin-top: 6px;
}

.yearLabel {
	display: inline-flex;
}

.yearSelect {
	padding: 5px 10px;
	color: var(--MI_THEME-fg);
	font: inherit;
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.72);
	border: solid 1px color(from var(--MI_THEME-fg) srgb r g b / 0.18);
	border-radius: var(--MI-radius);
}

.currentBadge {
	padding: 3px 8px;
	color: var(--MI_THEME-accent);
	font-size: 0.8em;
	font-weight: 700;
	background: color(from var(--MI_THEME-accent) srgb r g b / 0.12);
	border: solid 1px color(from var(--MI_THEME-accent) srgb r g b / 0.2);
	border-radius: 999px;
}

.help {
	margin-top: 3px;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.62);
	font-size: 0.9em;
}

.headerIcon {
	display: grid;
	place-items: center;
	flex: 0 0 auto;
	width: 44px;
	height: 44px;
	color: var(--MI_THEME-accent);
	font-size: 1.35em;
	background: color(from var(--MI_THEME-accent) srgb r g b / 0.12);
	border: solid 1px color(from var(--MI_THEME-accent) srgb r g b / 0.2);
	border-radius: 14px;
}

.emptyBanner {
	margin-bottom: 12px;
	padding: 12px;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.72);
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.72);
	border: dashed 1px color(from var(--MI_THEME-fg) srgb r g b / 0.16);
	border-radius: var(--MI-radius);
}

.stats {
	display: grid;
	grid-template-columns: repeat(5, minmax(0, 1fr));
	gap: 10px;
	margin-bottom: 14px;
}

.metricNote {
	margin: -6px 0 14px;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.62);
	font-size: 0.82em;
}

.stat {
	display: flex;
	gap: 10px;
	min-width: 0;
	padding: 12px;
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.72);
	border: solid 1px color(from var(--MI_THEME-fg) srgb r g b / 0.06);
	border-radius: var(--MI-radius);
}

.statIcon {
	display: grid;
	place-items: center;
	flex: 0 0 auto;
	width: 28px;
	height: 28px;
	color: var(--MI_THEME-accent);
	background: color(from var(--MI_THEME-accent) srgb r g b / 0.1);
	border-radius: 9px;
}

.statBody {
	min-width: 0;
}

.label {
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.7);
	font-size: 0.82em;
	line-height: 1.25;
}

.value {
	display: flex;
	align-items: baseline;
	gap: 2px;
	margin-top: 4px;
	color: var(--MI_THEME-accent);
	font-size: 1.45em;
	font-weight: 800;
	line-height: 1;
}

.unit {
	font-size: 0.55em;
	font-weight: 700;
}

.monthlyPanel,
.rankingPanel,
.topNote,
.mostReacted {
	padding: 13px;
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.72);
	border: solid 1px color(from var(--MI_THEME-fg) srgb r g b / 0.06);
	border-radius: var(--MI-radius);
}

.monthlyPanel {
	margin-bottom: 12px;
}

.chart {
	display: flex;
	align-items: stretch;
	gap: 4px;
	height: 150px;
	margin-top: 12px;
}

.monthColumn {
	display: flex;
	flex: 1 1 0;
	flex-direction: column;
	min-width: 0;
	gap: 4px;
}

.barTrack {
	display: flex;
	flex: 1 1 auto;
	align-items: flex-end;
	min-height: 0;
}

.bar {
	width: 100%;
	background: var(--MI_THEME-accent);
	border-radius: 4px 4px 0 0;
	transition: height 0.2s ease;
}

.monthLabel {
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.62);
	font-size: 0.72em;
	text-align: center;
}

.rankings {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 12px;
}

.sectionTitle {
	font-size: 0.95em;
	font-weight: 700;
}

.reactionList {
	display: grid;
	gap: 8px;
	margin-top: 10px;
}

.reaction {
	display: grid;
	grid-template-columns: 22px 28px minmax(0, 1fr);
	align-items: center;
	gap: 8px;
}

.rank {
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.45);
	font-size: 0.82em;
	font-weight: 700;
	text-align: center;
}

.reactionIcon {
	width: 28px;
	height: 28px;
}

.reactionCount {
	justify-self: end;
	font-weight: 800;
}

.topNote,
.mostReacted {
	margin-top: 12px;
}

.topNoteHeader {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
}

.channelPreview {
	display: flex;
	align-items: center;
	gap: 12px;
	margin-top: 12px;
	padding: 12px;
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
}

.channelIcon {
	display: grid;
	place-items: center;
	flex: 0 0 auto;
	width: 42px;
	height: 42px;
	color: var(--MI_THEME-accent);
	background: color(from var(--MI_THEME-accent) srgb r g b / 0.1);
	border-radius: 14px;
}

.channelBody {
	min-width: 0;
}

.channelName {
	min-width: 0;
	overflow: hidden;
	font-weight: 800;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.mostReactedBody {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	margin-top: 10px;
}

.mostReactedCount {
	font-weight: 700;
}

.noteLink {
	color: var(--MI_THEME-accent);
	font-weight: 700;
	text-decoration: none;
}

.noteLink:hover {
	text-decoration: underline;
}

.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	margin-top: 12px;
}

.empty {
	padding: 12px 0 0;
	color: color(from var(--MI_THEME-fg) srgb r g b / 0.62);
}

.srOnly {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0, 0, 0, 0);
	white-space: nowrap;
	border: 0;
}

@container (max-width: 900px) {
	.stats {
		grid-template-columns: repeat(3, minmax(0, 1fr));
	}
}

@container (max-width: 560px) {
	.rankings {
		grid-template-columns: 1fr;
	}

	.stats {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	.topNoteHeader {
		align-items: stretch;
		flex-direction: column;
	}
}

@container (max-width: 420px) {
	.stats {
		grid-template-columns: 1fr;
	}

	.chart {
		height: 130px;
		gap: 2px;
	}
}
</style>
