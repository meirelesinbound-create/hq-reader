/* Extração de CBR/CB7 (RAR/7z) no navegador com libarchive em WebAssembly.
   Este módulo é um chunk preguiçoso: só é baixado na primeira importação
   CBR/CB7 e depois fica no cache do service worker. O WASM vai embutido em
   base64 no próprio chunk (build publicado só com arquivos de texto, sem
   CDN) e nenhum arquivo sai do aparelho.
   Bibliotecas: libarchive.js 2.0.2 (MIT) + libarchive (BSD-2-Clause),
   leitor próprio de RAR 4/5 e 7z — sem código UnRAR. Avisos em
   docs/licencas-terceiros.md. */
// @ts-ignore -- módulos internos do pacote, sem tipos publicados
import createLibarchive from "libarchive.js/src/webworker/wasm-gen/libarchive.js";
// @ts-ignore -- idem
import { WasmModule } from "libarchive.js/src/webworker/wasm-module.js";
// @ts-ignore -- asset embutido como data URL base64 pelo Vite
import wasmDataUrl from "libarchive.js/dist/libarchive.wasm?inline";

const MAX_ENTRIES = 10000;
const MAX_TOTAL_EXTRACTED = 2 * 1024 * 1024 * 1024;
const AE_IFREG = 0o100000;

let modulePromise: Promise<any> | null = null;
function loadModule(): Promise<any> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const b64 = (wasmDataUrl as string).split(",")[1] ?? "";
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const mod = new WasmModule();
      mod.wasmBinary = bytes;
      const ready = await createLibarchive(mod);
      ready.initFunctions();
      return ready;
    })();
    modulePromise.catch(() => { modulePromise = null; });
  }
  return modulePromise;
}

export interface ArchiveEntryData { path: string; data: Uint8Array; }

/**
 * Extrai só as entradas aceitas pelo predicado (o resto é pulado sem
 * descompactar). Lança erro claro para arquivo corrompido ou com senha.
 */
export async function extractArchiveEntries(
  buf: ArrayBuffer,
  accept: (path: string, size: number) => boolean,
): Promise<ArchiveEntryData[]> {
  const mod = await loadModule();
  const run = mod.runCode;
  const bytes = new Uint8Array(buf);
  const filePtr = run.malloc(bytes.length);
  if (!filePtr) throw new Error("sem memória para abrir o arquivo");
  mod.HEAPU8.set(bytes, filePtr);
  let archive = 0;
  try {
    archive = run.openArchive(filePtr, bytes.length, null, "en_US.UTF-8");
    if (!archive) throw new Error("não foi possível abrir o arquivo (formato não reconhecido ou corrompido)");
    const out: ArchiveEntryData[] = [];
    let seen = 0, total = 0;
    for (;;) {
      const entry = run.getNextEntry(archive);
      if (!entry) break;
      if (++seen > MAX_ENTRIES) throw new Error(`entradas demais no arquivo (> ${MAX_ENTRIES})`);
      const path: string = run.getEntryName(entry) ?? "";
      const size: number = run.getEntrySize(entry);
      const type: number = run.getEntryType(entry);
      if (run.entryIsEncrypted(entry) > 0)
        throw new Error("arquivo protegido por senha — remova a senha e importe de novo");
      if ((type & 0o170000) !== AE_IFREG || !accept(path, size)) {
        run.skipEntry(archive);
        continue;
      }
      total += size;
      if (total > MAX_TOTAL_EXTRACTED) throw new Error("arquivo grande demais depois de descompactado");
      const ptr = run.getFileData(archive, size);
      if (ptr < 0) {
        const detail = run.getError(archive) as string;
        throw new Error(/passphrase|password|encrypted/i.test(detail ?? "")
          ? "arquivo protegido por senha — remova a senha e importe de novo"
          : `falha ao extrair "${path}"${detail ? `: ${detail}` : ""}`);
      }
      out.push({ path, data: mod.HEAPU8.slice(ptr, ptr + size) });
      mod._free(ptr);
    }
    if (seen === 0) {
      const detail = run.getError(archive) as string;
      throw new Error(/passphrase|password|encrypted/i.test(detail ?? "")
        ? "arquivo protegido por senha — remova a senha e importe de novo"
        : "não foi possível abrir o arquivo (formato não reconhecido ou corrompido)");
    }
    return out;
  } finally {
    if (archive) run.closeArchive(archive);
    mod._free(filePtr);
  }
}
