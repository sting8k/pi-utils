/**
 * US-005 — cross-session skill usage: how often each skill was read, with
 * exponential decay, so the tier-1 `core` group follows what the agent
 * actually uses NOW rather than all-time totals.
 *
 * One small JSON file under the agent dir:
 * `{ skills: { <name>: { score, ts } }, dirs: { <cwd>: { <name>: { score, ts } } } }`.
 * `skills` is the global tally; `dirs` keeps the same tally per working
 * directory (a linked git worktree counts as its main checkout), so the core
 * group leans to what is used HERE (older versions read `skills` only).
 * Keyed by skill NAME (not path) so usage survives moving a skill between
 * categories. `score` is the decayed use-count as of `ts` (ms epoch); a use
 * adds 1 after decaying the old score by 0.5^(age / HALF_LIFE). Entries that
 * decay below PRUNE_BELOW are dropped on write, so the file stays bounded by
 * what is actually in use.
 *
 * Corrupt / unreadable file → empty usage + a warning (never throws); the
 * next recorded use rewrites a fresh file. Writes are read-merge-write with
 * an atomic rename so two concurrent sessions lose at most one tick (or, when
 * one of them deletes a skill, may bring its entry back until it decays). The
 * rename targets the real path: an agent dir that symlinks this file to a
 * shared one must keep the link, not get a private copy.
 *
 * Pure module: no pi imports.
 */
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const USAGE_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_BELOW = 0.05;
type Tally = Record<string, { score: number; ts: number }>;
type UsageFile = { skills: Tally; dirs: Record<string, Tally> };

function decayed(entry: { score: number; ts: number }, now: number): number {
	return (
		entry.score * 0.5 ** (Math.max(0, now - entry.ts) / USAGE_HALF_LIFE_MS)
	);
}

function isEntry(v: unknown): v is { score: number; ts: number } {
	if (typeof v !== "object" || v === null) return false;
	const e = v as { score?: unknown; ts?: unknown };
	return (
		typeof e.score === "number" &&
		Number.isFinite(e.score) &&
		typeof e.ts === "number" &&
		Number.isFinite(e.ts)
	);
}

function isMap(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function tally(raw: Record<string, unknown>): Tally {
	const out: Tally = {};
	for (const [name, entry] of Object.entries(raw)) {
		if (isEntry(entry)) out[name] = entry;
	}
	return out;
}

function empty(): UsageFile {
	return { skills: {}, dirs: {} };
}

function readFile(file: string): { data: UsageFile; warning?: string } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { data: empty() };
		}
		return { data: empty(), warning: `unreadable (${String(err)})` };
	}
	try {
		const parsed = JSON.parse(text) as { skills?: unknown; dirs?: unknown };
		const raw = parsed?.skills;
		if (!isMap(raw)) {
			return { data: empty(), warning: "not a usage map" };
		}
		const dirs: UsageFile["dirs"] = {};
		if (isMap(parsed.dirs)) {
			for (const [dir, t] of Object.entries(parsed.dirs)) {
				if (isMap(t)) dirs[dir] = tally(t);
			}
		}
		return { data: { skills: tally(raw), dirs } };
	} catch (err) {
		return { data: empty(), warning: `corrupt JSON (${String(err)})` };
	}
}

/**
 * Decayed score per skill name as of `now`. With `cwd`, skills used in that
 * directory rank first (by their own score), then the global tally fills the
 * rest — so a new directory gets the global order. Blending a share of the
 * global score into the local one was tried and dropped: skills used heavily
 * in one project still crowded the core of every other project.
 */
/**
 * The `dirs` key for `cwd`: inside a linked git worktree it is the same path
 * in the main checkout, so a new worktree starts from the repo's history.
 * Anything else (main checkout, submodule, no git) keys as itself.
 */
export function usageDirKey(cwd: string): string {
	for (let dir = cwd; ; dir = dirname(dir)) {
		let text: string;
		try {
			text = readFileSync(join(dir, ".git"), "utf8");
		} catch (e) {
			// A `.git` directory (EISDIR) is a main checkout; only a missing one walks up.
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return cwd;
			if (dirname(dir) === dir) return cwd;
			continue;
		}
		const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1];
		const main = gitdir
			? /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(
					resolve(dir, gitdir.trim()),
				)?.[1]
			: undefined;
		return main ? join(main, relative(dir, cwd)) : cwd;
	}
}

export function loadUsage(
	file: string,
	now: number,
	cwd?: string,
): { scores: Map<string, number>; warning?: string } {
	const { data, warning } = readFile(file);
	const scores = new Map<string, number>();
	for (const [name, entry] of Object.entries(data.skills)) {
		scores.set(name, decayed(entry, now));
	}
	const local = cwd === undefined ? undefined : data.dirs[cwd];
	if (local) {
		// Lift the cwd's own skills above every global-only score.
		const lift = Math.max(0, ...scores.values());
		for (const [name, entry] of Object.entries(local)) {
			scores.set(name, lift + decayed(entry, now));
		}
	}
	return { scores, warning };
}

function bump(t: Tally, name: string, now: number): void {
	const prev = t[name];
	t[name] = { score: (prev ? decayed(prev, now) : 0) + 1, ts: now };
}

/** Drop entries decayed below PRUNE_BELOW; true when the tally is now empty. */
function prune(t: Tally, now: number): boolean {
	for (const [key, entry] of Object.entries(t)) {
		if (decayed(entry, now) < PRUNE_BELOW) delete t[key];
	}
	return Object.keys(t).length === 0;
}

/** Atomic write to the real path, so a symlinked file stays a link. */
function save(file: string, data: UsageFile): void {
	let target = file;
	try {
		target = realpathSync(file);
	} catch {
		// not created yet
	}
	const tmp = `${target}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data)}\n`);
	renameSync(tmp, target);
}

/** Record one use of `name` (globally and under `cwd`). Best-effort: a failed write must never break a read. */
export function recordUse(
	file: string,
	name: string,
	now: number,
	cwd?: string,
): void {
	try {
		const { data } = readFile(file);
		bump(data.skills, name, now);
		if (cwd !== undefined) {
			data.dirs[cwd] ??= {};
			bump(data.dirs[cwd], name, now);
		}
		prune(data.skills, now);
		for (const [dir, t] of Object.entries(data.dirs)) {
			if (prune(t, now)) delete data.dirs[dir];
		}
		save(file, data);
	} catch {
		// usage is advisory
	}
}

/**
 * Drop every entry of a deleted skill (global and per directory). Returns the
 * error message when the file could not be read or written, else null.
 */
export function forgetSkill(file: string, name: string): string | null {
	const { data, warning } = readFile(file);
	if (warning) return warning; // never replace a file we could not read
	let found = false;
	const drop = (t: Tally) => {
		if (!Object.hasOwn(t, name)) return;
		delete t[name];
		found = true;
	};
	drop(data.skills);
	for (const [dir, t] of Object.entries(data.dirs)) {
		drop(t);
		if (Object.keys(t).length === 0) delete data.dirs[dir];
	}
	if (!found) return null;
	try {
		save(file, data);
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}
