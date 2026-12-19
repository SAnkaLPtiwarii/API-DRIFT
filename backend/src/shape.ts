import { createHash } from "node:crypto";
import type { Drift } from "./driftDetector.js";

// Structural signature of a JSON value: keys and types, never values.
// Leaves are type names ("string", "number", ..., or a union like "number|string").
// `array: null` means the array was empty, so its element shape is unknown.
export type Shape =
  | string
  | { object: Record<string, Shape> }
  | { array: Shape | null };

const MAX_ARRAY_SAMPLES = 50;

function isObjectShape(shape: Shape): shape is { object: Record<string, Shape> } {
  return typeof shape === "object" && "object" in shape;
}

function isArrayShape(shape: Shape): shape is { array: Shape | null } {
  return typeof shape === "object" && "array" in shape;
}

export function describeShape(shape: Shape): string {
  if (typeof shape === "string") return shape;
  return isArrayShape(shape) ? "array" : "object";
}

export function shapeOf(value: unknown): Shape {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    let items: Shape | null = null;
    for (const item of value.slice(0, MAX_ARRAY_SAMPLES)) {
      const itemShape = shapeOf(item);
      items = items === null ? itemShape : mergeShapes(items, itemShape);
    }
    return { array: items };
  }
  if (typeof value === "object") {
    const fields: Record<string, Shape> = {};
    for (const key of Object.keys(value as object).sort()) {
      fields[key] = shapeOf((value as Record<string, unknown>)[key]);
    }
    return { object: fields };
  }
  return typeof value;
}

// Combines the shapes of array elements. Missing keys are treated as optional
// and null elements as nullable, so heterogeneous arrays don't produce noise.
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a === "null") return b;
  if (b === "null") return a;

  if (isObjectShape(a) && isObjectShape(b)) {
    const fields: Record<string, Shape> = {};
    const keys = [...new Set([...Object.keys(a.object), ...Object.keys(b.object)])].sort();
    for (const key of keys) {
      const left = a.object[key];
      const right = b.object[key];
      fields[key] = left === undefined ? right : right === undefined ? left : mergeShapes(left, right);
    }
    return { object: fields };
  }

  if (isArrayShape(a) && isArrayShape(b)) {
    if (a.array === null) return b;
    if (b.array === null) return a;
    return { array: mergeShapes(a.array, b.array) };
  }

  const leftType = describeShape(a);
  const rightType = describeShape(b);
  if (leftType === rightType) return a;
  return [...new Set([...leftType.split("|"), ...rightType.split("|")])].sort().join("|");
}

export function compareShapes(baseline: Shape, current: Shape, path = "$"): Drift[] {
  if (isObjectShape(baseline) && isObjectShape(current)) {
    const keys = [...new Set([...Object.keys(baseline.object), ...Object.keys(current.object)])].sort();
    const findings: Drift[] = [];
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      const before = baseline.object[key];
      const after = current.object[key];
      if (before === undefined) {
        findings.push({ path: childPath, type: "added", current: describeShape(after) });
      } else if (after === undefined) {
        findings.push({ path: childPath, type: "removed", baseline: describeShape(before) });
      } else {
        findings.push(...compareShapes(before, after, childPath));
      }
    }
    return findings;
  }

  if (isArrayShape(baseline) && isArrayShape(current)) {
    // An empty array on either side tells us nothing about element structure.
    if (baseline.array === null || current.array === null) return [];
    return compareShapes(baseline.array, current.array, `${path}[*]`);
  }

  const before = describeShape(baseline);
  const after = describeShape(current);
  return before === after ? [] : [{ path, type: "type_changed", baseline: before, current: after }];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

export function shapeHash(shape: Shape): string {
  return createHash("sha256").update(stableStringify(shape)).digest("hex").slice(0, 32);
}
