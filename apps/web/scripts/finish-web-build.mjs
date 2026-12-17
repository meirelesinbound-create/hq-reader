// Pós-build da versão web (GitHub Pages): injeta a lista de assets no
// service worker (precache p/ abrir offline) e cria 404.html como fallback.
import fs from "node:fs";
import path from "node:path";
const dist = path.resolve("dist-web");
// O glue do libarchive referencia "libarchive.wasm" via new URL e o Vite
// emite o binário, mas ele nunca é buscado (o WASM vai embutido em base64
// no chunk e é passado como wasmBinary). Remove para o build publicado
// continuar só com arquivos de texto.
for (const f of fs.readdirSync(path.join(dist, "assets")))
  if (f.endsWith(".wasm")) fs.rmSync(path.join(dist, "assets", f));
// O chunk do leitor CBR/CB7 (archive-*.js, ~1,4 MB com o WASM em base64)
// fica fora do precache: só baixa na primeira importação CBR/CB7 e aí o
// service worker guarda em cache para uso offline.
const assets = fs.readdirSync(path.join(dist, "assets"))
  .filter((f) => !/^archive-.*\.js$/.test(f))
  .map((f) => `assets/${f}`);
const swPath = path.join(dist, "sw.js");
const sw = fs.readFileSync(swPath, "utf8");
if (!sw.includes("/*__PRECACHE__*/[]")) throw new Error("placeholder de precache não encontrado no sw.js");
fs.writeFileSync(swPath, sw.replace("/*__PRECACHE__*/[]", JSON.stringify(assets)));
fs.copyFileSync(path.join(dist, "index.html"), path.join(dist, "404.html"));
fs.writeFileSync(path.join(dist, ".nojekyll"), "");
console.log(`build web pronto: ${assets.length} assets em precache`);
