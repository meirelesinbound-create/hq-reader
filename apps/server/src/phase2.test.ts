import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp"; import { zipSync } from "fflate";
import { buildApp } from "./index.js";

let app: any, cookie = "", dataDir = "";
async function makeCbz(series: string, n: number, extra = ""): Promise<Buffer> {
  const img = await sharp({ create: { width: 200, height: 300, channels: 3, background: { r: 90, g: 60, b: 170 } } }).jpeg().toBuffer();
  const files: Record<string, Uint8Array> = { "p1.jpg": img, "p2.jpg": img, "p3.jpg": img, "p4.jpg": img };
  files["ComicInfo.xml"] = new TextEncoder().encode(
    `<ComicInfo><Series>${series}</Series><Number>${n}</Number><Year>${2018 + n}</Year><Publisher>Editora Teste</Publisher>${extra}</ComicInfo>`);
  return Buffer.from(zipSync(files));
}
const get = async (url: string) => (await app.inject({ url, headers: { cookie } })).json();
const waitReady = async () => { for (let i = 0; i < 60; i++) { const books = await get("/api/books");
  if (books.length && books.every((b: any) => b.status === "ready" || b.status === "error")) return books;
  await new Promise((r) => setTimeout(r, 250)); } throw new Error("timeout"); };

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-p2-"));
  // Banco no formato da Fase 1, para provar a migração compatível
  const db = new DatabaseSync(path.join(dataDir, "hq-reader.db"));
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'dono', password_hash TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE series(id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE books(id INTEGER PRIMARY KEY, series_id INTEGER, title TEXT NOT NULL, number REAL, volume REAL, year INTEGER,
      format TEXT NOT NULL, path TEXT NOT NULL UNIQUE, hash TEXT, size INTEGER NOT NULL DEFAULT 0, page_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued', error TEXT, publisher TEXT, summary TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE pages(id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL, idx INTEGER NOT NULL, entry TEXT NOT NULL, width INTEGER, height INTEGER, UNIQUE(book_id, idx));
    CREATE TABLE jobs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, book_id INTEGER, status TEXT NOT NULL DEFAULT 'queued', error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE uploads(id TEXT PRIMARY KEY, filename TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE reading_progress(user_id INTEGER NOT NULL, book_id INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'unread', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, book_id));
    CREATE VIRTUAL TABLE books_fts USING fts5(title, series, publisher);
    INSERT INTO users(id,password_hash) VALUES(1,'scrypt:00:00');
    INSERT INTO sessions(token,user_id,expires_at) VALUES('token-fase1',1,datetime('now','+30 days'));`);
  db.close();
  cookie = "sid=token-fase1";
  ({ app } = await buildApp({ port: 0, dataDir, libraryDir: path.join(dataDir, "library"), maxUploadMb: 100, webDir: "/nonexistent" }));
  const lib = path.join(dataDir, "library");
  for (let n = 1; n <= 3; n++)
    fs.writeFileSync(path.join(lib, `Herois #00${n}.cbz`),
      await makeCbz("Herois", n, `<StoryArc>Crise Teste</StoryArc><Characters>Capitao Teste, Doutora Exemplo</Characters><Writer>Autora Um</Writer>`));
  fs.writeFileSync(path.join(lib, "Manga #001.cbz"), await makeCbz("Manga", 1));
  await app.inject({ method: "POST", url: "/api/scan", headers: { cookie }, payload: {} });
  await waitReady();
});
afterAll(async () => { await app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

describe("Fase 2 — biblioteca, arcos, listas, perfil", () => {
  it("migração preserva sessão da Fase 1 e ComicInfo gera arco/personagens", async () => {
    const books = await get("/api/books?q=Capitao"); // busca por personagem
    expect(books).toHaveLength(3);
    expect(books[0].storyArc).toBe("Crise Teste");
    expect(books[0].writer).toBe("Autora Um");
    const arcs = await get("/api/collections?kind=arc");
    const crise = arcs.find((a: any) => a.name === "Crise Teste");
    expect(crise.bookCount).toBe(3);
    const detail = await get(`/api/collections/${crise.id}`);
    expect(detail.books.map((b: any) => b.number)).toEqual([1, 2, 3]);
  });
  it("séries enriquecidas, filtros e próxima edição", async () => {
    const series = await get("/api/series?sort=count");
    const herois = series.find((s: any) => s.name === "Herois");
    expect(herois).toMatchObject({ bookCount: 3, yearMin: 2019, yearMax: 2021, publisher: "Editora Teste", progressPct: 0 });
    expect(await get("/api/books?year=2020")).toHaveLength(1);
    expect(await get("/api/books?publisher=Editora")).toHaveLength(4);
    const books = await get("/api/books?seriesId=" + herois.id);
    const first = await get(`/api/books/${books[0].id}`);
    expect(first.nextBookId).toBe(books[1].id);
    const detail = await get(`/api/series/${herois.id}`);
    expect(detail.books).toHaveLength(3);
    expect(detail.preferences).toEqual({ mode: "page", direction: "ltr" });
  });
  it("preferências por série (webtoon/RTL) persistem e validam", async () => {
    const manga = (await get("/api/series")).find((s: any) => s.name === "Manga");
    const ok = await app.inject({ method: "PUT", url: `/api/series/${manga.id}/preferences`, headers: { cookie }, payload: { mode: "webtoon", direction: "rtl" } });
    expect(ok.statusCode).toBe(200);
    expect((await get(`/api/series/${manga.id}`)).preferences).toEqual({ mode: "webtoon", direction: "rtl" });
    const bad = await app.inject({ method: "PUT", url: `/api/series/${manga.id}/preferences`, headers: { cookie }, payload: { mode: "x", direction: "rtl" } });
    expect(bad.statusCode).toBe(400);
  });
  it("listas, favoritos, reordenação e home", async () => {
    const books = await get("/api/books");
    const list = (await app.inject({ method: "POST", url: "/api/lists", headers: { cookie }, payload: { name: "Para reler" } })).json();
    for (const b of books.slice(0, 2))
      await app.inject({ method: "POST", url: `/api/lists/${list.id}/books/${b.id}`, headers: { cookie }, payload: {} });
    await app.inject({ method: "PUT", url: `/api/lists/${list.id}/order`, headers: { cookie }, payload: { bookIds: [books[1].id, books[0].id] } });
    const detail = await get(`/api/lists/${list.id}`);
    expect(detail.books.map((b: any) => b.id)).toEqual([books[1].id, books[0].id]);
    await app.inject({ method: "DELETE", url: `/api/lists/${list.id}/books/${books[0].id}`, headers: { cookie } });
    expect((await get(`/api/lists/${list.id}`)).bookCount).toBe(1);
    await app.inject({ method: "POST", url: `/api/favorites/${books[0].id}`, headers: { cookie }, payload: {} });
    expect(await get("/api/books?favorite=1")).toHaveLength(1);
    const home = await get("/api/home");
    expect(home.totalBooks).toBe(4);
    expect(home.favorites).toHaveLength(1);
    expect(home.arcs.length).toBeGreaterThan(0);
    expect(home.featuredSeries.length).toBeGreaterThan(0);
  });
  it("progresso alimenta estatísticas/missões e ignora escrita offline antiga", async () => {
    const books = await get("/api/books");
    const book = books[0];
    await app.inject({ method: "PUT", url: `/api/books/${book.id}/progress`, headers: { cookie },
      payload: { page: 3, clientUpdatedAt: "2026-12-16T12:00:00.000Z" } });
    const stale = (await app.inject({ method: "PUT", url: `/api/books/${book.id}/progress`, headers: { cookie },
      payload: { page: 0, clientUpdatedAt: "2026-12-16T11:00:00.000Z" } })).json();
    expect(stale.ignored).toBe(true);
    expect((await get(`/api/books/${book.id}`)).progressPage).toBe(3);
    const stats = await get("/api/profile/stats");
    expect(stats.readBooks).toBe(1);
    expect(stats.pagesToday).toBeGreaterThan(0);
    expect(stats.missions).toHaveLength(4);
    expect(stats.last7Days).toHaveLength(7);
    const offline = await get(`/api/books/${book.id}/offline`);
    expect(offline.pageUrls).toHaveLength(book.pageCount);
  });
});
