import { Langfuse } from "langfuse";
import { config } from "./config.js";
import { logger } from "./logger.js";

// Thin wrapper over Langfuse so the rest of the code never checks whether tracing is enabled.
// Every LLM call, retrieval and pipeline run becomes a span/generation in one trace.

const langfuse =
  config.langfuse.publicKey && config.langfuse.secretKey
    ? new Langfuse({
        publicKey: config.langfuse.publicKey,
        secretKey: config.langfuse.secretKey,
        baseUrl: config.langfuse.baseUrl
      })
    : null;

export const observabilityEnabled = Boolean(langfuse);

export type Usage = { input: number; output: number; total: number };

export interface Observation {
  end(args?: { output?: unknown; usage?: Usage; level?: "DEFAULT" | "WARNING" | "ERROR"; statusMessage?: string }): void;
}

export interface Trace {
  readonly id: string | null;
  span(name: string, input?: unknown): Observation;
  generation(args: { name: string; model: string; input: unknown; modelParameters?: Record<string, string | number> }): Observation;
  end(output?: unknown): void;
}

const noop: Observation = { end() {} };

export function startTrace(name: string, args: { input?: unknown; metadata?: Record<string, unknown> } = {}): Trace {
  if (!langfuse) {
    return { id: null, span: () => noop, generation: () => noop, end() {} };
  }
  const trace = langfuse.trace({ name, input: args.input, metadata: args.metadata });
  return {
    id: trace.id,
    span(spanName, input) {
      const span = trace.span({ name: spanName, input });
      return { end: (result) => span.end({ output: result?.output, level: result?.level, statusMessage: result?.statusMessage }) };
    },
    generation({ name: generationName, model, input, modelParameters }) {
      const generation = trace.generation({ name: generationName, model, input, modelParameters });
      return {
        end: (result) =>
          generation.end({
            output: result?.output,
            usage: result?.usage,
            level: result?.level,
            statusMessage: result?.statusMessage
          })
      };
    },
    end(output) {
      trace.update({ output });
    }
  };
}

export function scoreTrace(traceId: string, name: string, value: number, comment?: string): void {
  langfuse?.score({ traceId, name, value, comment });
}

export async function flushObservability(): Promise<void> {
  if (!langfuse) return;
  try {
    await langfuse.shutdownAsync();
  } catch (error) {
    logger.warn({ err: error }, "langfuse flush failed");
  }
}
