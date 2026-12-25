import { bindThis } from '@/decorators.js';
import Module from '@/module.js';
import serifs from '@/serifs.js';
import Message from '@/message.js';
import config from '@/config.js';
import Friend from '@/friend.js';
import urlToBase64 from '@/utils/url2base64.js';
import urlToJson from '@/utils/url2json.js';
import { katakanaToHiragana, hankakuToZenkaku } from '@/utils/japanese.js';
import got from 'got';
import loki from 'lokijs';
import type { Emoji } from '@/misskey/emoji.js';
import OpenAI from 'openai';
import { ChatModel } from 'openai/resources.mjs';

type AiChat = {
	question: string;
	prompt: string;
	api?: string;
	model?: ChatModel;
	key: string;
	fromMention: boolean;
	friendName?: string;
	grounding?: boolean;
	history?: { role: string; content: string }[];
};
type base64File = {
	type: string;
	base64: string;
	url?: string;
};
type GeminiParts = {
	inlineData?: {
		mimeType: string;
		data: string;
	};
	fileData?: {
		mimeType: string;
		fileUri: string;
	};
	text?: string;
}[];
type GeminiSystemInstruction = {
	role: string;
	parts: [{text: string}]
};
type GeminiContents = {
	role: string;
	parts: GeminiParts;
};
type GeminiOptions = {
	contents?: GeminiContents[],
	systemInstruction?: GeminiSystemInstruction,
	tools?: [{}]
};

type AiChatHist = {
	postId: string;
	createdAt: number;
	type: string;
	fromMention: boolean;
	api?: string;
	grounding?: boolean;
	history?: {
		role: string;
		content: string;
	}[];
};

type UrlPreview = {
	title: string;
	icon: string;
	description: string;
	thumbnail: string;
	player: {
		url: string
		width: number;
		height: number;
		allow: []
	}
	sitename: string;
	sensitive: boolean;
	activityPub: string;
	url: string;
};

const KIGO = '&';
const TYPE_GEMINI = 'gemini';
const GEMINI_PRO = 'gemini-pro';
const GEMINI_FLASH = 'gemini-flash';
const TYPE_PLAMO = 'plamo';
const GROUNDING_TARGET = 'ggg';
const TYPE_CHATGPT = 'chatgpt';

const GEMINI_20_FLASH_API = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-exp:generateContent';
// const GEMINI_15_FLASH_API = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';
const GEMINI_15_PRO_API = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent';
const PLAMO_API = 'https://platform.preferredai.jp/api/completion/v1/chat/completions';

const RANDOMTALK_DEFAULT_PROBABILITY = 0.02;// デフォルトのrandomTalk確率
const TIMEOUT_TIME = 1000 * 60 * 60 * 0.5;// aichatの返信を監視する時間
const RANDOMTALK_DEFAULT_INTERVAL = 1000 * 60 * 60 * 12;// デフォルトのrandomTalk間隔
const EMOJI_DEFAULT_UPDATE_INTERVAL = 1000 * 60 * 60 * 24;// デフォルトのカスタム絵文字一覧の更新間隔

// 返信系統(aichatHist)の継承に関する設定
const MAX_HISTORY = 10;// AIに渡す履歴の最大件数
const CONVERSATION_PAGE_LIMIT = 100;// notes/conversation の1回あたりの取得件数(Misskeyの上限)
const CONVERSATION_MAX_PAGES = 5;// 祖先を辿る最大ページ数(最大 500 件)
const MAX_LINEAGE_RECORDS = 1000;// 永続化する藍の aichat 返答の最大件数(超えたら古い順に削除)
const MAX_INTERMEDIATE_NOTES = 5;// 藍の返答より後の中間ノートを履歴に含める最大件数(直近から)
const MAX_HISTORY_ENTRY_CHARS = 2000;// 履歴1件あたりの最大文字数
// 履歴に含める第三者ノートの公開範囲
const PUBLIC_VISIBILITIES = ['public', 'home'];
// 藍自身が serifs.aichat.post で投稿した aichat 返答の形式
const OWN_AICHAT_POST = /^([\s\S]*) \((gemini|chatgpt|plamo)\) #aichat$/;
const OPT_OUT_WORDS = ['ランダムトークやめて', '話しかけないで', 'ランダムトーク停止'];
const OPT_IN_WORDS = ['また話しかけて', 'ランダムトーク再開', 'ランダムトークして'];
// 起動語なしで系統を継承するときに横取りしない、aichat より後段のモジュールの明示コマンド
// (各モジュールの mentionHook の判定語。本文がこれらで始まる場合だけ譲る。自然な会話にも現れるタイマー等の時間表現は含めない)
const OTHER_MODULE_COMMAND_WORDS = [
	'占', 'うらな', '運勢', 'おみくじ',// fortune
	'数当て', '数あて',// guessing-game
	'数取り',// kazutori
	'リバーシ', 'オセロ', 'reversi', 'othello',// reversi
	'迷路',// maze
	'チャート',// chart
	'フォロー', 'フォロバ', 'follow me',// follow
	'顔文字', '絵文字', 'emoji', '福笑い',// emoji
	'カスタム絵文字チェック', 'カスタムえもじチェック', 'カスタムえもじを調べて', 'カスタムえもじを確認',// check-custom-emojis
];

export default class extends Module {
	public readonly name = 'aichat';
	private aichatHist: loki.Collection<AiChatHist>;
	private randomTalkProbability: number = RANDOMTALK_DEFAULT_PROBABILITY;
	private randomTalkIntervalMinutes: number = RANDOMTALK_DEFAULT_INTERVAL;
	private emojiAliases: Map<string, string[]> = new Map();
	private emojiAliasesFetchedAt: number = 0;
	private emojiUpdateInterval: number = EMOJI_DEFAULT_UPDATE_INTERVAL;

	@bindThis
	public install() {
		this.aichatHist = this.ai.getCollection('aichatHist', {
			indices: ['postId']
		});

		// 確率は設定されていればそちらを採用(設定がなければデフォルトを採用)
		if (config.aichatRandomTalkProbability != undefined && !Number.isNaN(Number.parseFloat(config.aichatRandomTalkProbability))) {
			this.randomTalkProbability = Number.parseFloat(config.aichatRandomTalkProbability);
		}
		// ランダムトーク間隔(分)は設定されていればそちらを採用(設定がなければデフォルトを採用)
		if (config.aichatRandomTalkIntervalMinutes != undefined && !Number.isNaN(Number.parseInt(config.aichatRandomTalkIntervalMinutes))) {
			this.randomTalkIntervalMinutes = 1000 * 60 * Number.parseInt(config.aichatRandomTalkIntervalMinutes);
		}
		// 絵文字データの更新間隔(分)は設定されていればそちらを採用(emoji-reactと共通の設定)
		if (config.aichatEmojiUpdateIntervalMinutes != undefined && !Number.isNaN(config.aichatEmojiUpdateIntervalMinutes)) {
			this.emojiUpdateInterval = 1000 * 60 * config.aichatEmojiUpdateIntervalMinutes;
		}
		this.log('aichatRandomTalkEnabled:' + config.aichatRandomTalkEnabled);
		this.log('randomTalkProbability:' + this.randomTalkProbability);
		this.log('randomTalkIntervalMinutes:' + (this.randomTalkIntervalMinutes / (60 * 1000)));
		this.log('aichatGroundingWithGoogleSearchAlwaysEnabled:' + config.aichatGroundingWithGoogleSearchAlwaysEnabled);

		// 定期的にデータを取得しaichatRandomTalkを行う
		if (config.aichatRandomTalkEnabled) {
			setInterval(this.aichatRandomTalk, this.randomTalkIntervalMinutes);
		}

		return {
			mentionHook: this.mentionHook,
			contextHook: this.contextHook,
			timeoutCallback: this.timeoutCallback,
		};
	}

	@bindThis
	private async genTextByGemini(aiChat: AiChat, files:base64File[]) {
		this.log('Generate Text By Gemini...');
		let parts: GeminiParts = [];
		const now = new Date().toLocaleString('ja-JP', {
			timeZone: 'Asia/Tokyo',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit'
		});
		// 設定のプロンプトに加え、現在時刻を渡す
		let systemInstructionText = aiChat.prompt + 'また、現在日時は' + now + 'であり、これは回答の参考にし、時刻を聞かれるまで時刻情報は提供しないこと(なお、他の日時は無効とすること)。';
		// 名前を伝えておく
		if (aiChat.friendName != undefined) {
			systemInstructionText += 'なお、会話相手の名前は' + aiChat.friendName + 'とする。';
		}
		// ランダムトーク機能(利用者が意図(メンション)せず発動)の場合、ちょっとだけ配慮しておく
		if (!aiChat.fromMention) {
			systemInstructionText += 'これらのメッセージは、あなたに対するメッセージではないことを留意し、返答すること(会話相手は突然話しかけられた認識している)。';
		}
		// グラウンディングについてもsystemInstructionTextに追記(こうしないとあまり使わないので)
		if (aiChat.grounding) {
			systemInstructionText += '返答のルール2:Google search with grounding.';
		}
		// URLから情報を取得
		if (aiChat.question !== undefined) {
			const urlexp = RegExp('(https?://[a-zA-Z0-9!?/+_~=:;.,*&@#$%\'-]+)', 'g');
			const urlarray = [...aiChat.question.matchAll(urlexp)];
			if (urlarray.length > 0) {
				for (const url of urlarray) {
					this.log('URL:' + url[0]);
					let result: unknown = null;
					try{
						result = await urlToJson(url[0]);
					} catch (err: unknown) {
						systemInstructionText += '補足として提供されたURLは無効でした:URL=>' + url[0]
						this.log('Skip url becase error in urlToJson');
						continue;
					}
					const urlpreview: UrlPreview = result as UrlPreview;
					if (urlpreview.title) {
						systemInstructionText +=
							'補足として提供されたURLの情報は次の通り:URL=>' + urlpreview.url
							+'サイト名('+urlpreview.sitename+')、';
						if (!urlpreview.sensitive) {
							systemInstructionText +=
							'タイトル('+urlpreview.title+')、'
							+ '説明('+urlpreview.description+')、'
							+ '質問にあるURLとサイト名・タイトル・説明を組み合わせ、回答の参考にすること。'
							;
							this.log('urlpreview.sitename:' + urlpreview.sitename);
							this.log('urlpreview.title:' + urlpreview.title);
							this.log('urlpreview.description:' + urlpreview.description);
						} else {
							systemInstructionText +=
							'これはセンシティブなURLの可能性があるため、質問にあるURLとサイト名のみで、回答の参考にすること(使わなくても良い)。'
							;
						}
					} else {
						// 多分ここにはこないが念のため
						this.log('urlpreview.title is nothing');
					}
				}
			}
		}
		const systemInstruction: GeminiSystemInstruction = {role: 'system', parts: [{text: systemInstructionText}]};

		parts = [{text: aiChat.question}];
		// ファイルが存在する場合、ファイルを添付して問い合わせ
		if (files.length >= 1) {
			for (const file of files){
				parts.push(
					{
						inlineData: {
							mimeType: file.type,
							data: file.base64,
						},
					}
				);
			}
		}

		// 履歴を追加
		let contents: GeminiContents[] = [];
		if (aiChat.history != null) {
			aiChat.history.forEach(entry => {
				contents.push({
					role : entry.role,
					parts: [{text: entry.content}],
				});
			});
		}
		contents.push({role: 'user', parts: parts});

		let geminiOptions:GeminiOptions = {
			contents: contents,
			systemInstruction: systemInstruction,
		};
		// gemini api grounding support. ref:https://github.com/google-gemini/cookbook/blob/09f3b17df1751297798c2b498cae61c6bf710edc/quickstarts/Search_Grounding.ipynb
		if (aiChat.grounding) {
			geminiOptions.tools = [{google_search:{}}];
		}
		let options = {
			url: aiChat.api,
			searchParams: {
				key: aiChat.key,
			},
			json: geminiOptions,
		};

		this.log(JSON.stringify(options));
		let res_data:any = null;
		let responseText:string = '';
		try {
			res_data = await got.post(options,
				{parseJson: (res: string) => JSON.parse(res)}).json();
			this.log(JSON.stringify(res_data));
			if (res_data.hasOwnProperty('candidates')) {
				if (res_data.candidates?.length > 0) {
					// 結果を取得
					if (res_data.candidates[0].hasOwnProperty('content')) {
						if (res_data.candidates[0].content.hasOwnProperty('parts')) {
							if (res_data.candidates[0].content.parts.length > 0) {
								for (let i = 0; i < res_data.candidates[0].content.parts.length; i++) {
									if (res_data.candidates[0].content.parts[i].hasOwnProperty('text')) {
										responseText += res_data.candidates[0].content.parts[i].text;
									}
								}
							}
						}
					}
					// groundingMetadataを取得
					let groundingMetadata = '';
					if (res_data.candidates[0].hasOwnProperty('groundingMetadata')) {
						// 参考サイト情報
						if (res_data.candidates[0].groundingMetadata.hasOwnProperty('groundingChunks')) {
							// 参考サイトが多すぎる場合があるので、3つに制限
							let checkMaxLength = res_data.candidates[0].groundingMetadata.groundingChunks.length;
							if (res_data.candidates[0].groundingMetadata.groundingChunks.length > 3) {
								checkMaxLength = 3;
							}
							for (let i = 0; i < checkMaxLength; i++) {
								if (res_data.candidates[0].groundingMetadata.groundingChunks[i].hasOwnProperty('web')) {
									if (res_data.candidates[0].groundingMetadata.groundingChunks[i].web.hasOwnProperty('uri')
											&& res_data.candidates[0].groundingMetadata.groundingChunks[i].web.hasOwnProperty('title')) {
										groundingMetadata += `参考(${i+1}): [${res_data.candidates[0].groundingMetadata.groundingChunks[i].web.title}](${res_data.candidates[0].groundingMetadata.groundingChunks[i].web.uri})\n`;
									}
								}
							}
						}
						// 検索ワード
						if (res_data.candidates[0].groundingMetadata.hasOwnProperty('webSearchQueries')) {
							if (res_data.candidates[0].groundingMetadata.webSearchQueries.length > 0) {
								groundingMetadata += '検索ワード: ' + res_data.candidates[0].groundingMetadata.webSearchQueries.join(',') + '\n';
							}
						}
					}
					responseText += groundingMetadata;
				}
			}
		} catch (err: unknown) {
			this.log('Error By Call Gemini');
			if (err instanceof Error) {
				this.log(`${err.name}\n${err.message}\n${err.stack}`);
			}
		}
		return responseText;
	}

	@bindThis
	private async genTextByPLaMo(aiChat: AiChat) {
		this.log('Generate Text By PLaMo...');

		let options = {
			url: aiChat.api,
			headers: {
				Authorization: 'Bearer ' + aiChat.key
			},
			json: {
				model: 'plamo-beta',
				messages: [
					{role: 'system', content: aiChat.prompt},
					{role: 'user', content: aiChat.question},
				],
			},
		};
		this.log(JSON.stringify(options));
		let res_data:any = null;
		try {
			res_data = await got.post(options,
				{parseJson: (res: string) => JSON.parse(res)}).json();
			this.log(JSON.stringify(res_data));
			if (res_data.hasOwnProperty('choices')) {
				if (res_data.choices.length > 0) {
					if (res_data.choices[0].hasOwnProperty('message')) {
						if (res_data.choices[0].message.hasOwnProperty('content')) {
							return res_data.choices[0].message.content;
						}
					}
				}
			}
		} catch (err: unknown) {
			this.log('Error By Call PLaMo');
			if (err instanceof Error) {
				this.log(`${err.name}\n${err.message}\n${err.stack}`);
			}
		}
		return null;
	}

	/**
	 * カスタム絵文字名とエイリアスの対応表を取得します(一定時間キャッシュ)
	 */
	@bindThis
	private async getEmojiAliases() {
		if (Date.now() - this.emojiAliasesFetchedAt < this.emojiUpdateInterval) return this.emojiAliases;

		try {
			const res = await this.ai.api('emojis') as { emojis: Emoji[] };
			this.emojiAliases = new Map(res.emojis.map(emoji => [
				emoji.name ?? '',
				// エイリアス未設定の絵文字は空文字が入っていることがあるため除外
				(emoji.aliases ?? []).map(alias => alias.trim()).filter(alias => alias !== '' && alias !== emoji.name),
			]));
			this.emojiAliasesFetchedAt = Date.now();
		} catch (err: unknown) {
			// 絵文字の情報は補足でしかないので、取得できなくても会話は続ける
			this.log('Error By API(emojis)');
			if (err instanceof Error) {
				this.log(`${err.name}\n${err.message}`);
			}
		}
		return this.emojiAliases;
	}

	/**
	 * 文中のカスタム絵文字の意味(エイリアス)をAIに伝えるための文章を生成します
	 */
	@bindThis
	private async genEmojiPrompt(texts: string[]) {
		const names = new Set<string>();
		for (const text of texts) {
			for (const match of text.matchAll(/(?<![a-z0-9]):([a-z0-9_+-]+):(?![a-z0-9])/gi)) {
				names.add(match[1]);
			}
		}
		if (names.size === 0) return '';

		const emojiAliases = await this.getEmojiAliases();
		const descriptions: string[] = [];
		for (const name of names) {
			const aliases = emojiAliases.get(name);
			if (aliases && aliases.length > 0) {
				descriptions.push(`:${name}: => ${aliases.join(', ')}`);
			}
		}
		if (descriptions.length === 0) return '';

		return '\n文中の「:名前:」という表記はカスタム絵文字である。それぞれの別名は次の通りなので、絵文字の意味を理解するための参考にすること(別名の一覧自体には言及しないこと)。\n'
			+ descriptions.join('\n') + '\n';
	}

	@bindThis
	private async genTextByChatGPT(aiChat: AiChat) {
		this.log('Generate Text By ChatGPT...');

		let emojiMessage = `
Unicodeの絵文字は用いずに、必ず以下のショートコードを文末や文中に使用してください。
嬉しいとき :seshiblob_jump: :seshiblob_nico: :ablobcatpnd_heart_happy:
褒めるとき :seshiblob_good: :pndslime_omedeto: :usago_suggee:
考えているとき :seshiblob_think: :blobcatpnd_miage: :shiropuyo_thinking:
悲しいとき :seshiblob_cry: :ablobcatpnd_boronaki: :ablobcatpnd_namidagadechau:
楽しいとき :ablobcatpnd_dancing: :blob_yannya:
驚くとき :usago_yabee: :shiropuyo_wow:
食事について言及するとき :pndslime_yodare:
驚いたり恐怖について述べるとき :pndslime_purupuru:
いたわるとき :ablobcatpnd_longlong: :ablobcatpnd_yorisoi_mocho: :10neko:
礼をするとき :ablobcatpnd_ojigi:
困っているとき :shiropuyo_ase:
何かの行動を一緒にすることを示すとき　:ablobcatpnd_running: :daiconwalk:
同意を示すとき :blob_hold_hands: :blob_sore:
好意を示すとき :blob_lovepunch:
こんにちはの挨拶をするとき :09neko:
ユーザーの行動に興味を持つとき :ablobcatpnd_uruuru: :ablobcatpnd_oooo: :nanika04:
ユーザーを祝福するとき :usago_iwai:
`
		const now = new Date().toLocaleString('ja-JP', {
			timeZone: 'Asia/Tokyo',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit'
		});
		// 設定のプロンプトに加え、現在時刻を渡す
		let systemInstructionText = aiChat.prompt + 'また、現在日時は' + now + 'であり、これは回答の参考にし、時刻を聞かれるまで時刻情報は提供しないこと(なお、他の日時は無効とすること)。';
		// 名前を伝えておく
		if (aiChat.friendName != undefined) {
			systemInstructionText += 'なお、会話相手の名前は' + aiChat.friendName + 'とする。敬称は「ちゃん」をつけてください。';
		}
		// ランダムトーク機能(利用者が意図(メンション)せず発動)の場合、ちょっとだけ配慮しておく
		if (!aiChat.fromMention) {
			systemInstructionText += 'これらのメッセージは、あなたに対するメッセージではないことを留意し、返答すること(会話相手は突然話しかけられた認識している)。';
		}

		if (aiChat.question !== undefined) {
			const urlexp = RegExp('(https?://[a-zA-Z0-9!?/+_~=:;.,*&@#$%\'-]+)', 'g');
			const urlarray = [...aiChat.question.matchAll(urlexp)];
			if (urlarray.length > 0) {
				for (const url of urlarray) {
					this.log('URL:' + url[0]);
					let result: unknown = null;
					try{
						result = await urlToJson(url[0]);
					} catch (err: unknown) {
						systemInstructionText += '補足として提供されたURLは無効でした:URL=>' + url[0]
						this.log('Skip url becase error in urlToJson');
						continue;
					}
					const urlpreview: UrlPreview = result as UrlPreview;
					if (urlpreview.title) {
						systemInstructionText +=
							'補足として提供されたURLの情報は次の通り:URL=>' + urlpreview.url
							+'サイト名('+urlpreview.sitename+')、';
						if (!urlpreview.sensitive) {
							systemInstructionText +=
							'タイトル('+urlpreview.title+')、'
							+ '説明('+urlpreview.description+')、'
							+ '質問にあるURLとサイト名・タイトル・説明を組み合わせ、回答の参考にすること。'
							;
							this.log('urlpreview.sitename:' + urlpreview.sitename);
							this.log('urlpreview.title:' + urlpreview.title);
							this.log('urlpreview.description:' + urlpreview.description);
						} else {
							systemInstructionText +=
							'これはセンシティブなURLの可能性があるため、質問にあるURLとサイト名のみで、回答の参考にすること(使わなくても良い)。'
							;
						}
					} else {
						// 多分ここにはこないが念のため
						this.log('urlpreview.title is nothing');
					}
				}
			}
		}
		try {
			const client = new OpenAI({
				apiKey: aiChat.key,
			});
			// システムプロンプトを最初に追加
			const messages: any[] = [
				{role: 'system', content: systemInstructionText},
				{role: 'system', content: emojiMessage},
			];

			// 会話履歴を追加
			if (aiChat.history != null) {
				aiChat.history.forEach(entry => {
					messages.push({
						role: entry.role === 'model' ? 'assistant' : entry.role,
						content: entry.content
					});
				});
			}

			// 最新の質問を追加
			messages.push({role: 'user', content: aiChat.question});

			const response = await client.chat.completions.create({
				model: aiChat.model!,
				messages: messages,
			});
	
			return response.choices[0].message.content;
	
		} catch (err: unknown) {
			this.log('Error By Call ChatGPT');
			if (err instanceof Error) {
				this.log(`${err.name}\n${err.message}\n${err.stack}`);
			}
		}
		return null;
	}

	@bindThis
	private async note2base64File(notesId: string) {
		const noteData = await this.ai.api('notes/show', { noteId: notesId });
		let files:base64File[] = [];
		let fileType: string | undefined, filelUrl: string | undefined;
		if (noteData !== null && noteData.hasOwnProperty('files')) {
			for (let i = 0; i < noteData.files.length; i++) {
				if (noteData.files[i].hasOwnProperty('type')) {
					fileType = noteData.files[i].type;
					if (noteData.files[i].hasOwnProperty('name')) {
						// 拡張子で挙動を変えようと思ったが、text/plainしかMisskeyで変になってGemini対応してるものがない？
						// let extention = noteData.files[i].name.split('.').pop();
						if (fileType === 'application/octet-stream' || fileType === 'application/xml') {
							fileType = 'text/plain';
						}
					}
				}
				if (noteData.files[i].hasOwnProperty('thumbnailUrl') && noteData.files[i].thumbnailUrl) {
					filelUrl = noteData.files[i].thumbnailUrl;
				} else if (noteData.files[i].hasOwnProperty('url') && noteData.files[i].url) {
					filelUrl = noteData.files[i].url;
				}
				if (fileType !== undefined && filelUrl !== undefined) {
					try {
						this.log('filelUrl:'+filelUrl);
						const file = await urlToBase64(filelUrl);
						const base64file:base64File = {type: fileType, base64: file};
						files.push(base64file);
					} catch (err: unknown) {
						if (err instanceof Error) {
							this.log(`${err.name}\n${err.message}\n${err.stack}`);
						}
					}
				}
			}
		}
		return files;
	}

	@bindThis
	private async mentionHook(msg: Message) {
		// ランダムトークのオプトアウト処理
		if (msg.includes(OPT_OUT_WORDS)) {
			const data = msg.friend.getPerModulesData(this);
			data.optOutRandomTalk = true;
			msg.friend.setPerModulesData(this, data);
			msg.reply(serifs.aichat.randomTalkOptOut);
			return { reaction: 'love' };
		}

		// ランダムトークのオプトイン処理
		if (msg.includes(OPT_IN_WORDS)) {
			const data = msg.friend.getPerModulesData(this);
			data.optOutRandomTalk = false;
			msg.friend.setPerModulesData(this, data);
			msg.reply(serifs.aichat.randomTalkOptIn);
			return { reaction: 'love' };
		}

		// 祖先に aichat の起点があれば、起動語が無くても aichat として継続する
		// (起動語が無く、後段モジュールの明示コマンドに当たる場合はそちらに任せる)
		const hasKeyword = msg.includes([this.name]);
		const lineage = (hasKeyword || !this.isOtherModuleCommand(msg)) ? await this.resolveLineage(msg) : null;
		if (lineage != null) {
			this.log('AiChat continued by lineage: ' + lineage.postId);
			return await this.continueLineage(lineage, msg);
		}

		if (!hasKeyword) {
			return false;
		} else {
			this.log('AiChat requested');
		}

		// タイプを決定
		const type = this.detectType(msg) ?? TYPE_CHATGPT;
		const current : AiChatHist = {
			postId: msg.id,
			createdAt: Date.now(),// 適当なもの
			type: type,
			fromMention: true,
		};
		// 引用している場合、情報を取得しhistoryとして与える
		if (msg.quoteId) {
			const quotedNote = await this.ai.api('notes/show', {
				noteId: msg.quoteId,
			});
			current.history = [
				{
					role: 'user',
					content:
						'ユーザーが与えた前情報である、引用された文章: ' +
						quotedNote.text,
				},
			];
		}
		// AIに問い合わせ
		const result = await this.handleAiChat(current, msg);

		if (result) {
			return {
				reaction: 'like'
			};
		}
		return false;
	}

	@bindThis
	private async contextHook(key: any, msg: Message) {
		this.log('contextHook...');
		if (msg.text == null) return false;

		// オプトアウト等の明示コマンドは mentionHook 側で処理させる
		if (msg.includes(OPT_OUT_WORDS) || msg.includes(OPT_IN_WORDS)) return false;
		// 起動語の無い後段モジュールの明示コマンドは、そのモジュールに任せる
		if (!msg.includes([this.name]) && this.isOtherModuleCommand(msg)) return false;

		const lineage = await this.resolveLineage(msg);
		if (lineage == null) {
			this.log('aichat lineage is not found.');
			return false;
		}

		// 待受けと台帳は削除せずに回答する(失敗しても同じ返答への返信で再試行できる)
		// 待受けは短期タイマー(timeoutCallback)でのみ解除する
		this.log(lineage.type + ':' + lineage.postId);
		return await this.continueLineage(lineage, msg);
	}

	/**
	 * 継承した系統で回答する。
	 * 失敗時も他のフックへ処理を流さない(二重に生成・エラー返信しないため)
	 */
	@bindThis
	private async continueLineage(lineage: AiChatHist, msg: Message) {
		// 系統内でタイプが明示されたら利用先を切り替える(履歴は引き継ぐ)
		const type = this.detectType(msg);
		if (type != null && type !== lineage.type) {
			lineage.type = type;
			lineage.api = undefined;
		}
		const result = await this.handleAiChat(lineage, msg);
		if (result) {
			return {
				reaction: 'like'
			};
		}
		return {};
	}

	/**
	 * 受信したノートの祖先系列に aichat の起点があれば、継承する設定と履歴を返す。
	 * - 直接の親が台帳にあれば API を呼ばずにその時点の履歴を使う(別枝の履歴は混ざらない)
	 * - そうでなければ notes/conversation を分割取得し、最も近い台帳上の藍の返答を探す
	 * - 台帳に無い場合は、藍自身が投稿した aichat 返答の形式のノートを起点として認定する
	 */
	@bindThis
	private async resolveLineage(msg: Message): Promise<AiChatHist | null> {
		if (msg.isChat || msg.replyId == null || msg.text == null) return null;

		const direct = this.aichatHist.findOne({ postId: msg.replyId });
		if (direct != null) return this.inheritLineage(direct, [], msg.userId);

		let ancestors: any[];
		try {
			ancestors = await this.fetchAncestors(msg.id);
		} catch (err: unknown) {
			this.log('Failed to fetch ancestors: ' + (err instanceof Error ? err.message : String(err)));
			return null;
		}
		// 念のため自分自身は除く(現在の質問を履歴に二重追加しない)
		ancestors = ancestors.filter(note => note.id !== msg.id);

		// ancestors は親から根に向かう順
		for (let i = 0; i < ancestors.length; i++) {
			const record = this.aichatHist.findOne({ postId: ancestors[i].id });
			if (record != null) {
				return this.inheritLineage(record, ancestors.slice(0, i).reverse(), msg.userId);
			}
		}

		// 台帳に無い過去の会話: 藍自身の aichat 返答を起点として認定する
		let nearest = -1;
		let earliest = -1;
		for (let i = 0; i < ancestors.length; i++) {
			if (this.parseOwnAichatPost(ancestors[i]) != null) {
				if (nearest < 0) nearest = i;
				earliest = i;
			}
		}
		if (nearest < 0) return null;

		const own = this.parseOwnAichatPost(ancestors[nearest])!;
		// 最初の藍の返答と、その質問(親)から現在までを時間順に並べる
		const segment = ancestors.slice(0, Math.min(earliest + 2, ancestors.length)).reverse();
		return {
			postId: ancestors[nearest].id,
			createdAt: Date.now(),
			type: own.type,
			fromMention: true,
			history: this.trimHistory(this.notesToHistory(segment, msg.userId)),
		};
	}

	/**
	 * 台帳の記録をもとに、今回の回答用の作業コピーを作る(台帳自体は変更しない)
	 * @param after 記録された藍の返答より後、今回のノートより前の祖先(時間順)
	 */
	@bindThis
	private inheritLineage(record: AiChatHist, after: any[], questionerId: string): AiChatHist {
		const history = (record.history ?? []).map(h => ({ role: h.role, content: h.content }));
		return {
			postId: record.postId,
			createdAt: Date.now(),
			type: record.type,
			api: record.api,
			grounding: record.grounding,
			fromMention: record.fromMention,
			history: this.trimHistory(this.mergeHistory([...history, ...this.notesToHistory(after.slice(-MAX_INTERMEDIATE_NOTES), questionerId)])),
		};
	}

	/**
	 * notes/conversation を limit/offset で分割取得して祖先を集める(親から根の順)。
	 * 取得ページ数に上限を設け、重複・循環・途中失敗を安全に扱う。
	 */
	@bindThis
	private async fetchAncestors(noteId: string): Promise<any[]> {
		const result: any[] = [];
		const seen = new Set<string>([noteId]);
		for (let page = 0; page < CONVERSATION_MAX_PAGES; page++) {
			let data: any;
			try {
				data = await this.ai.api('notes/conversation', {
					noteId: noteId,
					limit: CONVERSATION_PAGE_LIMIT,
					offset: page * CONVERSATION_PAGE_LIMIT,
				});
			} catch (err: unknown) {
				// 1ページ目の失敗は呼出し元へ。以降の失敗は取得済みの範囲で判定する
				if (page === 0) throw err;
				this.log('Failed to fetch more ancestors: ' + (err instanceof Error ? err.message : String(err)));
				break;
			}
			if (!Array.isArray(data) || data.length === 0) break;

			let added = 0;
			let foundRecord = false;
			for (const note of data) {
				if (note == null || typeof note.id !== 'string' || seen.has(note.id)) continue;
				seen.add(note.id);
				result.push(note);
				added++;
				if (this.aichatHist.findOne({ postId: note.id }) != null) foundRecord = true;
			}
			// 最後のページ、新しいノートが無い(循環・重複)、台帳上の起点が見つかった場合は終了
			if (data.length < CONVERSATION_PAGE_LIMIT || added === 0 || foundRecord) break;
			if (page === CONVERSATION_MAX_PAGES - 1) {
				this.log('Ancestors are truncated at ' + result.length + ' notes.');
			}
		}
		return result;
	}

	/**
	 * 藍自身が投稿した aichat 返答の形式なら、本文とタイプを返す。
	 * 他人の投稿や、本文に #aichat を含むだけの投稿は対象外。
	 */
	@bindThis
	private parseOwnAichatPost(note: any): { text: string; type: string } | null {
		if (note == null || note.userId !== this.ai.account.id || typeof note.text !== 'string') return null;
		const m = OWN_AICHAT_POST.exec(note.text);
		if (m == null) return null;
		return { text: m[1].trim(), type: m[2] };
	}

	/** 質問文から、先頭のメンション・起動語・タイプ指定・グラウンディング指定を取り除く */
	@bindThis
	private cleanQuestionText(text: string): string {
		return text
			.replace(/^(\s*@[\w.-]+(@[\w.-]+)?\s+)+/, '')
			.replace(RegExp(this.name, 'i'), '')
			.replace(RegExp(KIGO + '(' + [GEMINI_FLASH, GEMINI_PRO, TYPE_GEMINI, TYPE_CHATGPT, TYPE_PLAMO].join('|') + ')', 'i'), '')
			.replace(GROUNDING_TARGET, '')
			.trim();
	}

	/**
	 * 時間順のノート列を AI 向けの履歴(user / model)に変換する
	 * - 藍のノートは aichat 返答の形式のものだけを model とする(エラー返信や他モジュールの返信は除く)
	 * - 質問者以外の第三者のノートは公開範囲が public / home のものだけを含める
	 */
	@bindThis
	private notesToHistory(notes: any[], questionerId: string): { role: string; content: string }[] {
		const history: { role: string; content: string }[] = [];
		for (const note of notes) {
			if (note == null || typeof note.text !== 'string') continue;
			let entry: { role: string; content: string };
			if (note.userId === this.ai.account.id) {
				const own = this.parseOwnAichatPost(note);
				if (own == null) continue;
				entry = { role: 'model', content: own.text };
			} else {
				if (note.userId !== questionerId && !PUBLIC_VISIBILITIES.includes(note.visibility)) continue;
				entry = { role: 'user', content: this.cleanQuestionText(note.text) };
			}
			if (entry.content.length === 0) continue;
			entry.content = entry.content.slice(0, MAX_HISTORY_ENTRY_CHARS);
			history.push(entry);
		}
		return this.mergeHistory(history);
	}

	/** 本文に明示されたタイプ指定(&gemini 等)を返す */
	@bindThis
	private detectType(msg: Message): string | null {
		if (msg.includes([KIGO + TYPE_GEMINI])) return TYPE_GEMINI;
		if (msg.includes([KIGO + TYPE_CHATGPT])) return TYPE_CHATGPT;
		if (msg.includes([KIGO + TYPE_PLAMO])) return TYPE_PLAMO;
		return null;
	}

	/**
	 * aichat より後段のモジュールの明示コマンドか。
	 * 会話文に含まれるだけの語(「この絵文字の意味は？」等)で譲らないよう、本文がコマンドで始まる場合に限る
	 */
	@bindThis
	private isOtherModuleCommand(msg: Message): boolean {
		if (msg.text == null) return false;
		const head = katakanaToHiragana(hankakuToZenkaku(msg.text.replace(/^(\s*@[\w.-]+(@[\w.-]+)?\s+)+/, '').trim())).toLowerCase();
		if (head.startsWith('remind') || head.startsWith('todo')) return true;// reminder
		// dice (dice モジュールが受け付ける範囲だけ)
		const dice = /^([0-9]+)d([0-9]+)/.exec(head);
		if (dice != null) {
			const times = parseInt(dice[1], 10);
			const faces = parseInt(dice[2], 10);
			if (times >= 1 && times <= 10 && faces >= 2 && faces <= 1000) return true;
		}
		if (/^ping([^a-z]|$)/.test(head)) return true;// ping
		if (head.startsWith('/poll') && msg.user.username === config.master) return true;// poll
		return OTHER_MODULE_COMMAND_WORDS.some(word => head.startsWith(katakanaToHiragana(hankakuToZenkaku(word)).toLowerCase()));
	}

	/** 同じ role が連続する場合は1件にまとめる */
	@bindThis
	private mergeHistory(history: { role: string; content: string }[]) {
		const merged: { role: string; content: string }[] = [];
		for (const entry of history) {
			const last = merged[merged.length - 1];
			if (last != null && last.role === entry.role) {
				// 上限を超える場合は古い側を切り捨てる
				last.content = (last.content + '\n' + entry.content).slice(-MAX_HISTORY_ENTRY_CHARS);
			} else {
				merged.push({ role: entry.role, content: entry.content });
			}
		}
		return merged;
	}

	/** 履歴を最大件数に収め、先頭が user になるようにする */
	@bindThis
	private trimHistory(history: { role: string; content: string }[]) {
		const trimmed = history.slice(-MAX_HISTORY);
		while (trimmed.length > 0 && trimmed[0].role !== 'user') trimmed.shift();
		return trimmed;
	}

	@bindThis
	private async aichatRandomTalk() {
		this.log('AiChat(randomtalk) started');
		const tl = await this.ai.api('notes/local-timeline', {
			limit: 30
		});
		const interestedNotes = tl.filter(note =>
			note.userId !== this.ai.account.id &&
			note.text != null &&
			note.replyId == null &&
			note.renoteId == null &&
			note.cw == null &&
			note.files.length == 0 &&
			!note.user.isBot
		);

		// 対象が存在しない場合は処理終了
		if (interestedNotes == undefined || interestedNotes.length == 0) return false;

		// ランダムに選択
		const choseNote = interestedNotes[Math.floor(Math.random() * interestedNotes.length)];

		// aichatHistに該当のポストが見つかった場合は会話中のためaichatRandomTalkでは対応しない
		let exist : AiChatHist | null = null;

		// 選択されたノート自体が会話中のidかチェック
		exist = this.aichatHist.findOne({
			postId: choseNote.id
		});
		if (exist != null) return false;

		// msg.idをもとにnotes/childrenを呼び出し、会話中のidかチェック
		const childrenData = await this.ai.api('notes/children', { noteId: choseNote.id });
		if (childrenData != undefined) {
			for (const message of childrenData) {
				exist = this.aichatHist.findOne({
					postId: message.id
				});
				if (exist != null) return false;
			}
		}

		// msg.idをもとにnotes/conversationを呼び出し、会話中のidかチェック
		const conversationData = await this.ai.api('notes/conversation', { noteId: choseNote.id });
		if (conversationData != undefined) {
			for (const message of conversationData) {
				exist = this.aichatHist.findOne({
					postId: message.id
				});
				if (exist != null) return false;
			}
		}

		// 確率をクリアし、親愛度が指定以上、かつ、Botでない場合のみ実行
		if (Math.random() < this.randomTalkProbability) {
			this.log('AiChat(randomtalk) targeted: ' + choseNote.id);
		} else {
			this.log('AiChat(randomtalk) is end.');
			return false;
		}
		const friend: Friend | null = this.ai.lookupFriend(choseNote.userId);
		if (friend == null || friend.love < 0) {
			this.log('AiChat(randomtalk) end.Because there was not enough affection.');
			return false;
		} else if (choseNote.user.isBot) {
			this.log('AiChat(randomtalk) end.Because message author is bot.');
			return false;
		}

		// オプトアウトチェック
		const perModuleData = friend.getPerModulesData(this);
		if (perModuleData?.optOutRandomTalk === true) {
			this.log('AiChat(randomtalk) end.Because user opted out.');
			return false;
		}

		const current : AiChatHist = {
			postId: choseNote.id,
			createdAt: Date.now(),// 適当なもの
			type: TYPE_CHATGPT,		// 別のAPIをデフォルトにしてもよい
			fromMention: false,		// ランダムトークの場合はfalseとする
		};
		// AIに問い合わせ
		let targetedMessage = choseNote;
		if (choseNote.extractedText == undefined) {
			const data = await this.ai.api('notes/show', { noteId: choseNote.id });
			targetedMessage = new Message(this.ai, data);
		}
		const result = await this.handleAiChat(current, targetedMessage);

		if (result) {
			return {
				reaction: 'like'
			};
		}
		return false;
	}

	@bindThis
	private async handleAiChat(exist: AiChatHist, msg: Message) {
		let text: string | null, aiChat: AiChat;
		let prompt: string = '';
		if (config.prompt) {
			prompt = config.prompt;
		}
		const reName = RegExp(this.name, 'i');
		let reKigoType = RegExp(KIGO + exist.type, 'i');
		if (msg.text == null) return false;
		const extractedText = msg.extractedText;
		if (extractedText == undefined || extractedText.length == 0) return false;

		// Gemini API用にAPIのURLと置き換え用タイプを変更
		if (msg.includes([KIGO + GEMINI_FLASH])) {
			exist.api = GEMINI_20_FLASH_API;
			reKigoType = RegExp(KIGO + GEMINI_FLASH, 'i');
		} else if (msg.includes([KIGO + GEMINI_PRO])) {
			exist.api = GEMINI_15_PRO_API;
			reKigoType = RegExp(KIGO + GEMINI_PRO, 'i');
		}

		// groudingサポート
		if (msg.includes([GROUNDING_TARGET])) {
			exist.grounding = true;
		}
		// 設定で、デフォルトgroundingがONの場合、メンションから来たときは強制的にgroundingをONとする(ランダムトークの場合は勝手にGoogle検索するのちょっと気が引けるため...)
		if (exist.fromMention && config.aichatGroundingWithGoogleSearchAlwaysEnabled) {
			exist.grounding = true;
		}

		const friend: Friend | null = this.ai.lookupFriend(msg.userId);
		let friendName: string | undefined;
		if (friend != null && friend.name != null) {
			friendName = friend.name;
		} else if (msg.user.name) {
			friendName = msg.user.name;
		} else {
			friendName = msg.user.username;
		}

		const question = extractedText
							.replace(reName, '')
							.replace(reKigoType, '')
							.replace(GROUNDING_TARGET, '')
							.trim();
		// 履歴(引用を含む)に登場する絵文字も対象とする
		const historyTexts = (exist.history ?? []).map(entry => entry.content);
		switch (exist.type) {
			case TYPE_GEMINI:
				// geminiの場合、APIキーが必須
				if (!config.geminiProApiKey) {
					this.replySafely(msg, serifs.aichat.nothing(exist.type));
					return false;
				}
				const base64Files: base64File[] = await this.note2base64File(msg.id);
				aiChat = {
					question: question,
					prompt: prompt + await this.genEmojiPrompt([...historyTexts, question]),
					api: GEMINI_20_FLASH_API,
					key: config.geminiProApiKey,
					history: exist.history,
					friendName: friendName,
					fromMention: exist.fromMention
				};
				if (exist.api) {
					aiChat.api = exist.api;
				}
				if (exist.grounding) {
					aiChat.grounding = exist.grounding;
				}
				text = await this.genTextByGemini(aiChat, base64Files);
				break;

			case TYPE_PLAMO:
				// PLaMoの場合、APIキーが必須
				if (!config.pLaMoApiKey) {
					this.replySafely(msg, serifs.aichat.nothing(exist.type));
					return false;
				}
				aiChat = {
					question: msg.text,
					prompt: prompt + await this.genEmojiPrompt([msg.text]),
					api: PLAMO_API,
					key: config.pLaMoApiKey,
					history: exist.history,
					friendName: friendName,
					fromMention: exist.fromMention
				};
				text = await this.genTextByPLaMo(aiChat);
				break;
			case TYPE_CHATGPT:
				// ChatGPTの場合、APIキーが必須
				if(!config.openAiApiKey) {
					this.replySafely(msg, serifs.aichat.nothing(exist.type));
					return false;
				}
				if(!config.openAiModel) {
					this.replySafely(msg, serifs.aichat.nothing(exist.type));
					return false;
				}

				aiChat = {
					question: question,
					prompt: prompt + await this.genEmojiPrompt([...historyTexts, question]),
					key: config.openAiApiKey,
					model: config.openAiModel as ChatModel,
					history: exist.history,
					friendName: friendName,
					fromMention: exist.fromMention
				};

				text = await this.genTextByChatGPT(aiChat);
				break;

			default:
				this.replySafely(msg, serifs.aichat.nothing(exist.type));
				return false;
		}

		if (text == null || text == '') {
			this.log('The result is invalid. It seems that tokens and other items need to be reviewed.')
			this.replySafely(msg, serifs.aichat.error(exist.type));
			return false;
		}

		this.log('Replying...');
		let reply: any;
		try {
			reply = await msg.reply(serifs.aichat.post(text, exist.type));
		} catch (err: unknown) {
			// 投稿に失敗しても台帳と待受けは残るので、同じ返答への返信で再試行できる
			this.log('Failed to post aichat reply: ' + (err instanceof Error ? err.message : String(err)));
			return false;
		}
		// チャットは返信系統(ノート)の台帳・待受けの対象外
		if (reply == null || msg.isChat) return true;

		// 履歴に登録(この返答時点の履歴を返答ごとに保存し、枝分かれしても混ざらないようにする)
		const history = (exist.history ?? []).map(h => ({ role: h.role, content: h.content }));
		history.push({ role: 'user', content: question });
		history.push({ role: 'model', content: text });
		this.aichatHist.insertOne({
			postId: reply.id,
			createdAt: Date.now(),
			type: exist.type,
			api: aiChat.api,
			history: this.trimHistory(history),
			grounding: exist.grounding,
			fromMention: exist.fromMention,
		});
		this.pruneLineageRecords();

		this.log('Subscribe&Set Timer...');

		// 通常ノートとして返答への返信を待ち受ける(短期)
		this.subscribeReply(reply.id, false, reply.id);

		// タイマーセット
		this.setTimeoutWithPersistence(TIMEOUT_TIME, {
			id: reply.id
		});
		return true;
	}

	/** 台帳が大きくなりすぎないよう古いものから削除する(削除後も藍の投稿形式から認定できる) */
	@bindThis
	private pruneLineageRecords() {
		const excess = this.aichatHist.count() - MAX_LINEAGE_RECORDS;
		if (excess <= 0) return;
		this.aichatHist.chain().simplesort('createdAt').limit(excess).remove();
	}

	/** 応答できない旨の返信。失敗しても例外を外へ出さない */
	@bindThis
	private replySafely(msg: Message, text: string) {
		Promise.resolve(msg.reply(text)).catch((err: unknown) => {
			this.log('Failed to reply: ' + (err instanceof Error ? err.message : String(err)));
		});
	}

	@bindThis
	private async timeoutCallback({id}) {
		this.log('timeoutCallback...');
		// 短期の待受けだけを解除する。返信系統の台帳(aichatHist)は残し、以後は祖先から認定する
		this.unsubscribeReply(id);
	}
}
