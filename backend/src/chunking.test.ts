import { test } from "node:test";
import assert from "node:assert/strict";
import { packText, redactSecrets, splitCode, splitMarkdown } from "./chunking.js";
import { normalizeEndpoint } from "./snapshots.js";

test("markdown is split by heading with breadcrumb sources", () => {
  const md = "# Guide\nIntro text that is long enough to keep around.\n## Setup\nRun the installer and configure the settings file.\n```\n# not a heading\n```";
  const chunks = splitMarkdown(md, "docs/guide.md");
  assert.deepEqual(chunks.map((chunk) => chunk.source), ["docs/guide.md § Guide", "docs/guide.md § Guide > Setup"]);
  assert.match(chunks[1].content, /# not a heading/);
});

test("packText respects the size limit", () => {
  const text = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} `.repeat(20)).join("\n\n");
  for (const piece of packText(text, 1000, 200)) assert.ok(piece.length <= 1000);
});

test("secrets and emails are redacted", () => {
  const out = redactSecrets('DB_PASSWORD=hunter22\nconst apiKey = "sk-abcdef123456";\nmail ops@example.com\nkey AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd\nhook "https://acme.webhook.office.com/webhookb2/abc/IncomingWebhook/def"\nhttps://user:pa55@db.local/x');
  assert.doesNotMatch(out, /hunter22|sk-abcdef123456|ops@example\.com|AbCdEfGhIj|webhookb2|pa55/);
});

test("code is split at declarations and labelled by function name", () => {
  const code = "const axios = require('axios')\n\nasync function getFlights(req, res) {\n  return 1\n}\n\nexports.cancel = async (req, res) => {}\n";
  const chunks = splitCode(code, "controllers/flights.js");
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].source, "controllers/flights.js › getFlights, cancel");
  assert.doesNotMatch(chunks[0].content, /require\('axios'\)/);
});

test("endpoints are normalized to route keys", () => {
  assert.equal(normalizeEndpoint("https://api.example.com/orders/12345/items?x=1"), "/orders/:id/items");
  assert.equal(normalizeEndpoint("/booking/3f2b8c1e-1d2a-4c5b-9e7f-0a1b2c3d4e5f/"), "/booking/:id");
  assert.equal(normalizeEndpoint("/flights/save-customerTravellerInfo"), "/flights/save-customerTravellerInfo");
});

test("snapshot schema requires a body and rejects pathologically deep JSON", async () => {
  const { snapshotSchema } = await import("./schemas.js");
  const base = { service: "s", environment: "uat", method: "GET", endpoint: "/x", status: 200 };
  assert.equal(snapshotSchema.safeParse({ ...base, body: { a: [1, { b: null }] } }).success, true);
  assert.equal(snapshotSchema.safeParse({ ...base, body: null }).success, true);
  assert.equal(snapshotSchema.safeParse(base).success, false);
  let deep: unknown = 1;
  for (let i = 0; i < 100; i++) deep = { child: deep };
  assert.equal(snapshotSchema.safeParse({ ...base, body: deep }).success, false);
});
