import { z } from "zod";

const MAX_JSON_DEPTH = 64;

// Iterative, so a deeply nested payload can't overflow the stack here.
export function withinDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (node === null || typeof node !== "object") continue;
    if (depth >= maxDepth) return false;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push([child, depth + 1]);
  }
  return true;
}

// Bodies arrive through express.json(), so they are already valid JSON; only presence and depth
// need checking. The depth cap protects the recursive shapeOf/detectDrift. (A recursive z.union
// validator cost ~113 ms of CPU per 30 KB flight-search response.)
const jsonValue = z.custom<unknown>((value) => value !== undefined && withinDepth(value, MAX_JSON_DEPTH), {
  message: `Expected a JSON value nested at most ${MAX_JSON_DEPTH} levels deep`
});

export const investigationSchema = z.object({
  endpoint: z.string().min(1).max(500),
  service: z.string().max(200).optional().default("unknown-service"),
  baselineEnvironment: z.string().min(1).max(100),
  currentEnvironment: z.string().min(1).max(100),
  baseline: jsonValue,
  current: jsonValue,
  errorLogs: z.array(z.string().max(5000)).max(30).optional().default([])
});

export const knowledgeSchema = z.object({
  content: z.string().min(20).max(20000),
  source: z.string().min(1).max(500),
  service: z.string().max(200).optional(),
  environment: z.string().max(100).optional()
});

export const snapshotSchema = z.object({
  service: z.string().min(1).max(200),
  environment: z.string().min(1).max(100),
  method: z.string().min(1).max(10),
  endpoint: z.string().min(1).max(2000),
  status: z.number().int().min(100).max(599),
  body: jsonValue,
  // Overrides REFERENCE_ENVIRONMENT for this snapshot.
  baselineEnvironment: z.string().min(1).max(100).optional()
});

export const listInvestigationsSchema = z.object({
  service: z.string().max(200).optional(),
  kind: z.enum(["manual", "snapshot"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50)
});

export const askSchema = z.object({
  question: z.string().min(3).max(2000),
  service: z.string().max(200).optional()
});

export const feedbackSchema = z.object({
  targetType: z.enum(["ask", "investigation"]),
  targetId: z.number().int().positive(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().max(2000).optional()
});
