import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const backendUrl = process.env.VITE_HARPIA_BACKEND_URL?.trim() || "http://127.0.0.1:4173";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    strictPort: false,
    proxy: {
      "/api": backendUrl,
      "/health": backendUrl,
      "/ws": {
        target: backendUrl,
        ws: true,
      },
    },
    fs: {
      allow: ["../.."],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
