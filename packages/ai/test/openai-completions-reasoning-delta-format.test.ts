import { beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const mockState = vi.hoisted(() => ({
	chunkSets: [] as unknown[][],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const chunks = mockState.chunkSets.shift() ?? [];
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of chunks) {
								yield chunk;
							}
						},
					};
					const result = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{ data: typeof stream; response: { status: number; headers: Headers } }>;
					};
					result.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return result;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

function reasoningModel(compat?: Model<"openai-completions">["compat"]): Model<"openai-completions"> {
	return {
		id: "gpt-6.1-sol",
		name: "GPT 6.1 Sol",
		api: "openai-completions",
		provider: "gpt-summary-proxy",
		baseUrl: "https://proxy.test/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
		...(compat ? { compat } : {}),
	};
}

const summaryChannel = { reasoningDeltaFormat: "summaries" } as const;

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): unknown {
	return {
		id: "chatcmpl-test",
		model: "gpt-6.1-sol",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

async function runStream(
	model: Model<"openai-completions">,
	chunks: unknown[],
): Promise<{ message: AssistantMessage; thinkingDeltas: string[] }> {
	mockState.chunkSets = [chunks];
	const stream = streamOpenAICompletions(model, normalizeContext({ messages: [] }), { apiKey: "test" });
	const thinkingDeltas: string[] = [];
	const resultPromise = stream.result();
	for await (const event of stream) {
		if (event.type === "thinking_delta") {
			thinkingDeltas.push(event.delta);
		}
	}
	return { message: await resultPromise, thinkingDeltas };
}

function thinkingText(message: AssistantMessage): string {
	const block = message.content.find((content) => content.type === "thinking");
	if (block?.type !== "thinking") {
		throw new Error("no thinking block");
	}
	return block.thinking;
}

describe("openai-completions reasoning delta format", () => {
	beforeEach(() => {
		mockState.chunkSets = [];
	});

	// Token streams split mid-word, so fragments must stay glued: this is the default for every
	// provider that does not declare the "summaries" channel.
	it("glues token fragments", async () => {
		const { message, thinkingDeltas } = await runStream(reasoningModel(), [
			chunk({ reasoning_content: "Investi" }),
			chunk({ reasoning_content: "gating" }),
			chunk({ reasoning_content: " room" }),
			chunk({}, "stop"),
		]);

		expect(thinkingText(message)).toBe("Investigating room");
		expect(thinkingDeltas).toEqual(["Investi", "gating", " room"]);
	});

	it("separates summaries with one blank line", async () => {
		const { message, thinkingDeltas } = await runStream(reasoningModel(summaryChannel), [
			chunk({ reasoning_content: "**Locating the session ID**" }),
			chunk({ reasoning_content: "**Reading session file path**" }),
			chunk({ reasoning_content: "**Updating session record**" }),
			chunk({}, "stop"),
		]);

		expect(thinkingText(message)).toBe(
			"**Locating the session ID**\n\n**Reading session file path**\n\n**Updating session record**",
		);
		expect(thinkingDeltas).toEqual([
			"**Locating the session ID**",
			"\n\n**Reading session file path**",
			"\n\n**Updating session record**",
		]);
	});

	it("does not gain a leading blank line before the first summary", async () => {
		const { message } = await runStream(reasoningModel(summaryChannel), [
			chunk({ reasoning_content: "**Only summary**" }),
			chunk({}, "stop"),
		]);

		expect(thinkingText(message)).toBe("**Only summary**");
	});

	it("completes a single newline to a blank line instead of stacking separators", async () => {
		const { message } = await runStream(reasoningModel(summaryChannel), [
			chunk({ reasoning_content: "**First**\n" }),
			chunk({ reasoning_content: "**Second**" }),
			chunk({}, "stop"),
		]);

		expect(thinkingText(message)).toBe("**First**\n\n**Second**");
	});

	it("keeps an existing blank line without adding another", async () => {
		const { message } = await runStream(reasoningModel(summaryChannel), [
			chunk({ reasoning_content: "**First**\n\n" }),
			chunk({ reasoning_content: "**Second**" }),
			chunk({}, "stop"),
		]);

		expect(thinkingText(message)).toBe("**First**\n\n**Second**");
	});
});
