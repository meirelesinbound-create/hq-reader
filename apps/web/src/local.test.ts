import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { exportBackup, importBackup, importLocalFile, localApi, parseComicInfoXml } from "./local";

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
function cbzFile(name: string, comicInfo?: string, pages = 3): File {
  const files: Record<string, Uint8Array> = {};
  for (let i = 1; i <= pages; i++) files[`page${String(i).padStart(2, "0")}.jpg`] = jpeg;
  files["__MACOSX/._page01.jpg"] = jpeg;
  if (comicInfo) files["ComicInfo.xml"] = strToU8(comicInfo);
  const zipped = zipSync(files);
  return new File([zipped.buffer as ArrayBuffer], name, { type: "application/octet-stream" });
}
const get = (url: string) => localApi(url);
const send = (url: string, method: string, body: unknown = {}) =>
  localApi(url, { method, body: JSON.stringify(body) });

describe("parseComicInfoXml", () => {
  it("extrai campos e decodifica entidades", () => {
    const info = parseComicInfoXml(`<ComicInfo><Series>Batman &amp; Robin</Series><Number>5</Number>
      <Year>2024</Year><Publisher>DC</Publisher><StoryArc>Crise &lt;Final&gt;</StoryArc></ComicInfo>`);
    expect(info).toMatchObject({ series: "Batman & Robin", number: 5, year: 2024, publisher: "DC", storyArc: "Crise <Final>" });
  });
});

describe("camada local (IndexedDB)", () => {
  it("importa CBZ com ComicInfo, cria série/arco e aparece na home/busca", async () => {
    const file = cbzFile("batman-001.cbz", `<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2024</Year>
      <Publisher>DC</Publisher><Characters>Batman, Robin</Characters><StoryArc>Origens</StoryArc></ComicInfo>`);
    const r = await importLocalFile(file);
    expect(r.duplicate).toBe(false); expect(r.error).toBeUndefined();
    const home = await get("/api/home");
    expect(home.totalBooks).toBeGreaterThanOrEqual(1);
    expect(home.arcs.map((a: any) => a.name)).toContain("Origens");
    const found = await get("/api/books?q=robin");
    expect(found.some((b: any) => b.title === "Batman #1" || b.seriesName === "Batman")).toBe(true);
    const series = await get("/api/series");
    const batman = series.find((s: any) => s.name === "Batman");
    const detail = await get(`/api/series/${batman.id}`);
    expect(detail.books[0].pageCount).toBe(3);
    expect(detail.preferences).toEqual({ mode: "page", direction: "ltr" });
  });

  it("dedupe por hash e arquivo corrompido vira erro sem travar", async () => {
    const file = cbzFile("Saga - Chapter 12.cbz");
    const first = await importLocalFile(file);
    const again = await importLocalFile(cbzFile("Saga - Chapter 12.cbz"));
    expect(again.duplicate).toBe(true); expect(again.bookId).toBe(first.bookId);
    const corrupt = await importLocalFile(new File(["isto não é um zip"], "Quebrado #1.cbz"));
    expect(corrupt.error).toBeTruthy();
    const books = await get("/api/books?q=Quebrado");
    expect(books[0].status).toBe("error");
    await expect(importLocalFile(new File(["x"], "algo.xyz"))).rejects.toThrow(/CBZ, CBR, CB7/);
  });

  /* Fixtures sintéticas geradas para este teste (páginas JPEG mínimas +
     ComicInfo.xml + entrada ../evil.jpg e lixo __MACOSX):
     - CBR: RAR4 "stored" montado à mão (criar RAR é proprietário);
     - CB7: 7z gerado com 7za (7-Zip). */
  const CBR_B64 = "UmFyIRoHAM+QcwAADQAAAAAAAAAtTXQAgCoACgAAAAoAAAACR+zyQAAAAAAdMAoAAAAAAHBhZ2UwMS5qcGf/2P/gAQIDBP/Z/Td0AIAqAAoAAAAKAAAAAkfs8kAAAAAAHTAKAAAAAABwYWdlMDIuanBn/9j/4AECAwT/2U0edACAKgAKAAAACgAAAAJH7PJAAAAAAB0wCgAAAAAAcGFnZTAzLmpwZ//Y/+ABAgME/9mu3nQAgC0AkQAAAJEAAAACB8uVtAAAAAAdMA0AAAAAAENvbWljSW5mby54bWw8Q29taWNJbmZvPjxTZXJpZXM+SG9tZW0tQXJhbmhhPC9TZXJpZXM+PE51bWJlcj43PC9OdW1iZXI+PFllYXI+MjAyMzwvWWVhcj48UHVibGlzaGVyPk1hcnZlbDwvUHVibGlzaGVyPjxTdG9yeUFyYz5BcmNvIENCUjwvU3RvcnlBcmM+PC9Db21pY0luZm8+0+h0AIA0AAoAAAAKAAAAAkfs8kAAAAAAHTAUAAAAAABwYXN0YS8uLi8uLi9ldmlsLmpwZ//Y/+ABAgME/9nCCnQAgDUACgAAAAoAAAACR+zyQAAAAAAdMBUAAAAAAF9fTUFDT1NYLy5fcGFnZTAxLmpwZ//Y/+ABAgME/9kEsHsAAAcA";
  const CB7_B64 = "N3q8ryccAARniiOOEAEAAAAAAAAjAAAAAAAAAP2WrhngALgAeV0AHhDJ5tNy/07OoaACEwz59lAM7kyuy69f4QNOCALBO3pJMgmehgE44RNcqGnn0Bzy8LjdG2Sz4ELI62G/kdtHEhsloSEEvQSrXBnxYAlqekCJzgZ3CGh1VW/oNa2c2wv4hh8NdJVrMmmckVH8rFa4QDztU7akn9l0AAAAAIEzB64P1S+tHVZsKR9IHZq1t2KjYd2nEhzkKYR/rk0GJfNLJ+BgSxc4j2/oJfzyEiAO540kMRs2+uiWtO6xAEvwWhjwzihbwWsbEY1xTNtdqrSUe1iPgYSvzmgWSJSaoqVqA0lzAZL8skQFfLiZNvLypiCWrNst0ErZvF4oXpxOYvtbJhQE4ykyj2FgABcGgIEBCYCPAAcLAQABIwMBAQVdABAAAAyBEgoBV6h4hAAA";
  const b64File = (b64: string, name: string) =>
    new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer as ArrayBuffer], name);

  it("importa CBR (RAR) com ComicInfo, arco, capa e ignora ../ e lixo", async () => {
    const r = await importLocalFile(b64File(CBR_B64, "Homem-Aranha 007.cbr"));
    expect(r.duplicate).toBe(false); expect(r.error).toBeUndefined();
    const book = await get(`/api/books/${r.bookId}`);
    expect(book).toMatchObject({ seriesName: "Homem-Aranha", number: 7, year: 2023,
      publisher: "Marvel", storyArc: "Arco CBR", format: "cbr", pageCount: 3, status: "ready" });
    const home = await get("/api/home");
    expect(home.arcs.map((a: any) => a.name)).toContain("Arco CBR");
    const again = await importLocalFile(b64File(CBR_B64, "Homem-Aranha 007.cbr"));
    expect(again.duplicate).toBe(true); expect(again.bookId).toBe(r.bookId);
  });

  it("importa CB7 (7z) com ComicInfo e arco; CBR corrompido vira erro claro", async () => {
    const r = await importLocalFile(b64File(CB7_B64, "Homem-Aranha 008.cb7"));
    expect(r.error).toBeUndefined();
    const book = await get(`/api/books/${r.bookId}`);
    expect(book).toMatchObject({ seriesName: "Homem-Aranha", storyArc: "Arco CB7",
      format: "cb7", pageCount: 3, status: "ready" });
    const corrupt = await importLocalFile(new File(["isto não é um rar"], "Quebrado #2.cbr"));
    expect(corrupt.error).toBeTruthy();
    const books = await get("/api/books?q=Quebrado");
    expect(books.some((b: any) => b.status === "error" && b.format === "cbr")).toBe(true);
  });

  it("progresso, favoritos, listas, ordem e estatísticas", async () => {
    const r = await importLocalFile(cbzFile("One Piece v01.cbz", undefined, 5));
    const id = r.bookId!;
    await send(`/api/books/${id}/progress`, "PUT", { page: 2 });
    let book = await get(`/api/books/${id}`);
    expect(book.progressState).toBe("reading"); expect(book.progressPage).toBe(2);
    await send(`/api/favorites/${id}`, "POST");
    expect((await get("/api/books?favorite=1")).some((b: any) => b.id === id)).toBe(true);
    const list = await send("/api/lists", "POST", { name: "Para reler" });
    await send(`/api/lists/${list.id}/books/${id}`, "POST");
    const detail = await get(`/api/lists/${list.id}`);
    expect(detail.books.map((b: any) => b.id)).toEqual([id]);
    await send(`/api/books/${id}/progress`, "PUT", { page: 4 });
    book = await get(`/api/books/${id}`);
    expect(book.progressState).toBe("read");
    const stats = await get("/api/profile/stats");
    expect(stats.pagesToday).toBeGreaterThan(0);
    expect(stats.missions).toHaveLength(4);
    const series = (await get("/api/series")).find((s: any) => s.name === "One Piece");
    await send(`/api/series/${series.id}/preferences`, "PUT", { mode: "webtoon", direction: "rtl" });
    expect((await get(`/api/series/${series.id}`)).preferences).toEqual({ mode: "webtoon", direction: "rtl" });
  });

  it("backup exporta e importa restaurando biblioteca e páginas", async () => {
    const before = await get("/api/books");
    const blob = await exportBackup();
    const victim = before.find((b: any) => b.status === "ready");
    await send(`/api/books/${victim.id}`, "DELETE");
    expect((await get("/api/books")).some((b: any) => b.id === victim.id)).toBe(false);
    const restored = await importBackup(new File([await blob.arrayBuffer()], "backup.zip"));
    expect(restored.books).toBe(before.length);
    expect((await get("/api/books")).some((b: any) => b.id === victim.id)).toBe(true);
    // seletor sem filtro no iOS: arquivo que não é backup dá erro claro e não apaga nada
    await expect(importBackup(new File(["não é zip"], "foto.jpg"))).rejects.toThrow(/backup inválido/);
    expect((await get("/api/books")).length).toBe(before.length);
  });
});
