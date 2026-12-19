// A tiny "real" backend with the agent installed, to see live failures in the dashboard.
//   DRIFT_URL=http://localhost:4000 DRIFT_API_KEY=drift_... node examples/express-demo/server.js
//   then: curl localhost:3005/orders/42, /orders/42/pay (throws), /fares (upstream down)
const express = require("../../backend/node_modules/express");
const { createDriftAgent } = require("../../sdk/node");

const drift = createDriftAgent({
  service: "orders-api",
  environment: process.env.DRIFT_ENVIRONMENT || "uat",
  snapshotSampleRate: 1, // demo: sample every response; use ~0.05 in real services
  debug: true
});
const fetch = drift.wrapFetch(globalThis.fetch);

const app = express();
app.use(drift.express()); // 1. first middleware
app.use(express.json());

app.get("/orders/:id", (req, res) => {
  res.json({ id: Number(req.params.id), status: "PAID", total: 499, items: [{ sku: "A1", qty: 1 }] });
});

app.post("/orders/:id/pay", (req, res) => {
  console.log(`charging order ${req.params.id}`);
  console.warn("payment gateway slow, retrying once");
  const gatewayResponse = null; // simulated bug
  res.json({ ok: gatewayResponse.status === "captured" }); // TypeError → 500
});

app.get("/fares", async (_req, res, next) => {
  try {
    console.log("fetching fares from vendor");
    const upstream = await fetch(process.env.VENDOR_URL || "http://localhost:3999/vendor/fares");
    if (!upstream.ok) throw new Error(`Vendor fares API returned ${upstream.status}`);
    res.json(await upstream.json());
  } catch (error) {
    console.error("fares failed:", error.message);
    next(error);
  }
});

app.use(drift.errorHandler()); // 2. after routes
app.use((err, _req, res, _next) => res.status(500).json({ error: "Internal error", requestId: res.getHeader("x-request-id") }));

const server = app.listen(process.env.PORT || 3005, () => console.log(`orders-api demo on :${server.address().port}`));
process.on("SIGTERM", async () => {
  await drift.close();
  server.close();
});
