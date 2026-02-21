import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Proxy REST calls to the gateway during dev so the dashboard
    // doesn't need CORS headers configured separately
    proxy: {
      "/v1": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
  // Expose the gateway WS URL to the client bundle
  // Override per-environment via .env.local
  define: {
    __GATEWAY_WS_URL__: JSON.stringify(
      process.env.VITE_GATEWAY_WS_URL ?? "ws://localhost:3001/ws"
    ),
  },
});
