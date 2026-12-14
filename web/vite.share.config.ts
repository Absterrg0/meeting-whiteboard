/**
 * The read-only viewer for published meetings (web/src/share), bundled with everything it needs
 * (React, React Flow, dagre, marked, the fonts) so the meetings site loads nothing from elsewhere.
 * scripts/build-share-kit.ts turns the output into the site kit.
 */
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/",
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL("../dist-share/vite", import.meta.url)),
    emptyOutDir: true,
    manifest: true,
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: { viewer: fileURLToPath(new URL("./src/share/main.tsx", import.meta.url)) },
    },
  },
});
