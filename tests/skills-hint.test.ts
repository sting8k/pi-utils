import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildHintIndex,
	createActivityLog,
	createPromptHistory,
	formatHint,
	HINT_MAX,
	hintedNames,
	rankHints,
} from "../src/skills/hint.ts";
import type { VisibleSkill } from "../src/skills/index-transform.ts";
import {
	loadUsage,
	recordUse,
	USAGE_HALF_LIFE_MS,
	usageDirKey,
} from "../src/skills/usage.ts";

const skill = (name: string, description: string, tags: string[] = []) =>
	({
		name,
		description,
		tags,
		location: `/s/${name}/SKILL.md`,
	}) as VisibleSkill;

// Filler gives IDF something to work with (rare words must be rare).
const corpus: VisibleSkill[] = [
	skill("acme-guilds-status-list", "Use when listing guilds in acme"),
	skill("acme-plugin-static-assets", "Use when a acme plugin serves assets"),
	skill(
		"rebase-conflict-extracted-code",
		"Use when a rebase conflict moves code",
	),
	skill("docx", "Use when creating word documents", ["office"]),
	...Array.from({ length: 30 }, (_, i) =>
		skill(`filler-${i}`, `Use when handling thing number ${i} carefully`),
	),
];

describe("tier-2 hint ranking (US-005)", () => {
	const index = buildHintIndex(corpus);

	test("relevant prompt → ≤HINT_MAX best matches; unrelated prompt → none", () => {
		const terms = (p: string) => createPromptHistory().terms(p);
		const hits = rankHints(
			index,
			terms("spawn a peer in acme and list the guilds"),
			new Set(),
			new Set(),
		);
		expect(hits.length).toBeGreaterThan(0);
		expect(hits.length).toBeLessThanOrEqual(HINT_MAX);
		expect(hits[0]?.name).toBe("acme-guilds-status-list");

		expect(
			rankHints(index, terms("what is the weather"), new Set(), new Set()),
		).toEqual([]);
	});

	test("description-only matches never qualify — a prompt word must be in the name or tags", () => {
		const terms = (p: string) => createPromptHistory().terms(p);
		const local = buildHintIndex([
			skill(
				"pet-prompt-writer",
				"Schreibe Prompts wenn der Benutzer nach einem Monster fragt",
			),
			...corpus,
		]);
		// Many rare description words match, none in the name: no hint.
		expect(
			rankHints(
				local,
				terms("wenn der Benutzer einem fragt"),
				new Set(),
				new Set(),
			),
		).toEqual([]);
		// Description words alone stay silent; the tag makes them count.
		expect(
			rankHints(local, terms("word documents"), new Set(), new Set()),
		).toEqual([]);
		expect(
			rankHints(
				local,
				terms("office word documents"),
				new Set(),
				new Set(),
			).map((h) => h.name),
		).toEqual(["docx"]);
	});

	test("session signals never qualify a skill alone, only re-order prompt matches; exclude drops repeats", () => {
		const log = createActivityLog();
		log.note("bash", { command: "FOO=1 git rebase main" });
		const ctx = log.tokens("/Users/me/work/acme-guilds");
		// No topical prompt words: cwd/command alone must not hint (was: every turn in a matching repo).
		expect(
			rankHints(
				index,
				createPromptHistory().terms("làm tiếp đi"),
				ctx,
				new Set(),
			),
		).toEqual([]);
		const prompt = createPromptHistory().terms("list the acme guilds");
		const hits = rankHints(index, prompt, ctx, new Set());
		expect(hits[0]?.name).toBe("acme-guilds-status-list");
		const again = rankHints(
			index,
			prompt,
			ctx,
			new Set(["acme-guilds-status-list"]),
		);
		expect(again.map((h) => h.name)).not.toContain("acme-guilds-status-list");
	});

	test("minKeyTerms 2: one name word plus description words no longer qualifies; two name words do", () => {
		const terms = (p: string) => createPromptHistory().terms(p);
		const names = (p: string, min?: number) =>
			rankHints(index, terms(p), new Set(), new Set(), min).map((s) => s.name);
		expect(names("rebase moves")).toContain("rebase-conflict-extracted-code");
		expect(names("rebase moves", 2)).toEqual([]);
		expect(names("rebase hit a conflict", 2)).toEqual([
			"rebase-conflict-extracted-code",
		]);
	});

	test("hintedNames reads back what formatHint wrote (reload keeps the hinted set)", () => {
		const body = formatHint([
			corpus[0] as VisibleSkill,
			corpus[3] as VisibleSkill,
		]);
		expect(hintedNames(body)).toEqual(["acme-guilds-status-list", "docx"]);
		expect(hintedNames("unrelated text")).toEqual([]);
	});

	test("repeated framing (mail envelope) stops counting; markup attributes never count", () => {
		const history = createPromptHistory();
		const mail = (body: string) =>
			`<message from="lead">${body}</message> reply using the guilds tool`;
		expect(history.terms(mail("x"))).not.toContain("lead");
		history.terms(mail("y"));
		// Third mail: envelope words seen twice before are dropped, the body stays.
		const third = history.terms(mail("rebase conflict"));
		expect(third).not.toContain("guild");
		expect(third).toContain("rebase");
	});
});

describe("cross-session usage file (US-005)", () => {
	let dir = "";
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-utils-usage-"));
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("persists across loads, decays by half-life, prunes stale", () => {
		const file = join(dir, "usage.json");
		const t0 = 1_000_000_000_000;
		recordUse(file, "a", t0);
		recordUse(file, "a", t0);
		recordUse(file, "b", t0);
		expect(loadUsage(file, t0).scores.get("a")).toBeCloseTo(2);
		expect(
			loadUsage(file, t0 + USAGE_HALF_LIFE_MS).scores.get("a"),
		).toBeCloseTo(1);
		// ~7 half-lives later "b" (score 1) is below the prune floor on next write.
		recordUse(file, "c", t0 + 7 * USAGE_HALF_LIFE_MS);
		const names = [
			...loadUsage(file, t0 + 7 * USAGE_HALF_LIFE_MS).scores.keys(),
		];
		expect(names).toEqual(["c"]);
	});

	test("per-directory usage: the cwd's own skills rank first, global fills the rest; new dir → global order", () => {
		const file = join(dir, "dirs.json");
		const t0 = 1_000_000_000_000;
		for (let i = 0; i < 9; i++) {
			recordUse(file, "sec-skill", t0, "/w/audits/t1");
		}
		recordUse(file, "other-skill", t0, "/w/audits/t1");
		recordUse(file, "dev-skill", t0, "/w/pi-utilities");
		const at = (cwd?: string) => loadUsage(file, t0, cwd).scores;
		const order = (cwd: string) =>
			[...at(cwd)].sort((x, y) => y[1] - x[1]).map(([n]) => n);
		// One local read beats nine reads elsewhere.
		expect(order("/w/pi-utilities")).toEqual([
			"dev-skill",
			"sec-skill",
			"other-skill",
		]);
		expect(order("/w/audits/t1")).toEqual([
			"sec-skill",
			"other-skill",
			"dev-skill",
		]);
		// A directory with no usage of its own ranks like the global tally.
		const fresh = at("/w/new-repo");
		expect(fresh.get("sec-skill") ?? 0).toBeGreaterThan(
			fresh.get("dev-skill") ?? 0,
		);
		expect(at().get("sec-skill")).toBeCloseTo(9);

		// Old format (no `dirs`) still loads; a stale directory is pruned on write.
		writeFileSync(
			file,
			JSON.stringify({
				skills: { old: { score: 2, ts: t0 } },
				dirs: { "/w/stale": { old: { score: 1, ts: t0 } } },
			}),
		);
		recordUse(file, "new", t0 + 7 * USAGE_HALF_LIFE_MS, "/w/here");
		const saved = JSON.parse(readFileSync(file, "utf8"));
		expect(Object.keys(saved.dirs)).toEqual(["/w/here"]);
		writeFileSync(
			file,
			JSON.stringify({ skills: { old: { score: 2, ts: t0 } } }),
		);
		expect(loadUsage(file, t0, "/w/x").warning).toBeUndefined();
		expect(loadUsage(file, t0).scores.get("old")).toBeCloseTo(2);
	});

	test("corrupt file → empty usage + warning, never throws; next use rewrites it", () => {
		const file = join(dir, "bad.json");
		writeFileSync(file, "{not json");
		const loaded = loadUsage(file, Date.now());
		expect(loaded.scores.size).toBe(0);
		expect(loaded.warning).toBeTruthy();
		recordUse(file, "a", Date.now());
		expect(JSON.parse(readFileSync(file, "utf8")).skills.a.score).toBe(1);
		expect(loadUsage(file, Date.now()).warning).toBeUndefined();
		expect(loadUsage(join(dir, "missing.json"), 0).warning).toBeUndefined();
	});

	test("usageDirKey: a linked worktree keys as its main checkout; other dirs as themselves", () => {
		const base = realpathSync(dir);
		const main = join(base, "repo");
		const wt = join(base, "repo-wt");
		const git = (...args: string[]) =>
			expect(spawnSync("git", args, { cwd: main }).status).toBe(0);
		mkdirSync(main);
		git("init", "-q");
		git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"x",
		);
		git("worktree", "add", "-q", wt, "-b", "wt");
		mkdirSync(join(wt, "sub"));
		expect(usageDirKey(wt)).toBe(main);
		expect(usageDirKey(join(wt, "sub"))).toBe(join(main, "sub"));
		expect(usageDirKey(main)).toBe(main);
		expect(usageDirKey(base)).toBe(base);
	});

	test("a symlinked usage file stays a link and the shared file gets the use", () => {
		// An agent dir that links its usage file to a shared agent dir.
		const t0 = 1_000_000_000_000;
		const shared = join(dir, "shared.json");
		const link = join(dir, "linked.json");
		recordUse(shared, "a", t0);
		symlinkSync(shared, link);
		recordUse(link, "b", t0);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(loadUsage(shared, t0).scores.get("b")).toBe(1);
	});
});
