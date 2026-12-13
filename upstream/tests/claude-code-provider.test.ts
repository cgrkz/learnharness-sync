/**
 * Claude Code provider catalog (src/agent/claude-code/provider.ts).
 *
 * Registered on a fresh pi model collection with a stub stream function, so
 * only the catalog and auth surface are under test here.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { clampThinkingLevel, createAssistantMessageEventStream, createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

import { CLAUDE_CODE_PROVIDER } from "../src/agent/claude-code/constants.ts";
import { createClaudeCodeProvider } from "../src/agent/claude-code/provider.ts";

function createCollection() {
	const collection = createModels();
	collection.setProvider(createClaudeCodeProvider(() => createAssistantMessageEventStream()));
	return collection;
}

test("lists the opus, sonnet, haiku and fable aliases first, labelled (latest)", () => {
	const models = createCollection().getModels(CLAUDE_CODE_PROVIDER);
	assert.deepEqual(
		models.slice(0, 4).map((m) => m.id),
		["opus", "sonnet", "haiku", "fable"],
	);
	assert.deepEqual(
		models.slice(0, 4).map((m) => m.name),
		["Claude Opus (latest)", "Claude Sonnet (latest)", "Claude Haiku (latest)", "Claude Fable (latest)"],
	);
});

test("lists every undated Opus, Sonnet, Haiku and Fable version from pi's Anthropic catalog", () => {
	const exact = createCollection().getModels(CLAUDE_CODE_PROVIDER).slice(4);
	const expected = getBuiltinModels("anthropic").filter((m) => /^claude-(opus|sonnet|haiku|fable)-\d+(-\d)?$/.test(m.id));
	assert.ok(expected.length >= 4);
	assert.deepEqual(exact.map((m) => m.id), expected.map((m) => m.id));
	for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]) assert.ok(exact.some((m) => m.id === id), id);
	// Dated snapshots are left out; pi's own "(latest)" suffix is dropped.
	assert.ok(!exact.some((m) => /\d{8}$/.test(m.id)));
	assert.equal(exact.find((m) => m.id === "claude-opus-4-5")?.name, "Claude Opus 4.5");
	assert.equal(exact.find((m) => m.id === "claude-opus-5-5")?.name, "Claude Opus 5.5");
	// The catalog's own window, not the aliases' placeholder.
	assert.equal(exact.find((m) => m.id === "claude-opus-4-5")?.contextWindow, 200_000);
	for (const m of exact) assert.equal(m.api, createCollection().getModels(CLAUDE_CODE_PROVIDER)[0]!.api);
});

test("supports low through max thinking and clamps off to low", () => {
	for (const model of createCollection().getModels(CLAUDE_CODE_PROVIDER)) {
		assert.deepEqual(getSupportedThinkingLevels(model), ["low", "medium", "high", "xhigh", "max"]);
		assert.equal(clampThinkingLevel(model, "off"), "low");
		assert.equal(clampThinkingLevel(model, "minimal"), "low");
	}
});

test("accepts text and image input", () => {
	for (const model of createCollection().getModels(CLAUDE_CODE_PROVIDER)) {
		assert.deepEqual(model.input, ["text", "image"]);
	}
});

test("every cost field is zero", () => {
	for (const model of createCollection().getModels(CLAUDE_CODE_PROVIDER)) {
		assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	}
});

test("auth resolves as configured without any key", async () => {
	const collection = createCollection();
	assert.ok(await collection.checkAuth(CLAUDE_CODE_PROVIDER));
	assert.equal((await collection.getAvailable(CLAUDE_CODE_PROVIDER)).length, collection.getModels(CLAUDE_CODE_PROVIDER).length);
});
