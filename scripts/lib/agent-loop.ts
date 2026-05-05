import Anthropic from "@anthropic-ai/sdk";
import type { Tool } from "./tools";
import { ToolError } from "./tools";
import type { WikiBucketHandle } from "./shell";

/**
 * Failures from the agent loop itself — unexpected `stop_reason`, iteration
 * cap reached, or any non-ToolError thrown by a tool implementation.
 *
 * Tool input-validation errors (`ToolError`) are caught inside the loop and
 * surfaced to the model as `tool_result.is_error` so it can retry. Anything
 * else propagates out; in the production flow that means `withMountedBucket`
 * calls `discard()` and the bucket's live tree stays unchanged.
 */
export class AgentError extends Error {
  override name = "AgentError" as const;
}

/** Subset of the SDK we use. Tests inject a mock. */
export interface AgentClient {
  messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
    ): Promise<Anthropic.Message>;
  };
}

export interface IterationInfo {
  iteration: number;
  stopReason: string | null;
  /** Tool names invoked in this turn's response, in order. */
  toolCalls: string[];
  inputTokens: number;
  outputTokens: number;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
}

export interface RunAgentOpts {
  shell: WikiBucketHandle;
  systemPrompt: string;
  userPrompt: string;
  tools: readonly Tool[];
  /** Override the SDK client. Default constructs `new Anthropic()`. */
  client?: AgentClient;
  /** Override the model id. Default `claude-sonnet-4-6`. */
  model?: string;
  /** Iteration cap to bound runaway loops. Default 50. */
  maxIterations?: number;
  /** Max tokens per response. Default 4096. */
  maxTokens?: number;
  /**
   * Called after each iteration's API response is received, before tool
   * dispatch. Use for progress logging — without it, a long agent run is
   * silent until `end_turn`.
   */
  onIteration?: (info: IterationInfo) => void;
}

export interface RunAgentResult {
  messages: Anthropic.MessageParam[];
  stopReason: NonNullable<Anthropic.Message["stop_reason"]>;
  totalTokens: { input: number; output: number };
  iterations: number;
}

const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_MAX_ITERATIONS = 50;
const DEFAULT_MAX_TOKENS = 4096;

/**
 * The textbook agent loop. Send → receive → dispatch tools → repeat
 * until `end_turn` or the iteration cap.
 *
 * The interesting part isn't the loop itself — it's that tool implementations
 * write through `opts.shell`, which is what makes the rollback story work.
 * See `TIGRIS_FEATURES.md` Shell-1.
 *
 * Prompt caching: system prompt and the last tool spec are marked
 * `cache_control: { type: "ephemeral" }`. The system + tools combination
 * is identical on every iteration, so the cache hit cuts the prompt cost
 * across a multi-turn loop.
 */
export async function runAgent(
  opts: RunAgentOpts,
): Promise<RunAgentResult> {
  const client = opts.client ?? new Anthropic();
  const model = opts.model ?? DEFAULT_MODEL;
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const tools = opts.tools;

  if (tools.length === 0) {
    throw new AgentError("runAgent: tools array is empty");
  }

  // Cache the system prompt and the (full) tools array. The last tool
  // gets cache_control marking the cache breakpoint for the tools block.
  const system: Anthropic.TextBlockParam[] = [
    {
      type: "text",
      text: opts.systemPrompt,
      cache_control: { type: "ephemeral" },
    },
  ];
  const cachedTools = tools.map((t, i) => {
    const spec = t.spec as unknown as Anthropic.Tool;
    return i === tools.length - 1
      ? { ...spec, cache_control: { type: "ephemeral" as const } }
      : spec;
  });

  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: opts.userPrompt },
  ];
  let totalInput = 0;
  let totalOutput = 0;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const response = await client.messages.create({
      model,
      max_tokens: maxTokens,
      temperature: 0,
      system,
      tools: cachedTools,
      messages,
    });

    totalInput += response.usage.input_tokens;
    totalOutput += response.usage.output_tokens;

    if (opts.onIteration) {
      const toolCalls = response.content
        .filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
        )
        .map((b) => b.name);
      opts.onIteration({
        iteration,
        stopReason: response.stop_reason,
        toolCalls,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cumulativeInputTokens: totalInput,
        cumulativeOutputTokens: totalOutput,
      });
    }

    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "end_turn") {
      return {
        messages,
        stopReason: "end_turn",
        totalTokens: { input: totalInput, output: totalOutput },
        iterations: iteration,
      };
    }

    if (response.stop_reason === "tool_use") {
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const tool = tools.find((t) => t.spec.name === block.name);
        if (!tool) {
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: `unknown tool: ${block.name}`,
            is_error: true,
          });
          continue;
        }
        try {
          const result = await tool.impl(block.input, { shell: opts.shell });
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
          });
        } catch (e) {
          if (e instanceof ToolError) {
            // Recoverable: surface as is_error so the model retries on
            // the next turn with a corrected input. The buffer keeps
            // whatever the previous tool calls staged; that's fine —
            // withMountedBucket only commits if the loop returns clean.
            toolResults.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: e.message,
              is_error: true,
            });
          } else {
            // Non-recoverable: propagate. withMountedBucket's catch
            // calls discard() and the bucket stays unchanged.
            throw e;
          }
        }
      }
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    throw new AgentError(
      `unexpected stop_reason: ${response.stop_reason ?? "(null)"}`,
    );
  }

  throw new AgentError(
    `iteration cap ${maxIterations} reached without end_turn`,
  );
}
