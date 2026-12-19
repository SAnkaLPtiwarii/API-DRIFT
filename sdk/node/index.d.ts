import type { IncomingMessage, ServerResponse } from "node:http";

export interface DriftAgentOptions {
  /** Drift Detective base URL, e.g. https://drift.company.com. Env: DRIFT_URL */
  url?: string;
  /** Key from Integrations in the dashboard. Env: DRIFT_API_KEY */
  apiKey?: string;
  /** Name shown in the dashboard, e.g. "voucher-service". Env: DRIFT_SERVICE */
  service: string;
  /** dev | uat | prod … Env: DRIFT_ENVIRONMENT, then NODE_ENV */
  environment?: string;
  /** Compare sampled response shapes against this environment (default: previous release). */
  baselineEnvironment?: string;
  /** Default true unless DRIFT_ENABLED=false. Disabled automatically without url/apiKey. */
  enabled?: boolean;
  flushIntervalMs?: number;
  maxBatch?: number;
  maxBuffer?: number;
  /** Share (0..1) of successful JSON responses sampled for drift detection. Values are blanked. Default 0.05 */
  snapshotSampleRate?: number;
  /** Attach the log lines printed during a failed request. Default true */
  captureLogs?: boolean;
  setRequestIdHeader?: boolean;
  ignorePaths?: Array<string | RegExp>;
  /** Headers used as the request id (first present wins). Default x-trace-id, x-request-id, x-correlation-id, x-amzn-trace-id */
  traceHeaders?: string[];
  /** Extra masking applied after the built-in rules (cards, Aadhaar, PAN, phone, email, UPI, tokens, secrets). */
  redact?: (text: string) => string;
  debug?: boolean;
}

type Next = (err?: unknown) => void;

export interface DriftAgent {
  /** Put first: reports every request your API serves. */
  express(): (req: IncomingMessage, res: ServerResponse, next: Next) => void;
  /** Put after your routes: attaches thrown errors (with stack) to the failed request. */
  errorHandler(): (err: unknown, req: IncomingMessage, res: ServerResponse, next: Next) => void;
  /** Wraps fetch so calls to other APIs are reported (direction "outbound"). */
  wrapFetch<F extends typeof fetch>(fetchImpl?: F): F;
  /** Adds interceptors to an axios instance so its calls are reported. */
  instrumentAxios<T extends { interceptors: unknown }>(instance: T): T;
  /** Next.js App Router: wrap a route handler to report its status/latency and the logs printed while it ran. */
  route<H extends (request: Request, ctx?: any) => Promise<Response> | Response>(handler: H): H;
  /** Next.js instrumentation.ts: `export const onRequestError = drift.onRequestError` */
  onRequestError(err: unknown, request: { path: string; method: string; headers: Record<string, string | string[] | undefined> }, context: { routerKind: string; routePath: string; routeType: string }): void;
  /** Next.js route that accepts browser-side failures (`navigator.sendBeacon`) and forwards them with the server's key. */
  browserHandler(options?: { maxEvents?: number }): (request: Request) => Promise<Response>;
  /** Report a caught error. Inside a request it's attached to that request. */
  captureError(err: unknown, context?: Record<string, unknown>): void;
  flush(): Promise<void>;
  /** Flush and stop; call on shutdown. */
  close(): Promise<void>;
  readonly enabled: boolean;
}

export function createDriftAgent(options: DriftAgentOptions): DriftAgent;
export function maskShape(value: unknown): unknown;
/** The built-in masking (cards, Aadhaar, PAN, phone, email, UPI, tokens, secrets). */
export function redact(text: string): string;
