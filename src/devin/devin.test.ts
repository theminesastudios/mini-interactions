import assert from "node:assert/strict";
import { test } from "node:test";

import { ComponentType } from "discord-api-types/v10";

import { DiscordRestClient } from "../core/http/DiscordRestClient.js";
import {
	DEVIN_FREE_CLOUD_MODE,
	DevinClient,
	DevinPaidSessionRefusalError,
	type DevinSession,
	type DevinSessionMessage,
} from "./DevinClient.js";
import {
	DevinDiscordBridge,
	MemoryDevinBridgeStore,
	buildDevinReplyModal,
	buildDevinSessionComponents,
	extractDevinDecision,
	parseDevinComponentCustomId,
	parseDevinMessageContent,
	parseDevinReplyModalCustomId,
} from "./DevinDiscordBridge.js";

type CapturedCall = {
	url: string;
	method: string;
	body?: unknown;
	authorization?: string | null;
};

function session(overrides: Partial<DevinSession> = {}): DevinSession {
	return {
		session_id: "devin-abc",
		url: "https://app.devin.ai/sessions/abc",
		status: "running",
		status_detail: "waiting_for_user",
		title: "Bridge test",
		org_id: "org-test",
		created_at: 1,
		updated_at: 2,
		acus_consumed: 0,
		devin_mode: null,
		tags: [],
		pull_requests: [],
		...overrides,
	};
}

function message(messageText: string, source: "devin" | "user" = "devin"): DevinSessionMessage {
	return {
		event_id: `event-${source}-${messageText.length}`,
		source,
		message: messageText,
		created_at: 1,
		username: source === "user" ? "Neo" : null,
	};
}

function fetchRouter(
	handler: (call: CapturedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedCall[] } {
	const calls: CapturedCall[] = [];
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const call: CapturedCall = {
			url: String(url),
			method: init?.method ?? "GET",
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			authorization: headers.get("authorization"),
		};
		calls.push(call);
		return handler(call);
	}) as typeof fetch;
	return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

test("DevinClient creates only the experimental Free cloud mode", async () => {
	const created = session();
	const { fetchImpl, calls } = fetchRouter((call) => {
		assert.equal(call.url, "https://api.devin.ai/v3/organizations/org-test/sessions");
		return json(created);
	});
	const client = new DevinClient({ token: "cog_test", orgId: "org-test", fetch: fetchImpl });

	const result = await client.createFreeCloudSession({
		prompt: "Fix the bug",
		title: "Bug fix",
		repos: ["o/r"],
		createAsUserId: "user-123",
	});

	assert.equal(result.session_id, created.session_id);
	assert.equal(calls[0].authorization, "Bearer cog_test");
	assert.deepEqual(calls[0].body, {
		prompt: "Fix the bug",
		title: "Bug fix",
		devin_mode: DEVIN_FREE_CLOUD_MODE,
		repos: ["o/r"],
		create_as_user_id: "user-123",
	});
});

test("DevinClient terminates and refuses a session that resolves to a billed mode", async () => {
	const billed = session({ devin_mode: "normal" });
	const { fetchImpl, calls } = fetchRouter((call) => {
		if (call.method === "DELETE") return json({ ...billed, status: "exit" });
		return json(billed);
	});
	const client = new DevinClient({ token: "cog_test", orgId: "org-test", fetch: fetchImpl });

	await assert.rejects(
		() => client.createFreeCloudSession({ prompt: "Do work" }),
		(error) => error instanceof DevinPaidSessionRefusalError,
	);
	assert.equal(calls[1].method, "DELETE");
	assert.equal(calls[1].url, "https://api.devin.ai/v3/organizations/org-test/sessions/devin-abc");
});

test("DevinClient pages session messages and posts replies", async () => {
	const first = message("first");
	const second = message("second");
	const { fetchImpl, calls } = fetchRouter((call) => {
		if (call.method === "POST") return json(session());
		const url = new URL(call.url);
		if (url.searchParams.get("after") === "cursor-1") {
			return json({ items: [second], end_cursor: null, has_next_page: false });
		}
		return json({ items: [first], end_cursor: "cursor-1", has_next_page: true });
	});
	const client = new DevinClient({ token: "cog_test", orgId: "org-test", fetch: fetchImpl });

	assert.deepEqual(await client.listAllMessages("abc"), [first, second]);
	await client.sendMessage("abc", "Yes");

	assert.equal(calls[1].url, "https://api.devin.ai/v3/organizations/org-test/sessions/devin-abc/messages?after=cursor-1&first=100");
	assert.equal(calls[2].method, "POST");
	assert.deepEqual(calls[2].body, { message: "Yes" });
});

test("extractDevinDecision reads numbered options and yes-no questions", () => {
	const numbered = extractDevinDecision([
		"I can implement this in two ways. Which one should I use?",
		"1. Use MongoDB",
		"2. Use Cloudflare D1",
	].join("\n"));
	assert.deepEqual(numbered, {
		question: "I can implement this in two ways. Which one should I use?",
		options: ["Use MongoDB", "Use Cloudflare D1"],
	});

	const yesNo = extractDevinDecision("Should I open the PR now?");
	assert.deepEqual(yesNo, { question: "Should I open the PR now?", options: ["Yes", "No"] });
	assert.equal(extractDevinDecision("Here is the update."), null);

	const multi = extractDevinDecision([
		"Which databases should I enable? Select all that apply.",
		"- MongoDB",
		"- Cloudflare D1",
	].join("\n"));
	assert.equal(multi?.multiSelect, true);
});

test("extractDevinDecision ignores report bullets and URL query strings", () => {
	const report = [
		"Packet-backed Ruffle QA passed:",
		"- Flat puppets received Miasma Defense + Cripple.",
		"- Overlapping recasts refreshed rather than stacked.",
		"",
		"Caveat: the QA server is local-only at `http://localhost:8000/web?client=ruffle&sw=0`.",
	].join("\n");

	assert.equal(extractDevinDecision(report), null);
});

test("parseDevinMessageContent extracts attachment metadata without leaking raw markup", () => {
	const parsed = parseDevinMessageContent([
		"Done. Evidence attached.",
		"",
		'ATTACHMENT:{"url":"https://app.devin.ai/attachments/a/evidence.png","fileSize":123,"width":10,"height":20}',
		'ATTACHMENT:"https://app.devin.ai/attachments/b/notes.txt"',
		'ATTACHMENT:{"url":"https://app.devin.ai/attachments/c/truncated.mp4","fileSize":456',
	].join("\n"));

	assert.equal(parsed.text, "Done. Evidence attached.");
	assert.deepEqual(parsed.attachments, [
		{ url: "https://app.devin.ai/attachments/a/evidence.png", fileSize: 123, width: 10, height: 20 },
		{ url: "https://app.devin.ai/attachments/b/notes.txt" },
		{ url: "https://app.devin.ai/attachments/c/truncated.mp4", fileSize: 456 },
	]);
});

test("the reply controls expose quick answers and typed modal inputs", () => {
	const rows = buildDevinSessionComponents("devin-abc", "https://example.com", {
		question: "Should I continue?",
		options: ["Yes", "No"],
	});
	assert.equal(rows.length, 2);
	assert.equal(rows[0].components.length, 4);
	assert.equal(rows[1].components.length, 2);

	const modal = buildDevinReplyModal("devin-abc", ["MongoDB", "D1", "KV"]);
	const labels = modal.components as Array<{ component?: { type: number; custom_id?: string; options?: Array<{ value: string }> } }>;
	const radio = labels.map((label) => label.component).find((component) => component?.type === ComponentType.RadioGroup);
	assert.ok(radio);
	assert.deepEqual(radio?.options?.map((option) => option.value), ["0:MongoDB", "1:D1", "2:KV"]);
	assert.ok(labels.some((label) => label.component?.type === ComponentType.TextInput));
	assert.ok(labels.some((label) => label.component?.type === ComponentType.FileUpload));

	const multiModal = buildDevinReplyModal("devin-abc", ["MongoDB", "D1"], { multiSelect: true });
	const multiLabels = multiModal.components as Array<{ component?: { type: number } }>;
	assert.ok(multiLabels.some((label) => label.component?.type === ComponentType.CheckboxGroup));

	const multiRows = buildDevinSessionComponents("devin-abc", "https://example.com", {
		question: "Which databases? Select all that apply.",
		options: ["MongoDB", "D1"],
		multiSelect: true,
	});
	const directSelect = multiRows[1].components[0] as { max_values?: number };
	assert.equal(directSelect.max_values, 2);

	assert.deepEqual(parseDevinComponentCustomId("dv:ds:devin-abc"), {
		type: "decision-select",
		sessionId: "devin-abc",
	});
	assert.equal(parseDevinReplyModalCustomId(buildDevinReplyModal("devin-abc").custom_id), "devin-abc");
});

test("syncSession renders and edits the attached Discord message once per content change", async () => {
	const devinCalls: CapturedCall[] = [];
	const discordCalls: CapturedCall[] = [];
	const sessionSnapshot = session();
	const messages = [message("Should I continue?")];

	const devinFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const call = {
			url: String(url),
			method: init?.method ?? "GET",
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		devinCalls.push(call);
		if (new URL(call.url).pathname.endsWith("/messages")) return json({ items: messages, end_cursor: null, has_next_page: false });
		return json(sessionSnapshot);
	}) as typeof fetch;

	const discordFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const call = {
			url: String(url),
			method: init?.method ?? "GET",
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		discordCalls.push(call);
		return json({ id: "message-1", channel_id: "channel-1" });
	}) as typeof fetch;

	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: devinFetch }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: discordFetch }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1");

	const firstSync = await bridge.syncSession("devin-abc");
	const secondSync = await bridge.syncSession("devin-abc");

	assert.equal(firstSync.changed, true);
	assert.equal(secondSync.changed, false);
	assert.equal(discordCalls.length, 1);
	assert.equal(discordCalls[0].method, "PATCH");
	assert.equal(discordCalls[0].url, "https://discord.com/api/v10/channels/channel-1/messages/message-1");
	const body = discordCalls[0].body as {
		flags: number;
		components: Array<{ type: number; components: Array<{ type: number; content?: string; components?: unknown[] }> }>;
	};
	assert.equal(body.flags, 32768);
	const container = body.components[0];
	assert.equal(container.type, ComponentType.Container);
	const flat = JSON.stringify(container);
	assert.match(flat, /Devin asks/);
	assert.match(flat, /waiting_for_user/);
	const rows = container.components.filter((component) => component.type === ComponentType.ActionRow);
	assert.equal(rows.length, 2);
	assert.equal((rows[0].components as unknown[]).length, 4);
	assert.equal((rows[1].components as unknown[]).length, 2);
});

test("syncSession mirrors new Devin messages as thread messages and reposts the panel", async () => {
	const discordCalls: CapturedCall[] = [];
	const sessionSnapshot = session();
	const history = [message("Should I continue?")];
	let liveMessages = [...history];

	const devinFetch = (async (url: string | URL | Request) => {
		if (new URL(String(url)).pathname.endsWith("/messages")) {
			return json({ items: liveMessages, end_cursor: null, has_next_page: false });
		}
		return json(sessionSnapshot);
	}) as typeof fetch;
	const discordFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		discordCalls.push({
			url: String(url),
			method: init?.method ?? "GET",
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		});
		return json({ id: `message-${discordCalls.length}`, channel_id: "channel-1" });
	}) as typeof fetch;

	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: devinFetch }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: discordFetch }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1");

	await bridge.syncSession("devin-abc");
	assert.equal(discordCalls.length, 1);
	assert.equal(discordCalls[0].method, "PATCH");

	liveMessages = [...liveMessages, message("Here is the plan.")];
	const sync = await bridge.syncSession("devin-abc");

	assert.equal(sync.state.mirroredCount, 2);
	const mirrorPost = discordCalls[1];
	assert.equal(mirrorPost.method, "POST");
	assert.equal(mirrorPost.url, "https://discord.com/api/v10/channels/channel-1/messages");
	const mirrorBody = mirrorPost.body as {
		flags: number;
		components: Array<{ type: number; components: Array<{ type: number; content?: string }> }>;
	};
	assert.equal(mirrorBody.flags, 32768);
	assert.equal(mirrorBody.components[0].type, ComponentType.Container);
	assert.equal(mirrorBody.components[0].components[0].type, ComponentType.TextDisplay);
	assert.equal(mirrorBody.components[0].components[0].content, "**Devin:**\nHere is the plan.");
	const deletion = discordCalls[2];
	assert.equal(deletion.method, "DELETE");
	assert.match(deletion.url, /messages\/message-1$/);
	const repost = discordCalls[3];
	assert.equal(repost.method, "POST");
	assert.equal((repost.body as { flags: number }).flags, 32768);

	// History existing before bridging is never mirrored.
	const firstSyncCount = discordCalls.length;
	await bridge.syncSession("devin-abc");
	assert.equal(discordCalls.length, firstSyncCount);

	liveMessages = [
		...liveMessages,
		message(`Fixed locally; nothing committed or pushed.\n${"Long verification details. ".repeat(50)}`),
	];
	await bridge.syncSession("devin-abc");
	const collapsedMirror = discordCalls[firstSyncCount].body as {
		components: Array<{
			components: Array<{
				type: number;
				content?: string;
				items?: Array<{ label: string; expanded?: boolean; components: Array<{ type: number; content?: string }> }>;
			}>;
		}>;
	};
	const collapsedChildren = collapsedMirror.components[0].components;
	const collapsible = collapsedChildren.find((component) => component.type === ComponentType.Collapsible);
	assert.equal(collapsedChildren[0].content, "**Devin:**");
	assert.equal(collapsible?.items?.[0].label, "Fixed locally; nothing committed or pushed.");
	assert.equal(collapsible?.items?.[0].expanded, false);
	assert.match(collapsible?.items?.[0].components[0].content ?? "", /Long verification details/);
});

test("syncSession uploads mirrored attachments and renders media/file components", async () => {
	const sessionSnapshot = session();
	const history = [message("history")];
	let liveMessages = [...history];
	const attachmentAuthorizations: Array<string | null> = [];
	const discordMultipart: Array<{ payload: Record<string, unknown>; fileNames: string[] }> = [];

	const devinFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const href = String(url);
		if (href.startsWith("https://api.devin.ai/v3/organizations/org-test/attachments/")) {
			attachmentAuthorizations.push(new Headers(init?.headers).get("authorization"));
			const type = href.endsWith(".png") ? "image/png" : "text/plain";
			return new Response(new Blob(["evidence"], { type }));
		}
		if (new URL(href).pathname.endsWith("/messages")) {
			return json({ items: liveMessages, end_cursor: null, has_next_page: false });
		}
		return json(sessionSnapshot);
	}) as typeof fetch;
	const discordFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		if (init?.body instanceof FormData) {
			const payload = JSON.parse(String(init.body.get("payload_json"))) as Record<string, unknown>;
			const fileNames = [...init.body.keys()].filter((key) => key.startsWith("files[")).map((key) => {
				const value = init.body instanceof FormData ? init.body.get(key) : null;
				return value instanceof File ? value.name : String(value);
			});
			discordMultipart.push({ payload, fileNames });
		}
		return json({ id: `message-${discordMultipart.length}`, channel_id: "channel-1" });
	}) as typeof fetch;

	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: devinFetch }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: discordFetch }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1");
	await bridge.syncSession("devin-abc");

	liveMessages = [
		...liveMessages,
		message([
			'Done: <ref_snippet file="/Users/devin/repos/private-dungeon-blitz-r/src/server/test.ts" lines="1-2"/>.',
			'ATTACHMENT:{"url":"https://app.devin.ai/attachments/a/shot.png","fileSize":8,"width":10,"height":10}',
			'ATTACHMENT:{"url":"https://app.devin.ai/attachments/b/notes.txt","fileSize":8}',
		].join("\n")),
	];
	await bridge.syncSession("devin-abc");

	assert.equal(attachmentAuthorizations.length, 2);
	assert.ok(attachmentAuthorizations.every((authorization) => authorization === "Bearer cog_test"));
	assert.equal(discordMultipart.length, 1);
	assert.deepEqual(discordMultipart[0].fileNames, ["devin-1-shot.png", "devin-2-notes.txt"]);
	const container = (discordMultipart[0].payload.components as Array<{ components: Array<{ type: number }> }>)[0];
	assert.ok(container.components.some((component) => component.type === ComponentType.MediaGallery));
	assert.ok(container.components.some((component) => component.type === ComponentType.File));
	const serialized = JSON.stringify(discordMultipart[0].payload);
	assert.match(serialized, /`src\/server\/test\.ts:1-2`/);
	assert.doesNotMatch(serialized, /ATTACHMENT:/);
	assert.doesNotMatch(serialized, /ref_snippet/);
});

test("session controls reject Discord users other than the recorded owner", async () => {
	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: async () => json(session()) }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: async () => json({}) }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1", "owner-user");

	await assert.rejects(
		() => bridge.handleComponent("dv:rf:devin-abc", [], "other-user"),
		/Discord user is not allowed/,
	);
});

test("handleComponent forwards select-menu decisions to Devin", async () => {
	const sentMessages: string[] = [];
	const devinFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "POST") {
			const body = JSON.parse(String(init.body)) as { message: string };
			sentMessages.push(body.message);
			return json(session());
		}
		if (new URL(String(url)).pathname.endsWith("/messages")) return json({ items: [], end_cursor: null, has_next_page: false });
		return json(session());
	}) as typeof fetch;
	const discordFetch = (async () => json({ id: "message-1", channel_id: "channel-1" })) as typeof fetch;
	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: devinFetch }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: discordFetch }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1");

	const result = await bridge.handleComponent("dv:ds:devin-abc", ["1:Cloudflare D1"]);
	await bridge.handleComponent("dv:ds:devin-abc", ["0:MongoDB", "1:Cloudflare D1"]);

	assert.equal(result.handled, true);
	assert.deepEqual(sentMessages, ["Cloudflare D1", "MongoDB\nCloudflare D1"]);
});

test("handleReplyModal uploads Discord attachments to Devin and links them in the message", async () => {
	const sent: Array<{ message: string; attachment_urls?: string[] }> = [];
	const uploads: string[] = [];
	const devinFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const pathname = new URL(String(url)).pathname;
		if (init?.body instanceof FormData) {
			uploads.push(pathname);
			return json({ attachment_id: "att-1", name: "spec.txt", url: "https://files.devin.ai/att-1" });
		}
		if (init?.method === "POST" && pathname.endsWith("/messages")) {
			sent.push(JSON.parse(String(init.body)) as { message: string; attachment_urls?: string[] });
			return json(session());
		}
		if (pathname.endsWith("/messages")) return json({ items: [], end_cursor: null, has_next_page: false });
		return json(session());
	}) as typeof fetch;
	const discordFetch = (async () => json({ id: "message-1", channel_id: "channel-1" })) as typeof fetch;
	const bridge = new DevinDiscordBridge({
		devin: new DevinClient({ token: "cog_test", orgId: "org-test", fetch: devinFetch }),
		discord: new DiscordRestClient({ token: "discord", applicationId: "app", fetchImplementation: discordFetch }),
		store: new MemoryDevinBridgeStore(),
	});
	await bridge.attachSession("devin-abc", "channel-1", "message-1");

	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response(new Blob(["file-contents"]))) as typeof fetch;
	try {
		await bridge.handleReplyModal("dv:rm:devin-abc", {
			text: "here is the spec",
			decision: "Option A",
			files: [{ url: "https://cdn.discordapp.com/attachments/x/spec.txt", filename: "spec.txt" }],
		});
	} finally {
		globalThis.fetch = originalFetch;
	}

	assert.equal(uploads.length, 1);
	assert.match(uploads[0], /\/attachments$/);
	assert.deepEqual(sent, [
		{ message: "Option A\nhere is the spec", attachment_urls: ["https://files.devin.ai/att-1"] },
	]);
});
