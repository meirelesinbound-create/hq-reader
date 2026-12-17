// Pós-build da versão web (GitHub Pages): injeta a lista de assets no
// service worker (precache p/ abrir offline) e cria 404.html como fallback.
import fs from "node:fs";
import path from "node:path";
const dist = path.resolve("dist-web");
const assets = fs.readdirSync(path.join(dist, "assets")).map((f) => `assets/${f}`);
const swPath = path.join(dist, "sw.js");
const sw = fs.readFileSync(swPath, "utf8");
if (!sw.includes("/*__PRECACHE__*/[]")) throw new Error("placeholder de precache não encontrado no sw.js");
fs.writeFileSync(swPath, sw.replace("/*__PRECACHE__*/[]", JSON.stringify(assets)));
fs.copyFileSync(path.join(dist, "index.html"), path.join(dist, "404.html"));
fs.writeFileSync(path.join(dist, ".nojekyll"), "");
console.log(`build web pronto: ${assets.length} assets em precache`);
