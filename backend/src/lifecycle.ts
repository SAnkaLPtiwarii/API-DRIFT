import { logger } from "./logger.js";

// Graceful shutdown: on SIGTERM/SIGINT, hooks run in registration order
// (stop accepting work → finish in-flight jobs → flush traces → close connections).
const hooks: Array<{ name: string; run: () => Promise<void> | void }> = [];
let shuttingDown = false;

export function onShutdown(name: string, run: () => Promise<void> | void): void {
  hooks.push({ name, run });
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, "shutting down");
  setTimeout(() => {
    logger.error("graceful shutdown timed out; forcing exit");
    process.exit(1);
  }, 15_000).unref();

  for (const hook of hooks) {
    try {
      await hook.run();
      logger.debug({ hook: hook.name }, "shutdown hook done");
    } catch (error) {
      logger.error({ err: error, hook: hook.name }, "shutdown hook failed");
    }
  }
  process.exit(exitCode);
}

export function installSignalHandlers(): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void shutdown(signal));
  }
  process.on("unhandledRejection", (error) => logger.error({ err: error }, "unhandled rejection"));
}
