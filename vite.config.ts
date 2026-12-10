import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // Loopback only. Do not set host: true / 0.0.0.0 on a work network.
    host: "127.0.0.1",
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: true },
      // Live sync. To use a different sync server, set VITE_BRANCHMAP_SYNC_URL.
      "/sync": { target: "ws://127.0.0.1:8788", ws: true, changeOrigin: true },
    },
  },
  preview: { host: "127.0.0.1", strictPort: true },
});
