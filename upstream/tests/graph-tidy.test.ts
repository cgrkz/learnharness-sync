import assert from "node:assert/strict";
import test from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";
import { findDuplicates, mergeNodes, normalizePhrase } from "../src/core/graph-tidy.ts";
import { getGraph } from "../src/core/graph.ts";

const node = (id: string, name: string, statement: string, createdAt: string, aliases: string[] = []): GraphNode =>
	({ id, name, statement, aliases, createdAt, provenance: [{ chatId: `chat_${id}`, at: createdAt } as never] });
const chain = (id: string, premises: string[], conclusion: string): GraphChain => ({ id, premises, conclusion, provenance: [], createdAt: "2026-12-01" });

test("normalisation ignores case, accents, punctuation and a leading article", () => {
	assert.equal(normalizePhrase("The Loop-Invariant (lo ≤ hi)!"), "loop invariant lo hi");
	assert.equal(normalizePhrase("Café"), "cafe");
});

test("the same idea recorded on two devices is found; the older node is kept", () => {
	const nodes = [
		node("n_mac", "Loop invariant", "The search interval always contains the target if it exists.", "2026-12-01T10:05:00Z"),
		node("n_phone", "Loop invariant", "The interval [lo, hi] always contains the target, if present.", "2026-12-01T10:00:00Z"),
		node("n_other", "Midpoint overflow", "lo + (hi - lo) / 2 avoids integer overflow.", "2026-12-01T09:00:00Z"),
		node("n_near", "Halving", "Each comparison halves the remaining search interval size until one candidate remains.", "2026-12-02T09:00:00Z"),
		node("n_near2", "Halving step", "Each comparison halves the remaining search interval size until only one candidate remains.", "2026-12-02T09:30:00Z"),
	];
	const pairs = findDuplicates(nodes);
	assert.deepEqual(pairs.map((p) => [p.keep.id, p.drop.id, p.reason]).sort(), [
		["n_near", "n_near2", "nearly the same statement"],
		["n_phone", "n_mac", "same wording"],
	]);
});

test("merging folds the duplicate into the kept node and rewrites chains onto it", () => {
	const nodes = [
		node("n_a", "Invariant", "The interval contains the target.", "2026-12-01T10:00:00Z"),
		node("n_b", "Invariant", "The target stays inside [lo, hi].", "2026-12-01T10:05:00Z", ["lo..hi holds it"]),
		node("n_c", "Termination", "The loop ends because the interval shrinks.", "2026-12-01T10:10:00Z"),
	];
	const chains = [chain("arg_1", ["n_b"], "n_c"), chain("arg_2", ["n_a"], "n_c"), chain("arg_3", ["n_a"], "n_b")];
	const merged = mergeNodes({ nodes, chains }, [{ keep: "n_a", drop: "n_b" }]);
	const graph = getGraph({ readNodes: () => merged.nodes, readChains: () => merged.chains });
	assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ["n_a", "n_c"]);
	const kept = graph.nodes.find((n) => n.id === "n_a")!;
	assert.equal(kept.statement, "The interval contains the target.", "the kept node keeps its statement");
	assert.ok(kept.aliases.includes("The target stays inside [lo, hi]."), "the duplicate's statement becomes an alias");
	assert.ok(kept.aliases.includes("lo..hi holds it"));
	assert.equal(kept.provenance.length, 2, "provenance unions");
	assert.deepEqual(graph.chains.map((c) => `${c.premises.join("+")}>${c.conclusion}`), ["n_a>n_c"], "the two assertions of one argument read as one; a self-proof is dropped");
});
