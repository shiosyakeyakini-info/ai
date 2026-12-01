import { jest } from '@jest/globals';
import { createHarness, stubGenerators, AI_ID } from './harness.js';

const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
};
type H = ReturnType<typeof createHarness>;
const aiReplyTo = (h: H, noteId: string) =>
	[...h.notes.values()].filter(n => n.userId === AI_ID && n.replyId === noteId);
async function start(h: H, id: string, text = '@ai aichat こんにちは', replyId: string | null = null) {
	await h.receive(h.addNote({ id, text, replyId }));
	await flush();
	const r = aiReplyTo(h, id);
	expect(r).toHaveLength(1);
	return r[0];
}
function expireAllTimers(h: H) {
	for (const t of h.ai.timers.find()) t.delay = -1;
	h.ai.crawleTimer();
}
const bob = { userId: 'user-2', user: { id: 'user-2', username: 'bob' } };

describe('aichat 返信系統の継承（査読指摘）', () => {
	test('本文の無い(画像だけの)返信でも例外を出さない', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);
		await expect(h.receive(h.addNote({ id: 'q2', text: null, replyId: r1.id, files: [{ id: 'f' }] }))).resolves.toBeUndefined();
		await flush();
		expect(gen.chatgpt).toHaveBeenCalledTimes(1);
	});

	test('系統内でも、後段モジュールの明示コマンドは横取りしない（待受け中も切れた後も）', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		for (const [id, text] of [['c1', 'おみくじ'], ['c2', 'remind 牛乳を買う'], ['c3', 'リバーシしよう'], ['c4', '2d6']]) {
			await h.receive(h.addNote({ id, text, replyId: r1.id }));
		}
		expireAllTimers(h);
		await h.receive(h.addNote({ id: 'c5', text: '@ai 迷路', replyId: r1.id }));
		await flush();
		expect(gen.chatgpt).toHaveBeenCalledTimes(1);
		// 通常の会話は継続する
		await h.receive(h.addNote({ id: 'c6', text: 'ありがとう', replyId: r1.id }));
		await flush();
		expect(gen.chatgpt).toHaveBeenCalledTimes(2);
	});

	test('コマンド語を含むだけの普通の会話文は、系統内なら aichat が応答する', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		await h.receive(h.addNote({ id: 'n1', text: 'この絵文字の意味は？', replyId: r1.id }));
		expireAllTimers(h);
		await h.receive(h.addNote({ id: 'n2', text: '@ai 独占禁止法って何', replyId: r1.id }));
		await h.receive(h.addNote({ id: 'n3', text: '20d6 って何', replyId: r1.id }));
		await flush();
		expect(gen.chatgpt).toHaveBeenCalledTimes(4);
		for (const id of ['n1', 'n2', 'n3']) expect(aiReplyTo(h, id)).toHaveLength(1);
	});

	test('中間ノートは直近の数件・文字数上限までに絞る', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);
		let parent = r1.id;
		for (let i = 0; i < 250; i++) {
			h.addNote({ id: `d${i}`, text: `t${i} ` + 'あ'.repeat(i === 249 ? 5000 : 10), replyId: parent, ...bob });
			parent = `d${i}`;
		}
		await h.receive(h.addNote({ id: 'q-deep', text: '@ai まとめて', replyId: parent }));
		await flush();
		expect(aiReplyTo(h, 'q-deep')).toHaveLength(1);
		// 250 段 → limit=100 で offset 0/100/200 の 3 回
		const offsets = h.calls.filter(c => c.endpoint === 'notes/conversation' && c.param.noteId === 'q-deep').map(c => c.param.offset);
		expect(offsets).toEqual([0, 100, 200]);
		const history = gen.chatgpt.mock.calls[1][0]!.history as { role: string; content: string }[];
		const json = JSON.stringify(history);
		expect(json).not.toContain('t0 ');
		expect(json).toContain('t249');
		for (const e of history) expect(e.content.length).toBeLessThanOrEqual(2000);
	});

	test('第三者の非公開ノートは履歴に含めない', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);
		h.addNote({ id: 'secret', text: '秘密の話', replyId: r1.id, visibility: 'followers', ...bob });
		h.addNote({ id: 'open', text: '公開の話', replyId: 'secret', visibility: 'public', ...bob });
		await h.receive(h.addNote({ id: 'q2', text: '@ai どう思う？', replyId: 'open' }));
		await flush();
		const json = JSON.stringify(gen.chatgpt.mock.calls[1][0]!.history);
		expect(json).toContain('公開の話');
		expect(json).not.toContain('秘密の話');
	});

	test('藍のエラー返信や aichat 以外の投稿は model 履歴に入れない', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		gen.chatgpt.mockResolvedValueOnce(null);
		await h.receive(h.addNote({ id: 'q2', text: 'fail', replyId: r1.id }));
		await flush();
		const err = aiReplyTo(h, 'q2')[0];
		await h.receive(h.addNote({ id: 'q3', text: 'もう一回', replyId: err.id }));
		await flush();
		const last = gen.chatgpt.mock.calls[gen.chatgpt.mock.calls.length - 1][0]!;
		expect(aiReplyTo(h, 'q3')).toHaveLength(1);
		expect(JSON.stringify(last.history)).not.toContain('エラー');
		expect(last.history.filter((e: any) => e.role === 'model')).toEqual([{ role: 'model', content: 'ChatGPTの返答' }]);
	});

	test('系統内でタイプ指定(&gemini)すると利用先を切り替え、指定は質問文から除く', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);
		await h.receive(h.addNote({ id: 'q2', text: '@ai aichat &gemini 新しい話', replyId: r1.id }));
		await flush();
		expect(gen.gemini).toHaveBeenCalledTimes(1);
		expect(gen.gemini.mock.calls[0][0].question).toBe('新しい話');
		expect(aiReplyTo(h, 'q2')[0].text).toContain('(gemini) #aichat');
	});

	test('循環・重複を返すサーバーや 2 ページ目以降の失敗でも有限回で止まる', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const page = Array.from({ length: 100 }, (_, i) => ({ id: `loop${i}`, userId: 'user-2', text: 'x', visibility: 'public' }));
		h.overrides['notes/conversation'] = () => page;
		h.addNote({ id: 'p', text: 'x', ...bob });
		await h.receive(h.addNote({ id: 'q', text: '@ai ねえ', replyId: 'p' }));
		expect(h.calls.filter(c => c.endpoint === 'notes/conversation').length).toBe(2);

		let n = 0;
		h.overrides['notes/conversation'] = () => {
			if (n++ === 0) return Array.from({ length: 100 }, (_, i) => ({ id: `a${i}`, userId: 'user-2', text: 'x', visibility: 'public' }));
			throw new Error('second page failed');
		};
		await expect(h.receive(h.addNote({ id: 'q9', text: '@ai ねえ', replyId: 'p' }))).resolves.toBeUndefined();
		expect(gen.chatgpt).not.toHaveBeenCalled();

		// 上限(5ページ)で打ち切る
		let m = 0;
		h.overrides['notes/conversation'] = () => Array.from({ length: 100 }, () => ({ id: `u${m++}`, userId: 'user-2', text: 'x', visibility: 'public' }));
		const before = h.calls.length;
		await h.receive(h.addNote({ id: 'q10', text: '@ai ねえ', replyId: 'p' }));
		expect(h.calls.slice(before).filter(c => c.endpoint === 'notes/conversation').length).toBe(5);
	});

	test('台帳は上限を超えると古いものから削除する', async () => {
		const h = createHarness();
		const mod = h.install();
		stubGenerators(mod);
		const hist = h.ai.getCollection('aichatHist');
		for (let i = 0; i < 1000; i++) hist.insertOne({ postId: `old${i}`, createdAt: i, type: 'chatgpt', fromMention: true });
		await start(h, 'q1');
		expect(hist.count()).toBe(1000);
		expect(hist.findOne({ postId: 'old0' })).toBeNull();
		expect(hist.findOne({ postId: 'old1' })).not.toBeNull();
	});
});
