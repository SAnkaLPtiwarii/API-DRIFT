import express from "express";

type Handler = (req: express.Request, res: express.Response, next: express.NextFunction) => unknown;

// Express 4 doesn't forward rejected promises from async handlers to the error middleware
// (the request would hang). Routers created here wrap every handler so it does.
function wrap(handler: Handler): Handler {
  return (req, res, next) => {
    try {
      const result = handler(req, res, next);
      if (result instanceof Promise) result.catch(next);
    } catch (error) {
      next(error);
    }
  };
}

export function asyncRouter(): express.Router {
  const router = express.Router();
  for (const method of ["get", "post", "put", "patch", "delete", "use"] as const) {
    const original = (router[method] as (...args: unknown[]) => unknown).bind(router);
    (router as unknown as Record<string, unknown>)[method] = (...args: unknown[]) =>
      original(...args.map((arg) => (typeof arg === "function" && arg.length < 4 ? wrap(arg as Handler) : arg)));
  }
  return router;
}

export function parseId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}
