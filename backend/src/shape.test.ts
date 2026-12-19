import { test } from "node:test";
import assert from "node:assert/strict";
import { compareShapes, shapeHash, shapeOf } from "./shape.js";

test("shape ignores values, only structure", () => {
  const a = shapeOf({ price: 10, name: "x", items: [{ id: 1 }] });
  const b = shapeOf({ name: "y", price: 99, items: [{ id: 7 }, { id: 8 }] });
  assert.equal(shapeHash(a), shapeHash(b));
  assert.deepEqual(compareShapes(a, b), []);
});

test("detects removed, added and type-changed fields including inside arrays", () => {
  const baseline = shapeOf({ voucher: { id: 123, status: "ACTIVE" }, list: [{ fare: 10 }] });
  const current = shapeOf({ voucher: { id: "123", status: null, expiresAt: "2026" }, list: [{ fare: "10" }] });
  assert.deepEqual(compareShapes(baseline, current), [
    { path: "$.list[*].fare", type: "type_changed", baseline: "number", current: "string" },
    { path: "$.voucher.expiresAt", type: "added", current: "string" },
    { path: "$.voucher.id", type: "type_changed", baseline: "number", current: "string" },
    { path: "$.voucher.status", type: "type_changed", baseline: "string", current: "null" }
  ]);
});

test("empty arrays and optional/nullable array elements do not create drift", () => {
  assert.deepEqual(compareShapes(shapeOf({ list: [] }), shapeOf({ list: [{ id: 1 }] })), []);
  const mixed = shapeOf({ list: [{ id: 1 }, { id: 2, note: "n" }, null] });
  assert.deepEqual(compareShapes(mixed, shapeOf({ list: [{ id: 3, note: "m" }] })), []);
});
