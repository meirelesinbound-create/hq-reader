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
    // Id = caminho real + ".js" (sem protocolo virtual e sem terminar em
    // .wasm): o Vitest externaliza protocolos desconhecidos e arquivos .wasm
    // para o loader ESM do Node, o que quebra os testes de CBR/CB7.
    return resolved ? `${resolved.id}.wasm-inline.js` : null;
  },
  load(id) {
    if (!id.endsWith(".wasm-inline.js")) return null;
    const b64 = fs.readFileSync(id.slice(0, -".wasm-inline.js".length)).toString("base64");
    return `export default "data:application/wasm;base64,${b64}";`;
  },
});
export default defineConfig(({ mode }) => ({
  plugins: [wasmInline(), react()],
  base: mode === "web" ? "/hq-reader/" : "/",
  server: { proxy: { "/api": "http://localhost:8080" } },
}));
