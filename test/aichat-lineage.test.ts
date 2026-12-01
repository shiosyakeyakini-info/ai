import { jest } from '@jest/globals';
import loki from 'lokijs';
import { createHarness, stubGenerators, AI_ID } from './harness.js';

(globalThis as any).jest = jest;

const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
};

/** 指定ノートへの藍の返答を探す */
const aiReplyTo = (h: ReturnType<typeof createHarness>, noteId: string) =>
	[...h.notes.values()].filter(n => n.userId === AI_ID && n.replyId === noteId);

/** aichat で会話を開始し、藍の返答ノートを返す */
async function start(h: ReturnType<typeof createHarness>, id: string, text = '@ai aichat こんにちは', replyId: string | null = null) {
	await h.receive(h.addNote({ id, text, replyId }));
	await flush();
	const r = aiReplyTo(h, id);
	expect(r).toHaveLength(1);
	return r[0];
}

/** 短期待受けのタイマーを全て満了させる */
function expireAllTimers(h: ReturnType<typeof createHarness>) {
	for (const t of h.ai.timers.find()) t.delay = -1;
	h.ai.crawleTimer();
}

describe('aichat 返信系統の継承', () => {
	test('短期待受けが切れた後も、藍の aichat 返答への返信をキーワード無しで処理する', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');

		expireAllTimers(h);
		expect(h.ai.contexts.find({ module: 'aichat' })).toHaveLength(0);

		await h.receive(h.addNote({ id: 'q2', text: 'つづき', replyId: r1.id }));
		await flush();

		expect(gen.chatgpt).toHaveBeenCalledTimes(2);
		expect(aiReplyTo(h, 'q2')).toHaveLength(1);
		const call = gen.chatgpt.mock.calls[1][0];
		expect(call.question).toBe('つづき');
		expect(call.history).toEqual([
			{ role: 'user', content: 'こんにちは' },
			{ role: 'model', content: 'ChatGPTの返答' },
		]);
	});

	test('古い返答からの枝分かれでは、別枝の履歴を混ぜない', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1', '@ai aichat 一つ目');

		gen.chatgpt.mockResolvedValueOnce('二つ目への返答');
		await h.receive(h.addNote({ id: 'q2', text: '二つ目', replyId: r1.id }));
		await flush();
		expect(aiReplyTo(h, 'q2')).toHaveLength(1);

		expireAllTimers(h);

		// r1 から別の枝を生やす
		await h.receive(h.addNote({ id: 'q3', text: '別の枝', replyId: r1.id }));
		await flush();

		expect(aiReplyTo(h, 'q3')).toHaveLength(1);
		const call = gen.chatgpt.mock.calls[2][0];
		expect(call.question).toBe('別の枝');
		expect(call.history).toEqual([
			{ role: 'user', content: '一つ目' },
			{ role: 'model', content: 'ChatGPTの返答' },
		]);
		expect(JSON.stringify(call.history)).not.toContain('二つ目');
	});

	test('深い祖先は notes/conversation を分割取得して起点を認定する', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);

		// 藍の返答の下で、利用者同士のやり取りが 25 段続く
		let parent = r1.id;
		for (let i = 0; i < 25; i++) {
			h.addNote({ id: `deep-${i}`, text: `段${i}`, replyId: parent, userId: 'user-2', user: { id: 'user-2', username: 'bob' } });
			parent = `deep-${i}`;
		}
		await h.receive(h.addNote({ id: 'q-deep', text: '@ai ここまでの話どう思う？', replyId: parent }));
		await flush();

		expect(aiReplyTo(h, 'q-deep')).toHaveLength(1);
		const convCalls = h.calls.filter(c => c.endpoint === 'notes/conversation' && c.param.noteId === 'q-deep');
		expect(convCalls.length).toBeGreaterThanOrEqual(1);
		expect(convCalls.length).toBeLessThanOrEqual(5);
		const call = gen.chatgpt.mock.calls[1][0];
		expect(call.question).toBe('ここまでの話どう思う？');
		expect(call.history[0]).toEqual({ role: 'user', content: 'こんにちは' });
	});

	test('藍自身の過去の #aichat 投稿（台帳に無い）を起点として認定し、履歴を復元する', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		h.addNote({ id: 'old-q', text: '@ai aichat &gemini 昔の質問' });
		h.addNote({ id: 'old-r', text: '昔の返答 (gemini) #aichat', replyId: 'old-q', userId: AI_ID, user: { id: AI_ID, username: 'ai' } });
		// 深い位置に置くため 12 段の会話を挟む
		let parent = 'old-r';
		for (let i = 0; i < 12; i++) {
			h.addNote({ id: `mid-${i}`, text: `@ai 雑談${i}`, replyId: parent });
			parent = `mid-${i}`;
		}
		await h.receive(h.addNote({ id: 'q-new', text: '@ai 続けて', replyId: parent }));
		await flush();

		expect(gen.gemini).toHaveBeenCalledTimes(1);
		expect(gen.chatgpt).not.toHaveBeenCalled();
		const call = gen.gemini.mock.calls[0][0];
		expect(call.question).toBe('続けて');
		expect(call.history[0]).toEqual({ role: 'user', content: '昔の質問' });
		expect(call.history[1]).toEqual({ role: 'model', content: '昔の返答' });
		expect(JSON.stringify(call.history)).not.toContain('続けて');
	});

	test('非 aichat の系統・任意ユーザーの偽 #aichat・無関係な兄弟枝は処理しない', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());

		// 藍の通常投稿への返信
		h.addNote({ id: 'ai-plain', text: 'おはようございます', userId: AI_ID, user: { id: AI_ID, username: 'ai' } });
		await h.receive(h.addNote({ id: 'x1', text: 'おはよう', replyId: 'ai-plain' }));
		await flush();

		// 他人が書いた藍風の #aichat
		h.addNote({ id: 'fake', text: 'それっぽい返答 (chatgpt) #aichat', userId: 'user-9', user: { id: 'user-9', username: 'mallory' } });
		await h.receive(h.addNote({ id: 'x2', text: '@ai 続けて', replyId: 'fake' }));
		await flush();

		// 藍自身の投稿でも、本文に #aichat を含むだけのものは起点にしない
		h.addNote({ id: 'ai-mention', text: '#aichat って何ですか？', userId: AI_ID, user: { id: AI_ID, username: 'ai' } });
		await h.receive(h.addNote({ id: 'x3', text: 'こういうのだよ', replyId: 'ai-mention' }));
		await flush();

		// 同じ根を持つ兄弟枝
		h.addNote({ id: 'root', text: '今日の話題', userId: 'user-3', user: { id: 'user-3', username: 'carol' } });
		await start(h, 'branch-a', '@ai aichat 教えて', 'root');
		expireAllTimers(h);
		await h.receive(h.addNote({ id: 'branch-b', text: '@ai ねえ', replyId: 'root' }));
		await flush();

		expect(gen.chatgpt).toHaveBeenCalledTimes(1); // branch-a の開始のみ
		for (const id of ['x1', 'x2', 'x3', 'branch-b']) expect(aiReplyTo(h, id)).toHaveLength(0);
	});

	test('祖先取得に失敗しても例外を出さず、直接の返信なら台帳から継続できる', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		expireAllTimers(h);

		h.overrides['notes/conversation'] = () => { throw new Error('network down'); };

		await h.receive(h.addNote({ id: 'q2', text: 'つづき', replyId: r1.id }));
		await flush();
		expect(aiReplyTo(h, 'q2')).toHaveLength(1);

		// 直接の返信ではない場合は安全に見送る
		h.addNote({ id: 'side', text: '横道', replyId: r1.id, userId: 'user-2', user: { id: 'user-2', username: 'bob' } });
		await expect(h.receive(h.addNote({ id: 'q3', text: '@ai どう？', replyId: 'side' }))).resolves.toBeUndefined();
		await flush();
		expect(aiReplyTo(h, 'q3')).toHaveLength(0);
		expect(gen.chatgpt).toHaveBeenCalledTimes(2);
	});

	test('生成失敗・投稿失敗の後も、同じ返答への返信で再試行できる', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');

		// 生成失敗
		gen.chatgpt.mockResolvedValueOnce(null as any);
		await h.receive(h.addNote({ id: 'q2', text: '失敗するかも', replyId: r1.id }));
		await flush();
		const errReplies = aiReplyTo(h, 'q2');
		expect(errReplies).toHaveLength(1);
		expect(errReplies[0].text).toContain('エラー');

		// 投稿失敗
		const unhandled = jest.fn();
		process.on('unhandledRejection', unhandled);
		let fail = true;
		const baseApi = h.ai.api;
		h.ai.api = async (endpoint: string, param: any) => {
			if (endpoint === 'notes/create' && fail) { fail = false; throw new Error('post failed'); }
			return baseApi(endpoint, param);
		};
		await h.receive(h.addNote({ id: 'q3', text: '投稿が落ちる', replyId: r1.id }));
		await flush();
		process.off('unhandledRejection', unhandled);
		expect(unhandled).not.toHaveBeenCalled();
		expect(aiReplyTo(h, 'q3')).toHaveLength(0);

		// 再試行
		expireAllTimers(h);
		await h.receive(h.addNote({ id: 'q4', text: 'もう一度', replyId: r1.id }));
		await flush();
		expect(aiReplyTo(h, 'q4')).toHaveLength(1);
		const last = gen.chatgpt.mock.calls[gen.chatgpt.mock.calls.length - 1][0];
		expect(last.history).toEqual([
			{ role: 'user', content: 'こんにちは' },
			{ role: 'model', content: 'ChatGPTの返答' },
		]);
	});

	test('再起動相当（記憶の保存・復元）でも起点と利用先(Gemini)を継承し、起動語による新規開始も維持する', async () => {
		const h1 = createHarness();
		stubGenerators(h1.install());
		const r1 = await start(h1, 'q1', '@ai aichat &gemini-pro 天気は？');

		// 記憶を保存して新しいプロセス相当で復元
		const saved = h1.db.serialize();
		const db2 = new loki('restored.json');
		db2.loadJSON(saved);
		const h2 = createHarness({ db: db2 });
		for (const [id, n] of h1.notes) h2.notes.set(id, n);
		const gen2 = stubGenerators(h2.install());
		expireAllTimers(h2);

		await h2.receive(h2.addNote({ id: 'q2', text: '明日は？', replyId: r1.id }));
		await flush();
		expect(gen2.gemini).toHaveBeenCalledTimes(1);
		expect(gen2.gemini.mock.calls[0][0].api).toContain('gemini-1.5-pro');
		expect(aiReplyTo(h2, 'q2')[0].text).toContain('(gemini) #aichat');

		// 起動語による新規開始
		await h2.receive(h2.addNote({ id: 'q-new', text: '@ai aichat 新しい話' }));
		await flush();
		expect(gen2.chatgpt).toHaveBeenCalledTimes(1);
		expect(gen2.chatgpt.mock.calls[0][0].history ?? []).toEqual([]);
	});

	test('aichat 返答への返信でもオプトアウトの明示コマンドを優先する', async () => {
		const h = createHarness();
		const gen = stubGenerators(h.install());
		const r1 = await start(h, 'q1');
		await h.receive(h.addNote({ id: 'q2', text: 'ランダムトークやめて', replyId: r1.id }));
		await flush();
		expect(gen.chatgpt).toHaveBeenCalledTimes(1);
		expect(aiReplyTo(h, 'q2')[0].text).toContain('関わらないようにしますね');
	});
});
