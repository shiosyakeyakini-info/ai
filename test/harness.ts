import { jest } from '@jest/globals';
import loki from 'lokijs';
import 藍 from '@/ai.js';
import Message from '@/message.js';
import AiChatModule from '@/modules/aichat/index.js';

export const AI_ID = 'ai-account-id';
export const AI_USERNAME = 'ai';

export type FakeNote = {
	id: string;
	userId: string;
	user: { id: string; username: string; name?: string; isBot?: boolean };
	text: string | null;
	replyId: string | null;
	renoteId?: string | null;
	visibility?: string;
	files?: any[];
};

export type ApiHandler = (endpoint: string, param: any) => any;

/**
 * 実際の 藍 クラス（ai.ts）のプロトタイプを使い、
 * Misskey API の境界だけをメモリ上の偽物に置き換えた試験環境
 */
export function createHarness(opts: { db?: loki } = {}) {
	const db = opts.db ?? new loki('test.json');
	const notes = new Map<string, FakeNote>();
	const calls: { endpoint: string; param: any }[] = [];
	const overrides: { [endpoint: string]: ApiHandler } = {};
	let seq = 0;

	const ai: any = Object.create(藍.prototype);
	ai.db = db;
	ai.account = { id: AI_ID, username: AI_USERNAME, name: '藍' };
	ai.mentionHooks = [];
	ai.contextHooks = {};
	ai.timeoutCallbacks = {};
	ai.modules = [];
	ai.contexts = ai.getCollection('contexts', { indices: ['key'] });
	ai.timers = ai.getCollection('timers', { indices: ['module'] });
	ai.friends = ai.getCollection('friends', { indices: ['userId'] });
	ai.moduleData = ai.getCollection('moduleData', { indices: ['module'] });
	ai.log = () => {};

	const ancestorsOf = (noteId: string) => {
		const result: FakeNote[] = [];
		const seen = new Set<string>();
		let cur = notes.get(noteId);
		while (cur && cur.replyId && !seen.has(cur.replyId)) {
			seen.add(cur.replyId);
			const parent = notes.get(cur.replyId);
			if (!parent) break;
			result.push(parent);
			cur = parent;
		}
		return result;
	};

	ai.api = async (endpoint: string, param: any = {}) => {
		calls.push({ endpoint, param });
		if (overrides[endpoint]) return overrides[endpoint](endpoint, param);
		switch (endpoint) {
			case 'users/show':
				return { id: param.userId };
			case 'notes/show':
				return notes.get(param.noteId) ?? null;
			case 'notes/conversation': {
				// Misskey と同じく、親から根へ向かう順で limit/offset を適用する
				const limit = Math.min(param.limit ?? 10, 100);
				const offset = param.offset ?? 0;
				return ancestorsOf(param.noteId).slice(offset, offset + limit);
			}
			case 'notes/create': {
				const note: FakeNote = {
					id: `ai-note-${++seq}`,
					userId: AI_ID,
					user: { id: AI_ID, username: AI_USERNAME, name: '藍' },
					text: param.text,
					replyId: param.replyId ?? null,
					renoteId: param.renoteId ?? null,
				};
				notes.set(note.id, note);
				return { createdNote: note };
			}
			case 'notes/reactions/create':
				return {};
			default:
				return null;
		}
	};

	const install = () => {
		const mod = new AiChatModule();
		mod.init(ai);
		const res = mod.install();
		ai.modules.push(mod);
		if (res.mentionHook) ai.mentionHooks.push(res.mentionHook);
		if (res.contextHook) ai.contextHooks[mod.name] = res.contextHook;
		if (res.timeoutCallback) ai.timeoutCallbacks[mod.name] = res.timeoutCallback;
		return mod as any;
	};

	const addNote = (note: Partial<FakeNote> & { id: string }) => {
		const full: FakeNote = {
			userId: 'user-1',
			user: { id: note.userId ?? 'user-1', username: 'alice', name: 'Alice' },
			text: null,
			replyId: null,
			renoteId: null,
			visibility: 'public',
			files: [],
			...note,
		};
		notes.set(full.id, full);
		return full;
	};

	/** 既存の受信経路（ai.ts の onReceiveMessage）にノートを流す */
	const receive = async (note: FakeNote) => {
		await ai.onReceiveMessage(new Message(ai, note, false));
	};

	return { ai, db, notes, calls, overrides, install, addNote, receive, ancestorsOf };
}

/** 生成AIの呼出し境界だけを差し替える（外部 API は叩かない） */
export function stubGenerators(mod: any) {
	const chatgpt = jest.fn(async (_aiChat: any): Promise<string | null> => 'ChatGPTの返答');
	const gemini = jest.fn(async (_aiChat: any, _files: any) => 'Geminiの返答');
	const plamo = jest.fn(async (_aiChat: any) => 'PLaMoの返答');
	Object.defineProperty(mod, 'genTextByChatGPT', { value: chatgpt, configurable: true, writable: true });
	Object.defineProperty(mod, 'genTextByGemini', { value: gemini, configurable: true, writable: true });
	Object.defineProperty(mod, 'genTextByPLaMo', { value: plamo, configurable: true, writable: true });
	Object.defineProperty(mod, 'note2base64File', { value: jest.fn(async () => []), configurable: true, writable: true });
	return { chatgpt, gemini, plamo };
}
