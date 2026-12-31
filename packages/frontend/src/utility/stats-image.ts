/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { char2fluentEmojiFilePath, char2twemojiFilePath } from '@@/js/emoji-base.js';
import { prefer } from '@/preferences.js';

export type StatsReactionRankingItem = {
	reaction: string;
	count: number;
};

export type DrawReactionRankingOptions = {
	rowHeight?: number;
	fontSize?: number;
	iconSize?: number;
	rankWidth?: number;
	maxReactionWidth?: number;
	countXOffset?: number;
	countMaxWidth?: number;
	emptyFontSize?: number;
	emptyMaxWidth?: number;
	emptyText?: string;
	formatCount?: (item: StatsReactionRankingItem) => string;
};

export function createStatsCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
	const canvas = window.document.createElement('canvas');
	const scale = window.devicePixelRatio || 1;
	canvas.width = width * scale;
	canvas.height = height * scale;
	canvas.style.width = `${width}px`;
	canvas.style.height = `${height}px`;

	const ctx = canvas.getContext('2d');
	if (ctx == null) throw new Error('Could not create canvas context.');

	ctx.scale(scale, scale);
	return { canvas, ctx };
}

export function drawText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, maxWidth: number, weight = 'normal'): void {
	ctx.font = `${weight} ${size}px system-ui, -apple-system, BlinkMacSystemFont, sans-serif`;
	ctx.fillText(text, x, y, maxWidth);
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.arcTo(x + width, y, x + width, y + height, radius);
	ctx.arcTo(x + width, y + height, x, y + height, radius);
	ctx.arcTo(x, y + height, x, y, radius);
	ctx.arcTo(x, y, x + width, y, radius);
	ctx.closePath();
}

export function getCanvasColor(cssVariable: string, fallback: string): string {
	const value = window.getComputedStyle(window.document.documentElement).getPropertyValue(cssVariable).trim();
	return value === '' || value.startsWith('color(') ? fallback : value;
}

export function drawMetric(
	ctx: CanvasRenderingContext2D,
	label: string,
	value: string,
	x: number,
	y: number,
	accent: string,
	options: {
		labelSize?: number;
		labelMaxWidth?: number;
		valueSize?: number;
		valueMaxWidth?: number;
		valueYOffset?: number;
	} = {},
): void {
	ctx.fillStyle = getCanvasColor('--MI_THEME-fg', '#f4f4f5');
	drawText(ctx, label, x, y, options.labelSize ?? 22, options.labelMaxWidth ?? 260);
	ctx.fillStyle = accent;
	drawText(ctx, value, x, y + (options.valueYOffset ?? 62), options.valueSize ?? 54, options.valueMaxWidth ?? 240, 'bold');
}

export async function drawReactionRanking(
	ctx: CanvasRenderingContext2D,
	items: StatsReactionRankingItem[],
	x: number,
	y: number,
	options: DrawReactionRankingOptions = {},
): Promise<void> {
	const rowHeight = options.rowHeight ?? 38;
	const fontSize = options.fontSize ?? 28;
	const iconSize = options.iconSize ?? 28;
	const rankWidth = options.rankWidth ?? 32;
	const maxReactionWidth = options.maxReactionWidth ?? 280;
	const countXOffset = options.countXOffset ?? 340;
	const countMaxWidth = options.countMaxWidth ?? 120;
	const emptyFontSize = options.emptyFontSize ?? 26;
	const emptyMaxWidth = options.emptyMaxWidth ?? 420;
	const formatCount = options.formatCount ?? (item => `× ${item.count.toLocaleString()}回`);

	if (items.length === 0) {
		drawText(ctx, options.emptyText ?? 'なし', x, y, emptyFontSize, emptyMaxWidth);
		return;
	}

	const images = await Promise.all(items.map(item => loadReactionImage(item.reaction)));
	items.forEach((item, index) => {
		const rowY = y + (index * rowHeight);
		drawText(ctx, `${index + 1}.`, x, rowY, fontSize, rankWidth);
		const image = images[index];
		if (image != null) {
			const ratio = Math.min(Math.min(240, maxReactionWidth) / image.naturalWidth, iconSize / image.naturalHeight);
			const width = image.naturalWidth * ratio;
			const height = image.naturalHeight * ratio;
			ctx.drawImage(image, x + 40, rowY - iconSize + 2 + (iconSize - height) / 2, width, height);
		} else {
			drawText(ctx, item.reaction.replace(/@\.:$/, ':'), x + 40, rowY, fontSize, maxReactionWidth);
		}
		drawText(ctx, formatCount(item), x + countXOffset, rowY, fontSize, countMaxWidth);
	});
}

export function loadReactionImage(reaction: string): Promise<HTMLImageElement | null> {
	let imageUrl: string;
	if (reaction.startsWith(':')) {
		imageUrl = `/emoji/${encodeURIComponent(reaction.slice(1, -1))}.webp?static=1`;
	} else if (prefer.s.emojiStyle === 'native') {
		return Promise.resolve(null);
	} else {
		imageUrl = prefer.s.emojiStyle === 'twemoji' ? char2twemojiFilePath(reaction) : char2fluentEmojiFilePath(reaction);
	}

	return new Promise(resolve => {
		const image = new Image();
		// 絵文字エンドポイントはメディアプロキシへリダイレクトするため、画像保存には CORS が必要。
		image.crossOrigin = 'anonymous';
		image.onload = () => resolve(image.naturalWidth > 0 && image.naturalHeight > 0 ? image : null);
		image.onerror = () => resolve(null);
		image.src = imageUrl;
	});
}

export function canvasToBlob(canvas: HTMLCanvasElement, errorMessage = 'Could not render Stats image.'): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(blob => {
			if (blob == null) {
				reject(new Error(errorMessage));
				return;
			}
			resolve(blob);
		}, 'image/png');
	});
}
