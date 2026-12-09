/**
 * Tidy graph (this fork's sync, sync/DESIGN.md "Graph duplicates"): when
 * two devices extract the same idea before they sync, the graph can hold it
 * twice. Settings → Graph → Tidy graph finds such pairs and, when you
 * confirm, folds the newer node into the older one.
 *
 * Finding is deterministic (no model call): two nodes are duplicates when
 * any of their phrasings (name, statement, aliases) are equal once case,
 * accents and punctuation are ignored, or their statements share almost
 * every word. Merging uses the ledgers' own rule — node lines merge by id
 * at read time (core/graph.ts getGraph) — so the dropped node's lines are
 * re-stamped with the kept id: its statement and aliases become aliases,
 * its provenance unions. Chains are rewritten onto the kept id; a chain
 * that would now prove a node from itself is dropped, and simplifyChains
 * dedupes the rest.
 */
import type { GraphChain, GraphNode } from "./contracts.ts";
import { simplifyChains } from "./graph.ts";

export interface TidyNode {
	id: string;
	name: string;
	statement: string;
}

export interface DuplicatePair {
	keep: TidyNode;
	drop: TidyNode;
	reason: "same wording" | "nearly the same statement";
}

const STOP = new Set(["the", "a", "an"]);

export function normalizePhrase(text: string): string {
	return text
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.split(" ")
		.filter((word, i) => !(i === 0 && STOP.has(word)))
		.join(" ");
}

function words(text: string): Set<string> {
	return new Set(normalizePhrase(text).split(" ").filter((w) => w.length > 0 && !STOP.has(w)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
	let shared = 0;
	for (const w of a) if (b.has(w)) shared++;
	return shared / (a.size + b.size - shared || 1);
}

/** Node lines merged by id (first line defines name and statement). */
function mergedNodes(lines: GraphNode[]): (GraphNode & { order: number })[] {
	const byId = new Map<string, GraphNode & { order: number }>();
	lines.forEach((line, order) => {
		const existing = byId.get(line.id);
		if (!existing) {
			byId.set(line.id, { ...line, aliases: [...line.aliases], order });
			return;
		}
		for (const phrasing of [line.statement, ...line.aliases]) if (phrasing && !existing.aliases.includes(phrasing)) existing.aliases.push(phrasing);
	});
	return [...byId.values()];
}

/** Every pair that looks like one idea recorded twice; the older node is kept. */
export function findDuplicates(lines: GraphNode[]): DuplicatePair[] {
	const nodes = mergedNodes(lines).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order);
	const parent = new Map<string, string>();
	const root = (id: string): string => {
		let r = id;
		while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
		return r;
	};
	const reasons = new Map<string, DuplicatePair["reason"]>();
	const join = (keep: string, drop: string, reason: DuplicatePair["reason"]) => {
		const a = root(keep);
		const b = root(drop);
		if (a === b) return;
		parent.set(b, a); // the older root survives (nodes are in age order)
		if (!reasons.has(b)) reasons.set(b, reason);
	};
	const byPhrase = new Map<string, string>();
	for (const node of nodes) {
		parent.set(node.id, node.id);
		for (const phrase of [node.name, node.statement, ...node.aliases]) {
			const key = normalizePhrase(phrase);
			if (key.length < 3) continue;
			const first = byPhrase.get(key);
			if (first && first !== node.id) join(first, node.id, "same wording");
			else if (!first) byPhrase.set(key, node.id);
		}
	}
	for (let i = 0; i < nodes.length; i++) {
		const a = words(nodes[i]!.statement);
		if (a.size < 4) continue;
		for (let j = i + 1; j < nodes.length; j++) {
			const b = words(nodes[j]!.statement);
			if (b.size >= 4 && jaccard(a, b) >= 0.9) join(nodes[i]!.id, nodes[j]!.id, "nearly the same statement");
		}
	}
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const view = (id: string): TidyNode => ({ id, name: byId.get(id)!.name, statement: byId.get(id)!.statement });
	return nodes
		.filter((n) => root(n.id) !== n.id)
		.map((n) => ({ keep: view(root(n.id)), drop: view(n.id), reason: reasons.get(n.id) ?? "same wording" }));
}

/** The ledgers after folding each `drop` into its `keep`. */
export function mergeNodes(ledgers: { nodes: GraphNode[]; chains: GraphChain[] }, merges: { keep: string; drop: string }[]): { nodes: GraphNode[]; chains: GraphChain[] } {
	const into = new Map<string, string>();
	for (const { keep, drop } of merges) if (keep !== drop) into.set(drop, keep);
	const target = (id: string): string => {
		let current = id;
		const seen = new Set<string>();
		while (into.has(current) && !seen.has(current)) {
			seen.add(current);
			current = into.get(current)!;
		}
		return current;
	};
	const nodes = ledgers.nodes.map((line) => (into.has(line.id) ? { ...line, id: target(line.id) } : line));
	const chains = ledgers.chains
		.map((chain) => {
			const conclusion = target(chain.conclusion);
			const premises = [...new Set(chain.premises.map(target))].filter((p) => p !== conclusion);
			return { ...chain, premises, conclusion };
		})
		.filter((chain) => chain.premises.length > 0);
	return { nodes, chains: simplifyChains(chains) };
}
