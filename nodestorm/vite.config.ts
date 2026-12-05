import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://localhost:8787",
      // Live sync. Run your own sync server elsewhere with ?sync=wss://… in the link.
      "/sync": { target: "ws://localhost:8788", ws: true },
    },
  },
});
