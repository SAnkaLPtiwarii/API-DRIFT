// Load test for the snapshot ingestion path.
//
//   npm run loadtest -- [--url http://localhost:4000] [--connections 50] [--duration 20] [--api-key KEY] [--endpoints 200]
//
// Sends realistic, varied snapshots (many endpoints, mostly unchanged shapes, some drift) and prints
// throughput and latency. Snapshots are queued, so this measures the API; watch /api/health for the worker backlog.
import autocannon from "autocannon";

function arg(flag: string, fallback: string): string {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const url = arg("--url", "http://localhost:4000");
const connections = Number(arg("--connections", "50"));
const duration = Number(arg("--duration", "20"));
const apiKey = arg("--api-key", process.env.INGEST_API_KEY ?? "");
const endpointCount = Number(arg("--endpoints", "200"));
const environments = ["dev", "uat", "prod"];

let counter = 0;
function snapshotBody(): string {
  const n = counter++;
  const endpoint = `/middleware/loadtest/resource-${n % endpointCount}`;
  // ~2% of requests carry a structurally different body, so some real drift work happens.
  const drifted = n % 50 === 0;
  return JSON.stringify({
    service: "loadtest",
    environment: environments[n % environments.length],
    method: "POST",
    endpoint: `${endpoint}/${100000 + n}`,
    status: 200,
    body: {
      status: true,
      result: {
        items: Array.from({ length: 5 }, (_, i) => ({ id: drifted ? String(i) : i, price: Math.random() * 1000, name: `item ${i}` })),
        page: { number: 1, size: 5 },
        ...(drifted ? { promo: { code: "X" } } : {})
      }
    }
  });
}

async function main() {
  console.log(`Load testing ${url}/api/snapshots: ${connections} connections for ${duration}s across ${endpointCount} endpoints\n`);
  const result = await autocannon({
    url,
    connections,
    duration,
    requests: [
      {
        method: "POST",
        path: "/api/snapshots",
        headers: { "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) },
        setupRequest: (request) => ({ ...request, body: snapshotBody() })
      }
    ]
  });

  const statusCodes = Object.entries(result.statusCodeStats ?? {})
    .map(([code, stats]) => `${code}: ${(stats as { count: number }).count}`)
    .join(", ");
  console.log(`Requests/sec   avg ${result.requests.average.toFixed(0)}  max ${result.requests.max}`);
  console.log(`Latency (ms)   p50 ${result.latency.p50}  p90 ${result.latency.p90}  p99 ${result.latency.p99}  max ${result.latency.max}`);
  console.log(`Total          ${result.requests.total} requests, ${result.errors} errors, ${result.timeouts} timeouts`);
  console.log(`Status codes   ${statusCodes}`);
  if (result.non2xx > 0) console.log("\nNon-2xx responses: 503 means the queue cap (SNAPSHOT_MAX_PENDING) was hit; 401 means a missing/invalid --api-key.");

  const health = await fetch(`${url}/api/health`).then((response) => response.json()).catch(() => null);
  if (health) console.log(`\nQueue after test: ${JSON.stringify(health.queue)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
