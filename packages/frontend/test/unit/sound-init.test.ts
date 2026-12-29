/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { isAudioContextInitialized, loadAudio } from '@/utility/sound.js';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('sound AudioContext initialization', () => {
	test('reports uninitialized until loadAudio creates the context', async () => {
		expect(isAudioContextInitialized()).toBe(false);
		vi.stubGlobal('AudioContext', class {
			decodeAudioData = vi.fn();
			close = vi.fn();
		});
		vi.spyOn(window, 'fetch').mockResolvedValue(new Response(new ArrayBuffer(8)));
		await loadAudio('https://example.com/sound.mp3', { useCache: false });
		expect(isAudioContextInitialized()).toBe(true);
	});
});
