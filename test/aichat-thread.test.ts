import { jest } from '@jest/globals';
import { createHarness, stubGenerators, AI_ID } from './harness.js';

(globalThis as any).jest = jest;

const flush = () => new Promise(r => setImmediate(r));

describe('aichat 返信待受け', () => {
	test('通常ノートへの返答は isChat=false, noteId=返答ID で待ち受け登録され、キーワード無しの次の返信を処理する', async () => {
		const h = createHarness();
		const mod = h.install();
		const gen = stubGenerators(mod);

		const q1 = h.addNote({ id: 'q1', text: '@ai aichat こんにちは' });
		await h.receive(q1);
		await flush();

		const reply1 = [...h.notes.values()].find(n => n.userId === AI_ID && n.replyId === 'q1');
		expect(reply1).toBeDefined();

		const ctx = h.ai.contexts.findOne({ key: reply1!.id });
		expect(ctx).toMatchObject({ isChat: false, noteId: reply1!.id, module: 'aichat' });
		expect(ctx.userId).toBeUndefined();

		// キーワード無しで藍の返答へ返信
		const q2 = h.addNote({ id: 'q2', text: 'もっと教えて', replyId: reply1!.id });
		await h.receive(q2);
		await flush();

		expect(gen.chatgpt).toHaveBeenCalledTimes(2);
		const reply2 = [...h.notes.values()].find(n => n.userId === AI_ID && n.replyId === 'q2');
		expect(reply2).toBeDefined();
	});
});
