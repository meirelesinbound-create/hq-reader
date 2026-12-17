import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import yauzl from "yauzl";
import sharp from "sharp";
import { XMLParser } from "fast-xml-parser";
import { IMAGE_EXT, isJunkEntry, naturalCompare, parseFileName } from "@hq/shared";
import { getOrCreateCollection, getOrCreateSeries, type Config, type DB } from "./db.js";

const MAX_PAGES = 2000;
const MAX_ENTRY_BYTES = 120 * 1024 * 1024; // proteção contra zip bomb

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}
interface ZipEntry { fileName: string; uncompressedSize: number; }
function listZip(file: string): Promise<ZipEntry[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error("zip inválido"));
      const out: ZipEntry[] = [];
      zip.on("entry", (e) => { out.push({ fileName: e.fileName, uncompressedSize: e.uncompressedSize }); zip.readEntry(); });
      zip.on("end", () => resolve(out));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}
export function readZipEntry(file: string, entryName: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error("zip inválido"));
      zip.on("entry", (e) => {
        if (e.fileName !== entryName) return zip.readEntry();
        if (e.uncompressedSize > MAX_ENTRY_BYTES) return reject(new Error("página grande demais (possível zip bomb)"));
        zip.openReadStream(e, (e2, stream) => {
          if (e2 || !stream) return reject(e2 ?? new Error("falha ao ler entrada"));
          const chunks: Buffer[] = []; let total = 0;
          stream.on("data", (c: Buffer) => { total += c.length; if (total > MAX_ENTRY_BYTES) { stream.destroy(); reject(new Error("página grande demais")); } else chunks.push(c); });
          stream.on("end", () => resolve(Buffer.concat(chunks)));
          stream.on("error", reject);
        });
      });
      zip.on("end", () => reject(new Error(`entrada não encontrada: ${entryName}`)));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}
async function pdfPageImage(file: string, pageIdx: number, width: number): Promise<Buffer> {
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(fs.readFileSync(file), "application/pdf");
  const page = doc.loadPage(pageIdx);
  const bounds = page.getBounds();
  const scale = width / Math.max(1, bounds[2] - bounds[0]);
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
  return Buffer.from(pixmap.asPNG());
}
async function pdfPageCount(file: string): Promise<number> {
  const mupdf = await import("mupdf");
  return mupdf.Document.openDocument(fs.readFileSync(file), "application/pdf").countPages();
}
export async function renderPage(cfg: Config, book: { id: number; path: string; format: string }, entry: string, pageIdx: number, width: number): Promise<Buffer> {
  const cacheFile = path.join(cfg.dataDir, "cache", "pages", `${book.id}-${pageIdx}-${width}.webp`);
  if (fs.existsSync(cacheFile)) return fs.readFileSync(cacheFile);
  const raw = book.format === "pdf" ? await pdfPageImage(book.path, pageIdx, width) : await readZipEntry(book.path, entry);
  const out = await sharp(raw).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  fs.writeFileSync(cacheFile, out);
  return out;
}
interface ComicInfo { series?: string; number?: number; volume?: number; year?: number; title?: string; publisher?: string; summary?: string;
  characters?: string; genre?: string; storyArc?: string; writer?: string; penciller?: string; }
function parseComicInfo(xml: string): ComicInfo {
  try {
    const doc = new XMLParser().parse(xml)?.ComicInfo ?? {};
    const num = (v: unknown) => (v == null || v === "" ? undefined : Number(v));
    const str = (v: unknown) => (v == null || v === "" ? undefined : String(v));
    return { series: str(doc.Series), number: num(doc.Number), volume: num(doc.Volume), year: num(doc.Year), title: str(doc.Title),
      publisher: str(doc.Publisher), summary: str(doc.Summary), characters: str(doc.Characters), genre: str(doc.Genre),
      storyArc: str(doc.StoryArc), writer: str(doc.Writer), penciller: str(doc.Penciller) };
  } catch { return {}; }
}
export async function processBook(db: DB, cfg: Config, bookId: number): Promise<void> {
  const book = db.prepare("SELECT * FROM books WHERE id=?").get(bookId) as any;
  if (!book) return;
  db.prepare("UPDATE books SET status='processing', error=NULL WHERE id=?").run(bookId);
  try {
    let entries: string[] = []; let info: ComicInfo = {};
    if (book.format === "pdf") {
      const n = await pdfPageCount(book.path);
      entries = Array.from({ length: n }, (_, i) => `pdf:${i}`);
    } else {
      const all = await listZip(book.path);
      const ci = all.find((e) => /(^|\/)ComicInfo\.xml$/i.test(e.fileName));
      if (ci) info = parseComicInfo((await readZipEntry(book.path, ci.fileName)).toString("utf8"));
      entries = all.filter((e) => IMAGE_EXT.test(e.fileName) && !isJunkEntry(e.fileName) && e.uncompressedSize <= MAX_ENTRY_BYTES)
        .map((e) => e.fileName).sort(naturalCompare);
    }
    if (!entries.length) throw new Error("nenhuma página de imagem encontrada no arquivo");
    if (entries.length > MAX_PAGES) throw new Error(`páginas demais (${entries.length} > ${MAX_PAGES})`);
    const parsed = parseFileName(path.basename(book.path));
    const seriesName = info.series || parsed.series;
    const seriesId = getOrCreateSeries(db, seriesName);
    const title = info.title || parsed.title;
    db.prepare("DELETE FROM pages WHERE book_id=?").run(bookId);
    const ins = db.prepare("INSERT INTO pages(book_id,idx,entry) VALUES(?,?,?)");
    entries.forEach((entry, idx) => ins.run(bookId, idx, entry));
    // capa (2 tamanhos) a partir da primeira página
    const cover = await renderPage(cfg, { ...book, id: bookId }, entries[0], 0, 600);
    fs.writeFileSync(path.join(cfg.dataDir, "cache", "covers", `${bookId}.webp`), cover);
    const small = await sharp(cover).resize({ width: 200 }).webp({ quality: 75 }).toBuffer();
    fs.writeFileSync(path.join(cfg.dataDir, "cache", "covers", `${bookId}-small.webp`), small);
    db.prepare(`UPDATE books SET series_id=?, title=?, number=?, volume=?, year=?, publisher=?, summary=?, characters=?, genre=?, story_arc=?, writer=?, penciller=?, page_count=?, status='ready', error=NULL WHERE id=?`)
      .run(seriesId, title, info.number ?? parsed.number, info.volume ?? parsed.volume, info.year ?? parsed.year, info.publisher ?? null, info.summary ?? null,
        info.characters ?? null, info.genre ?? null, info.storyArc ?? null, info.writer ?? null, info.penciller ?? null, entries.length, bookId);
    // StoryArc do ComicInfo vira arco navegável, na ordem das edições
    if (info.storyArc) {
      const arcId = getOrCreateCollection(db, info.storyArc, "arc");
      const pos = (db.prepare("SELECT COALESCE(MAX(position),-1)+1 AS p FROM collection_books WHERE collection_id=?").get(arcId) as any).p;
      db.prepare("INSERT OR IGNORE INTO collection_books(collection_id,book_id,position) VALUES(?,?,?)").run(arcId, bookId, pos);
    }
    db.prepare("DELETE FROM books_fts WHERE rowid=?").run(bookId);
    db.prepare("INSERT INTO books_fts(rowid,title,series,publisher) VALUES(?,?,?,?)").run(bookId, title, seriesName, info.publisher ?? "");
  } catch (err) {
    // arquivo corrompido: registra erro claro, fila segue para os demais
    db.prepare("UPDATE books SET status='error', error=? WHERE id=?").run(err instanceof Error ? err.message : String(err), bookId);
  }
}
export function enqueue(db: DB, bookId: number) { db.prepare("INSERT INTO jobs(type,book_id) VALUES('process',?)").run(bookId); }
export function startWorker(db: DB, cfg: Config) {
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      for (;;) { // esvazia a fila sem esperar o próximo tick
        const job = db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY id LIMIT 1").get() as any;
        if (!job) break;
        db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(job.id);
        await processBook(db, cfg, job.book_id);
        db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(job.id);
      }
    } catch (e) { console.error("worker", e); } finally { busy = false; }
  };
  const timer = setInterval(tick, 500); timer.unref?.();
  return () => clearInterval(timer);
}
const SUPPORTED = /\.(cbz|zip|pdf)$/i;
export async function scanLibrary(db: DB, cfg: Config): Promise<{ added: number; skipped: number }> {
  let added = 0, skipped = 0;
  const walk = (dir: string): string[] => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]) : [];
  for (const file of walk(cfg.libraryDir).filter((f) => SUPPORTED.test(f))) {
    if (db.prepare("SELECT id FROM books WHERE path=?").get(file)) { skipped++; continue; }
    const hash = await sha256File(file);
    if (db.prepare("SELECT id FROM books WHERE hash=?").get(hash)) { skipped++; continue; }
    const parsed = parseFileName(path.basename(file));
    const ext = path.extname(file).slice(1).toLowerCase();
    const id = Number(db.prepare("INSERT INTO books(series_id,title,number,volume,year,format,path,hash,size) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(getOrCreateSeries(db, parsed.series), parsed.title, parsed.number, parsed.volume, parsed.year, ext === "zip" ? "cbz" : ext, file, hash, fs.statSync(file).size).lastInsertRowid);
    enqueue(db, id); added++;
  }
  return { added, skipped };
}
