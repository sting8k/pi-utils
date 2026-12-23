/**
 * Glue tests: register the real extensions against a fake ExtensionAPI and
 * exercise the tool execute paths end-to-end (real rg, real shell — no pi).
 *
 * PI_CODING_AGENT_DIR is redirected to a temp dir so getAgentDir() (settings
 * scaffold, rg fallback) never touches the real ~/.pi/agent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS } from "../src/common/settings.ts";

interface Captured {
	tools: Array<
		Record<string, unknown> & {
			name: string;
			execute: (
				id: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<unknown>;
		}
	>;
	commands: Array<{
		name: string;
		handler: (args: string, ctx: unknown) => Promise<void>;
	}>;
	messages: Array<{
		message: Record<string, unknown>;
		options: Record<string, unknown> | undefined;
	}>;
	handlers: Map<
		string,
		Array<(event: unknown, ctx: unknown) => Promise<unknown>>
	>;
}

function fakePi(): { api: ExtensionAPI; captured: Captured } {
	const captured: Captured = {
		tools: [],
		commands: [],
		messages: [],
		handlers: new Map(),
	};
	const api = {
		registerTool: (tool: never) => captured.tools.push(tool),
		registerCommand: (name: string, options: { handler: never }) =>
			captured.commands.push({ name, handler: options.handler }),
		on: (
			event: string,
			handler: (event: unknown, ctx: unknown) => Promise<unknown>,
		) => {
			const list = captured.handlers.get(event) ?? [];
			list.push(handler);
			captured.handlers.set(event, list);
		},
		sendMessage: (
			message: Record<string, unknown>,
			options?: Record<string, unknown>,
		) => captured.messages.push({ message, options }),
	};
	return { api: api as unknown as ExtensionAPI, captured };
}

function fakeCtx(
	cwd: string,
	hasUI = false,
	idle = true,
	branch: unknown[] = [],
): ExtensionContext {
	return {
		cwd,
		hasUI,
		isIdle: () => idle,
		ui: { notify: () => {}, setWidget: () => {} },
		sessionManager: {
			getSessionId: () => process.env.PI_SESSION_ID ?? "glue-test",
			getBranch: () => branch,
		},
	} as unknown as ExtensionContext;
}

/**
 * Wait until the named jobs have left "running" by reading the sidecars the
 * registry persists. A fixed sleep flakes under full-suite load, and polling
 * shell_status is not an option here: collecting a job marks it delivered,
 * which is exactly what these tests are measuring.
 */
async function waitFinished(ids: string[], timeoutMs = 10_000): Promise<void> {
	// Session-scoped registry dir for PI_SESSION_ID set in beforeAll.
	const regDir = join(tmpdir(), "pi-utils-shell-bg", "pi-utils-tests");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const settled = ids.every((id) => {
			try {
				const raw = readFileSync(join(regDir, `${id}.json`), "utf8");
				return (JSON.parse(raw) as { status: string }).status !== "running";
			} catch {
				return false;
			}
		});
		if (settled) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`jobs still running after ${timeoutMs}ms: ${ids.join(", ")}`);
}

/** The job id from a backgrounded bash result ("bg-7 started in the ..."). */
function jobId(result: unknown): string {
	const text = String(
		(result as { content: Array<{ text: string }> }).content[0]?.text ?? "",
	);
	const id = /\b(bg-\d+)\b/.exec(text)?.[1];
	if (!id) throw new Error(`no job id in result: ${text}`);
	return id;
}

let agentDir = "";
let root = "";

beforeAll(async () => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-utils-agentdir-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// Explicit baseline settings so the glue tests do not depend on defaults.
	writeFileSync(
		join(agentDir, "pi-utils.json"),
		JSON.stringify({ fsSearch: {}, shellBg: {}, disabledTools: [] }),
	);
	process.env.PI_SESSION_ID = "pi-utils-tests";
	// Never import the real droid-styling here: pin an unresolvable module so
	// session_start's loadDroidRenderers() fails fast (default-rendering path).
	process.env.PI_UTILS_DROID_MODULE = "./__pi_utils_no_droid__.ts";
	root = mkdtempSync(join(tmpdir(), "pi-utils-glue-"));
	writeFileSync(join(root, "readme.md"), "# glue\nkeyword-glue here\n");
});
afterAll(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.PI_SESSION_ID;
	delete process.env.PI_UTILS_DROID_MODULE;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
});

async function startSession(
	captured: Captured,
	ctx: ExtensionContext,
): Promise<void> {
	for (const handler of captured.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, ctx);
	}
}

describe("shell-bg glue", () => {
	test("registers bash (override), shell_status, shell_kill, /shell-bg", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		expect(captured.tools.map((t) => t.name).sort()).toEqual([
			"bash",
			"shell_kill",
			"shell_status",
		]);
		expect(captured.commands.map((c) => c.name)).toEqual(["shell-bg"]);
	});

	test("foreground bash runs and returns exit code with output", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const result = (await bash.execute(
			"t3",
			{ command: "echo foreground-ok" },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			isError?: boolean;
		};
		expect(result.isError).toBe(false);
		expect(result.content[0]?.text).toContain("exit 0");
		expect(result.content[0]?.text).toContain("foreground-ok");
	});

	test("background:true returns an id immediately; shell_status collects it", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		const status = captured.tools.find((t) => t.name === "shell_status");
		if (!bash || !status) throw new Error("tools missing");

		const started = (await bash.execute(
			"t4",
			{ command: "echo bg-ok", background: true },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			details: { id?: string };
		};
		const id = started.details.id;
		expect(typeof id).toBe("string");
		expect(started.content[0]?.text).toContain("started in the background");

		// Headless ctx: message says polling is required.
		expect(started.content[0]?.text).toContain("Headless run");

		// Give the detached echo a moment to finish, then collect.
		await new Promise((resolve) => setTimeout(resolve, 700));
		const collected = (await status.execute(
			"t5",
			{ id },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			details: { status?: string };
		};
		expect(collected.details.status).not.toBe("running");
		expect(collected.content[0]?.text).toContain("bg-ok");
	});

	test("timeout kills the process and reports an error", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const result = (await bash.execute(
			"t6",
			{ command: "sleep 30", timeout: 1 },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			isError?: boolean;
		};
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("Killed");
	});

	test("finished background job is delivered exactly once", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const started = await bash.execute(
			"t7",
			{ command: "echo delivered-once", background: true },
			undefined,
			undefined,
			fakeCtx(root),
		);
		await waitFinished([jobId(started)]);
		// The exit handler delivers on its own microtask after the sidecar write.
		await new Promise((resolve) => setTimeout(resolve, 50));
		const deliveries = captured.messages.filter(
			(m) => m.message.customType === "pi-utils-shell-bg-result",
		);
		expect(deliveries.length).toBe(1);
		expect(String(deliveries[0]?.message.content)).toContain("delivered-once");
		expect(deliveries[0]?.options).toEqual({
			deliverAs: "followUp",
			triggerTurn: true,
		});
	});

	test("foreground jobs are never delivered at agent_settled", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		// Plain foreground run: its output was the tool result already. It stays
		// in the registry finished-and-undelivered forever, and must not be
		// swept into a delivery when the run settles.
		await bash.execute(
			"t7-fg",
			{ command: "echo foreground-only" },
			undefined,
			undefined,
			fakeCtx(root),
		);
		for (const handler of captured.handlers.get("agent_settled") ?? []) {
			await handler({ type: "agent_settled" }, fakeCtx(root));
		}
		expect(
			captured.messages.filter(
				(m) => m.message.customType === "pi-utils-shell-bg-result",
			).length,
		).toBe(0);
	});

	test("jobs finishing mid-run wait and ship together at agent_settled", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const busy = fakeCtx(root, false, false);
		// Launched first (lower id) but finishes last, so the batch order can
		// only come out right by sorting on completion — and two instant
		// commands would finish within the same millisecond, making any order
		// assertion a coin flip.
		const commands = [
			{ tag: "batch-late", command: "sleep 0.4; echo batch-late" },
			{ tag: "batch-early", command: "echo batch-early" },
		];
		const ids: string[] = [];
		for (const { tag, command } of commands) {
			ids.push(
				jobId(
					await bash.execute(
						`t7-${tag}`,
						{ command, background: true },
						undefined,
						undefined,
						busy,
					),
				),
			);
		}
		await waitFinished(ids);
		const isDelivery = (m: Captured["messages"][number]) =>
			m.message.customType === "pi-utils-shell-bg-result";
		expect(captured.messages.filter(isDelivery).length).toBe(0);
		for (const handler of captured.handlers.get("agent_settled") ?? []) {
			await handler({ type: "agent_settled" }, busy);
		}
		const deliveries = captured.messages.filter(isDelivery);
		expect(deliveries.length).toBe(1);
		const content = String(deliveries[0]?.message.content);
		expect(content).toContain("batch-early");
		expect(content).toContain("batch-late");
		// Oldest finish first — the later-finishing job has the lower id, so id
		// order would put them the other way round.
		expect(content.indexOf("batch-early")).toBeLessThan(
			content.indexOf("batch-late"),
		);
		// Settling again with nothing new delivers nothing.
		for (const handler of captured.handlers.get("agent_settled") ?? []) {
			await handler({ type: "agent_settled" }, busy);
		}
		expect(captured.messages.filter(isDelivery).length).toBe(1);
	});

	test("pure search command routes to the fs-search core (US-001)", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const result = (await bash.execute(
			"t8",
			{ command: "rg keyword-glue" },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			details: Record<string, unknown>;
		};
		expect(result.content[0]?.text).toContain(
			"[fs-search] bash routed to grep semantics",
		);
		expect(result.content[0]?.text).toContain("readme.md:2: keyword-glue here");
		expect(result.details).toMatchObject({
			routed: true,
			kind: "grep",
			matchCount: 1,
		});
	});

	test("background, timeout, and non-search commands never route", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const asText = (r: unknown) =>
			(r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
		const asDetails = (r: unknown) =>
			(r as { details: Record<string, unknown> }).details;

		const bg = (await bash.execute(
			"t9",
			{ command: "rg keyword-glue", background: true },
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; details: object };
		expect(asText(bg)).toContain("started in the background");
		expect(asDetails(bg).routed).toBeUndefined();

		const timed = (await bash.execute(
			"t10",
			{ command: "rg keyword-glue", timeout: 5 },
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; details: object };
		expect(asText(timed)).toContain("exit 0");
		expect(asText(timed)).not.toContain("[fs-search]");
		expect(asDetails(timed).routed).toBeUndefined();

		const plain = (await bash.execute(
			"t11",
			{ command: "echo plain-ok" },
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; details: object };
		expect(asText(plain)).toContain("plain-ok");
		expect(asText(plain)).not.toContain("[fs-search]");
		expect(asDetails(plain).routed).toBeUndefined();
	});

	test("wrapper-prefixed search routes via the settings whitelist (A1)", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const bash = captured.tools.find((t) => t.name === "bash");
		if (!bash) throw new Error("bash tool missing");
		const result = (await bash.execute(
			"t12",
			{ command: "rtk rg keyword-glue" },
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			details: Record<string, unknown>;
		};
		expect(result.content[0]?.text).toContain(
			"[fs-search] bash routed to grep semantics",
		);
		expect(result.details).toMatchObject({ routed: true, matchCount: 1 });
	});
});

describe("disabledTools glue (US-002)", () => {
	test("bash disabled → bash/status/kill not registered, widget not wired", async () => {
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify({ disabledTools: ["bash"] }),
		);
		const { api, captured } = fakePi();
		const mod = await import("../extensions/shell-bg.ts");
		mod.default(api);
		let widgetsWired = 0;
		const ctx = {
			cwd: root,
			hasUI: true,
			sessionManager: { getSessionId: () => "us002-glue" },
			ui: {
				notify: () => {},
				setWidget: () => {
					widgetsWired += 1;
				},
			},
		} as unknown as ExtensionContext;
		await startSession(captured, ctx);
		expect(captured.tools).toEqual([]);
		expect(widgetsWired).toBe(0);
		// Commands stay available; only the tools/widget cluster goes.
		expect(captured.commands.map((c) => c.name)).toEqual(["shell-bg"]);
	});
});

describe("edit glue (US-003)", () => {
	test("registers the edit override (script-only schema)", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/edit.ts");
		mod.default(api);
		const edit = captured.tools.find((t) => t.name === "edit");
		expect(edit).toBeTruthy();
		expect(edit?.description).toContain("script");
		// Steering lives in promptGuidelines (6 bullets), not the description.
		expect(edit?.promptGuidelines).toHaveLength(6);
	});

	test('edit is skipped under disabledTools: ["edit"]', async () => {
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify({ disabledTools: ["edit"] }),
		);
		const { api, captured } = fakePi();
		const mod = await import("../extensions/edit.ts");
		mod.default(api);
		expect(captured.tools).toEqual([]);
		// Restore defaults so later reads see a clean settings file.
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify(DEFAULT_SETTINGS),
		);
	});

	test("edit execute: script modifies a file; diff lands in content + details", async () => {
		const target = join(root, "edit-glue.txt");
		writeFileSync(target, "alpha\nbeta\n");
		const { api, captured } = fakePi();
		const mod = await import("../extensions/edit.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const edit = captured.tools.find((t) => t.name === "edit");
		if (!edit) throw new Error("edit tool missing");
		const result = (await edit.execute(
			"e1",
			{
				code: `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(target)}, "alpha\\nBETA\\n");`,
				paths: ["edit-glue.txt"],
				lang: "node",
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as {
			content: Array<{ type: string; text: string }>;
			details: { diff: string; patch: string; filesChanged: string[] };
		};
		expect(result.content[0]?.text).toContain("script edit: 1 file(s) changed");
		expect(result.content[0]?.text).toContain("+ BETA");
		expect(result.details.filesChanged).toEqual(["edit-glue.txt"]);
		expect(result.details.patch).toContain("--- a/edit-glue.txt");
		expect(readFileSync(target, "utf8")).toBe("alpha\nBETA\n");
	});

	test("edit execute: multi-file diff is titled per file; script stdout is shown", async () => {
		const a = join(root, "edit-multi-a.txt");
		const b = join(root, "edit-multi-b.txt");
		writeFileSync(a, "one\n");
		const { api, captured } = fakePi();
		const mod = await import("../extensions/edit.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const edit = captured.tools.find((t) => t.name === "edit");
		if (!edit) throw new Error("edit tool missing");
		const run = async (code: string) =>
			(await edit.execute(
				"e3",
				{ code, paths: ["edit-multi-a.txt", "edit-multi-b.txt"], lang: "node" },
				undefined,
				undefined,
				fakeCtx(root),
			)) as { content: Array<{ type: string; text: string }> };

		const changed = await run(
			`const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(a)}, "ONE\\n");\nfs.writeFileSync(${JSON.stringify(b)}, "new\\n");\nconsole.log("replaced 1");`,
		);
		const text = changed.content[0]?.text ?? "";
		expect(text).toContain("── edit-multi-a.txt ──");
		expect(text).toContain("── edit-multi-b.txt (created) ──");
		expect(text).toContain("stdout:\nreplaced 1");
		expect(text.indexOf("stdout:")).toBeLessThan(
			text.indexOf("── edit-multi-a.txt"),
		);

		const noop = await run(`console.log("0 matches for foo");`);
		expect(noop.content[0]?.text).toContain("no declared file changed");
		expect(noop.content[0]?.text).toContain("0 matches for foo");
	});

	test("edit execute: stray structured field is a hard error naming the fix", async () => {
		const { api, captured } = fakePi();
		const mod = await import("../extensions/edit.ts");
		mod.default(api);
		const edit = captured.tools.find((t) => t.name === "edit");
		if (!edit) throw new Error("edit tool missing");
		try {
			await edit.execute(
				"e2",
				{ code: "print(1)", paths: ["x.txt"], path: "x.txt" },
				undefined,
				undefined,
				fakeCtx(root),
			);
			expect.unreachable();
		} catch (err) {
			expect(String(err)).toContain('"path" is not a field');
		}
	});
});

describe("skill_write glue (US-004)", () => {
	// DEFAULT_SETTINGS (restored by the edit-glue tests) ships skill_write
	// disabled — the layer is opt-in; these tests opt in explicitly.
	function enableSkillWrite(): void {
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify({ disabledTools: [] }),
		);
	}

	const SKILL_CONTENT = (name: string) =>
		`---\nname: ${name}\ndescription: use when glue testing\n---\n\n# ${name}\n\nRules with why.\n`;

	test("registers skill_write", async () => {
		enableSkillWrite();
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		expect(captured.tools.map((t) => t.name)).toContain("skill_write");
	});

	test('kill-switch: disabledTools ["skill_write"] kills tool + hooks', async () => {
		const tmp = join(root, "kill-agent");
		mkdirSync(tmp, { recursive: true });
		writeFileSync(
			join(tmp, "pi-utils.json"),
			JSON.stringify({ disabledTools: ["skill_write"] }),
		);
		const prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tmp;
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		process.env.PI_CODING_AGENT_DIR = prev;
		expect(captured.tools).toEqual([]);
		const before = captured.handlers.get("before_agent_start") ?? [];
		const native = "pre\n<available_skills></available_skills>\npost";
		for (const handler of before) {
			expect(
				await handler(
					{ type: "before_agent_start", prompt: "", systemPrompt: native },
					fakeCtx(root),
				),
			).toBeUndefined();
		}
	});

	test("before_agent_start: smart transform + rules block; native keeps block byte-identical", async () => {
		enableSkillWrite();
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const before = captured.handlers.get("before_agent_start") ?? [];
		expect(before.length).toBeGreaterThan(0);

		const native = [
			"header",
			"<available_skills>",
			"  <skill>",
			"    <name>glue-skill</name>",
			"    <description>use when glue testing</description>",
			`    <location>${join(agentDir, "skills", "glue-skill", "SKILL.md")}</location>`,
			"  </skill>",
			"</available_skills>",
			"footer",
		].join("\n");
		const result = (await before[0]?.(
			{ type: "before_agent_start", prompt: "", systemPrompt: native },
			fakeCtx(root),
		)) as { systemPrompt: string };
		// One small skill → full catalog: name + description kept.
		expect(result.systemPrompt).toContain(
			'<skill name="glue-skill">use when glue testing',
		);
		expect(result.systemPrompt).toContain("## Skills"); // rules block appended

		// native mode: block passthrough byte-identical, rules still appended.
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify({ disabledTools: [], skills: { index: "native" } }),
		);
		const { api: api2, captured: captured2 } = fakePi();
		const mod2 = await import("../extensions/skill-write.ts");
		mod2.default(api2);
		await startSession(captured2, fakeCtx(root));
		const before2 = captured2.handlers.get("before_agent_start") ?? [];
		const result2 = (await before2[0]?.(
			{ type: "before_agent_start", prompt: "", systemPrompt: native },
			fakeCtx(root),
		)) as { systemPrompt: string };
		expect(result2.systemPrompt.startsWith(native)).toBe(true);
		expect(result2.systemPrompt).toContain("## Skills");
	});

	test("hint: a reloaded session rebuilds its hinted set from the branch and does not hint again", async () => {
		enableSkillWrite();
		const entry = (name: string, description: string) =>
			`  <skill>\n    <name>${name}</name>\n    <description>${description}</description>\n    <location>${join(agentDir, "skills", "hintcat", name, "SKILL.md")}</location>\n  </skill>`;
		const native = [
			"<available_skills>",
			entry("zebra-quokka-deploy", "Use when a zebra quokka deploy stalls"),
			...Array.from({ length: 20 }, (_, i) =>
				entry(`filler-${i}`, `Use when handling thing ${i}`),
			),
			"</available_skills>",
		].join("\n");
		type Out = { message?: { customType: string; content: string } };
		const turn = async (branch: unknown[]) => {
			const { api, captured } = fakePi();
			const mod = await import("../extensions/skill-write.ts");
			mod.default(api);
			await startSession(captured, fakeCtx(root, false, true, branch));
			const before = captured.handlers.get("before_agent_start") ?? [];
			return (await before[0]?.(
				{
					type: "before_agent_start",
					prompt: "the zebra quokka deploy is stuck",
					systemPrompt: native,
				},
				fakeCtx(root, false, true, branch),
			)) as Out;
		};
		const first = await turn([]);
		expect(first.message?.customType).toBe("skill-hint");
		expect(first.message?.content).toContain("zebra-quokka-deploy/SKILL.md");
		// Reload: the branch holds that hint → no repeat.
		const reloaded = await turn([{ type: "custom_message", ...first.message }]);
		expect(reloaded.message).toBeUndefined();
	});

	test("hint: words repeated across extension prompts are framing; typed prompts neither lose words nor feed that filter", async () => {
		enableSkillWrite();
		const names = [
			"zebra-falcon",
			"quokka-llama-ibis-tapir-lemur-otter",
			"walrus-gecko-heron-bison-moose-panda",
			...Array.from({ length: 20 }, (_, i) => `filler-${i}`),
		];
		const native = `<available_skills>\n${names
			.map(
				(name) =>
					`  <skill>\n    <name>${name}</name>\n    <description>Use when it applies</description>\n    <location>${join(agentDir, "skills", "hintcat", name, "SKILL.md")}</location>\n  </skill>`,
			)
			.join("\n")}\n</available_skills>`;
		// Twice in passing (another skill far outranks it), then as the topic.
		const passing = [
			"quokka llama ibis tapir lemur otter, zebra falcon",
			"walrus gecko heron bison moose panda, zebra falcon",
		];
		const topic = "zebra falcon";
		type Out = { message?: { content: string } };
		const hints = async (turns: Array<[source: string, prompt: string]>) => {
			const { api, captured } = fakePi();
			(await import("../extensions/skill-write.ts")).default(api);
			await startSession(captured, fakeCtx(root));
			const out: boolean[] = [];
			for (const [source, prompt] of turns) {
				await captured.handlers.get("input")?.[0]?.(
					{ type: "input", text: prompt, source },
					fakeCtx(root),
				);
				const result = (await captured.handlers.get(
					"before_agent_start",
				)?.[0]?.(
					{ type: "before_agent_start", prompt, systemPrompt: native },
					fakeCtx(root),
				)) as Out;
				out.push(result.message?.content.includes("zebra-falcon") ?? false);
			}
			return out;
		};
		const session = (early: string, last: string) =>
			hints([
				...passing.map((p): [string, string] => [early, p]),
				[last, topic],
			]);
		expect(await session("interactive", "interactive")).toEqual([
			false,
			false,
			true,
		]);
		expect(await session("extension", "extension")).toEqual([
			false,
			false,
			false,
		]);
		expect(await session("interactive", "extension")).toEqual([
			false,
			false,
			true,
		]);
	});

	test("guard: own create needs no re-read; next session refuses before read, allows after (via handler wiring)", async () => {
		enableSkillWrite();
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const skillWrite = captured.tools.find((t) => t.name === "skill_write");
		if (!skillWrite) throw new Error("skill_write missing");

		const created = (await skillWrite.execute(
			"c1",
			{
				name: "guard-skill",
				action: "create",
				category: "glue-cat",
				new_category: true,
				content: SKILL_CONTENT("guard-skill"),
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(created.isError).toBeUndefined();
		expect(created.content[0]?.text).toContain("skill created:");
		expect(
			readFileSync(
				join(agentDir, "skills", "glue-cat", "guard-skill", "SKILL.md"),
				"utf8",
			),
		).toContain("Rules with why.");

		// The agent wrote it this session: patch straight away (the create
		// reply's merge advice used to hit the guard here).
		const own = (await skillWrite.execute(
			"p-own",
			{
				name: "guard-skill",
				action: "patch",
				old_string: "# guard-skill",
				new_string: "# guard-skill v2",
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(own.isError).toBeUndefined();

		await startSession(captured, fakeCtx(root)); // next session: nothing seen
		const refused = (await skillWrite.execute(
			"p0",
			{
				name: "guard-skill",
				action: "patch",
				old_string: "why.",
				new_string: "why, now.",
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(refused.isError).toBe(true);
		expect(refused.content[0]?.text).toMatch(/Read the skill first: read\(/);

		// Read via the extension's own tool_call/tool_result handlers → seen.
		const callHandlers = captured.handlers.get("tool_call") ?? [];
		const resultHandlers = captured.handlers.get("tool_result") ?? [];
		const skillMd = join(
			agentDir,
			"skills",
			"glue-cat",
			"guard-skill",
			"SKILL.md",
		);
		for (const handler of callHandlers) {
			await handler(
				{
					type: "tool_call",
					toolCallId: "r1",
					toolName: "read",
					input: { path: skillMd },
				},
				fakeCtx(root),
			);
		}
		for (const handler of resultHandlers) {
			await handler(
				{ type: "tool_result", toolCallId: "r1", content: [], isError: false },
				fakeCtx(root),
			);
		}
		// The read also counts for this cwd's core group.
		const usage = JSON.parse(
			readFileSync(join(agentDir, "pi-utils-skill-usage.json"), "utf8"),
		);
		expect(usage.dirs[root]["guard-skill"].score).toBeGreaterThan(0);
		const patched = (await skillWrite.execute(
			"p1",
			{
				name: "guard-skill",
				action: "patch",
				old_string: "why.",
				new_string: "why, now.",
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(patched.isError).toBeUndefined();
		expect(patched.content[0]?.text).toContain("skill patched:");
		expect(readFileSync(skillMd, "utf8")).toContain("why, now.");

		// Delete also clears the skill's usage, through a link to a shared file.
		const usageFile = join(agentDir, "pi-utils-skill-usage.json");
		const shared = join(root, "shared-usage.json");
		const entry = { score: 1, ts: Date.now() };
		writeFileSync(
			shared,
			JSON.stringify({
				skills: { "guard-skill": entry, other: entry },
				dirs: {
					"/w/only": { "guard-skill": entry },
					"/w/both": { "guard-skill": entry, other: entry },
				},
			}),
		);
		rmSync(usageFile);
		symlinkSync(shared, usageFile);
		const deleted = (await skillWrite.execute(
			"d1",
			{ name: "guard-skill", action: "delete" },
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(deleted.isError).toBeUndefined();
		expect(deleted.content[0]?.text).toContain("skill deleted");
		const linked = lstatSync(usageFile).isSymbolicLink();
		rmSync(usageFile);
		expect(linked).toBe(true);
		expect(JSON.parse(readFileSync(shared, "utf8"))).toEqual({
			skills: { other: entry },
			dirs: { "/w/both": { other: entry } },
		});
	});

	test("create lists the nearest existing skills, never itself", async () => {
		enableSkillWrite();
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const skillWrite = captured.tools.find((t) => t.name === "skill_write");
		if (!skillWrite) throw new Error("skill_write missing");
		// Written straight to disk AFTER session start (another session's
		// create): the neighbour scan must see it anyway.
		const existing = join(agentDir, "skills", "glue-cat", "exit-code-gate");
		mkdirSync(existing, { recursive: true });
		writeFileSync(
			join(existing, "SKILL.md"),
			"---\nname: exit-code-gate\ndescription: Use when a test pipe into grep gates a git commit on the exit code\n---\n\nbody\n",
		);
		const created = (await skillWrite.execute(
			"nb1",
			{
				name: "commit-gate-exit-code",
				action: "create",
				category: "glue-cat",
				content:
					"---\nname: commit-gate-exit-code\ndescription: Use when chaining a test and git commit; grep hides the exit code\n---\n\nbody\n",
			},
			undefined,
			undefined,
			fakeCtx(root),
		)) as { content: Array<{ type: string; text: string }>; isError?: boolean };
		expect(created.isError).toBeUndefined();
		const text = created.content[0]?.text ?? "";
		const section = text.slice(text.indexOf("Similar existing skills"));
		expect(text).toContain("Similar existing skills");
		expect(section).toContain("exit-code-gate/SKILL.md");
		expect(section).not.toContain("commit-gate-exit-code/SKILL.md");
	});
	test("move: guard enforced, locate by name, seen entry follows the move", async () => {
		enableSkillWrite();
		const { api, captured } = fakePi();
		const mod = await import("../extensions/skill-write.ts");
		mod.default(api);
		await startSession(captured, fakeCtx(root));
		const skillWrite = captured.tools.find((t) => t.name === "skill_write");
		if (!skillWrite) throw new Error("skill_write missing");
		type Out = { content: Array<{ text: string }>; isError?: boolean };
		const run = (id: string, params: Record<string, unknown>) =>
			skillWrite.execute(
				id,
				params,
				undefined,
				undefined,
				fakeCtx(root),
			) as Promise<Out>;

		const noCategory = await run("m0", {
			name: "mv-skill",
			action: "create",
			content: SKILL_CONTENT("mv-skill"),
		});
		expect(noCategory.isError).toBe(true);
		expect(noCategory.content[0]?.text).toContain("categories: ");

		await run("m1", {
			name: "mv-skill",
			action: "create",
			category: "mv-from",
			new_category: true,
			content: SKILL_CONTENT("mv-skill"),
		});
		const before = join(agentDir, "skills", "mv-from", "mv-skill", "SKILL.md");
		const after = join(agentDir, "skills", "mv-to", "mv-skill", "SKILL.md");

		await startSession(captured, fakeCtx(root)); // next session: nothing seen
		const unread = await run("m2", {
			name: "mv-skill",
			action: "move",
			category: "mv-to",
			new_category: true,
		});
		expect(unread.isError).toBe(true);
		expect(unread.content[0]?.text).toMatch(/Read the skill first/);
		expect(existsSync(before)).toBe(true);

		for (const handler of captured.handlers.get("tool_call") ?? []) {
			await handler(
				{
					type: "tool_call",
					toolCallId: "r1",
					toolName: "read",
					input: { path: before },
				},
				fakeCtx(root),
			);
		}
		for (const handler of captured.handlers.get("tool_result") ?? []) {
			await handler(
				{ type: "tool_result", toolCallId: "r1", content: [], isError: false },
				fakeCtx(root),
			);
		}
		const moved = await run("m3", {
			name: "mv-skill",
			action: "move",
			category: "mv-to",
			new_category: true,
		});
		expect(moved.isError).toBeUndefined();
		expect(existsSync(before)).toBe(false);
		expect(existsSync(after)).toBe(true);

		// No re-read needed at the new location, and patch finds it by name alone.
		const patched = await run("m4", {
			name: "mv-skill",
			action: "patch",
			old_string: "why.",
			new_string: "why, moved.",
		});
		expect(patched.isError).toBeUndefined();
		expect(readFileSync(after, "utf8")).toContain("why, moved.");
	});

	test("tier 1 is byte-stable after reads; usage → next session's core; hint once per skill; hint toggle", async () => {
		const usageFile = join(agentDir, "pi-utils-skill-usage.json");
		writeFileSync(usageFile, "{corrupt");
		const dir = join(agentDir, "skills", "stable-cat");
		const names = [
			"beta-skill",
			"zebra-quokka-handling",
			...Array.from({ length: 25 }, (_, i) => `stable-filler-${i}`),
		];
		const nativeEntries = names.map((name) => {
			mkdirSync(join(dir, name), { recursive: true });
			writeFileSync(join(dir, name, "SKILL.md"), SKILL_CONTENT(name));
			const desc = name.startsWith("zebra")
				? "Use when handling quokka zebras"
				: `Use when glue testing ${name}`;
			return `  <skill>\n    <name>${name}</name>\n    <description>${desc}</description>\n    <location>${join(dir, name, "SKILL.md")}</location>\n  </skill>`;
		});
		const native = `head\n<available_skills>\n${nativeEntries.join("\n")}\n</available_skills>\nfoot`;
		const notes: string[] = [];
		const ctx = {
			...fakeCtx(root),
			ui: { notify: (m: string) => notes.push(m), setWidget: () => {} },
		} as unknown as ExtensionContext;
		const turn = async (
			captured: Captured,
			prompt: string,
		): Promise<{ systemPrompt: string; message?: { content: string } }> =>
			(await captured.handlers.get("before_agent_start")?.[0]?.(
				{ type: "before_agent_start", prompt, systemPrompt: native },
				ctx,
			)) as { systemPrompt: string; message?: { content: string } };
		const read = async (captured: Captured, id: string, path: string) => {
			for (const h of captured.handlers.get("tool_call") ?? []) {
				await h(
					{
						type: "tool_call",
						toolCallId: id,
						toolName: "read",
						input: { path },
					},
					ctx,
				);
			}
			for (const h of captured.handlers.get("tool_result") ?? []) {
				await h(
					{ type: "tool_result", toolCallId: id, content: [], isError: false },
					ctx,
				);
			}
		};

		enableSkillWrite();
		const { api, captured } = fakePi();
		(await import("../extensions/skill-write.ts")).default(api);
		await startSession(captured, ctx);
		const t1 = await turn(captured, "ok");
		expect(notes.some((n) => n.includes("usage file ignored"))).toBe(true); // corrupt → warn, no crash
		expect(t1.systemPrompt).not.toContain("# core"); // nothing used yet

		// Reading a skill must not change the system prompt (cache safety)…
		const betaMd = join(dir, "beta-skill", "SKILL.md");
		await read(captured, "r1", betaMd);
		await read(captured, "r2", betaMd);
		const t2 = await turn(captured, "ok");
		expect(t2.systemPrompt).toBe(t1.systemPrompt);
		// …but is recorded once per session in the cross-session file.
		expect(
			JSON.parse(readFileSync(usageFile, "utf8")).skills["beta-skill"].score,
		).toBe(1);

		// pi ≥1.2 custom-message run (no `prompt`): catalog stays, no hint, no crash.
		const custom = (await captured.handlers.get("before_agent_start")?.[0]?.(
			{
				type: "before_agent_start",
				messageType: "custom",
				message: { role: "custom", customType: "x", content: "quokka zebras" },
				systemPrompt: native,
			} as never,
			ctx,
		)) as { systemPrompt: string; message?: unknown };
		expect(custom.systemPrompt).toBe(t1.systemPrompt);
		expect(custom.message).toBeUndefined();

		// Tier 2: relevant prompt → hint message once; same prompt again → none.
		const h1 = await turn(captured, "how do I handle quokka zebras?");
		expect(h1.message?.content).toContain("zebra-quokka-handling");
		expect(h1.systemPrompt).toBe(t1.systemPrompt);
		expect(
			(await turn(captured, "how do I handle quokka zebras?")).message,
		).toBeUndefined();

		// A new session picks the usage up as `core`.
		await startSession(captured, ctx);
		const next = await turn(captured, "ok");
		expect(next.systemPrompt).toContain(
			'<skill name="beta-skill" category="stable-cat">',
		);

		// skills.hint=false → no hint message at all.
		writeFileSync(
			join(agentDir, "pi-utils.json"),
			JSON.stringify({ disabledTools: [], skills: { hint: false } }),
		);
		const { api: api2, captured: captured2 } = fakePi();
		(await import("../extensions/skill-write.ts")).default(api2);
		await startSession(captured2, ctx);
		expect(
			(await turn(captured2, "how do I handle quokka zebras?")).message,
		).toBeUndefined();
	});
});
