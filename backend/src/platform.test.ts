import { test } from "node:test";
import assert from "node:assert/strict";
import { fuseRankings, keywordTokens } from "./search.js";
import { CircuitBreaker } from "./llm.js";
import { MemoryCache } from "./cache.js";

test("keyword tokens split camelCase and paths and drop stopwords", () => {
  const tokens = keywordTokens("Which controller handles getFlightSeachList at /middleware/flights/search?");
  for (const token of ["controller", "handles", "getflightseachlist", "flight", "seach", "list", "middleware", "flights", "search"]) {
    assert.ok(tokens.includes(token), token);
  }
  assert.ok(!tokens.includes("which") && !tokens.includes("at"));
});

test("reciprocal rank fusion rewards documents found by both retrievers", () => {
  const vector = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const keyword = [{ id: 3 }, { id: 4 }, { id: 1 }];
  const fused = fuseRankings([vector, keyword]);
  assert.deepEqual(fused.map((item) => item.id), [1, 3, 2, 4]);
  assert.ok(Math.abs(fused[0].score - (1 / 61 + 1 / 63)) < 1e-12);
});

test("fusion keeps fields from both lists", () => {
  const fused = fuseRankings([[{ id: 7, similarity: 0.9 }], [{ id: 7, keywordRank: 0.4 }]] as Array<Array<{ id: number; similarity?: number; keywordRank?: number }>>);
  assert.equal(fused[0].similarity, 0.9);
  assert.equal(fused[0].keywordRank, 0.4);
});

test("circuit breaker opens after threshold failures and closes after cooldown", () => {
  let now = 0;
  const breaker = new CircuitBreaker(3, 1000, () => now);
  breaker.recordFailure();
  breaker.recordFailure();
  breaker.recordSuccess();
  breaker.recordFailure();
  breaker.recordFailure();
  assert.equal(breaker.isOpen, false);
  breaker.recordFailure();
  assert.equal(breaker.isOpen, true);
  now = 1001;
  assert.equal(breaker.isOpen, false);
});

test("memory cache expires entries, evicts oldest and counts", async () => {
  const cache = new MemoryCache(2);
  await cache.set("a", "1", 60);
  await cache.set("b", "2", 60);
  await cache.get("a"); // touch a, so b is now the oldest
  await cache.set("c", "3", 60);
  assert.equal(await cache.get("b"), null);
  assert.equal(await cache.get("a"), "1");
  await cache.set("short", "x", -1);
  assert.equal(await cache.get("short"), null);
  assert.equal(await cache.incrBy("n", 5, 60), 5);
  assert.equal(await cache.incrBy("n", 2, 60), 7);
});
