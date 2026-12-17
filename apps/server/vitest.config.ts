import { defineConfig } from "vitest/config";
export default defineConfig({ test: { server: { deps: { external: [/^node:/, "mupdf", "sharp"] } }, testTimeout: 60000 } });
