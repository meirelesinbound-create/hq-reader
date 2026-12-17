import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import sharp from "sharp"; import { zipSync } from "fflate"; import { PDFDocument, rgb } from "pdf-lib";
import { buildApp } from "./index.js";

let app: any, cookie = "", dataDir = "";
async function makeCbz(series: string, n: number, comicInfo = false): Promise<Buffer> {
  const img = await sharp({ create: { width: 200, height: 300, channels: 3, background: { r: (series.length * 37 + n * 10) % 255, g: 80, b: 160 } } }).jpeg().toBuffer();
  const files: Record<string, Uint8Array> = { "leiame.txt": new TextEncoder().encode(series + n), "page10.jpg": img, "page2.jpg": img, "page1.jpg": img, "__MACOSX/lixo.jpg": img };
  if (comicInfo) files["ComicInfo.xml"] = new TextEncoder().encode(`<ComicInfo><Series>${series}</Series><Number>${n}</Number><Year>2020</Year><Publisher>Editora Teste</Publisher></ComicInfo>`);
  return Buffer.from(zipSync(files));
}
const waitReady = async () => { for (let i = 0; i < 60; i++) { const books = (await app.inject({ url: "/api/books", headers: { cookie } })).json();
  if (books.length && books.every((b: any) => b.status === "ready" || b.status === "error")) return books; await new Promise((r) => setTimeout(r, 250)); } throw new Error("timeout processando"); };
beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-test-"));
  ({ app } = await buildApp({ port: 0, dataDir, libraryDir: path.join(dataDir, "library"), maxUploadMb: 100, webDir: "/nonexistent" }));
  const setup = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { password: "senha-de-teste-123" } });
  cookie = setup.headers["set-cookie"].split(";")[0];
  // 3 séries x 4 edições na pasta monitorada + 1 PDF + 1 corrompido
  const lib = path.join(dataDir, "library");
  for (const s of ["Batman", "Saga", "One Piece"]) for (let n = 1; n <= 4; n++)
    fs.writeFileSync(path.join(lib, `${s} #00${n}.cbz`), await makeCbz(s, n, s === "Batman"));
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 3; i++) pdf.addPage([200, 300]).drawRectangle({ x: 10, y: 10, width: 180, height: 280, color: rgb(0.2, 0.4, 0.8) });
  fs.writeFileSync(path.join(lib, "Watchmen.pdf"), await pdf.save());
  fs.writeFileSync(path.join(lib, "Quebrado #001.cbz"), "isto não é um zip");
});
afterAll(async () => { await app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
describe("Fase 1 ponta a ponta (API)", () => {
  it("sem login, API é bloqueada e headers de segurança existem", async () => {
    const r = await app.inject({ url: "/api/books" });
    expect(r.statusCode).toBe(401); expect(r.headers["x-content-type-options"]).toBe("nosniff");
  });
  it("scan agrupa 3 séries + PDF, corrompido vira erro sem travar a fila", async () => {
    const scan = await app.inject({ method: "POST", url: "/api/scan", headers: { cookie }, payload: {} });
    expect(scan.json().added).toBe(14);
    const books = await waitReady();
    expect(books.filter((b: any) => b.status === "ready")).toHaveLength(13);
    const bad = books.find((b: any) => b.status === "error");
    expect(bad.title).toContain("Quebrado"); expect(bad.error).toBeTruthy();
    const series = (await app.inject({ url: "/api/series", headers: { cookie } })).json();
    expect(series.map((s: any) => s.name)).toEqual(expect.arrayContaining(["Batman", "Saga", "One Piece", "Watchmen"]));
    expect(books.find((b: any) => b.seriesName === "Batman").pageCount).toBe(3); // lixo ignorado, ordem natural
  });
  it("capa e página são servidas; progresso retoma em outra sessão", async () => {
    const books = (await app.inject({ url: "/api/books", headers: { cookie } })).json();
    const book = books.find((b: any) => b.status === "ready");
    expect((await app.inject({ url: `/api/books/${book.id}/cover`, headers: { cookie } })).statusCode).toBe(200);
    const page = await app.inject({ url: `/api/books/${book.id}/pages/1?w=800`, headers: { cookie } });
    expect(page.statusCode).toBe(200); expect(page.headers["content-type"]).toContain("webp");
    await app.inject({ method: "PUT", url: `/api/books/${book.id}/progress`, headers: { cookie }, payload: { page: 2 } });
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "senha-de-teste-123" } });
    const cookie2 = login.headers["set-cookie"].split(";")[0];
    const resumed = (await app.inject({ url: `/api/books/${book.id}`, headers: { cookie: cookie2 } })).json();
    expect(resumed.progressPage).toBe(2);
  });
  it("upload em chunks com dedupe por hash", async () => {
    const buf = await makeCbz("Upload", 1);
    const init = (await app.inject({ method: "POST", url: "/api/uploads", headers: { cookie }, payload: { filename: "Upload #001.cbz", size: buf.length } })).json();
    const half = Math.floor(buf.length / 2);
    await app.inject({ method: "PUT", url: `/api/uploads/${init.id}/chunk?offset=0`, headers: { cookie, "content-type": "application/octet-stream" }, payload: buf.subarray(0, half) });
    const status = (await app.inject({ url: `/api/uploads/${init.id}`, headers: { cookie } })).json();
    expect(status.received).toBe(half); // retomada sabe de onde continuar
    await app.inject({ method: "PUT", url: `/api/uploads/${init.id}/chunk?offset=${half}`, headers: { cookie, "content-type": "application/octet-stream" }, payload: buf.subarray(half) });
    const done = (await app.inject({ method: "POST", url: `/api/uploads/${init.id}/complete`, headers: { cookie }, payload: {} })).json();
    expect(done.duplicate).toBe(false);
    const init2 = (await app.inject({ method: "POST", url: "/api/uploads", headers: { cookie }, payload: { filename: "Upload #001.cbz", size: buf.length } })).json();
    await app.inject({ method: "PUT", url: `/api/uploads/${init2.id}/chunk?offset=0`, headers: { cookie, "content-type": "application/octet-stream" }, payload: buf });
    const dup = (await app.inject({ method: "POST", url: `/api/uploads/${init2.id}/complete`, headers: { cookie }, payload: {} })).json();
    expect(dup.duplicate).toBe(true);
  });
});
