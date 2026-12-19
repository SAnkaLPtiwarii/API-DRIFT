// Indexes a project's docs, API spec and route map into the RAG knowledge base.
//
//   npm run ingest -- --root ../../ishop-project --service ishop-middleware [--include-code] [--dry-run] [--no-prune]
//
// Reads files only; never modifies the target project. `.env*` files are never read.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { hasOpenAiKey } from "./config.js";
import { ensureSchema, pool } from "./db.js";
import { cache } from "./cache.js";
import { flushObservability } from "./observe.js";
import { packText, redactSecrets, splitCode, splitMarkdown, type Chunk } from "./chunking.js";
import { upsertKnowledgeChunks } from "./retrieval.js";

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".git", ".angular", ".next", "coverage", "logs", "vendor", "tmp", ".cache"
]);
const CODE_DIRS = new Set(["controllers", "services", "common", "validators"]);
const MAX_FILE_BYTES = 300_000;

type Options = {
  root: string;
  service: string;
  origin: string;
  includeCode: boolean;
  dryRun: boolean;
  prune: boolean;
};

function parseArgs(argv: string[]): Options {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const root = value("--root");
  if (!root) {
    console.error("Usage: npm run ingest -- --root <project dir> [--service <name>] [--include-code] [--dry-run] [--no-prune]");
    process.exit(1);
  }
  const service = value("--service") ?? path.basename(path.resolve(root));
  return {
    root: path.resolve(root),
    service,
    origin: value("--origin") ?? `ingest:${service}`,
    includeCode: argv.includes("--include-code"),
    dryRun: argv.includes("--dry-run"),
    prune: !argv.includes("--no-prune")
  };
}

async function walk(dir: string, files: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(full, files);
    } else if (entry.isFile() && !entry.name.startsWith(".env")) {
      files.push(full);
    }
  }
  return files;
}

async function readSmall(file: string): Promise<string | null> {
  const info = await stat(file);
  return info.size > MAX_FILE_BYTES ? null : readFile(file, "utf8");
}

// ---- Swagger / OpenAPI -------------------------------------------------------

type SwaggerOperation = {
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; type?: string; schema?: { properties?: Record<string, unknown> } }>;
  requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, unknown> } }> };
  responses?: Record<string, { description?: string }>;
};

function describeOperation(method: string, route: string, op: SwaggerOperation): string {
  const lines = [`${method.toUpperCase()} ${route}`];
  const text = [op.summary, op.description].filter((item) => item && item.trim()).join(" — ");
  if (text) lines.push(`  ${text}`);
  if (op.tags?.length) lines.push(`  tags: ${op.tags.join(", ")}`);
  for (const param of op.parameters ?? []) {
    const fields = param.schema?.properties ? ` {${Object.keys(param.schema.properties).join(", ")}}` : "";
    lines.push(`  param ${param.name} (${param.in}${param.required ? ", required" : ""}${param.type ? `, ${param.type}` : ""})${fields}`);
  }
  for (const [mediaType, body] of Object.entries(op.requestBody?.content ?? {})) {
    const fields = body.schema?.properties ? Object.keys(body.schema.properties).join(", ") : "";
    lines.push(`  body ${mediaType}${fields ? ` {${fields}}` : ""}`);
  }
  const responses = Object.entries(op.responses ?? {}).map(([code, response]) => `${code} ${response.description ?? ""}`.trim());
  if (responses.length) lines.push(`  responses: ${responses.join("; ")}`);
  return lines.join("\n");
}

// Groups operations by first path segment: autogen specs are terse, so one chunk per
// operation would be mostly boilerplate.
function swaggerChunks(spec: { paths?: Record<string, Record<string, SwaggerOperation>>; basePath?: string }, file: string): Chunk[] {
  const groups = new Map<string, string[]>();
  for (const [route, operations] of Object.entries(spec.paths ?? {})) {
    const group = `/${route.split("/").filter(Boolean)[0] ?? ""}`;
    for (const [method, op] of Object.entries(operations)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(describeOperation(method, route, op));
    }
  }

  const chunks: Chunk[] = [];
  for (const [group, operations] of groups) {
    const header = `API specification: ${file}\nRoute group: ${group}${spec.basePath ? ` (basePath ${spec.basePath})` : ""}\n\n`;
    const pieces = packText(operations.join("\n\n"), 3000 - header.length, 0);
    pieces.forEach((piece, index) =>
      chunks.push({
        content: header + piece,
        source: `${file} ${group}/*${pieces.length > 1 ? ` (part ${index + 1})` : ""}`
      })
    );
  }
  return chunks;
}

// ---- Express route map -------------------------------------------------------

// Finds which URL prefix each routes/<name>.js router is mounted at in an Express entry file.
function mountPrefixes(entrySource: string): Map<string, string[]> {
  const routerFile = new Map<string, string>();
  for (const match of entrySource.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"`]\.\/routes\/([^'"`]+?)(?:\.js)?['"`]\s*\)/g)) {
    routerFile.set(match[1], match[2]);
  }

  const prefixes = new Map<string, string[]>();
  const uses = [...entrySource.matchAll(/(?:app|router)\.use\(\s*['"`]([^'"`]+)['"`]/g)];
  uses.forEach((use, index) => {
    const end = uses[index + 1]?.index ?? Math.min(entrySource.length, use.index! + 600);
    const window = entrySource.slice(use.index!, end);
    for (const [variable, file] of routerFile) {
      if (new RegExp(`\\b${variable}\\b`).test(window)) {
        prefixes.set(file, [...(prefixes.get(file) ?? []), use[1]]);
      }
    }
  });
  return prefixes;
}

function joinRoute(prefix: string, route: string): string {
  return `${prefix.replace(/\/$/, "")}/${route.replace(/^\//, "")}`.replace(/\/$/, "") || "/";
}

function routeMapChunks(source: string, file: string, prefixes: string[]): Chunk[] {
  const controllers = [...source.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"`]([^'"`]*controllers?[^'"`]*)['"`]\s*\)/g)]
    .map((match) => `${match[1]} = ${match[2]}`);
  const routes: string[] = [];
  for (const match of source.matchAll(/router\.(get|post|put|patch|delete|all)\(\s*['"`]([^'"`]+)['"`]\s*,\s*([^\n]+?)\)\s*;?\s*$/gm)) {
    const handlers = match[3].split(",").map((handler) => handler.trim()).filter(Boolean);
    // Routers mounted under many prefixes keep relative paths; the header lists the prefixes.
    const urls = prefixes.length && prefixes.length <= 2 ? prefixes.map((prefix) => joinRoute(prefix, match[2])) : [match[2]];
    routes.push(`${match[1].toUpperCase()} ${urls.join(" | ")} -> ${handlers.join(" → ")}`);
  }
  if (!routes.length) return [];

  const header = [
    `Route map: ${file}`,
    `Mounted at: ${prefixes.length ? prefixes.join(", ") : "unknown (not found in entry file)"}`,
    controllers.length ? `Controllers: ${controllers.join("; ")}` : ""
  ].filter(Boolean).join("\n") + "\n\n";
  const pieces = packText(routes.join("\n"), 3000 - header.length, 0);
  return pieces.map((piece, index) => ({
    content: header + redactSecrets(piece),
    source: `${file} (route map${pieces.length > 1 ? `, part ${index + 1}` : ""})`
  }));
}

// ---- Main --------------------------------------------------------------------

async function collectChunks(options: Options): Promise<Map<string, Chunk[]>> {
  const files = await walk(options.root);
  const rel = (file: string) => path.relative(path.dirname(options.root), file).split(path.sep).join("/");
  const byKind = new Map<string, Chunk[]>([["markdown", []], ["swagger", []], ["routes", []], ["code", []]]);

  for (const file of files) {
    const name = path.basename(file);
    if (/\.md$/i.test(name)) {
      const text = await readSmall(file);
      if (text) byKind.get("markdown")!.push(...splitMarkdown(text, rel(file)));
    } else if (/^(swagger|openapi)[\w.-]*\.json$/i.test(name)) {
      const text = await readSmall(file);
      if (!text) continue;
      try {
        byKind.get("swagger")!.push(...swaggerChunks(JSON.parse(text), rel(file)));
      } catch {
        console.warn(`Skipping unparseable spec ${rel(file)}`);
      }
    }
  }

  const routeFiles = files.filter((file) => path.basename(path.dirname(file)) === "routes" && /\.[jt]s$/.test(file));
  const prefixCache = new Map<string, Map<string, string[]>>();
  for (const file of routeFiles) {
    const appDir = path.dirname(path.dirname(file));
    if (!prefixCache.has(appDir)) {
      let prefixes = new Map<string, string[]>();
      for (const entry of ["server.js", "app.js", "server.ts", "app.ts"]) {
        const source = await readSmall(path.join(appDir, entry)).catch(() => null);
        if (source) {
          prefixes = mountPrefixes(source);
          break;
        }
      }
      prefixCache.set(appDir, prefixes);
    }
    const source = await readSmall(file);
    if (!source) continue;
    const routeName = path.basename(file).replace(/\.[jt]s$/, "");
    byKind.get("routes")!.push(...routeMapChunks(source, rel(file), prefixCache.get(appDir)!.get(routeName) ?? []));
  }

  if (options.includeCode) {
    const codeFiles = files.filter(
      (file) =>
        /\.[jt]s$/.test(file) &&
        !/\.(min|spec|test)\.[jt]s$/.test(file) &&
        path.relative(options.root, file).split(path.sep).some((segment) => CODE_DIRS.has(segment))
    );
    for (const file of codeFiles) {
      const source = await readSmall(file);
      if (source) byKind.get("code")!.push(...splitCode(source, rel(file)));
    }
  }

  return byKind;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  console.log(`Scanning ${options.root} (service: ${options.service}, origin: ${options.origin})`);

  const byKind = await collectChunks(options);
  const chunks = [...byKind.values()].flat();
  for (const [kind, items] of byKind) {
    const chars = items.reduce((total, chunk) => total + chunk.content.length, 0);
    console.log(`  ${kind.padEnd(9)} ${String(items.length).padStart(5)} chunks  ${(chars / 1000).toFixed(1)}k chars`);
  }
  if (!options.includeCode) console.log("  (controller/service code skipped; pass --include-code to index it)");

  if (options.dryRun) {
    for (const chunk of chunks) console.log(`\n--- ${chunk.source} ---\n${chunk.content.slice(0, 400)}`);
    console.log(`\nDry run: ${chunks.length} chunks, nothing embedded or stored.`);
    return;
  }

  if (!hasOpenAiKey) throw new Error("OPENAI_API_KEY is required to embed chunks. Use --dry-run to preview.");
  if (!pool) throw new Error("DATABASE_URL is not configured.");

  await ensureSchema();
  const result = await upsertKnowledgeChunks({
    chunks,
    service: options.service,
    origin: options.origin,
    prune: options.prune,
    onProgress: (done, total) => console.log(`  embedded ${done}/${total}`)
  });
  console.log(`Done: ${result.inserted} new, ${result.unchanged} unchanged, ${result.pruned} stale removed.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  // Close every connection, or the Redis cache client keeps the process alive.
  .finally(() => Promise.allSettled([pool?.end(), cache.close(), flushObservability()]));
