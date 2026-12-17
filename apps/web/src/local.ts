/* Camada local-first da versão web (GitHub Pages): implementa, no navegador,
   a mesma API que a UI consome do servidor — mas tudo fica no aparelho
   (IndexedDB), sem enviar arquivo algum para servidor. Sem sincronização
   com a versão notebook/Docker: são bibliotecas separadas. */
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";
import { IMAGE_EXT, isJunkEntry, naturalCompare, parseFileName } from "@hq/shared";
import type { BookDTO, CollectionDTO, ListDTO, ProfileStats, SeriesDTO } from "@hq/shared";

export const IS_LOCAL = import.meta.env.VITE_LOCAL === "1";

interface BookRec extends Omit<BookDTO, "seriesName" | "favorite" | "nextBookId" | "prevBookId"> {
  hash: string; size: number; favorite: boolean; pagesReadTotal: number; completedAt: string | null;
}
interface SeriesRec { id: number; name: string; createdAt: string; prefMode: string; prefDirection: string; }
interface CollectionRec { id: number; name: string; kind: "arc" | "collection"; description: string | null; bookIds: number[]; createdAt: string; }
interface ListRec { id: number; name: string; description: string | null; bookIds: number[]; createdAt: string; }
interface PageRec { bookId: number; idx: number; blob: Blob; }

const DB_NAME = "hq-reader-local";
let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("books", { keyPath: "id" });
      db.createObjectStore("series", { keyPath: "id" });
      db.createObjectStore("collections", { keyPath: "id" });
      db.createObjectStore("lists", { keyPath: "id" });
      db.createObjectStore("pages", { keyPath: ["bookId", "idx"] });
      db.createObjectStore("days", { keyPath: "day" });
      db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function tx<T>(stores: string[], mode: IDBTransactionMode, fn: (s: Record<string, IDBObjectStore>) => Promise<T> | T): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    const objs: Record<string, IDBObjectStore> = {};
    for (const name of stores) objs[name] = t.objectStore(name);
    let result: T;
    Promise.resolve(fn(objs)).then((r) => { result = r; }).catch(reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error ?? new Error("transação abortada"));
  });
}
const reqP = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
});
const getAll = <T>(store: IDBObjectStore) => reqP(store.getAll() as IDBRequest<T[]>);
const getOne = <T>(store: IDBObjectStore, key: IDBValidKey) => reqP(store.get(key) as IDBRequest<T | undefined>);
async function nextId(store: IDBObjectStore, meta: IDBObjectStore, key: string): Promise<number> {
  const cur = await getOne<{ key: string; value: number }>(meta, key);
  const value = (cur?.value ?? 0) + 1;
  meta.put({ key, value });
  void store;
  return value;
}
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
const now = () => new Date().toISOString();

/* ---------- ComicInfo.xml (parser simples, sem DOM, testável) ---------- */
export interface ComicInfo { series?: string; number?: number; volume?: number; year?: number; title?: string;
  publisher?: string; summary?: string; characters?: string; genre?: string; storyArc?: string; writer?: string; penciller?: string; }
const decodeEntities = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&");
export function parseComicInfoXml(xml: string): ComicInfo {
  const tag = (name: string) => {
    const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i"));
    const v = m ? decodeEntities(m[1].trim()) : "";
    return v || undefined;
  };
  const num = (name: string) => { const v = tag(name); const n = v == null ? NaN : Number(v); return Number.isFinite(n) ? n : undefined; };
  return { series: tag("Series"), number: num("Number"), volume: num("Volume"), year: num("Year"), title: tag("Title"),
    publisher: tag("Publisher"), summary: tag("Summary"), characters: tag("Characters"), genre: tag("Genre"),
    storyArc: tag("StoryArc"), writer: tag("Writer"), penciller: tag("Penciller") };
}

const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  avif: "image/avif", gif: "image/gif", bmp: "image/bmp" };
const MAX_PAGES = 2000, MAX_ENTRY = 120 * 1024 * 1024;

async function sha256(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function makeCover(page: Blob): Promise<Blob> {
  try {
    if (typeof createImageBitmap !== "function" || typeof document === "undefined") return page;
    const bmp = await createImageBitmap(page);
    const w = Math.min(400, bmp.width), h = Math.round((bmp.height * w) / bmp.width);
    const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
    canvas.getContext("2d")!.drawImage(bmp, 0, 0, w, h);
    return await new Promise<Blob>((res) => canvas.toBlob((b) => res(b ?? page), "image/jpeg", 0.82));
  } catch { return page; }
}

const isComicInfo = (n: string) => /(^|\/)ComicInfo\.xml$/i.test(n);
const isSafeEntry = (n: string) =>
  !n.startsWith("/") && !/^[a-zA-Z]:/.test(n) && !n.split(/[\\/]/).includes("..");
const acceptEntry = (n: string, size: number) =>
  isSafeEntry(n) && !isJunkEntry(n) && size <= MAX_ENTRY && (IMAGE_EXT.test(n) || isComicInfo(n));

function pagesFromEntries(files: Record<string, Uint8Array>): { pages: Blob[]; info: ComicInfo } {
  const names = Object.keys(files).filter((n) => IMAGE_EXT.test(n)).sort(naturalCompare);
  if (!names.length) throw new Error("nenhuma página de imagem encontrada no arquivo");
  if (names.length > MAX_PAGES) throw new Error(`páginas demais (${names.length} > ${MAX_PAGES})`);
  const ciName = Object.keys(files).find(isComicInfo);
  const info = ciName ? parseComicInfoXml(strFromU8(files[ciName])) : {};
  const pages = names.map((n) => new Blob([files[n].buffer as ArrayBuffer],
    { type: MIME[n.split(".").pop()!.toLowerCase()] ?? "image/jpeg" }));
  return { pages, info };
}
async function extractCbz(buf: ArrayBuffer): Promise<{ pages: Blob[]; info: ComicInfo }> {
  const files = unzipSync(new Uint8Array(buf), {
    filter: (f) => acceptEntry(f.name, f.originalSize),
  });
  return pagesFromEntries(files);
}
async function extractCbrCb7(buf: ArrayBuffer): Promise<{ pages: Blob[]; info: ComicInfo }> {
  let archive: typeof import("./archive");
  try {
    archive = await import("./archive");
  } catch {
    throw new Error("não foi possível baixar o leitor de CBR/CB7 — conecte-se à internet na primeira importação desse formato");
  }
  const entries = await archive.extractArchiveEntries(buf, acceptEntry);
  const files: Record<string, Uint8Array> = {};
  for (const e of entries) files[e.path] = e.data;
  return pagesFromEntries(files);
}
async function extractPdf(buf: ArrayBuffer, onProgress: (pct: number) => void): Promise<{ pages: Blob[]; info: ComicInfo }> {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
  if (doc.numPages > MAX_PAGES) throw new Error(`páginas demais (${doc.numPages} > ${MAX_PAGES})`);
  const pages: Blob[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1400 / page.getViewport({ scale: 1 }).width });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport } as any).promise;
    pages.push(await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error("falha ao renderizar página do PDF"))), "image/jpeg", 0.85)));
    onProgress(Math.round((i / doc.numPages) * 100));
  }
  if (!pages.length) throw new Error("nenhuma página encontrada no PDF");
  return { pages, info: {} };
}

export interface ImportResult { duplicate: boolean; bookId?: number; error?: string; }
export async function importLocalFile(file: File, onProgress: (pct: number) => void = () => {}): Promise<ImportResult> {
  const ext = file.name.split(".").pop()!.toLowerCase();
  if (!["cbz", "zip", "pdf", "cbr", "rar", "cb7", "7z"].includes(ext))
    throw new Error("formato ainda não suportado (use CBZ, CBR, CB7, ZIP, RAR, 7Z ou PDF)");
  const buf = await file.arrayBuffer();
  const hash = await sha256(buf);
  const existing = await tx(["books"], "readonly", async (s) =>
    (await getAll<BookRec>(s.books)).find((b) => b.hash === hash));
  if (existing) return { duplicate: true, bookId: existing.id };
  const parsed = parseFileName(file.name);
  let pages: Blob[] = [], info: ComicInfo = {}, error: string | null = null;
  try {
    onProgress(10);
    ({ pages, info } = ext === "pdf" ? await extractPdf(buf, onProgress)
      : ["cbr", "rar", "cb7", "7z"].includes(ext) ? await extractCbrCb7(buf)
      : await extractCbz(buf));
    onProgress(90);
  } catch (e) { error = e instanceof Error ? e.message : String(e); }
  const seriesName = info.series || parsed.series;
  const bookId = await tx(["books", "series", "collections", "pages", "meta"], "readwrite", async (s) => {
    const allSeries = await getAll<SeriesRec>(s.series);
    let series = allSeries.find((x) => norm(x.name) === norm(seriesName));
    if (!series) {
      series = { id: await nextId(s.series, s.meta, "series"), name: seriesName, createdAt: now(), prefMode: "page", prefDirection: "ltr" };
      s.series.put(series);
    }
    const id = await nextId(s.books, s.meta, "books");
    const rec: BookRec = { id, seriesId: series.id, title: info.title || parsed.title,
      number: info.number ?? parsed.number, volume: info.volume ?? parsed.volume, year: info.year ?? parsed.year,
      format: ext === "zip" ? "cbz" : ext === "rar" ? "cbr" : ext === "7z" ? "cb7" : ext,
      pageCount: pages.length, status: error ? "error" : "ready", error,
      createdAt: now(), progressPage: 0, progressState: "unread", publisher: info.publisher ?? null,
      summary: info.summary ?? null, characters: info.characters ?? null, genre: info.genre ?? null,
      storyArc: info.storyArc ?? null, writer: info.writer ?? null, penciller: info.penciller ?? null,
      favorite: false, lastReadAt: null, hash, size: file.size, pagesReadTotal: 0, completedAt: null };
    s.books.put(rec);
    if (!error) {
      pages.forEach((blob, idx) => s.pages.put({ bookId: id, idx, blob } as PageRec));
      s.pages.put({ bookId: id, idx: -1, blob: await makeCover(pages[0]) } as PageRec);
      if (info.storyArc) {
        const all = await getAll<CollectionRec>(s.collections);
        let arc = all.find((c) => c.kind === "arc" && norm(c.name) === norm(info.storyArc!));
        if (!arc) {
          arc = { id: await nextId(s.collections, s.meta, "collections"), name: info.storyArc, kind: "arc",
            description: null, bookIds: [], createdAt: now() };
        }
        if (!arc.bookIds.includes(id)) arc.bookIds.push(id);
        s.collections.put(arc);
      }
    }
    return id;
  });
  onProgress(100);
  return { duplicate: false, bookId, error: error ?? undefined };
}

/* ---------- DTOs e consultas ---------- */
async function loadAll() {
  return tx(["books", "series", "collections", "lists"], "readonly", async (s) => ({
    books: await getAll<BookRec>(s.books), series: await getAll<SeriesRec>(s.series),
    collections: await getAll<CollectionRec>(s.collections), lists: await getAll<ListRec>(s.lists),
  }));
}
const bookOrder = (a: BookRec, b: BookRec) =>
  (a.volume ?? 0) - (b.volume ?? 0) || (a.number ?? 0) - (b.number ?? 0) ||
  (a.year ?? 0) - (b.year ?? 0) || a.title.localeCompare(b.title) || a.id - b.id;
function toBookDTO(b: BookRec, series: SeriesRec[]): BookDTO {
  const { hash: _h, size: _s, pagesReadTotal: _p, completedAt: _c, ...rest } = b;
  return { ...rest, seriesName: series.find((s) => s.id === b.seriesId)?.name ?? "Sem série" };
}
function seriesDTO(s: SeriesRec, books: BookRec[]): SeriesDTO {
  const mine = books.filter((b) => b.seriesId === s.id);
  const ready = mine.filter((b) => b.status === "ready").sort(bookOrder);
  const years = mine.map((b) => b.year).filter((y): y is number => y != null);
  const read = mine.filter((b) => b.progressState === "read").length;
  return { id: s.id, name: s.name, bookCount: mine.length, coverBookId: ready[0]?.id ?? null,
    yearMin: years.length ? Math.min(...years) : null, yearMax: years.length ? Math.max(...years) : null,
    publisher: mine.find((b) => b.publisher)?.publisher ?? null, readCount: read,
    readingCount: mine.filter((b) => b.progressState === "reading").length,
    progressPct: mine.length ? Math.round((read / mine.length) * 100) : 0,
    lastReadAt: mine.map((b) => b.lastReadAt).filter(Boolean).sort().pop() ?? null, createdAt: s.createdAt };
}
function groupDTO<T extends { id: number; name: string; description: string | null; bookIds: number[] }>(
  g: T, books: BookRec[]) {
  const mine = g.bookIds.map((id) => books.find((b) => b.id === id)).filter((b): b is BookRec => !!b);
  const years = mine.map((b) => b.year).filter((y): y is number => y != null);
  const read = mine.filter((b) => b.progressState === "read").length;
  return { mine, base: { id: g.id, name: g.name, description: g.description, bookCount: mine.length,
    coverBookId: mine.find((b) => b.status === "ready")?.id ?? null,
    yearMin: years.length ? Math.min(...years) : null, yearMax: years.length ? Math.max(...years) : null,
    readCount: read, progressPct: mine.length ? Math.round((read / mine.length) * 100) : 0 } };
}
const toCollectionDTO = (c: CollectionRec, books: BookRec[]): CollectionDTO =>
  ({ ...groupDTO(c, books).base, kind: c.kind });
const toListDTO = (l: ListRec, books: BookRec[]): ListDTO => {
  const { yearMin: _a, yearMax: _b, ...rest } = groupDTO(l, books).base; return rest;
};

async function mutateBook(id: number, fn: (b: BookRec) => void) {
  await tx(["books"], "readwrite", async (s) => {
    const b = await getOne<BookRec>(s.books, id); if (b) { fn(b); s.books.put(b); }
  });
}

/* ---------- roteador que imita a API do servidor ---------- */
export async function localApi(url: string, init?: RequestInit): Promise<any> {
  const method = (init?.method ?? "GET").toUpperCase();
  const u = new URL(url, "http://local");
  const path = u.pathname, q = u.searchParams;
  const body = init?.body ? JSON.parse(init.body as string) : {};
  const { books, series, collections, lists } = await loadAll();
  const dto = (b: BookRec) => toBookDTO(b, series);
  let m: RegExpMatchArray | null;

  if (path === "/api/auth/status") return { needsSetup: false, authenticated: true };
  if (path === "/api/home") {
    const ready = books.filter((b) => b.status === "ready");
    const shelf = (list: BookRec[]) => list.slice(0, 18).map(dto);
    return {
      continueReading: shelf(ready.filter((b) => b.progressState === "reading")
        .sort((a, b) => (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? ""))),
      recent: shelf([...ready].sort((a, b) => b.id - a.id)),
      favorites: shelf(ready.filter((b) => b.favorite).sort((a, b) => a.title.localeCompare(b.title))),
      unread: shelf(ready.filter((b) => b.progressState === "unread").sort((a, b) => b.id - a.id)),
      featuredSeries: series.map((s) => seriesDTO(s, books)).filter((s) => s.bookCount > 0)
        .sort((a, b) => (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? "") || b.id - a.id).slice(0, 12),
      arcs: collections.filter((c) => c.kind === "arc").sort((a, b) => b.id - a.id).slice(0, 12)
        .map((c) => toCollectionDTO(c, books)),
      totalBooks: ready.length,
    };
  }
  if (path === "/api/series" && method === "GET") {
    let out = series.map((s) => seriesDTO(s, books)).filter((s) => s.bookCount > 0);
    if (q.get("q")) out = out.filter((s) => norm(s.name).includes(norm(q.get("q")!)));
    const sort = q.get("sort");
    out.sort((a, b) => sort === "count" ? b.bookCount - a.bookCount || a.name.localeCompare(b.name)
      : sort === "progress" ? b.progressPct - a.progressPct || a.name.localeCompare(b.name)
      : sort === "lastRead" ? (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? "")
      : sort === "recent" ? b.id - a.id : a.name.localeCompare(b.name));
    return out;
  }
  if ((m = path.match(/^\/api\/series\/(\d+)$/)) && method === "GET") {
    const s = series.find((x) => x.id === +m![1]);
    if (!s) throw new Error("série não encontrada");
    return { ...seriesDTO(s, books),
      books: books.filter((b) => b.seriesId === s.id).sort(bookOrder).map(dto),
      preferences: { mode: s.prefMode, direction: s.prefDirection } };
  }
  if ((m = path.match(/^\/api\/series\/(\d+)\/preferences$/)) && method === "PUT") {
    await tx(["series"], "readwrite", async (st) => {
      const s = await getOne<SeriesRec>(st.series, +m![1]);
      if (s) { s.prefMode = body.mode; s.prefDirection = body.direction; st.series.put(s); }
    });
    return { mode: body.mode, direction: body.direction };
  }
  if (path === "/api/books" && method === "GET") {
    let out = [...books];
    if (q.get("q")) { const needle = norm(q.get("q")!);
      out = out.filter((b) => [b.title, series.find((s) => s.id === b.seriesId)?.name, b.publisher,
        b.characters, b.storyArc, b.writer].some((v) => v && norm(v).includes(needle))); }
    if (q.get("status")) out = out.filter((b) => b.progressState === q.get("status"));
    if (q.get("year")) out = out.filter((b) => b.year === +q.get("year")!);
    if (q.get("favorite") === "1") out = out.filter((b) => b.favorite);
    const sort = q.get("sort");
    out.sort((a, b) => sort === "recent" ? b.id - a.id
      : sort === "title" ? a.title.localeCompare(b.title)
      : sort === "yearDesc" ? (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title)
      : sort === "yearAsc" ? (a.year ?? 0) - (b.year ?? 0) || a.title.localeCompare(b.title)
      : (series.find((s) => s.id === a.seriesId)?.name ?? "").localeCompare(
          series.find((s) => s.id === b.seriesId)?.name ?? "") || bookOrder(a, b));
    return out.map(dto);
  }
  if ((m = path.match(/^\/api\/books\/(\d+)$/)) && method === "GET") {
    const b = books.find((x) => x.id === +m![1]);
    if (!b) throw new Error("edição não encontrada");
    const siblings = books.filter((x) => x.seriesId === b.seriesId && x.status === "ready").sort(bookOrder);
    const idx = siblings.findIndex((x) => x.id === b.id);
    return { ...dto(b), prevBookId: idx > 0 ? siblings[idx - 1].id : null,
      nextBookId: idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1].id : null };
  }
  if ((m = path.match(/^\/api\/books\/(\d+)\/progress$/)) && method === "PUT") {
    const id = +m[1];
    await tx(["books", "days"], "readwrite", async (st) => {
      const b = await getOne<BookRec>(st.books, id); if (!b) return;
      const clamped = Math.max(0, Math.min(Math.max(0, b.pageCount - 1), body.page | 0));
      const state = ["unread", "reading", "read"].includes(body.state) ? body.state
        : b.pageCount > 0 && clamped >= b.pageCount - 1 ? "read" : "reading";
      const delta = Math.max(0, clamped - b.progressPage) + (b.progressState === "unread" && clamped === 0 && state === "reading" ? 1 : 0);
      if (delta > 0) {
        const day = new Date().toISOString().slice(0, 10);
        const rec = await getOne<{ day: string; pages: number }>(st.days, day);
        st.days.put({ day, pages: (rec?.pages ?? 0) + delta });
        b.pagesReadTotal += delta;
      }
      if (state === "read" && b.progressState !== "read") b.completedAt = now();
      b.progressPage = clamped; b.progressState = state; b.lastReadAt = now();
      st.books.put(b);
    });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/books\/(\d+)$/)) && method === "DELETE") {
    const id = +m[1];
    await tx(["books", "pages", "collections", "lists"], "readwrite", async (st) => {
      st.books.delete(id);
      const range = IDBKeyRange.bound([id, -1], [id, Number.MAX_SAFE_INTEGER]);
      const keys = await reqP(st.pages.getAllKeys(range));
      keys.forEach((k) => st.pages.delete(k));
      for (const c of await getAll<CollectionRec>(st.collections))
        if (c.bookIds.includes(id)) { c.bookIds = c.bookIds.filter((x) => x !== id); st.collections.put(c); }
      for (const l of await getAll<ListRec>(st.lists))
        if (l.bookIds.includes(id)) { l.bookIds = l.bookIds.filter((x) => x !== id); st.lists.put(l); }
    });
    revokeBookUrls(id);
    return { ok: true };
  }
  if (path === "/api/collections" && method === "GET")
    return collections.sort((a, b) => a.name.localeCompare(b.name)).map((c) => toCollectionDTO(c, books));
  if (path === "/api/collections" && method === "POST") {
    if (!body.name?.trim()) throw new Error("nome é obrigatório");
    const existing = collections.find((c) => c.kind === body.kind && norm(c.name) === norm(body.name));
    if (existing) return toCollectionDTO(existing, books);
    const rec = await tx(["collections", "meta"], "readwrite", async (st) => {
      const r: CollectionRec = { id: await nextId(st.collections, st.meta, "collections"), name: body.name.trim(),
        kind: body.kind === "collection" ? "collection" : "arc", description: body.description ?? null,
        bookIds: [], createdAt: now() };
      st.collections.put(r); return r;
    });
    return toCollectionDTO(rec, books);
  }
  if ((m = path.match(/^\/api\/collections\/(\d+)$/)) && method === "GET") {
    const c = collections.find((x) => x.id === +m![1]);
    if (!c) throw new Error("arco/coleção não encontrado");
    return { ...toCollectionDTO(c, books),
      books: groupDTO(c, books).mine.map(dto) };
  }
  if ((m = path.match(/^\/api\/collections\/(\d+)$/)) && method === "DELETE") {
    await tx(["collections"], "readwrite", (st) => { st.collections.delete(+m![1]); });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/collections\/(\d+)\/books\/(\d+)$/))) {
    const [cid, bid] = [+m[1], +m[2]];
    await tx(["collections"], "readwrite", async (st) => {
      const c = await getOne<CollectionRec>(st.collections, cid); if (!c) return;
      c.bookIds = method === "POST"
        ? (c.bookIds.includes(bid) ? c.bookIds : [...c.bookIds, bid])
        : c.bookIds.filter((x) => x !== bid);
      st.collections.put(c);
    });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/collections\/(\d+)\/order$/)) && method === "PUT") {
    await tx(["collections"], "readwrite", async (st) => {
      const c = await getOne<CollectionRec>(st.collections, +m![1]);
      if (c) { c.bookIds = body.bookIds ?? c.bookIds; st.collections.put(c); }
    });
    return { ok: true };
  }
  if (path === "/api/lists" && method === "GET")
    return lists.sort((a, b) => a.name.localeCompare(b.name)).map((l) => toListDTO(l, books));
  if (path === "/api/lists" && method === "POST") {
    if (!body.name?.trim()) throw new Error("nome é obrigatório");
    const rec = await tx(["lists", "meta"], "readwrite", async (st) => {
      const r: ListRec = { id: await nextId(st.lists, st.meta, "lists"), name: body.name.trim(),
        description: body.description ?? null, bookIds: [], createdAt: now() };
      st.lists.put(r); return r;
    });
    return toListDTO(rec, books);
  }
  if ((m = path.match(/^\/api\/lists\/(\d+)$/)) && method === "GET") {
    const l = lists.find((x) => x.id === +m![1]);
    if (!l) throw new Error("lista não encontrada");
    return { ...toListDTO(l, books), books: groupDTO(l, books).mine.map(dto) };
  }
  if ((m = path.match(/^\/api\/lists\/(\d+)$/)) && method === "DELETE") {
    await tx(["lists"], "readwrite", (st) => { st.lists.delete(+m![1]); });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/lists\/(\d+)\/books\/(\d+)$/))) {
    const [lid, bid] = [+m[1], +m[2]];
    await tx(["lists"], "readwrite", async (st) => {
      const l = await getOne<ListRec>(st.lists, lid); if (!l) return;
      l.bookIds = method === "POST"
        ? (l.bookIds.includes(bid) ? l.bookIds : [...l.bookIds, bid])
        : l.bookIds.filter((x) => x !== bid);
      st.lists.put(l);
    });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/lists\/(\d+)\/order$/)) && method === "PUT") {
    await tx(["lists"], "readwrite", async (st) => {
      const l = await getOne<ListRec>(st.lists, +m![1]);
      if (l) { l.bookIds = body.bookIds ?? l.bookIds; st.lists.put(l); }
    });
    return { ok: true };
  }
  if ((m = path.match(/^\/api\/favorites\/(\d+)$/))) {
    await mutateBook(+m[1], (b) => { b.favorite = method === "POST"; });
    return { ok: true, favorite: method === "POST" };
  }
  if (path === "/api/profile/stats") return profileStats(books, series);
  throw new Error(`rota local não implementada: ${method} ${path}`);
}

async function profileStats(books: BookRec[], series: SeriesRec[]): Promise<ProfileStats> {
  const days = await tx(["days"], "readonly", (st) => getAll<{ day: string; pages: number }>(st.days));
  const byDay = new Map(days.map((d) => [d.day, d.pages]));
  const day = (offset: number) => { const d = new Date(); d.setDate(d.getDate() - offset); return d.toISOString().slice(0, 10); };
  const last7Days = Array.from({ length: 7 }, (_, i) => day(6 - i))
    .map((d) => ({ day: d, pages: byDay.get(d) ?? 0 }));
  const pagesToday = last7Days[6].pages;
  const pagesThisWeek = last7Days.reduce((a, d) => a + d.pages, 0);
  const weekAgo = day(6);
  const booksFinishedThisWeek = books.filter((b) => b.completedAt && b.completedAt.slice(0, 10) >= weekAgo).length;
  let streakDays = 0;
  for (let i = pagesToday > 0 ? 0 : 1; (byDay.get(day(i)) ?? 0) > 0; i++) streakDays++;
  const ready = books.filter((b) => b.status === "ready");
  const readBooks = books.filter((b) => b.progressState === "read").length;
  const readingBooks = books.filter((b) => b.progressState === "reading").length;
  const mission = (id: string, label: string, current: number, target: number) =>
    ({ id, label, current: Math.min(current, target), target, done: current >= target });
  return { totalBooks: ready.length, totalSeries: new Set(ready.map((b) => b.seriesId)).size,
    readBooks, readingBooks, unreadBooks: Math.max(0, ready.length - readBooks - readingBooks),
    pagesRead: books.reduce((a, b) => a + b.pagesReadTotal, 0), pagesToday, pagesThisWeek,
    booksFinishedThisWeek, streakDays, last7Days,
    missions: [mission("paginas-hoje", "Ler 20 páginas hoje", pagesToday, 20),
      mission("paginas-semana", "Ler 100 páginas na semana", pagesThisWeek, 100),
      mission("terminar-semana", "Terminar 1 edição na semana", booksFinishedThisWeek, 1),
      mission("sequencia", "Manter 3 dias seguidos de leitura", streakDays, 3)] };
  void series;
}

/* ---------- imagens (capas/páginas) como object URLs ---------- */
const urlCache = new Map<string, string>();
function revokeBookUrls(bookId: number) {
  for (const [k, v] of urlCache) if (k.startsWith(`${bookId}:`)) { URL.revokeObjectURL(v); urlCache.delete(k); }
}
export async function localImageUrl(bookId: number, idx: number): Promise<string> {
  const key = `${bookId}:${idx}`;
  const hit = urlCache.get(key); if (hit) return hit;
  const rec = await tx(["pages"], "readonly", (st) => getOne<PageRec>(st.pages, [bookId, idx]));
  if (!rec) return "";
  const url = URL.createObjectURL(rec.blob);
  urlCache.set(key, url);
  return url;
}
export async function localPageUrls(bookId: number, pageCount: number): Promise<string[]> {
  return Promise.all(Array.from({ length: pageCount }, (_, i) => localImageUrl(bookId, i)));
}

/* ---------- armazenamento e backup ---------- */
export async function storageInfo(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  let usage = 0, quota = 0, persisted = false;
  try {
    const est = await navigator.storage?.estimate?.();
    usage = est?.usage ?? 0; quota = est?.quota ?? 0;
    persisted = (await navigator.storage?.persisted?.()) ?? false;
  } catch { /* navegador sem Storage API */ }
  return { usage, quota, persisted };
}
export async function requestPersist(): Promise<boolean> {
  try { return (await navigator.storage?.persist?.()) ?? false; } catch { return false; }
}
export async function exportBackup(): Promise<Blob> {
  const { books, series, collections, lists } = await loadAll();
  const days = await tx(["days"], "readonly", (st) => getAll(st.days));
  const pageRecs = await tx(["pages"], "readonly", (st) => getAll<PageRec>(st.pages));
  const files: Record<string, Uint8Array> = {
    "backup.json": strToU8(JSON.stringify({ version: 1, exportedAt: now(), books, series, collections, lists, days })),
  };
  for (const p of pageRecs)
    files[`pages/${p.bookId}/${p.idx}`] = new Uint8Array(await p.blob.arrayBuffer());
  const zipped = zipSync(files, { level: 0 });
  return new Blob([zipped.buffer as ArrayBuffer], { type: "application/zip" });
}
export async function importBackup(file: File): Promise<{ books: number }> {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(new Uint8Array(await file.arrayBuffer())); }
  catch { throw new Error("arquivo de backup inválido (esperado o .zip exportado pelo HQ Reader)"); }
  if (!files["backup.json"]) throw new Error("arquivo de backup inválido (sem backup.json)");
  let data: any;
  try { data = JSON.parse(strFromU8(files["backup.json"])); }
  catch { throw new Error("arquivo de backup inválido (backup.json ilegível)"); }
  if (data.version !== 1) throw new Error("versão de backup não suportada");
  for (const k of ["books", "series", "collections", "lists", "days"])
    if (!Array.isArray(data[k])) throw new Error("arquivo de backup inválido (estrutura inesperada)");
  await tx(["books", "series", "collections", "lists", "pages", "days", "meta"], "readwrite", async (st) => {
    for (const name of ["books", "series", "collections", "lists", "pages", "days"] as const) st[name].clear();
    for (const b of data.books) st.books.put(b);
    for (const s of data.series) st.series.put(s);
    for (const c of data.collections) st.collections.put(c);
    for (const l of data.lists) st.lists.put(l);
    for (const d of data.days) st.days.put(d);
    const max = (arr: any[]) => arr.reduce((a, x) => Math.max(a, x.id), 0);
    st.meta.put({ key: "books", value: max(data.books) });
    st.meta.put({ key: "series", value: max(data.series) });
    st.meta.put({ key: "collections", value: max(data.collections) });
    st.meta.put({ key: "lists", value: max(data.lists) });
    for (const [name, bytes] of Object.entries(files)) {
      const mm = name.match(/^pages\/(\d+)\/(-?\d+)$/);
      if (mm) st.pages.put({ bookId: +mm[1], idx: +mm[2],
        blob: new Blob([bytes.buffer as ArrayBuffer], { type: "image/jpeg" }) } as PageRec);
    }
  });
  for (const [k, v] of urlCache) { URL.revokeObjectURL(v); urlCache.delete(k); }
  return { books: data.books.length };
}
