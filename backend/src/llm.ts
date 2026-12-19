
import { createHash } from "node:crypto";
import type OpenAI from "openai";

import { cache } from "./cache.js";
import { config } from "./config.js";
import { logger } from "./logger.js";
import {
  cacheEvents,
  llmLatency,
  llmRequests,
  llmTokens
} from "./metrics.js";
import type { Trace, Usage } from "./observe.js";

/*
 * Central gateway for every model call.
 *
 * Ollama handles chat and embeddings.
 * Redis handles embedding caching and daily usage tracking.
 * Circuit breaker, metrics and tracing stay here.
 */

export type UnavailableReason =
  | "no_key" // Legacy reason; retained for compatibility.
  | "circuit_open"
  | "budget_exhausted";

export class LlmUnavailableError extends Error {
  constructor(readonly reason: UnavailableReason) {
    super(
      reason === "no_key"
        ? "The model provider is not configured."
        : reason === "circuit_open"
          ? "The model provider is failing; AI calls are paused briefly."
          : "The daily token budget is used up."
    );

    this.name = "LlmUnavailableError";
  }
}

/*
 * Opens after a configured number of consecutive failures.
 * Requests are rejected until the cooldown expires.
 */

export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(
    private threshold: number,
    private cooldownMs: number,
    private now: () => number = Date.now
  ) {}

  get isOpen(): boolean {
    return this.now() < this.openUntil;
  }

  get reopensAt(): number | null {
    return this.isOpen ? this.openUntil : null;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  recordFailure(): void {
    this.failures++;

    if (this.failures >= this.threshold) {
      this.openUntil = this.now() + this.cooldownMs;
      this.failures = 0;

      logger.warn(
        { cooldownMs: this.cooldownMs },
        "LLM circuit breaker opened"
      );
    }
  }
}

const breaker = new CircuitBreaker(
  config.breakerThreshold,
  config.breakerCooldownMs
);

/*
 * Ollama API response types.
 */

interface OllamaChatResponse {
  model: string;
  message?: {
    role: string;
    content: string;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaEmbeddingResponse {
  model: string;
  embeddings: number[][];
  prompt_eval_count?: number;
}

/*
 * Common Ollama request helper.
 */

async function ollamaRequest<T>(
  endpoint: string,
  body: Record<string, unknown>
): Promise<T> {
  const baseUrl = config.ollamaBaseUrl.replace(/\/+$/, "");

  const response = await fetch(`${baseUrl}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.llmTimeoutMs)
  });

  if (!response.ok) {
    const errorBody = await response.text();

    throw new Error(
      `Ollama request failed (${response.status}): ${errorBody}`
    );
  }

  return response.json() as Promise<T>;
}

/*
 * Daily token budget.
 */

function budgetKey(): string {
  return `llm:tokens:${new Date().toISOString().slice(0, 10)}`;
}

async function tokensUsedToday(): Promise<number> {
  return Number((await cache.get(budgetKey())) ?? 0);
}

async function assertAvailable(): Promise<void> {
  if (breaker.isOpen) {
    throw new LlmUnavailableError("circuit_open");
  }

  if (
    config.dailyTokenBudget > 0 &&
    (await tokensUsedToday()) >= config.dailyTokenBudget
  ) {
    throw new LlmUnavailableError("budget_exhausted");
  }
}

/*
 * Record usage in Prometheus and Redis.
 */

async function recordTokens(
  operation: string,
  model: string,
  usage: Usage
): Promise<void> {
  llmTokens.inc(
    { operation, model, kind: "input" },
    usage.input
  );

  llmTokens.inc(
    { operation, model, kind: "output" },
    usage.output
  );

  if (usage.total > 0) {
    await cache.incrBy(
      budgetKey(),
      usage.total,
      2 * 24 * 3600
    );
  }
}

/*
 * Model routing.
 */

export function modelFor(tier: "default" | "strong"): string {
  return tier === "strong" && config.strongChatModel
    ? config.strongChatModel
    : config.chatModel;
}

/*
 * Chat completion.
 *
 * Ollama's format: "json" requests a JSON response.
 */

export async function chatJson<T>(args: {
  operation: string;
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  model?: string;
  temperature?: number;
  trace?: Trace;
}): Promise<{ data: T; model: string; usage: Usage }> {
  await assertAvailable();

  const model = args.model ?? config.chatModel;
  const temperature = args.temperature ?? 0.1;

  const generation = args.trace?.generation({
    name: args.operation,
    model,
    input: args.messages,
    modelParameters: { temperature }
  });

  const stopTimer = llmLatency.startTimer({
    operation: args.operation,
    model
  });

  try {
    const completion = await ollamaRequest<OllamaChatResponse>(
      "/api/chat",
      {
        model,
        messages: args.messages,
        stream: false,
        format: "json",
        options: {
          temperature
        }
      }
    );

    const content = completion.message?.content;

    if (!content) {
      throw new Error("The model returned an empty response.");
    }

    const data = JSON.parse(content) as T;

    const inputTokens = completion.prompt_eval_count ?? 0;
    const outputTokens = completion.eval_count ?? 0;

    const usage: Usage = {
      input: inputTokens,
      output: outputTokens,
      total: inputTokens + outputTokens
    };

    stopTimer();

    breaker.recordSuccess();

    llmRequests.inc({
      operation: args.operation,
      model,
      outcome: "success"
    });

    await recordTokens(args.operation, model, usage);

    generation?.end({
      output: data,
      usage
    });

    return {
      data,
      model,
      usage
    };
  } catch (error) {
    stopTimer();

    breaker.recordFailure();

    llmRequests.inc({
      operation: args.operation,
      model,
      outcome: "error"
    });

    generation?.end({
      level: "ERROR",
      statusMessage:
        error instanceof Error ? error.message : String(error)
    });

    throw error;
  }
}

/*
 * Embedding cache.
 */

function embeddingCacheKey(text: string): string {
  return `emb:${config.embeddingModel}:${createHash("sha256")
    .update(text)
    .digest("hex")}`;
}

// Float32 + base64 is approximately 4x smaller in Redis
// than storing a JSON number array.

function encodeVector(vector: number[]): string {
  return Buffer.from(new Float32Array(vector).buffer).toString("base64");
}

function decodeVector(encoded: string): number[] {
  const buffer = Buffer.from(encoded, "base64");

  return Array.from(
    new Float32Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength / 4
    )
  );
}

/*
 * Generate embeddings using Ollama.
 *
 * The /api/embed endpoint accepts multiple input strings.
 */

export async function embedTexts(
  texts: string[],
  args: {
    operation: string;
    useCache: boolean;
    trace?: Trace;
    batchSize?: number;
  }
): Promise<number[][]> {
  const inputs = texts.map((text) => text.slice(0, 8000));

  const results: Array<number[] | null> =
    new Array(inputs.length).fill(null);

  // 1. Check Redis cache.

  if (args.useCache) {
    const cached = await Promise.all(
      inputs.map((text) => cache.get(embeddingCacheKey(text)))
    );

    cached.forEach((value, index) => {
      if (value) {
        results[index] = decodeVector(value);
      }

      cacheEvents.inc({
        cache: "embedding",
        result: value ? "hit" : "miss"
      });
    });
  }

  // 2. Find inputs that are not cached.

  const missing = results
    .map((value, index) => (value ? -1 : index))
    .filter((index) => index >= 0);

  if (missing.length === 0) {
    return results as number[][];
  }

  await assertAvailable();

  const model = config.embeddingModel;
  const batchSize = args.batchSize ?? 64;

  // 3. Process missing inputs in batches.

  for (let start = 0; start < missing.length; start += batchSize) {
    const batch = missing.slice(start, start + batchSize);

    const span = args.trace?.generation({
      name: args.operation,
      model,
      input: { count: batch.length }
    });

    const stopTimer = llmLatency.startTimer({
      operation: args.operation,
      model
    });

    try {
      const response =
        await ollamaRequest<OllamaEmbeddingResponse>(
          "/api/embed",
          {
            model,
            input: batch.map((index) => inputs[index])
          }
        );

      if (
        !response.embeddings ||
        response.embeddings.length !== batch.length
      ) {
        throw new Error(
          "Ollama returned an unexpected number of embeddings."
        );
      }

      stopTimer();

      breaker.recordSuccess();

      llmRequests.inc({
        operation: args.operation,
        model,
        outcome: "success"
      });

      const tokens = response.prompt_eval_count ?? 0;

      await recordTokens(args.operation, model, {
        input: tokens,
        output: 0,
        total: tokens
      });

      span?.end({
        usage: {
          input: tokens,
          output: 0,
          total: tokens
        }
      });

      // 4. Store embeddings in their original positions.

      await Promise.all(
        response.embeddings.map(async (embedding, offset) => {
          const index = batch[offset];

          results[index] = embedding;

          if (args.useCache) {
            await cache.set(
              embeddingCacheKey(inputs[index]),
              encodeVector(embedding),
              config.embeddingCacheTtlHours * 3600
            );
          }
        })
      );
    } catch (error) {
      stopTimer();

      breaker.recordFailure();

      llmRequests.inc({
        operation: args.operation,
        model,
        outcome: "error"
      });

      span?.end({
        level: "ERROR",
        statusMessage:
          error instanceof Error ? error.message : String(error)
      });

      throw error;
    }
  }

  return results as number[][];
}

/*
 * LLM health/status information.
 */

export async function llmStatus() {
  let available = true;
  let reason: UnavailableReason | null = null;

  try {
    await assertAvailable();
  } catch (error) {
    available = false;

    reason =
      error instanceof LlmUnavailableError
        ? error.reason
        : null;
  }

  return {
    available,
    reason,

    circuitReopensAt: breaker.reopensAt
      ? new Date(breaker.reopensAt).toISOString()
      : null,

    tokensToday: await tokensUsedToday(),

    dailyTokenBudget: config.dailyTokenBudget || null,

    models: {
      chat: config.chatModel,
      strong: modelFor("strong"),
      embedding: config.embeddingModel
    }
  };
}
