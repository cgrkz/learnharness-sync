import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

import { CLAUDE_CODE_API, CLAUDE_CODE_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: CLAUDE_CODE_API,
	provider: CLAUDE_CODE_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: the CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// The CLI has no thinking-off switch; effort low is the floor.
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
} satisfies Omit<Model<Api>, "id" | "name">;

/** The CLI's aliases: each follows the newest model of its family. */
const ALIASES: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "opus", name: "Claude Opus (latest)" },
	{ ...SHARED_MODEL_FIELDS, id: "sonnet", name: "Claude Sonnet (latest)" },
	{ ...SHARED_MODEL_FIELDS, id: "haiku", name: "Claude Haiku (latest)" },
	{ ...SHARED_MODEL_FIELDS, id: "fable", name: "Claude Fable (latest)" },
];

/** Exact versions (fork, owner 2026-12-13): every undated Opus, Sonnet, Haiku
 * and Fable model in pi's Anthropic catalog, so a lesson can pin one;
 * `claude --model` takes the full id. Older versions stay listed, so a pinned
 * lesson keeps resolving when a newer one arrives with a pi-ai update.
 * Dated snapshots are left out. */
function exactVersions(): Model<Api>[] {
	return getBuiltinModels("anthropic")
		.filter((m) => /^claude-(opus|sonnet|haiku|fable)-\d+(-\d)?$/.test(m.id))
		.map((m) => ({
			...SHARED_MODEL_FIELDS,
			id: m.id,
			// pi marks Anthropic's undated 4.5 aliases "(latest)"; here that word means the CLI aliases.
			name: m.name.replace(/\s*\(latest\)$/, ""),
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		}));
}

export const CLAUDE_CODE_MODELS: readonly Model<Api>[] = [...ALIASES, ...exactVersions()];

export function createClaudeCodeProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: CLAUDE_CODE_PROVIDER,
		name: "Claude Code",
		auth: { apiKey: { name: "Claude Code CLI", resolve: async () => ({ auth: {}, source: "claude CLI" }) } },
		models: CLAUDE_CODE_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
