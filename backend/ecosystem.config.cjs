// PM2 without Docker: `npm run build && npx pm2 start ecosystem.config.cjs`
// API runs on every CPU core; workers scale independently. Requires REDIS_URL so all
// processes share one queue, cache and token budget.
module.exports = {
  apps: [
    {
      name: "drift-api",
      script: "dist/server.js",
      instances: "max",
      exec_mode: "cluster",
      env: { NODE_ENV: "production", EMBEDDED_WORKER: "false" },
      kill_timeout: 15000
    },
    {
      name: "drift-worker",
      script: "dist/worker.js",
      instances: 2,
      env: { NODE_ENV: "production" },
      kill_timeout: 15000
    }
  ]
};
