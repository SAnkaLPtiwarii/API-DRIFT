import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { redact as serverRedact, redactValue as serverRedactValue } from "./redact.js";
import { fingerprint, ingestBatchSchema, normalizeMessage } from "./telemetry.js";

const require = createRequire(import.meta.url);
const { maskShape, createDriftAgent, redact: sdkRedact } = require("../../sdk/node/index.js");

test("error messages that differ only by ids/numbers/quoted values group together", () => {
  assert.equal(
    normalizeMessage("Order 12345 not found for user 'alice'"),
    normalizeMessage("Order 99 not found for user 'bob'")
  );
  assert.equal(
    normalizeMessage("timeout calling 3f2b9c1e-1111-4a4a-9b9b-123456789abc"),
    normalizeMessage("timeout calling 0a0b0c0d-2222-4b4b-8c8c-abcdefabcdef")
  );
  assert.notEqual(normalizeMessage("Order not found"), normalizeMessage("Payment declined"));
});

test("fingerprint separates endpoints, statuses and environments but not request ids", () => {
  const batch = { service: "orders", environment: "uat" };
  const base = { direction: "inbound" as const, method: "POST", endpoint: "/orders/1/pay", status: 500, latencyMs: 5, error: { type: "TypeError", message: "x is null" } };
  const fp = fingerprint(batch, base, "/orders/:id/pay");
  assert.equal(fp, fingerprint(batch, { ...base, requestId: "other" } as never, "/orders/:id/pay"));
  assert.notEqual(fp, fingerprint(batch, { ...base, status: 503 }, "/orders/:id/pay"));
  assert.notEqual(fp, fingerprint({ ...batch, environment: "prod" }, base, "/orders/:id/pay"));
  assert.notEqual(fp, fingerprint(batch, base, "/orders/:id/refund"));
});

test("ingest batch schema applies defaults and bounds", () => {
  const parsed = ingestBatchSchema.parse({ service: "s", environment: "uat", events: [{ method: "GET", endpoint: "/a", status: 200, latencyMs: 3 }] });
  assert.equal(parsed.events[0].direction, "inbound");
  assert.deepEqual(parsed.snapshots, []);
  assert.equal(ingestBatchSchema.safeParse({ service: "s", environment: "uat", events: [{ method: "GET", endpoint: "/a", status: 999, latencyMs: 3 }] }).success, false);
});

test("SDK masks every value but keeps the structure", () => {
  const masked = maskShape({ email: "a@b.com", card: { last4: "4242", amount: 499, saved: true }, tags: ["vip", "beta"], note: null });
  assert.deepEqual(masked, { email: "", card: { last4: "", amount: 0, saved: false }, tags: ["", ""], note: null });
  assert.equal(JSON.stringify(masked).includes("a@b.com"), false);
});

const PII_CASES: Array<[string, string]> = [
  ["card 4111 1111 1111 1111 declined", "card [CARD ****1111] declined"],
  ["card=5500-0000-0000-0004 cvv=123", 'card=[CARD ****0004] cvv="[REDACTED]"'],
  ["aadhaar 2345 6789 0123 pan ABCPE1234F", "aadhaar [AADHAAR] pan [PAN]"],
  ["call +91 98765 43210 or 9876543210", "call [PHONE] or [PHONE]"],
  ["mail rahul.k@kotak.com upi rahul@okhdfcbank", "mail [EMAIL] upi [UPI]"],
  ['{"password":"hunter2","otp":"482913","user":"u1"}', '{"password":"[REDACTED]","otp":"[REDACTED]","user":"u1"}'],
  ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk", "Authorization: Bearer [REDACTED]"],
  // must not change: ids, refs, urls, stack frames, amounts, timestamps
  ["trace 3f2b9c1e-1111-4a4a-9b9b-123456789abc booking BK20261202001", "trace 3f2b9c1e-1111-4a4a-9b9b-123456789abc booking BK20261202001"],
  ["POST https://api.supplier.com/flights/search 503 in 1834ms at 2026-12-02T10:11:12Z", "POST https://api.supplier.com/flights/search 503 in 1834ms at 2026-12-02T10:11:12Z"],
  ["at handler (/app/src/services/http/server-fetch.ts:52:10)", "at handler (/app/src/services/http/server-fetch.ts:52:10)"],
  ["amount 125000 order 1234567890", "amount 125000 order 1234567890"]
];

test("PII and secrets are masked; ids, urls and stack frames are kept", () => {
  for (const [input, expected] of PII_CASES) assert.equal(serverRedact(input), expected, input);
});

test("SDK and server masking behave identically", () => {
  for (const [input] of PII_CASES) assert.equal(sdkRedact(input), serverRedact(input), input);
});

test("processBatch input is masked before storage (server layer)", () => {
  const masked = serverRedactValue({ headers: { authorization: "Bearer abc", "x-trace-id": "t-1" }, nested: { pin: "1234", note: "card 4111111111111111" } });
  assert.deepEqual(masked, { headers: { authorization: "[REDACTED]", "x-trace-id": "t-1" }, nested: { pin: "[REDACTED]", note: "card [CARD ****1111]" } });
});

test("SDK disables itself without url/apiKey instead of throwing", () => {
  const agent = createDriftAgent({ service: "s", url: "", apiKey: "" });
  assert.equal(agent.enabled, false);
  assert.throws(() => createDriftAgent({}), /service/);
});
