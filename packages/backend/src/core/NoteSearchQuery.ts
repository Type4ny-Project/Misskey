/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { SelectQueryBuilder } from 'typeorm';
import type { MiNote, NotesRepository } from '@/models/_.js';

export function withNoteRelations(query: SelectQueryBuilder<MiNote>): SelectQueryBuilder<MiNote> {
	return query
		.innerJoinAndSelect('note.user', 'user')
		.leftJoinAndSelect('note.reply', 'reply')
		.leftJoinAndSelect('note.renote', 'renote')
		.leftJoinAndSelect('reply.user', 'replyUser')
		.leftJoinAndSelect('renote.user', 'renoteUser');
}

/**
 * range はページ境界と表示順、未ログイン時の公開対象（全体・ローカル・非公開）を持つ。
 * visible はその複製に結合と可視性・ミュートなどの条件を加えたもの。
 * どちらの経路も除外判定後に LIMIT し、詳細まで同一スナップショットで取得する。
 */
export function getNoteSearchPage(
	notes: NotesRepository,
	range: SelectQueryBuilder<MiNote>,
	visible: SelectQueryBuilder<MiNote>,
	limit: number,
	match: { text: string } | { tag: string },
): Promise<MiNote[]> {
	const column = 'text' in match ? 'text' : 'tags';
	const condition = (alias: 'note' | 'head') => 'text' in match ? `${alias}.text &@~ :q` : `:tag <@ ${alias}.tags`;
	const params = 'text' in match ? { q: match.text } : { tag: [match.tag] };
	const order = range.expressionMap.orderBys['note.id'] === 'ASC' ? 'ASC' : 'DESC';
	const ids = range.select('note.id', 'id');
	const page = visible.select('note.id', 'id');

	// 頻出語・タグは表示順の先頭 512 件で足りることが多い。不足時は範囲全体で選び直す。
	const head = ids.clone().addSelect(`note.${column}`, column).limit(512);
	const firstPage = page.clone().innerJoin(
		`(SELECT id FROM (${head.getQuery()}) AS head WHERE ${condition('head')})`,
		'matches', 'matches.id = note.id', params,
	).limit(limit);

	// 一致した ID を先に並べる。OFFSET 0 で EXISTS の結合への変換を抑え、
	// 古い投稿に一致が偏る語でも、全投稿を表示順に結合しながら探す計画を避ける。
	const matches = ids.andWhere(condition('note'), params);
	const eligible = page.orderBy().andWhere('note.id = matches.id');
	const fullPage = `SELECT matches.id FROM (${matches.getQuery()}) matches
		WHERE EXISTS (${eligible.getQuery()} OFFSET 0)
		ORDER BY matches.id ${order} LIMIT :pageSize`;

	return withNoteRelations(notes.createQueryBuilder('note'))
		.addCommonTableExpression(firstPage, 'first_page', { materialized: true })
		.where(`note.id = ANY(CASE WHEN (SELECT count(*) FROM first_page) = :pageSize
			THEN ARRAY(SELECT id FROM first_page)
			ELSE ARRAY(${fullPage}) END)`, { ...matches.getParameters(), ...eligible.getParameters(), pageSize: limit })
		.orderBy('note.id', order)
		.getMany();
}
