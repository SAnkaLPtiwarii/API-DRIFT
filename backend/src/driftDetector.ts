export type DriftType = "added" | "removed" | "type_changed" | "value_changed";

export type Drift = {
  path: string;
  type: DriftType;
  baseline?: unknown;
  current?: unknown;
};

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function detectDrift(
  baseline: unknown,
  current: unknown,
  path = "$"
): Drift[] {
  const baselineType = valueType(baseline);
  const currentType = valueType(current);

  if (baselineType !== currentType) {
    return [{ path, type: "type_changed", baseline: baselineType, current: currentType }];
  }

  if (
    baseline === null ||
    current === null ||
    typeof baseline !== "object" ||
    typeof current !== "object"
  ) {
    if (baseline !== current) {
      return [{ path, type: "value_changed", baseline, current }];
    }
    return [];
  }

  // MVP: compare arrays as whole values; objects recursively by key.
  if (Array.isArray(baseline) || Array.isArray(current)) {
    if (JSON.stringify(baseline) !== JSON.stringify(current)) {
      return [{ path, type: "value_changed", baseline, current }];
    }
    return [];
  }

  const oldObject = baseline as Record<string, unknown>;
  const newObject = current as Record<string, unknown>;
  const keys = new Set([...Object.keys(oldObject), ...Object.keys(newObject)]);
  const findings: Drift[] = [];

  for (const key of keys) {
    const childPath = `${path}.${key}`;
    const existsBefore = Object.prototype.hasOwnProperty.call(oldObject, key);
    const existsNow = Object.prototype.hasOwnProperty.call(newObject, key);

    if (!existsBefore) {
      findings.push({ path: childPath, type: "added", current: newObject[key] });
    } else if (!existsNow) {
      findings.push({ path: childPath, type: "removed", baseline: oldObject[key] });
    } else {
      findings.push(...detectDrift(oldObject[key], newObject[key], childPath));
    }
  }

  return findings;
}

export function assignSeverity(drift: Drift[]): Array<Drift & { severity: "high" | "medium" | "low" }> {
  return drift.map((item) => {
    let severity: "high" | "medium" | "low" = "low";
    if (item.type === "removed" || item.type === "type_changed") severity = "high";
    else if (item.type === "value_changed") severity = "medium";
    return { ...item, severity };
  });
}
