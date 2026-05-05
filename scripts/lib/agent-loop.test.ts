import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type AgentClient,
  AgentError,
  runAgent,
} from "./agent-loop";
import type { WikiBucketHandle } from "./shell";
import type { Tool } from "./tools";
import { ToolError } from "./tools";

// ─────────────────────────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────────────────────────

function makeShell(): WikiBucketHandle {
  return {
    readFile: vi.fn(async () => "stub"),
    writeFile: vi.fn(async () => undefined),
    listDir: vi.fn(async () => []),
    mkdir: vi.fn(async () => undefined),
    exists: vi.fn(async () => true),
    flush: vi.fn(async () => undefined),
    discard: vi.fn(async () => undefined),
  };
}

const STUB_TOOL: Tool = {
  spec: {
    name: "stub_tool",
    description: "A test tool",
    input_schema: {
      type: "object",
      properties: { x: { type: "string" } },
      required: ["x"],
    },
  },
  impl: vi.fn(async (input: unknown) => `stub_tool(${JSON.stringify(input)})`),
};

const ANOTHER_TOOL: Tool = {
  spec: {
    name: "another_tool",
    description: "Another test tool",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  impl: vi.fn(async () => "another_tool result"),
};

/**
 * Build a Message that ends the turn with text content.
 */
function endTurnResponse(text: string): Anthropic.Message {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [
      {
        type: "text",
        text,
        citations: [],
      } as Anthropic.TextBlock,
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: null,
      server_tool_use: null,
      service_tier: null,
    } as unknown as Anthropic.Usage,
  } as Anthropic.Message;
}

/**
 * Build a Message that asks for a tool_use.
 */
function toolUseResponse(
  blocks: Array<{ id: string; name: string; input: unknown }>,
): Anthropic.Message {
  return {
    id: "msg_tool",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: blocks.map((b) => ({
      type: "tool_use",
      id: b.id,
      name: b.name,
      input: b.input,
    })) as Anthropic.ContentBlock[],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: {
      input_tokens: 50,
      output_tokens: 10,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: null,
      server_tool_use: null,
      service_tier: null,
    } as unknown as Anthropic.Usage,
  } as Anthropic.Message;
}

/**
 * Mock client that returns scripted responses in order AND deep-clones
 * the params on each call so post-call mutation of the shared messages
 * array doesn't leak into the captured call history.
 */
interface ScriptedClient extends AgentClient {
  calls: Anthropic.MessageCreateParamsNonStreaming[];
}

function makeScriptedClient(responses: Anthropic.Message[]): ScriptedClient {
  const queue = [...responses];
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  return {
    calls,
    messages: {
      create: vi.fn(
        async (params: Anthropic.MessageCreateParamsNonStreaming) => {
          calls.push(structuredClone(params));
          const next = queue.shift();
          if (!next) throw new Error("scripted client exhausted");
          return next;
        },
      ),
    },
  };
}

const baseOpts = {
  shell: makeShell(),
  systemPrompt: "You are a test agent.",
  userPrompt: "Do the thing.",
  tools: [STUB_TOOL, ANOTHER_TOOL],
  maxIterations: 5,
};

// ─────────────────────────────────────────────────────────────────────
// Termination
// ─────────────────────────────────────────────────────────────────────

describe("runAgent — termination", () => {
  it("returns immediately when the first response is end_turn", async () => {
    const client = makeScriptedClient([endTurnResponse("done")]);
    const result = await runAgent({ ...baseOpts, client });
    expect(result.stopReason).toBe("end_turn");
    expect(result.iterations).toBe(1);
    expect(client.messages.create).toHaveBeenCalledOnce();
  });

  it("loops through tool_use → tool_result → end_turn", async () => {
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "stub_tool", input: { x: "hello" } },
      ]),
      endTurnResponse("done"),
    ]);
    const result = await runAgent({ ...baseOpts, client });
    expect(result.stopReason).toBe("end_turn");
    expect(result.iterations).toBe(2);
    expect(client.calls).toHaveLength(2);
    // On the second call, messages was [user, assistant(tool_use), user(tool_result)].
    const secondCall = client.calls[1]!;
    const lastMsg = secondCall.messages[secondCall.messages.length - 1]!;
    expect(lastMsg.role).toBe("user");
    expect(Array.isArray(lastMsg.content)).toBe(true);
    const firstBlock = (lastMsg.content as Anthropic.ToolResultBlockParam[])[0];
    expect(firstBlock?.type).toBe("tool_result");
    expect(firstBlock?.tool_use_id).toBe("tu_1");
  });

  it("throws AgentError on iteration cap", async () => {
    // Loop forever (always returns tool_use), iteration cap = 3
    const responses = Array.from({ length: 10 }, (_, i) =>
      toolUseResponse([
        { id: `tu_${i}`, name: "stub_tool", input: { x: "x" } },
      ]),
    );
    const client = makeScriptedClient(responses);
    await expect(
      runAgent({ ...baseOpts, client, maxIterations: 3 }),
    ).rejects.toBeInstanceOf(AgentError);
  });

  it("throws AgentError on unexpected stop_reason", async () => {
    const weird = endTurnResponse("hmm") as Anthropic.Message;
    (weird as { stop_reason: string }).stop_reason = "max_tokens";
    const client = makeScriptedClient([weird]);
    await expect(
      runAgent({ ...baseOpts, client }),
    ).rejects.toBeInstanceOf(AgentError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// Tool dispatch
// ─────────────────────────────────────────────────────────────────────

describe("runAgent — tool dispatch", () => {
  it("dispatches tool_use blocks to the matching tool's impl", async () => {
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "stub_tool", input: { x: "abc" } },
      ]),
      endTurnResponse("done"),
    ]);
    const stubImpl = vi.fn(async () => "tool result");
    const tool: Tool = { ...STUB_TOOL, impl: stubImpl };
    await runAgent({ ...baseOpts, client, tools: [tool, ANOTHER_TOOL] });
    expect(stubImpl).toHaveBeenCalledOnce();
    expect(stubImpl).toHaveBeenCalledWith(
      { x: "abc" },
      { shell: baseOpts.shell },
    );
  });

  it("surfaces ToolError as is_error tool_result so the model can retry", async () => {
    const failingImpl = vi.fn(async () => {
      throw new ToolError("bad input: x must be non-empty");
    });
    const tool: Tool = { ...STUB_TOOL, impl: failingImpl };
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "stub_tool", input: { x: "" } },
      ]),
      endTurnResponse("ok now"),
    ]);
    const result = await runAgent({
      ...baseOpts,
      client,
      tools: [tool, ANOTHER_TOOL],
    });
    expect(result.stopReason).toBe("end_turn");
    // The second API call saw a tool_result with is_error=true.
    const secondCall = client.calls[1]!;
    const block = (
      secondCall.messages[secondCall.messages.length - 1]!
        .content as Anthropic.ToolResultBlockParam[]
    )[0];
    expect(block?.is_error).toBe(true);
    expect(block?.content).toContain("bad input");
  });

  it("propagates non-ToolError out of the loop (rollback path)", async () => {
    const failingImpl = vi.fn(async () => {
      throw new Error("network down");
    });
    const tool: Tool = { ...STUB_TOOL, impl: failingImpl };
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "stub_tool", input: { x: "x" } },
      ]),
    ]);
    await expect(
      runAgent({
        ...baseOpts,
        client,
        tools: [tool, ANOTHER_TOOL],
      }),
    ).rejects.toThrow("network down");
  });

  it("returns is_error for an unknown tool name", async () => {
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "no_such_tool", input: {} },
      ]),
      endTurnResponse("recovered"),
    ]);
    const result = await runAgent({ ...baseOpts, client });
    expect(result.stopReason).toBe("end_turn");
    const secondCall = client.calls[1]!;
    const block = (
      secondCall.messages[secondCall.messages.length - 1]!
        .content as Anthropic.ToolResultBlockParam[]
    )[0];
    expect(block?.is_error).toBe(true);
    expect(block?.content).toContain("unknown tool: no_such_tool");
  });
});

// ─────────────────────────────────────────────────────────────────────
// API call shape — model, temperature, prompt caching
// ─────────────────────────────────────────────────────────────────────

describe("runAgent — API call shape", () => {
  it("calls messages.create with the configured model, temperature 0, max_tokens", async () => {
    const client = makeScriptedClient([endTurnResponse("ok")]);
    await runAgent({ ...baseOpts, client });
    const call = client.calls[0]!;
    expect(call.model).toBe("claude-sonnet-4-6");
    expect(call.temperature).toBe(0);
    expect(call.max_tokens).toBe(4096);
  });

  it("marks system prompt with cache_control for ephemeral caching", async () => {
    const client = makeScriptedClient([endTurnResponse("ok")]);
    await runAgent({ ...baseOpts, client });
    const call = client.calls[0]!;
    expect(Array.isArray(call.system)).toBe(true);
    const systemBlock = (call.system as Anthropic.TextBlockParam[])[0];
    expect(systemBlock?.cache_control).toEqual({ type: "ephemeral" });
    expect(systemBlock?.text).toBe("You are a test agent.");
  });

  it("marks the last tool spec with cache_control (caches the tools block)", async () => {
    const client = makeScriptedClient([endTurnResponse("ok")]);
    await runAgent({ ...baseOpts, client });
    const call = client.calls[0]!;
    const sentTools = call.tools as Array<
      Anthropic.Tool & { cache_control?: { type: "ephemeral" } }
    >;
    expect(sentTools).toHaveLength(2);
    expect(sentTools[0]?.cache_control).toBeUndefined();
    expect(sentTools[1]?.cache_control).toEqual({ type: "ephemeral" });
  });

  it("accumulates input/output tokens across iterations", async () => {
    const client = makeScriptedClient([
      toolUseResponse([
        { id: "tu_1", name: "stub_tool", input: { x: "x" } },
      ]),
      endTurnResponse("done"),
    ]);
    const result = await runAgent({ ...baseOpts, client });
    // toolUse: input 50 + output 10. endTurn: input 100 + output 20.
    expect(result.totalTokens).toEqual({ input: 150, output: 30 });
  });

  it("rejects empty tools array", async () => {
    await expect(
      runAgent({ ...baseOpts, tools: [], client: makeScriptedClient([]) }),
    ).rejects.toBeInstanceOf(AgentError);
  });
});
