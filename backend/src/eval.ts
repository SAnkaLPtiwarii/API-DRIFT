// RAG evaluation against a golden question set.
//
//   npm run eval -- --file evals/ishop-golden.json [--k 5] [--modes vector,keyword,hybrid,hybrid+rerank]
//                   [--answers] [--judge] [--min-hit 0.8]
//
// Retrieval metrics per mode: hit@1, hit@k, MRR (mean reciprocal rank of the first correct source).
// --answers also generates answers and checks expected phrases; --judge adds LLM-as-judge
// faithfulness (claims supported by context) and relevance scores, RAGAS-style.
// --min-hit makes the process exit non-zero when the best mode's hit@k is below the threshold (for CI).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { answerQuestion, type RetrievedSource } from "./ai.js";
import { hasOpenAiKey } from "./config.js";
import { pool } from "./db.js";
import { cache } from "./cache.js";
import { flushObservability } from "./observe.js";
import { chatJson } from "./llm.js";
import { searchKnowledge, type SearchMode } from "./search.js";

type GoldenQuestion = { id: string; question: string; expectedSources: string[]; answerContains?: string[] };
type GoldenSet = { name: string; service?: string; questions: GoldenQuestion[] };
type ModeName = "vector" | "keyword" | "hybrid" | "hybrid+rerank";

const MODES: Record<ModeName, { mode: SearchMode; rerank: boolean }> = {
  vector: { mode: "vector", rerank: false },
  keyword: { mode: "keyword", rerank: false },
  hybrid: { mode: "hybrid", rerank: false },
  "hybrid+rerank": { mode: "hybrid", rerank: true }
};

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function firstHitRank(sources: RetrievedSource[], expected: string[]): number | null {
  const needles = expected.map((item) => item.toLowerCase());
  const index = sources.findIndex((source) => needles.some((needle) => source.source.toLowerCase().includes(needle)));
  return index >= 0 ? index + 1 : null;
}

const mean = (values: number[]) => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0);
const pct = (value: number) => `${(value * 100).toFixed(0)}%`.padStart(5);

async function judge(question: string, sources: RetrievedSource[], answer: string) {
  const { data } = await chatJson<{ faithfulness?: number; relevance?: number; reason?: string }>({
    operation: "judge",
    temperature: 0,
    messages: [
      {
        role: "system",
        content: [
          "You grade answers produced by a retrieval-augmented system.",
          "faithfulness: 0 to 1, the share of the answer's claims that are supported by the context.",
          "relevance: 0 to 1, how directly the answer addresses the question.",
          "An answer that correctly says the context lacks the information is faithful.",
          'Return JSON: {"faithfulness": number, "relevance": number, "reason": string}.'
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({ gradeQuestion: question, context: sources.map(({ source, content }) => ({ source, content })), answer })
      }
    ]
  });
  const clamp = (value: unknown) => Math.min(1, Math.max(0, Number(value) || 0));
  return { faithfulness: clamp(data.faithfulness), relevance: clamp(data.relevance), reason: String(data.reason ?? "") };
}

async function main() {
  const file = arg("--file");
  if (!file) {
    console.error("Usage: npm run eval -- --file evals/ishop-golden.json [--k 5] [--modes ...] [--answers] [--judge] [--min-hit 0.8]");
    process.exit(1);
  }
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  const golden = JSON.parse(await readFile(file, "utf8")) as GoldenSet;
  const k = Number(arg("--k") ?? 5);
  const requested = (arg("--modes")?.split(",") ?? Object.keys(MODES)) as ModeName[];
  const modes = requested.filter((name) => {
    if (!(name in MODES)) throw new Error(`Unknown mode ${name}`);
    if (!hasOpenAiKey && name !== "keyword") {
      console.warn(`Skipping ${name}: needs OPENAI_API_KEY.`);
      return false;
    }
    return true;
  });

  console.log(`\n${golden.name}: ${golden.questions.length} questions, k=${k}\n`);
  console.log(`${"mode".padEnd(15)} ${"hit@1".padStart(5)} ${`hit@${k}`.padStart(5)} ${"MRR".padStart(5)} ${"avg ms".padStart(7)}`);

  const report: Record<string, unknown> = { name: golden.name, k, at: new Date().toISOString(), retrieval: {} };
  const summaries: Array<{ mode: ModeName; hitK: number }> = [];

  for (const name of modes) {
    const rows = [];
    for (const item of golden.questions) {
      const started = Date.now();
      const sources = await searchKnowledge(item.question, { service: golden.service, limit: k, ...MODES[name] });
      const rank = firstHitRank(sources, item.expectedSources);
      rows.push({ id: item.id, rank, ms: Date.now() - started, top: sources.slice(0, 3).map((source) => source.source) });
    }
    const hit1 = mean(rows.map((row) => (row.rank === 1 ? 1 : 0)));
    const hitK = mean(rows.map((row) => (row.rank ? 1 : 0)));
    const mrr = mean(rows.map((row) => (row.rank ? 1 / row.rank : 0)));
    const ms = mean(rows.map((row) => row.ms));
    console.log(`${name.padEnd(15)} ${pct(hit1)} ${pct(hitK)} ${mrr.toFixed(2).padStart(5)} ${ms.toFixed(0).padStart(7)}`);
    (report.retrieval as Record<string, unknown>)[name] = { hit1, hitK, mrr, avgMs: ms, rows };
    summaries.push({ mode: name, hitK });
  }

  const misses = (report.retrieval as Record<string, { rows: Array<{ id: string; rank: number | null; top: string[] }> }>)[modes.at(-1)!]?.rows.filter((row) => !row.rank);
  if (misses?.length) {
    console.log(`\nMisses for ${modes.at(-1)}:`);
    for (const miss of misses) console.log(`  - ${miss.id}: got ${miss.top.join(" | ") || "nothing"}`);
  }

  if (process.argv.includes("--answers") && hasOpenAiKey) {
    const best = [...summaries].sort((a, b) => b.hitK - a.hitK)[0]?.mode ?? "hybrid+rerank";
    const useJudge = process.argv.includes("--judge");
    console.log(`\nAnswer quality (retrieval: ${best}${useJudge ? ", LLM judge on" : ""})`);
    const rows = [];
    for (const item of golden.questions) {
      const sources = await searchKnowledge(item.question, { service: golden.service, limit: 8, ...MODES[best] });
      const { answer, citations } = await answerQuestion({ question: item.question, retrievedSources: sources, recentInvestigations: [] });
      const expected = item.answerContains ?? [];
      const contains = expected.length ? expected.every((phrase) => answer.toLowerCase().includes(phrase.toLowerCase())) : null;
      const scores = useJudge ? await judge(item.question, sources, answer) : null;
      rows.push({ id: item.id, contains, citations, ...scores, answer });
    }
    const checked = rows.filter((row) => row.contains !== null);
    const containsRate = mean(checked.map((row) => (row.contains ? 1 : 0)));
    console.log(`  expected phrases present: ${pct(containsRate)} (${checked.length} checked)`);
    if (useJudge) {
      console.log(`  faithfulness: ${mean(rows.map((row) => row.faithfulness ?? 0)).toFixed(2)}`);
      console.log(`  relevance:    ${mean(rows.map((row) => row.relevance ?? 0)).toFixed(2)}`);
    }
    report.answers = { retrieval: best, containsRate, rows };
  }

  const outDir = path.resolve("evals/results");
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(outFile, JSON.stringify(report, null, 2));
  console.log(`\nFull report: ${path.relative(process.cwd(), outFile)}`);

  const minHit = arg("--min-hit");
  const bestHit = Math.max(0, ...summaries.map((summary) => summary.hitK));
  if (minHit && bestHit < Number(minHit)) {
    console.error(`FAIL: best hit@${k} ${pct(bestHit).trim()} is below --min-hit ${minHit}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  // Close every connection, or the Redis cache client keeps the process alive.
  .finally(() => Promise.allSettled([pool?.end(), cache.close(), flushObservability()]));
