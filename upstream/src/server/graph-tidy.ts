/**
 * Tidy graph routes (src/core/graph-tidy.ts): list duplicate pairs, and
 * merge the pairs you confirm. A merge rewrites the node and chain ledgers
 * atomically; sync carries the result to your other devices.
 */
import { emit } from "../core/events.ts";
import { findDuplicates, mergeNodes } from "../core/graph-tidy.ts";
import { stores } from "./stores.ts";

export function graphTidyCandidates(): Response {
	return Response.json({ pairs: findDuplicates(stores.graphStore.readNodes()) }, { headers: { "cache-control": "no-store" } });
}

export async function graphTidyMerge(request: Request): Promise<Response> {
	const body = (await request.json().catch(() => null)) as { merges?: unknown } | null;
	const asked = Array.isArray(body?.merges) ? body.merges : [];
	// Only pairs the finder still reports right now (a stale list or a
	// crafted request can't merge arbitrary nodes).
	const current = new Map(findDuplicates(stores.graphStore.readNodes()).map((p) => [`${p.keep.id}>${p.drop.id}`, p]));
	const merges = asked
		.map((m) => m as { keep?: unknown; drop?: unknown })
		.filter((m) => typeof m.keep === "string" && typeof m.drop === "string" && current.has(`${m.keep}>${m.drop}`))
		.map((m) => ({ keep: m.keep as string, drop: m.drop as string }));
	if (merges.length === 0) return Response.json({ error: "Nothing to merge — the graph changed. Look again." }, { status: 409 });
	const next = mergeNodes({ nodes: stores.graphStore.readNodes(), chains: stores.graphStore.readChains() }, merges);
	stores.graphStore.rewriteLedgers(next);
	emit("sync-applied", { graph: true, settings: false });
	return Response.json({ merged: merges.length });
}
