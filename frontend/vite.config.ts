import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // API_URL lets you point the dev UI at another backend, e.g. API_URL=http://localhost:4100
      "/api": process.env.API_URL ?? "http://localhost:4000"
    }
  }
});
