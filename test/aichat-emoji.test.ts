import { createHarness, stubGenerators, AI_ID } from './harness.js';

const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
};

function setup() {
	const h = createHarness();
	const gen = stubGenerators(h.install());
	h.overrides['emojis'] = () => ({
		emojis: [
			{ name: 'blobcat_sad', aliases: ['悲しい', '', 'ねこ'] },
			{ name: 'quoted', aliases: ['引用'] },
			{ name: 'noalias', aliases: [''] },
		],
	});
	const fetches = () => h.calls.filter(c => c.endpoint === 'emojis').length;
	return { h, gen, fetches };
}

describe('aichat カスタム絵文字のエイリアス', () => {
	test.each(['chatgpt', 'gemini'] as const)('%s に文中と引用の絵文字のエイリアスを渡す', async type => {
		const { h, gen } = setup();
		h.addNote({ id: 'quote', text: '引用文 :quoted:' });
		await h.receive(h.addNote({ id: 'q1', text: `@ai aichat &${type} つらい:blobcat_sad::noalias::unknown:`, renoteId: 'quote' }));
		await flush();
		const { prompt, question } = gen[type].mock.calls[0][0];
		expect(prompt).toContain('test-prompt');
		expect(prompt).toContain(':blobcat_sad: => 悲しい, ねこ\n');
		expect(prompt).toContain(':quoted: => 引用\n');
		expect(prompt).not.toContain(':noalias:');
		expect(prompt).not.toContain(':unknown:');
		expect(question).toContain(':blobcat_sad:');
	});

	test('返信での継続時は履歴の絵文字も渡し、一覧は使い回す', async () => {
		const { h, gen, fetches } = setup();
		await h.receive(h.addNote({ id: 'q1', text: '@ai aichat :blobcat_sad:' }));
		await flush();
		const reply = [...h.notes.values()].find(n => n.userId === AI_ID)!;
		await h.receive(h.addNote({ id: 'q2', text: 'さっきの絵文字の意味は？', replyId: reply.id }));
		await flush();
		expect(gen.chatgpt.mock.calls[1][0].prompt).toContain(':blobcat_sad: => 悲しい, ねこ');
		expect(fetches()).toBe(1);
	});

	test('絵文字が無ければ一覧を取得せず、プロンプトも変えない', async () => {
		const { h, gen, fetches } = setup();
		await h.receive(h.addNote({ id: 'q1', text: '@ai aichat 12:30:45 に起きた' }));
		await flush();
		expect(gen.chatgpt.mock.calls[0][0].prompt).toBe('test-prompt');
		expect(fetches()).toBe(0);
	});

	test('一覧の取得に失敗しても返答する', async () => {
		const { h, gen } = setup();
		h.overrides['emojis'] = () => { throw new Error('unavailable'); };
		await h.receive(h.addNote({ id: 'q1', text: '@ai aichat :blobcat_sad:' }));
		await flush();
		expect(gen.chatgpt.mock.calls[0][0].prompt).toBe('test-prompt');
	});
});
