/**
 * US-004 — session-scoped seen-map: which SKILL.md files the read tool
 * actually loaded this session. Consumers: the read-before-write guard
 * (patch/delete require a seen skill) and the tier-2 hint (never re-hint a
 * skill already read).
 *
 * Keys are CANONICAL absolute paths (symlinks resolved): an agent dir whose
 * `skills` is a symlink to the shared skills dir can be read by either path,
 * and both must name the same skill. bash `cat` never marks — tracking keys on the read
 * tool only (spec: same strictness as hermes).
 *
 * Pure module: no pi imports.
 */

import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * `path` with symlinks resolved. A path that does not exist (yet, or any
 * more — a move's source) resolves its longest existing ancestor and keeps
 * the rest, so it still matches the key it had while it existed.
 */
export function canonicalPath(path: string): string {
	const tail: string[] = [];
	let head = path;
	for (;;) {
		try {
			return join(realpathSync(head), ...tail);
		} catch {
			const parent = dirname(head);
			if (parent === head) return path;
			tail.unshift(basename(head));
			head = parent;
		}
	}
}

export interface SeenMap {
	/** Record a resolved SKILL.md path as read (dedupes silently). */
	mark(path: string): void;
	/** True when this SKILL.md (by canonical path) was read this session. */
	has(path: string): boolean;
	/** A seen SKILL.md moved: the entry follows it (no-op when `from` was unseen). */
	rename(from: string, to: string): void;
	/** Snapshot of all seen paths. */
	paths(): string[];
}

export function createSeenMap(): SeenMap {
	const seen = new Set<string>();
	return {
		mark(path) {
			seen.add(canonicalPath(path));
		},
		has(path) {
			return seen.has(canonicalPath(path));
		},
		rename(from, to) {
			if (seen.delete(canonicalPath(from))) seen.add(canonicalPath(to));
		},
		paths() {
			return [...seen];
		},
	};
}

/**
 * `requires` visibility check with a session cache: is the binary on PATH?
 * Portable scan of the PATH dirs (no shell-out, works on all platforms).
 */
export function createRequiresChecker(
	env: Record<string, string | undefined>,
): (bin: string) => boolean {
	const cache = new Map<string, boolean>();
	const sep = process.platform === "win32" ? ";" : ":";
	const dirs = (env.PATH ?? "").split(sep).filter((dir) => dir.length > 0);
	const exts =
		process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	return (bin: string): boolean => {
		const cached = cache.get(bin);
		if (cached !== undefined) return cached;
		let found = false;
		for (const dir of dirs) {
			for (const ext of exts) {
				if (exists(join(dir, `${bin}${ext}`))) {
					found = true;
					break;
				}
			}
			if (found) break;
		}
		cache.set(bin, found);
		return found;
	};
}

function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}
