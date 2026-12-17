import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";

// `*.wasm?inline` vira data URL base64 embutida no chunk (o build publicado
// só tem arquivos de texto; sem CDN e sem arquivo .wasm separado).
const wasmInline = (): Plugin => ({
  name: "wasm-inline-base64",
  enforce: "pre",
  async resolveId(source, importer) {
    if (!source.endsWith(".wasm?inline")) return null;
    const resolved = await this.resolve(source.slice(0, -"?inline".length), importer, { skipSelf: true });
    return resolved ? `\0wasm-inline:${resolved.id}` : null;
  },
  load(id) {
    if (!id.startsWith("\0wasm-inline:")) return null;
    const b64 = fs.readFileSync(id.slice("\0wasm-inline:".length)).toString("base64");
    return `export default "data:application/wasm;base64,${b64}";`;
  },
});
export default defineConfig(({ mode }) => ({
  plugins: [wasmInline(), react()],
  base: mode === "web" ? "/hq-reader/" : "/",
  server: { proxy: { "/api": "http://localhost:8080" } },
}));
