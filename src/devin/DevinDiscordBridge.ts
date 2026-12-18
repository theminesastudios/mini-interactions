import {
	ButtonStyle,
	ComponentType,
	SeparatorSpacingSize,
	TextInputStyle,
	type APIButtonComponent,
	type APIContainerComponent,
	type APIFileComponent,
	type APIMediaGalleryComponent,
	type APIModalInteractionResponseCallbackData,
	type APITextDisplayComponent,
} from "discord-api-types/v10";

import type { DiscordRestClient } from "../core/http/DiscordRestClient.js";
import type { BaseDiscordMessageOptions } from "../core/messages/message-payloads.js";
import { InteractionFlags } from "../types/InteractionFlags.js";
import type { MessageMiniActionRow } from "../types/ComponentTypes.js";
import type {
	CreateFreeCloudSessionOptions,
	DevinClient,
	DevinSession,
	DevinSessionMessage,
} from "./DevinClient.js";

const DEVIN_CUSTOM_ID_PREFIX = "dv";
const DEVIN_ACCENT_COLOR = 0x5865f2;
const DEVIN_WAITING_ACCENT_COLOR = 0xf0b232;
const MAX_DISCORD_CONTENT_LENGTH = 3900;
const MAX_COMPONENTS_TEXT_LENGTH = 4000;
const MAX_MIRROR_PER_SYNC = 10;
const MAX_COMPONENT_LABEL_LENGTH = 80;
const MAX_SELECT_TEXT_LENGTH = 100;
// Discord's default per-file upload cap is 20 MiB and one message request is capped at 25 MiB.
const MAX_MIRROR_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_MIRROR_ATTACHMENTS = 10;
const COLLAPSE_MIRROR_TEXT_LENGTH = 1000;
const COLLAPSE_MIRROR_LINE_COUNT = 12;

export type DevinDecision = {
	question: string;
	options: string[];
	multiSelect?: boolean;
};

export type DevinMessageAttachment = {
	url: string;
	fileSize?: number;
	width?: number;
	height?: number;
};

export type ParsedDevinMessageContent = {
	text: string;
	attachments: DevinMessageAttachment[];
};

export type DevinBridgeState = {
	channelId: string;
	messageId?: string;
	contentHash?: string;
	decisionOptions?: string[];
	decisionMultiSelect?: boolean;
	ownerUserId?: string;
	mirroredCount?: number;
	updatedAt?: number;
};

export interface DevinBridgeStore {
	get(sessionId: string): Promise<DevinBridgeState | undefined>;
	set(sessionId: string, state: DevinBridgeState): Promise<void>;
	list?(): Promise<Array<[string, DevinBridgeState]>>;
}

export class MemoryDevinBridgeStore implements DevinBridgeStore {
	private readonly states = new Map<string, DevinBridgeState>();

	async get(sessionId: string): Promise<DevinBridgeState | undefined> {
		const state = this.states.get(sessionId);
		return state ? { ...state } : undefined;
	}

	async set(sessionId: string, state: DevinBridgeState): Promise<void> {
		this.states.set(sessionId, { ...state });
	}

	async list(): Promise<Array<[string, DevinBridgeState]>> {
		return [...this.states.entries()].map(([sessionId, state]) => [sessionId, { ...state }]);
	}
}

export type DevinDiscordBridgeOptions = {
	devin: DevinClient;
	discord: DiscordRestClient;
	store?: DevinBridgeStore;
};

export type CreateBridgedFreeSessionOptions = CreateFreeCloudSessionOptions & {
	channelId: string;
	ownerUserId: string;
};

export type DevinBridgeSyncResult = {
	changed: boolean;
	payload: BaseDiscordMessageOptions;
	session: DevinSession;
	state: DevinBridgeState;
};

export type DevinComponentAction =
	| { type: "reply"; sessionId: string }
	| { type: "refresh"; sessionId: string }
	| { type: "stop"; sessionId: string }
	| { type: "decision-yes"; sessionId: string }
	| { type: "decision-no"; sessionId: string }
	| { type: "decision-select"; sessionId: string };

export type DevinBridgeComponentResult =
	| { handled: false }
	| { handled: true; action: "modal"; modal: APIModalInteractionResponseCallbackData }
	| { handled: true; action: "synced"; result: DevinBridgeSyncResult }
	| { handled: true; action: "stopped"; result: DevinBridgeSyncResult };

export type DevinReplyInput = {
	text?: string;
	decision?: string;
	files?: Array<{ url: string; filename: string }>;
};

export class DevinDiscordBridge {
	private readonly store: DevinBridgeStore;

	constructor(private readonly options: DevinDiscordBridgeOptions) {
		this.store = options.store ?? new MemoryDevinBridgeStore();
	}

	async createFreeSession(options: CreateBridgedFreeSessionOptions): Promise<DevinBridgeSyncResult> {
		const { channelId, ownerUserId, ...sessionOptions } = options;
		const session = await this.options.devin.createFreeCloudSession(sessionOptions);
		const payload = renderDevinSession(session, []);
		const message = await this.options.discord.sendMessage({ channelId, ...payload });
		const state: DevinBridgeState = {
			channelId,
			messageId: message.id,
			contentHash: hashDiscordPayload(payload),
			ownerUserId,
			updatedAt: Date.now(),
		};
		await this.store.set(session.session_id, state);
		return { changed: true, payload, session, state };
	}

	async attachSession(
		sessionId: string,
		channelId: string,
		messageId?: string,
		ownerUserId?: string,
	): Promise<DevinBridgeState> {
		const state: DevinBridgeState = { channelId, messageId, ownerUserId, updatedAt: Date.now() };
		await this.store.set(normaliseSessionId(sessionId), state);
		return state;
	}

	async syncSession(sessionId: string): Promise<DevinBridgeSyncResult> {
		const id = normaliseSessionId(sessionId);
		const currentState = await this.requireState(id);
		const [session, messages] = await Promise.all([
			this.options.devin.getSession(id),
			this.options.devin.listAllMessages(id),
		]);
		const decision = latestDevinDecision(messages);
		const payload = renderDevinSession(session, messages, decision);
		const contentHash = hashDiscordPayload(payload);

		// Messages already in the session when bridging starts are context, not news:
		// the cursor starts after them so history never floods the thread.
		const mirroredCount = currentState.mirroredCount ?? messages.length;
		const freshMessages = messages.slice(mirroredCount, mirroredCount + MAX_MIRROR_PER_SYNC);

		for (const message of freshMessages) {
			const payload = await this.buildMirroredMessagePayload(message);
			if (payload) {
				await this.options.discord.sendMessage({ channelId: currentState.channelId, ...payload });
			}
		}

		const nextState: DevinBridgeState = {
			...currentState,
			contentHash,
			decisionOptions: decision?.options,
			decisionMultiSelect: decision?.multiSelect,
			mirroredCount: mirroredCount + freshMessages.length,
			updatedAt: Date.now(),
		};

		const statusChanged = currentState.contentHash !== contentHash;
		if (freshMessages.length > 0 && currentState.messageId) {
			// Sticky panel: the status container is reposted after the new transcript
			// messages so the buttons stay at the bottom of the thread.
			await this.options.discord.deleteMessage(currentState.channelId, currentState.messageId);
			const message = await this.options.discord.sendMessage({ channelId: currentState.channelId, ...payload });
			nextState.messageId = message.id;
		} else if (statusChanged) {
			if (currentState.messageId) {
				await this.options.discord.editMessage(currentState.channelId, currentState.messageId, payload);
			} else {
				const message = await this.options.discord.sendMessage({ channelId: currentState.channelId, ...payload });
				nextState.messageId = message.id;
			}
		}

		await this.store.set(id, nextState);
		return {
			changed: statusChanged || freshMessages.length > 0,
			payload,
			session,
			state: nextState,
		};
	}

	async syncAll(): Promise<DevinBridgeSyncResult[]> {
		if (!this.store.list) {
			throw new Error("[DevinDiscordBridge] the configured store cannot list attached sessions");
		}
		const results: DevinBridgeSyncResult[] = [];
		for (const [sessionId] of await this.store.list()) {
			results.push(await this.syncSession(sessionId));
		}
		return results;
	}

	async reply(sessionId: string, message: string, attachmentUrls?: string[]): Promise<DevinBridgeSyncResult> {
		const id = normaliseSessionId(sessionId);
		await this.options.devin.sendMessage(id, message, attachmentUrls);
		return this.syncSession(id);
	}

	async stop(sessionId: string): Promise<DevinBridgeSyncResult> {
		const id = normaliseSessionId(sessionId);
		await this.options.devin.terminateSession(id);
		return this.syncSession(id);
	}

	async handleComponent(
		customId: string,
		values: readonly string[] = [],
		userId?: string,
	): Promise<DevinBridgeComponentResult> {
		const action = parseDevinComponentCustomId(customId);
		if (!action) return { handled: false };
		await this.assertCanUseSession(action.sessionId, userId);

		if (action.type === "reply") {
			const state = await this.store.get(normaliseSessionId(action.sessionId));
			return {
				handled: true,
				action: "modal",
				modal: buildDevinReplyModal(action.sessionId, state?.decisionOptions ?? [], {
					multiSelect: state?.decisionMultiSelect,
				}),
			};
		}
		if (action.type === "refresh") {
			return { handled: true, action: "synced", result: await this.syncSession(action.sessionId) };
		}
		if (action.type === "stop") {
			return { handled: true, action: "stopped", result: await this.stop(action.sessionId) };
		}

		let answer: string | undefined;
		if (action.type === "decision-yes") answer = "Yes";
		if (action.type === "decision-no") answer = "No";
		if (action.type === "decision-select") {
			const selections = await Promise.all(values.map((value) => this.resolveDecisionValue(action.sessionId, value)));
			answer = selections.filter((value): value is string => Boolean(value)).join("\n");
		}
		if (!answer) {
			throw new Error("[DevinDiscordBridge] a decision selection is required");
		}

		return { handled: true, action: "synced", result: await this.reply(action.sessionId, answer) };
	}

	async handleReplyModal(
		customId: string,
		input: DevinReplyInput,
		userId?: string,
	): Promise<DevinBridgeSyncResult | undefined> {
		const sessionId = parseDevinReplyModalCustomId(customId);
		if (!sessionId) return undefined;
		await this.assertCanUseSession(sessionId, userId);

		const parts: string[] = [];
		if (input.decision) parts.push(await this.resolveDecisionInput(sessionId, input.decision));
		if (input.text) parts.push(input.text);

		const attachmentUrls: string[] = [];
		for (const file of input.files ?? []) {
			const response = await fetch(file.url);
			if (!response.ok) {
				throw new Error(`[DevinDiscordBridge] downloading the Discord attachment failed: ${response.status}`);
			}
			const uploaded = await this.options.devin.uploadAttachment(await response.blob(), file.filename);
			attachmentUrls.push(uploaded.url);
		}

		const message = parts.join("\n") || (attachmentUrls.length > 0 ? "(attachments)" : "");
		if (!message) {
			throw new Error("[DevinDiscordBridge] the reply is empty");
		}
		return this.reply(sessionId, message, attachmentUrls);
	}

	private async buildMirroredMessagePayload(message: DevinSessionMessage): Promise<BaseDiscordMessageOptions | undefined> {
		const speaker = message.source === "devin" ? "Devin" : (message.username ?? "User");
		const parsed = parseDevinMessageContent(message.message);
		const text = truncateDiscordContent(normaliseDevinMarkdown(parsed.text));
		if (!text && parsed.attachments.length === 0) return undefined;

		const components: APIContainerComponent["components"] = [];
		let primaryTextDisplay: APITextDisplayComponent | undefined;
		if (text) {
			if (shouldCollapseMirroredText(text)) {
				components.push(textDisplay(`**${speaker}:**`));
				primaryTextDisplay = textDisplay(text);
				components.push({
					type: ComponentType.Collapsible,
					items: [
						{
							label: collapsibleLabel(text, `${speaker} message`),
							description: "Expand to read the full message",
							expanded: false,
							components: [primaryTextDisplay],
						},
					],
				});
			} else {
				primaryTextDisplay = textDisplay(`**${speaker}:**\n${text}`);
				components.push(primaryTextDisplay);
			}
		} else {
			components.push(textDisplay(`**${speaker}:**`));
		}

		const files: NonNullable<BaseDiscordMessageOptions["files"]> = [];
		const mediaItems: APIMediaGalleryComponent["items"] = [];
		const fileComponents: APIFileComponent[] = [];
		const fallbackLinks: string[] = [];
		let attachmentBytes = 0;

		for (const [index, attachment] of parsed.attachments.slice(0, MAX_MIRROR_ATTACHMENTS).entries()) {
			const filename = discordAttachmentFilename(attachment.url, index);
			const declaredSize = attachment.fileSize ?? 0;
			if (declaredSize > MAX_MIRROR_ATTACHMENT_BYTES || attachmentBytes + declaredSize > MAX_MIRROR_ATTACHMENT_BYTES) {
				fallbackLinks.push(attachmentMarkdownLink(attachment.url, filename));
				continue;
			}

			try {
				const blob = await this.options.devin.downloadAttachment(attachment.url);
				if (blob.size > MAX_MIRROR_ATTACHMENT_BYTES || attachmentBytes + blob.size > MAX_MIRROR_ATTACHMENT_BYTES) {
					fallbackLinks.push(attachmentMarkdownLink(attachment.url, filename));
					continue;
				}
				attachmentBytes += blob.size;
				files.push({ name: filename, data: blob, contentType: blob.type || undefined });

				const mediaUrl = `attachment://${filename}`;
				if (isDiscordMediaFilename(filename)) {
					mediaItems.push({ media: { url: mediaUrl }, description: attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : undefined });
				} else {
					fileComponents.push({ type: ComponentType.File, file: { url: mediaUrl } });
				}
			} catch (error) {
				console.error("[DevinDiscordBridge] mirroring a Devin attachment failed", error);
				fallbackLinks.push(attachmentMarkdownLink(attachment.url, filename));
			}
		}

		if (mediaItems.length > 0) {
			components.push({ type: ComponentType.MediaGallery, items: mediaItems });
		}
		components.push(...fileComponents);
		const attachmentNotes = [...fallbackLinks.map((link) => `- ${link}`)];
		if (parsed.attachments.length > MAX_MIRROR_ATTACHMENTS) {
			attachmentNotes.push(`+${parsed.attachments.length - MAX_MIRROR_ATTACHMENTS} more attachment(s) in Devin.`);
		}
		if (attachmentNotes.length > 0) {
			components.push(textDisplay(`**Attachments:**\n${attachmentNotes.join("\n")}`));
		}
		if (components.length === 0) return undefined;
		fitTextDisplays(components, primaryTextDisplay);

		return {
			flags: InteractionFlags.IsComponentsV2,
			components: [
				{
					type: ComponentType.Container,
					accent_color: message.source === "devin" ? DEVIN_ACCENT_COLOR : 0x99aab5,
					components,
				},
			],
			files,
			allowedMentions: { parse: [] },
		};
	}

	private async resolveDecisionInput(sessionId: string, input: string): Promise<string> {
		const parts = input.split("\n");
		const resolved = await Promise.all(parts.map((part) => this.resolveDecisionValue(sessionId, part)));
		return resolved.filter((part): part is string => Boolean(part)).join("\n");
	}

	private async resolveDecisionValue(sessionId: string, value: string | undefined): Promise<string | undefined> {
		if (!value) return undefined;
		const indexMatch = /^(\d{1,2}):/.exec(value);
		if (!indexMatch) return value;
		const state = await this.store.get(normaliseSessionId(sessionId));
		return state?.decisionOptions?.[Number(indexMatch[1])] ?? decodeDecisionSelectValue(value);
	}

	private async assertCanUseSession(sessionId: string, userId?: string): Promise<void> {
		const state = await this.requireState(sessionId);
		if (state.ownerUserId && state.ownerUserId !== userId) {
			throw new Error(`[DevinDiscordBridge] Discord user is not allowed to control ${sessionId}`);
		}
	}

	private async requireState(sessionId: string): Promise<DevinBridgeState> {
		const state = await this.store.get(sessionId);
		if (!state) {
			throw new Error(`[DevinDiscordBridge] no Discord message is attached to ${sessionId}`);
		}
		return state;
	}
}

export function renderDevinSession(
	session: DevinSession,
	messages: readonly DevinSessionMessage[],
	decision: DevinDecision | null = latestDevinDecision(messages),
): BaseDiscordMessageOptions {
	const status = session.status_detail ?? session.status;
	const title = session.title || "Devin session";
	const pullRequests = session.pull_requests.map((pr) => pr.pr_url);

	const blocks: APITextDisplayComponent[] = [
		textDisplay(`## ${truncatePlainText(title, 100)}\n\`${status}\``),
	];
	if (decision) {
		blocks.push(textDisplay(`**Devin asks:** ${truncatePlainText(decision.question, 180)}`));
	}
	if (pullRequests.length > 0) {
		blocks.push(textDisplay(`**PRs:** ${pullRequests.map((url) => `<${url}>`).join(" · ")}`));
	}

	const waiting = session.status_detail === "waiting_for_user" || decision !== null;
	const container: APIContainerComponent = {
		type: ComponentType.Container,
		accent_color: waiting ? DEVIN_WAITING_ACCENT_COLOR : DEVIN_ACCENT_COLOR,
		components: [
			...blocks,
			{ type: ComponentType.Separator, spacing: SeparatorSpacingSize.Small },
			...buildDevinSessionComponents(session.session_id, session.url, decision, { answer: waiting }),
		],
	};

	return {
		flags: InteractionFlags.IsComponentsV2,
		components: [container],
		allowedMentions: { parse: [] },
	};
}

export function buildDevinSessionComponents(
	sessionId: string,
	sessionUrl: string,
	decision?: DevinDecision | null,
	options: { answer?: boolean } = {},
): MessageMiniActionRow[] {
	const id = normaliseSessionId(sessionId);
	const rows: MessageMiniActionRow[] = [
		{
			type: ComponentType.ActionRow,
			components: [
				linkButton("Open in Devin", sessionUrl),
				button(decision || options.answer ? "Answer" : "Reply", ButtonStyle.Primary, devinComponentCustomId("r", id)),
				button("Refresh", ButtonStyle.Secondary, devinComponentCustomId("rf", id)),
				button("Stop", ButtonStyle.Danger, devinComponentCustomId("x", id)),
			],
		},
	];

	if (decision && isYesNoDecision(decision)) {
		rows.push({
			type: ComponentType.ActionRow,
			components: [
				button("Yes", ButtonStyle.Success, devinComponentCustomId("dy", id)),
				button("No", ButtonStyle.Danger, devinComponentCustomId("dn", id)),
			],
		});
	} else if (decision && decision.options.length >= 2) {
		rows.push({
			type: ComponentType.ActionRow,
			components: [
				{
					type: ComponentType.StringSelect,
					custom_id: devinComponentCustomId("ds", id),
					placeholder: "Choose an answer for Devin",
					min_values: 1,
					max_values: decision.multiSelect ? Math.min(decision.options.length, 25) : 1,
					options: decisionOptionsForDiscord(decision.options),
				},
			],
		});
	}

	return rows;
}

export function buildDevinReplyModal(
	sessionId: string,
	decisionOptions: readonly string[] = [],
	options: { multiSelect?: boolean } = {},
): APIModalInteractionResponseCallbackData {
	const components: APIModalInteractionResponseCallbackData["components"] = [];

	if (decisionOptions.length > 0) {
		const discordOptions = decisionOptionsForDiscord(decisionOptions);
		const input = options.multiSelect && decisionOptions.length <= 10
			? {
				type: ComponentType.CheckboxGroup,
				custom_id: "decision",
				required: false,
				min_values: 0,
				max_values: Math.min(decisionOptions.length, 10),
				options: discordOptions,
			}
			: decisionOptions.length <= 10
				? {
					type: ComponentType.RadioGroup,
					custom_id: "decision",
					required: false,
					options: discordOptions,
				}
				: {
					type: ComponentType.StringSelect,
					custom_id: "decision",
					placeholder: "Choose an answer for Devin",
					min_values: 0,
					max_values: 1,
					required: false,
					options: discordOptions,
				};
		components.push({
			type: ComponentType.Label,
			label: "Devin's question",
			description: options.multiSelect
				? "Check every answer that applies, write your own below, or both"
				: "Pick an answer, write your own below, or both",
			component: input,
		} as never);
	}

	components.push(
		{
			type: ComponentType.Label,
			label: "Message",
			description: "Sent to the Devin session",
			component: {
				type: ComponentType.TextInput,
				custom_id: "reply",
				style: TextInputStyle.Paragraph,
				required: false,
				max_length: 4000,
				placeholder: "Tell Devin what to do next",
			},
		} as never,
		{
			type: ComponentType.Label,
			label: "Attachments",
			description: "Files are uploaded to the Devin session",
			component: {
				type: ComponentType.FileUpload,
				custom_id: "files",
				required: false,
				min_values: 0,
				max_values: 3,
			},
		} as never,
	);

	return {
		custom_id: devinComponentCustomId("rm", normaliseSessionId(sessionId)),
		title: "Reply to Devin",
		components,
	};
}

export function parseDevinComponentCustomId(customId: string): DevinComponentAction | undefined {
	const [prefix, action, sessionId] = customId.split(":");
	if (prefix !== DEVIN_CUSTOM_ID_PREFIX || !sessionId) return undefined;
	const id = normaliseSessionId(sessionId);
	switch (action) {
		case "r":
			return { type: "reply", sessionId: id };
		case "rf":
			return { type: "refresh", sessionId: id };
		case "x":
			return { type: "stop", sessionId: id };
		case "dy":
			return { type: "decision-yes", sessionId: id };
		case "dn":
			return { type: "decision-no", sessionId: id };
		case "ds":
			return { type: "decision-select", sessionId: id };
		default:
			return undefined;
	}
}

export function parseDevinReplyModalCustomId(customId: string): string | undefined {
	const [prefix, action, sessionId] = customId.split(":");
	return prefix === DEVIN_CUSTOM_ID_PREFIX && action === "rm" && sessionId
		? normaliseSessionId(sessionId)
		: undefined;
}

export function latestDevinDecision(messages: readonly DevinSessionMessage[]): DevinDecision | null {
	const latestDevinMessage = [...messages].reverse().find((message) => message.source === "devin");
	return latestDevinMessage ? extractDevinDecision(latestDevinMessage.message) : null;
}

export function extractDevinDecision(message: string): DevinDecision | null {
	const lines = message.split(/\r?\n/).map((line) => line.trim());

	for (let index = 0; index < lines.length; index += 1) {
		const firstOption = parseDecisionOptionLine(lines[index]);
		if (!firstOption) continue;
		const question = nearestQuestionBefore(lines, index);
		if (!question) continue;

		const options = [firstOption];
		for (let optionIndex = index + 1; optionIndex < lines.length; optionIndex += 1) {
			if (!lines[optionIndex]) continue;
			const option = parseDecisionOptionLine(lines[optionIndex]);
			if (!option) break;
			options.push(option);
		}

		if (options.length >= 2 && options.length <= 25) {
			return {
				question,
				options: uniqueStrings(options).slice(0, 25),
				...(isMultiSelectQuestion(question) ? { multiSelect: true } : {}),
			};
		}
	}

	const question = lastQuestion(lines);
	if (question && isYesNoQuestion(question)) {
		return { question, options: ["Yes", "No"] };
	}
	return null;
}

function devinComponentCustomId(action: string, sessionId: string): string {
	return `${DEVIN_CUSTOM_ID_PREFIX}:${action}:${sessionId}`;
}

function normaliseSessionId(sessionId: string): string {
	return sessionId.startsWith("devin-") ? sessionId : `devin-${sessionId}`;
}

function button(
	label: string,
	style: ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger,
	customId: string,
): APIButtonComponent {
	return {
		type: ComponentType.Button,
		style,
		label: truncatePlainText(label, MAX_COMPONENT_LABEL_LENGTH),
		custom_id: customId,
	};
}

function textDisplay(content: string): APITextDisplayComponent {
	return { type: ComponentType.TextDisplay, content };
}

function linkButton(label: string, url: string): APIButtonComponent {
	return {
		type: ComponentType.Button,
		style: ButtonStyle.Link,
		label,
		url,
	};
}

export function parseDevinMessageContent(message: string): ParsedDevinMessageContent {
	const attachments: DevinMessageAttachment[] = [];
	const textLines: string[] = [];

	for (const line of message.split(/\r?\n/)) {
		const match = /^\s*ATTACHMENT:\s*(.+?)\s*$/.exec(line);
		if (!match) {
			textLines.push(line);
			continue;
		}
		const attachment = parseDevinAttachmentPayload(match[1]);
		if (attachment && !attachments.some((existing) => existing.url === attachment.url)) {
			attachments.push(attachment);
		}
	}

	return { text: textLines.join("\n").trim(), attachments };
}

function parseDevinAttachmentPayload(payload: string): DevinMessageAttachment | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		parsed = undefined;
	}

	let url: string | undefined;
	let metadata: Record<string, unknown> = {};
	if (typeof parsed === "string") {
		url = parsed;
	} else if (parsed && typeof parsed === "object") {
		metadata = parsed as Record<string, unknown>;
		if (typeof metadata.url === "string") url = metadata.url;
	} else {
		for (const key of ["fileSize", "width", "height"] as const) {
			const value = new RegExp(`"${key}":(\\d+)`).exec(payload)?.[1];
			if (value) metadata[key] = Number(value);
		}
	}
	if (!url) {
		url = /https?:\/\/[^\s"'}]+/.exec(payload)?.[0];
	}
	if (!url) return undefined;
	url = url.replace(/[),.;]+$/, "");
	try {
		new URL(url);
	} catch {
		return undefined;
	}

	return {
		url,
		...(typeof metadata.fileSize === "number" ? { fileSize: metadata.fileSize } : {}),
		...(typeof metadata.width === "number" ? { width: metadata.width } : {}),
		...(typeof metadata.height === "number" ? { height: metadata.height } : {}),
	};
}

function normaliseDevinMarkdown(value: string): string {
	return value
		.replace(/<ref_(?:file|snippet)\b([^>]*)\/?>(?:<\/ref_(?:file|snippet)>)?/g, (_match, attributes: string) => {
			const file = /file="([^"]+)"/.exec(attributes)?.[1];
			if (!file) return "";
			const lines = /lines="([^"]+)"/.exec(attributes)?.[1];
			const shortPath = file.replace(/^\/(?:Users\/devin|home\/ubuntu)\/repos\/[^/]+\//, "");
			return `\`${shortPath}${lines ? `:${lines}` : ""}\``;
		})
		.replace(/<!--[\s\S]*?-->/g, "")
		.trim();
}

function discordAttachmentFilename(url: string, index: number): string {
	let basename = "attachment";
	try {
		basename = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? basename);
	} catch {
		// Keep the fallback filename.
	}
	basename = basename
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^[_-]+/, "")
		.replace(/-{2,}/g, "-")
		.replace(/[.-]+$/, "") || "attachment";
	const extension = /\.[^./\s]{1,12}$/.exec(basename)?.[0] ?? "";
	const stem = extension ? basename.slice(0, -extension.length) : basename;
	const maxStemLength = Math.max(1, 88 - `devin-${index + 1}-`.length - extension.length);
	return `devin-${index + 1}-${truncatePlainText(stem, maxStemLength).replace(/…$/, "")}${extension}`;
}

function attachmentMarkdownLink(url: string, filename: string): string {
	const label = filename.replace(/^devin-\d+-/, "");
	return `[${label}](<${url}>)`;
}

function isDiscordMediaFilename(filename: string): boolean {
	return /\.(png|jpe?g|gif|webp|avif|mp4|webm|mov)$/i.test(filename);
}

function fitTextDisplays(components: APIContainerComponent["components"], primary?: APITextDisplayComponent): void {
	const textComponents = components.flatMap((component) => {
		if (component.type === ComponentType.TextDisplay) return [component];
		if (component.type === ComponentType.Collapsible) {
			return component.items.flatMap((item) =>
				item.components.filter((child): child is APITextDisplayComponent => child.type === ComponentType.TextDisplay),
			);
		}
		return [];
	});
	const totalLength = textComponents.reduce((total, component) => total + component.content.length, 0);
	const excess = totalLength - MAX_COMPONENTS_TEXT_LENGTH;
	if (excess <= 0 || textComponents.length === 0) return;

	const first = primary && textComponents.includes(primary) ? primary : textComponents[0];
	const targetLength = Math.max(0, first.content.length - excess - 2);
	first.content = `${first.content.slice(0, targetLength).trimEnd()}\n…`;
}

function shouldCollapseMirroredText(text: string): boolean {
	return text.length > COLLAPSE_MIRROR_TEXT_LENGTH || text.split(/\r?\n/).length > COLLAPSE_MIRROR_LINE_COUNT;
}

function collapsibleLabel(text: string, fallback: string): string {
	const firstLine = text.split(/\r?\n/).map((line) => stripMarkdown(line)).find(Boolean);
	return truncatePlainText(firstLine || fallback, 100) || fallback;
}

function decisionOptionsForDiscord(options: readonly string[]): Array<{ label: string; value: string }> {
	return options.slice(0, 25).map((option, index) => {
		const label = truncatePlainText(stripMarkdown(option), MAX_SELECT_TEXT_LENGTH);
		return {
			label,
			value: `${index}:${truncatePlainText(stripMarkdown(option), MAX_SELECT_TEXT_LENGTH - 3)}`,
		};
	});
}

function parseDecisionOptionLine(line: string): string | undefined {
	const match = /^(?:\d{1,2}[.)]|[-*•]|[A-E][.)])\s+(.{2,160})$/.exec(line);
	return match?.[1] ? stripMarkdown(match[1]).trim() : undefined;
}

function decodeDecisionSelectValue(value: string | undefined): string | undefined {
	return value?.replace(/^\d{1,2}:/, "");
}

function nearestQuestionBefore(lines: readonly string[], beforeIndex: number): string | undefined {
	for (let index = beforeIndex - 1; index >= 0; index -= 1) {
		const line = questionText(lines[index]);
		if (!line) continue;
		if (line.includes("?")) return truncatePlainText(line, 240);
		return undefined;
	}
	return undefined;
}

function lastQuestion(lines: readonly string[]): string | undefined {
	return [...lines].reverse().map((line) => questionText(line)).find((line) => line.includes("?"));
}

function questionText(line: string): string {
	return stripMarkdown(line)
		.replace(/https?:\/\/\S+/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function isMultiSelectQuestion(question: string): boolean {
	return /\b(select|choose|check|pick)\b[\s\S]{0,40}\b(all that apply|multiple|one or more|any)\b/i.test(question);
}

function isYesNoQuestion(question: string): boolean {
	return /^(should|would|do|does|did|can|could|is|are|was|were|will|may)\b/i.test(question.trim());
}

function isYesNoDecision(decision: DevinDecision): boolean {
	return decision.options.length === 2 && decision.options.every((option) => /^(yes|no)$/i.test(option));
}

function stripMarkdown(value: string): string {
	return value
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
		.replace(/[*_~#]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function truncatePlainText(value: string, maxLength: number): string {
	if (value.length <= maxLength) return value;
	return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function truncateDiscordContent(value: string): string {
	return truncatePlainText(value, MAX_DISCORD_CONTENT_LENGTH);
}

function uniqueStrings(values: readonly string[]): string[] {
	return [...new Set(values)];
}

function hashDiscordPayload(payload: BaseDiscordMessageOptions): string {
	return JSON.stringify(payload);
}
