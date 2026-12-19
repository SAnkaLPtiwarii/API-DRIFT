export type Chunk = { content: string; source: string };

const SECRET_PATTERNS: Array<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[REDACTED_JWT]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  // Webhook URLs (Teams/Slack/Discord) are credentials in themselves.
  [/https?:\/\/[^\s'"`]*(?:webhook|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)[^\s'"`]*/gi, "[REDACTED_WEBHOOK_URL]"],
  [/(https?:\/\/)[^\s/:@'"`]+:[^\s/@'"`]+@/gi, "$1[REDACTED_CREDENTIALS]@"],
  // ENV-style lines with UPPER_CASE names: DB_PASSWORD=..., API_KEY: ...
  [/^(\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|PASS|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|ENC\w*KEY)[A-Z0-9_]*\s*[=:]\s*)(\S.*)$/gm, "$1[REDACTED]"],
  // Quoted literals assigned to secret-looking names in code/JSON.
  [/(\b[\w-]*(?:secret|password|passwd|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key)[\w-]*["']?\s*[:=]\s*)(["'`])([^"'`\s]{6,})\2/gi, "$1$2[REDACTED]$2"],
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[EMAIL]"],
  // Long mixed-case alphanumeric runs (keys, hashes, base64 blobs).
  [/\b[A-Za-z0-9+_-]{40,}={0,2}/g, (match) => (/\d/.test(match) && /[a-z]/.test(match) && /[A-Z]/.test(match) ? "[REDACTED]" : match)],
  [/\b[a-f0-9]{32,}\b/gi, (match) => (/\d/.test(match) && /[a-f]/i.test(match) ? "[REDACTED]" : match)]
];

export function redactSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = typeof replacement === "string" ? result.replace(pattern, replacement) : result.replace(pattern, replacement);
  }
  return result;
}

function hardSplit(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const pieces: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (line.length > maxChars) {
      if (current) pieces.push(current);
      current = "";
      for (let start = 0; start < line.length; start += maxChars) pieces.push(line.slice(start, start + maxChars));
      continue;
    }
    if (current && current.length + line.length + 1 > maxChars) {
      pieces.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function tailAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(-maxChars);
  const boundary = tail.search(/\s/);
  return boundary === -1 ? tail : tail.slice(boundary + 1);
}

// Greedily packs paragraphs into pieces of at most maxChars, carrying `overlap`
// characters of the previous piece forward so context isn't cut mid-thought.
export function packText(text: string, maxChars = 3000, overlap = 400): string[] {
  const units = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .flatMap((paragraph) => hardSplit(paragraph, maxChars));

  const pieces: string[] = [];
  let current = "";
  for (const unit of units) {
    if (current && current.length + unit.length + 2 > maxChars) {
      pieces.push(current);
      const tail = overlap > 0 ? tailAtWordBoundary(current, overlap) : "";
      current = tail && tail.length + unit.length + 2 <= maxChars ? `${tail}\n\n${unit}` : unit;
    } else {
      current = current ? `${current}\n\n${unit}` : unit;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function labelParts(source: string, pieces: string[]): string[] {
  return pieces.map((_, index) => (pieces.length > 1 ? `${source} (part ${index + 1})` : source));
}

// Splits Markdown by #/##/### headings (ignoring fenced code), then packs each section.
export function splitMarkdown(text: string, file: string, maxChars = 3000, overlap = 400): Chunk[] {
  const sections: Array<{ heading: string; lines: string[] }> = [{ heading: "", lines: [] }];
  const stack: string[] = [];
  let inFence = false;

  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = !inFence && /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      const level = match[1].length;
      stack.length = level - 1;
      stack[level - 1] = match[2];
      sections.push({ heading: stack.filter(Boolean).join(" > "), lines: [] });
    } else {
      sections[sections.length - 1].lines.push(line);
    }
  }

  const chunks: Chunk[] = [];
  for (const section of sections) {
    const body = redactSecrets(section.lines.join("\n")).trim();
    if (body.length < 40) continue;
    const header = `Document: ${file}${section.heading ? `\nSection: ${section.heading}` : ""}\n\n`;
    const pieces = packText(body, maxChars - header.length, overlap);
    const labels = labelParts(section.heading ? `${file} § ${section.heading}` : file, pieces);
    pieces.forEach((piece, index) => chunks.push({ content: header + piece, source: labels[index] }));
  }
  return chunks;
}

const CODE_BOUNDARY =
  /^(?:async\s+)?function\s+\w+|^(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)|^(?:module\.)?exports\.\w+\s*=|^class\s+\w+/;
const DECLARED_NAME =
  /^(?:async\s+)?function\s+(\w+)|^(?:const|let|var)\s+(\w+)|^(?:module\.)?exports\.(\w+)|^class\s+(\w+)/;
const PREAMBLE_ONLY = /^(?:\s*|\s*\/\/.*|\s*\/?\*.*|.*require\(.*\).*|\s*import\s.*|\s*["']use strict["'];?)$/;

// Splits JS/TS at top-level declarations and packs adjacent ones up to maxChars.
export function splitCode(text: string, file: string, maxChars = 3000): Chunk[] {
  const segments: Array<{ name: string | null; text: string }> = [];
  let current: { name: string | null; lines: string[] } = { name: null, lines: [] };

  for (const line of text.split(/\r?\n/)) {
    if (CODE_BOUNDARY.test(line) && current.lines.some((existing) => existing.trim())) {
      segments.push({ name: current.name, text: current.lines.join("\n") });
      current = { name: null, lines: [] };
    }
    if (current.name === null && CODE_BOUNDARY.test(line)) {
      const match = DECLARED_NAME.exec(line);
      current.name = match ? match.slice(1).find(Boolean) ?? null : null;
    }
    current.lines.push(line);
  }
  segments.push({ name: current.name, text: current.lines.join("\n") });

  const useful = segments.filter(
    (segment) => segment.text.trim() && !segment.text.split("\n").every((line) => PREAMBLE_ONLY.test(line))
  );

  const header = `File: ${file}\n\n`;
  const budget = maxChars - header.length;
  const chunks: Chunk[] = [];
  let names: string[] = [];
  let buffer = "";

  const flush = () => {
    if (!buffer.trim()) return;
    const label = names.length ? `${file} › ${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}` : file;
    chunks.push({ content: header + redactSecrets(buffer.trim()), source: label });
    names = [];
    buffer = "";
  };

  for (const segment of useful) {
    for (const piece of hardSplit(segment.text.trim(), budget)) {
      if (buffer && buffer.length + piece.length + 2 > budget) flush();
      buffer = buffer ? `${buffer}\n\n${piece}` : piece;
      if (segment.name && !names.includes(segment.name)) names.push(segment.name);
    }
  }
  flush();
  return chunks;
}
