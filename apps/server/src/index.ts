import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getOrCreateCollection, getOrCreateSeries, loadConfig, nameKey, openDb, type Config, type DB } from "./db.js";
import { enqueue, renderPage, scanLibrary, sha256File, startWorker } from "./processing.js";
import { parseFileName } from "@hq/shared";

// Senha com scrypt (nativo do Node) — evita dependência nativa de Argon2 no MVP.
const hashPassword = (pw: string) => { const salt = crypto.randomBytes(16); return `scrypt:${salt.toString("hex")}:${crypto.scryptSync(pw, salt, 64).toString("hex")}`; };
const verifyPassword = (pw: string, stored: string) => {
  const [, salt, hash] = stored.split(":"); if (!salt || !hash) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, "hex"), 64), Buffer.from(hash, "hex"));
};

export async function buildApp(cfg: Config = loadConfig()) {
  const db: DB = openDb(cfg);
  if (cfg.adminPassword && !db.prepare("SELECT id FROM users LIMIT 1").get())
    db.prepare("INSERT INTO users(password_hash) VALUES(?)").run(hashPassword(cfg.adminPassword));
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  await app.register(cookie);
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_r, body, done) => done(null, body));
  app.addHook("onSend", async (req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "no-referrer")
      .header("X-Frame-Options", "DENY")
      .header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'");
    if (req.headers["x-forwarded-proto"] === "https") reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  });
  const sessionUser = (req: FastifyRequest): number | null => {
    const token = (req.cookies as any)?.sid; if (!token) return null;
    const row = db.prepare("SELECT user_id FROM sessions WHERE token=? AND expires_at > datetime('now')").get(token) as any;
    return row?.user_id ?? null;
  };
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/auth/") || req.url === "/api/health") return;
    if (!sessionUser(req)) return reply.code(401).send({ error: "não autenticado" });
  });
  const loginAttempts = new Map<string, { n: number; until: number }>();
  const startSession = (reply: any, userId: number) => {
    const token = crypto.randomBytes(32).toString("hex");
    db.prepare("INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,datetime('now','+30 days'))").run(token, userId);
    reply.setCookie("sid", token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 86400 });
  };
  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/auth/status", async (req) => ({
    needsSetup: !db.prepare("SELECT id FROM users LIMIT 1").get(),
    authenticated: !!sessionUser(req),
  }));
  app.post("/api/auth/setup", async (req, reply) => {
    if (db.prepare("SELECT id FROM users LIMIT 1").get()) return reply.code(409).send({ error: "já configurado" });
    const { password } = req.body as any;
    if (!password || password.length < 10) return reply.code(400).send({ error: "senha precisa de ao menos 10 caracteres" });
    const id = Number(db.prepare("INSERT INTO users(password_hash) VALUES(?)").run(hashPassword(password)).lastInsertRowid);
    startSession(reply, id); return { ok: true };
  });
  app.post("/api/auth/login", async (req, reply) => {
    const ip = req.ip; const rec = loginAttempts.get(ip);
    if (rec && rec.until > Date.now()) return reply.code(429).send({ error: "muitas tentativas; aguarde alguns minutos" });
    const { password } = req.body as any;
    const user = db.prepare("SELECT * FROM users LIMIT 1").get() as any;
    if (!user || !verifyPassword(password ?? "", user.password_hash)) {
      const n = (rec?.n ?? 0) + 1;
      loginAttempts.set(ip, { n, until: n >= 10 ? Date.now() + 15 * 60_000 : 0 });
      return reply.code(401).send({ error: "senha incorreta" });
    }
    loginAttempts.delete(ip); startSession(reply, user.id); return { ok: true };
  });
  app.post("/api/auth/logout", async (req, reply) => {
    const token = (req.cookies as any)?.sid;
    if (token) db.prepare("DELETE FROM sessions WHERE token=?").run(token);
    reply.clearCookie("sid", { path: "/" }); return { ok: true };
  });

  const bookRow = (userId: number) => `SELECT b.*, s.name AS series_name, COALESCE(p.page,0) AS progress_page, COALESCE(p.state,'unread') AS progress_state,
    p.updated_at AS last_read_at, EXISTS(SELECT 1 FROM favorites f WHERE f.book_id=b.id AND f.user_id=${userId}) AS favorite
    FROM books b LEFT JOIN series s ON s.id=b.series_id LEFT JOIN reading_progress p ON p.book_id=b.id AND p.user_id=${userId}`;
  const toDTO = (r: any) => ({ id: r.id, seriesId: r.series_id, seriesName: r.series_name, title: r.title, number: r.number, volume: r.volume, year: r.year,
    format: r.format, pageCount: r.page_count, status: r.status, error: r.error, createdAt: r.created_at, progressPage: r.progress_page, progressState: r.progress_state,
    publisher: r.publisher ?? null, summary: r.summary ?? null, characters: r.characters ?? null, genre: r.genre ?? null, storyArc: r.story_arc ?? null,
    writer: r.writer ?? null, penciller: r.penciller ?? null, favorite: !!r.favorite, lastReadAt: r.last_read_at ?? null });
  const seriesQuery = (userId: number) => `SELECT s.id, s.name, s.created_at, COUNT(b.id) AS book_count,
    (SELECT b2.id FROM books b2 WHERE b2.series_id=s.id AND b2.status='ready' ORDER BY b2.volume, b2.number, b2.id LIMIT 1) AS cover_book_id,
    MIN(b.year) AS year_min, MAX(b.year) AS year_max,
    (SELECT b3.publisher FROM books b3 WHERE b3.series_id=s.id AND b3.publisher IS NOT NULL LIMIT 1) AS publisher,
    SUM(CASE WHEN p.state='read' THEN 1 ELSE 0 END) AS read_count,
    SUM(CASE WHEN p.state='reading' THEN 1 ELSE 0 END) AS reading_count,
    MAX(p.updated_at) AS last_read_at, MAX(b.created_at) AS newest_at
    FROM series s JOIN books b ON b.series_id=s.id
    LEFT JOIN reading_progress p ON p.book_id=b.id AND p.user_id=${userId}`;
  const toSeries = (r: any) => ({ id: r.id, name: r.name, bookCount: r.book_count, coverBookId: r.cover_book_id,
    yearMin: r.year_min, yearMax: r.year_max, publisher: r.publisher, readCount: r.read_count ?? 0, readingCount: r.reading_count ?? 0,
    progressPct: r.book_count ? Math.round(((r.read_count ?? 0) / r.book_count) * 100) : 0, lastReadAt: r.last_read_at, createdAt: r.created_at });
  app.get("/api/series", async (req) => {
    const q = req.query as any; const args: any[] = []; let where = "";
    if (q.q) { where += " AND s.name LIKE ?"; args.push(`%${q.q}%`); }
    if (q.year) { where += " AND EXISTS(SELECT 1 FROM books by WHERE by.series_id=s.id AND by.year=?)"; args.push(+q.year); }
    if (q.publisher) { where += " AND EXISTS(SELECT 1 FROM books bp WHERE bp.series_id=s.id AND bp.publisher LIKE ?)"; args.push(`%${q.publisher}%`); }
    let having = "";
    if (q.status === "read") having = " HAVING read_count = book_count AND book_count > 0";
    else if (q.status === "reading") having = " HAVING reading_count > 0";
    else if (q.status === "unread") having = " HAVING read_count = 0 AND reading_count = 0";
    const sort = { name: "s.name COLLATE NOCASE", recent: "newest_at DESC, s.id DESC", count: "book_count DESC, s.name COLLATE NOCASE",
      progress: "(CAST(read_count AS REAL)/book_count) DESC, s.name COLLATE NOCASE", lastRead: "last_read_at DESC" }[q.sort as string] ?? "s.name COLLATE NOCASE";
    return db.prepare(`${seriesQuery(sessionUser(req)!)} WHERE 1=1${where} GROUP BY s.id${having} ORDER BY ${sort}`).all(...args).map(toSeries);
  });
  app.get("/api/series/:id", async (req, reply) => {
    const userId = sessionUser(req)!; const id = +(req.params as any).id;
    const row = db.prepare(`${seriesQuery(userId)} WHERE s.id=? GROUP BY s.id`).get(id) as any;
    if (!row) return reply.code(404).send({ error: "série não encontrada" });
    const books = db.prepare(bookRow(userId) + " WHERE b.series_id=? ORDER BY b.volume, b.number, b.year, b.title").all(id).map(toDTO);
    const prefs = db.prepare("SELECT mode, direction FROM series_preferences WHERE user_id=? AND series_id=?").get(userId, id) as any;
    return { ...toSeries(row), books, preferences: prefs ?? { mode: "page", direction: "ltr" } };
  });
  app.put("/api/series/:id/preferences", async (req, reply) => {
    const { mode, direction } = req.body as any; const id = +(req.params as any).id;
    if (!["page", "webtoon"].includes(mode) || !["ltr", "rtl"].includes(direction))
      return reply.code(400).send({ error: "modo ou direção inválidos" });
    db.prepare(`INSERT INTO series_preferences(user_id,series_id,mode,direction) VALUES(?,?,?,?)
      ON CONFLICT(user_id,series_id) DO UPDATE SET mode=excluded.mode, direction=excluded.direction`)
      .run(sessionUser(req), id, mode, direction);
    return { mode, direction };
  });
  app.get("/api/books", async (req) => {
    const q = req.query as any; const userId = sessionUser(req)!;
    let sql = bookRow(userId) + " WHERE 1=1"; const args: any[] = [];
    if (q.seriesId) { sql += " AND b.series_id=?"; args.push(+q.seriesId); }
    if (q.q) { sql += " AND (b.title LIKE ? OR s.name LIKE ? OR b.publisher LIKE ? OR b.characters LIKE ? OR b.story_arc LIKE ? OR b.writer LIKE ?)";
      for (let i = 0; i < 6; i++) args.push(`%${q.q}%`); }
    if (q.year) { sql += " AND b.year=?"; args.push(+q.year); }
    if (q.publisher) { sql += " AND b.publisher LIKE ?"; args.push(`%${q.publisher}%`); }
    if (q.status) { sql += " AND COALESCE(p.state,'unread')=?"; args.push(q.status); }
    if (q.collectionId) { sql += " AND b.id IN (SELECT book_id FROM collection_books WHERE collection_id=?)"; args.push(+q.collectionId); }
    if (q.listId) { sql += " AND b.id IN (SELECT book_id FROM reading_list_books WHERE list_id=?)"; args.push(+q.listId); }
    if (q.favorite === "1" || q.shelf === "favorites") sql += ` AND EXISTS(SELECT 1 FROM favorites f WHERE f.book_id=b.id AND f.user_id=${userId})`;
    if (q.shelf === "continue") sql += " AND p.state='reading'";
    if (q.shelf === "unread") sql += " AND COALESCE(p.state,'unread')='unread' AND b.status='ready'";
    const sorts: Record<string, string> = {
      recent: "b.created_at DESC, b.id DESC", lastRead: "p.updated_at DESC",
      title: "b.title COLLATE NOCASE", yearDesc: "b.year DESC, b.title", yearAsc: "b.year ASC, b.title",
      series: "s.name COLLATE NOCASE, b.volume, b.number, b.title" };
    sql += " ORDER BY " + (sorts[q.sort] ?? (q.shelf === "recent" ? sorts.recent : q.shelf === "continue" ? sorts.lastRead : sorts.series));
    if (q.limit) sql += ` LIMIT ${Math.min(200, Math.max(1, +q.limit))}`;
    else if (q.shelf === "recent") sql += " LIMIT 24";
    return db.prepare(sql).all(...args).map(toDTO);
  });
  // Home: prateleiras da biblioteca pessoal
  app.get("/api/home", async (req) => {
    const userId = sessionUser(req)!;
    const shelf = (cond: string, order: string, limit = 18) =>
      db.prepare(`${bookRow(userId)} WHERE b.status='ready' AND ${cond} ORDER BY ${order} LIMIT ${limit}`).all().map(toDTO);
    const featured = db.prepare(`${seriesQuery(userId)} GROUP BY s.id ORDER BY last_read_at DESC, newest_at DESC LIMIT 12`).all().map(toSeries);
    const arcs = db.prepare(collectionQuery(userId) + " WHERE c.kind='arc' GROUP BY c.id ORDER BY c.created_at DESC, c.id DESC LIMIT 12").all().map(toCollection);
    return {
      continueReading: shelf("p.state='reading'", "p.updated_at DESC"),
      recent: shelf("1=1", "b.created_at DESC, b.id DESC"),
      favorites: shelf(`EXISTS(SELECT 1 FROM favorites f WHERE f.book_id=b.id AND f.user_id=${userId})`, "b.title COLLATE NOCASE"),
      unread: shelf("COALESCE(p.state,'unread')='unread'", "b.created_at DESC, b.id DESC"),
      featuredSeries: featured, arcs,
      totalBooks: (db.prepare("SELECT COUNT(*) AS n FROM books WHERE status='ready'").get() as any).n,
    };
  });
  app.get("/api/books/:id", async (req, reply) => {
    const row = db.prepare(bookRow(sessionUser(req)!) + " WHERE b.id=?").get(+(req.params as any).id) as any;
    if (!row) return reply.code(404).send({ error: "edição não encontrada" });
    const siblings = db.prepare("SELECT id FROM books WHERE series_id=? AND status='ready' ORDER BY volume, number, year, title").all(row.series_id) as any[];
    const idx = siblings.findIndex((b) => b.id === row.id);
    return { ...toDTO(row), prevBookId: idx > 0 ? siblings[idx - 1].id : null,
      nextBookId: idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1].id : null };
  });
  app.get("/api/books/:id/cover", async (req, reply) => {
    const size = (req.query as any).size === "small" ? "-small" : "";
    const file = path.join(cfg.dataDir, "cache", "covers", `${(req.params as any).id}${size}.webp`);
    if (!fs.existsSync(file)) return reply.code(404).send({ error: "capa ainda não gerada" });
    return reply.header("Content-Type", "image/webp").header("Cache-Control", "private, max-age=86400").send(fs.readFileSync(file));
  });
  app.get("/api/books/:id/pages/:idx", async (req, reply) => {
    const { id, idx } = req.params as any;
    const width = Math.min(2400, Math.max(320, +((req.query as any).w ?? 1200)));
    const book = db.prepare("SELECT * FROM books WHERE id=?").get(+id) as any;
    const page = db.prepare("SELECT * FROM pages WHERE book_id=? AND idx=?").get(+id, +idx) as any;
    if (!book || !page) return reply.code(404).send({ error: "página não encontrada" });
    const etag = `"${book.hash ?? book.id}-${idx}-${width}"`;
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    try {
      const img = await renderPage(cfg, book, page.entry, +idx, width);
      return reply.header("Content-Type", "image/webp").header("ETag", etag).header("Cache-Control", "private, max-age=604800").send(img);
    } catch (e) { return reply.code(500).send({ error: e instanceof Error ? e.message : "erro ao renderizar página" }); }
  });
  app.put("/api/books/:id/progress", async (req, reply) => {
    const { page, clientUpdatedAt, state: forcedState } = req.body as any;
    const id = +(req.params as any).id; const userId = sessionUser(req)!;
    const book = db.prepare("SELECT page_count FROM books WHERE id=?").get(id) as any;
    if (!book) return reply.code(404).send({ error: "edição não encontrada" });
    const prev = db.prepare("SELECT * FROM reading_progress WHERE user_id=? AND book_id=?").get(userId, id) as any;
    // sincronização offline: escrita mais antiga que a já registrada é ignorada
    if (clientUpdatedAt && prev?.client_updated_at && clientUpdatedAt < prev.client_updated_at)
      return { ok: true, state: prev.state, ignored: true };
    const clamped = Math.max(0, Math.min(Math.max(0, book.page_count - 1), page | 0));
    const state = ["unread", "reading", "read"].includes(forcedState) ? forcedState
      : book.page_count > 0 && clamped >= book.page_count - 1 ? "read" : "reading";
    const delta = Math.max(0, clamped - (prev?.page ?? 0)) + (!prev && clamped === 0 ? 1 : 0);
    const today = new Date().toISOString().slice(0, 10);
    if (delta > 0) db.prepare(`INSERT INTO reading_days(user_id,day,pages) VALUES(?,?,?)
      ON CONFLICT(user_id,day) DO UPDATE SET pages=pages+excluded.pages`).run(userId, today, delta);
    db.prepare(`INSERT INTO reading_progress(user_id,book_id,page,state,pages_read_total,completed_at,client_updated_at,updated_at)
      VALUES(?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id,book_id) DO UPDATE SET page=excluded.page, state=excluded.state,
        pages_read_total=reading_progress.pages_read_total+?,
        completed_at=CASE WHEN excluded.state='read' AND reading_progress.state!='read' THEN CURRENT_TIMESTAMP ELSE reading_progress.completed_at END,
        client_updated_at=excluded.client_updated_at, updated_at=CURRENT_TIMESTAMP`)
      .run(userId, id, clamped, state, delta, state === "read" ? new Date().toISOString() : null, clientUpdatedAt ?? null, delta);
    return { ok: true, state };
  });
  app.delete("/api/books/:id", async (req) => {
    const book = db.prepare("SELECT * FROM books WHERE id=?").get(+(req.params as any).id) as any;
    if (book) { db.prepare("DELETE FROM books WHERE id=?").run(book.id); fs.rmSync(book.path, { force: true }); }
    return { ok: true };
  });

  // ---- Arcos/coleções e listas de leitura ----
  const collectionQuery = (userId: number) => `SELECT c.*, COUNT(cb.book_id) AS book_count,
    (SELECT cb2.book_id FROM collection_books cb2 JOIN books bb ON bb.id=cb2.book_id WHERE cb2.collection_id=c.id AND bb.status='ready' ORDER BY cb2.position LIMIT 1) AS cover_book_id,
    MIN(b.year) AS year_min, MAX(b.year) AS year_max,
    SUM(CASE WHEN p.state='read' THEN 1 ELSE 0 END) AS read_count
    FROM collections c LEFT JOIN collection_books cb ON cb.collection_id=c.id
    LEFT JOIN books b ON b.id=cb.book_id LEFT JOIN reading_progress p ON p.book_id=b.id AND p.user_id=${userId}`;
  const toCollection = (r: any) => ({ id: r.id, name: r.name, kind: r.kind, description: r.description, bookCount: r.book_count,
    coverBookId: r.cover_book_id, yearMin: r.year_min, yearMax: r.year_max, readCount: r.read_count ?? 0,
    progressPct: r.book_count ? Math.round(((r.read_count ?? 0) / r.book_count) * 100) : 0 });
  app.get("/api/collections", async (req) => {
    const q = req.query as any; const userId = sessionUser(req)!;
    let sql = collectionQuery(userId) + " WHERE 1=1"; const args: any[] = [];
    if (q.kind) { sql += " AND c.kind=?"; args.push(q.kind); }
    if (q.q) { sql += " AND c.name LIKE ?"; args.push(`%${q.q}%`); }
    return db.prepare(sql + " GROUP BY c.id ORDER BY c.name COLLATE NOCASE").all(...args).map(toCollection);
  });
  app.post("/api/collections", async (req, reply) => {
    const { name, kind = "arc", description } = req.body as any;
    if (!name?.trim() || !["arc", "collection"].includes(kind)) return reply.code(400).send({ error: "nome e tipo (arc/collection) são obrigatórios" });
    const id = getOrCreateCollection(db, name, kind);
    if (description) db.prepare("UPDATE collections SET description=? WHERE id=?").run(description, id);
    const row = db.prepare(collectionQuery(sessionUser(req)!) + " WHERE c.id=? GROUP BY c.id").get(id) as any;
    return toCollection(row);
  });
  app.get("/api/collections/:id", async (req, reply) => {
    const userId = sessionUser(req)!; const id = +(req.params as any).id;
    const row = db.prepare(collectionQuery(userId) + " WHERE c.id=? GROUP BY c.id").get(id) as any;
    if (!row) return reply.code(404).send({ error: "arco/coleção não encontrado" });
    const books = db.prepare(bookRow(userId) + " JOIN collection_books cb ON cb.book_id=b.id WHERE cb.collection_id=? ORDER BY cb.position, b.volume, b.number").all(id).map(toDTO);
    return { ...toCollection(row), books };
  });
  app.put("/api/collections/:id", async (req, reply) => {
    const { name, description } = req.body as any; const id = +(req.params as any).id;
    if (name?.trim()) db.prepare("UPDATE collections SET name=?, name_key=? WHERE id=?").run(name.trim(), nameKey(name), id);
    if (description !== undefined) db.prepare("UPDATE collections SET description=? WHERE id=?").run(description, id);
    const row = db.prepare(collectionQuery(sessionUser(req)!) + " WHERE c.id=? GROUP BY c.id").get(id) as any;
    return row ? toCollection(row) : reply.code(404).send({ error: "não encontrado" });
  });
  app.delete("/api/collections/:id", async (req) => { db.prepare("DELETE FROM collections WHERE id=?").run(+(req.params as any).id); return { ok: true }; });
  app.post("/api/collections/:id/books/:bookId", async (req) => {
    const { id, bookId } = req.params as any;
    const pos = (db.prepare("SELECT COALESCE(MAX(position),-1)+1 AS p FROM collection_books WHERE collection_id=?").get(+id) as any).p;
    db.prepare("INSERT OR IGNORE INTO collection_books(collection_id,book_id,position) VALUES(?,?,?)").run(+id, +bookId, pos);
    return { ok: true };
  });
  app.delete("/api/collections/:id/books/:bookId", async (req) => {
    const { id, bookId } = req.params as any;
    db.prepare("DELETE FROM collection_books WHERE collection_id=? AND book_id=?").run(+id, +bookId); return { ok: true };
  });
  app.put("/api/collections/:id/order", async (req) => {
    const { bookIds } = req.body as any; const id = +(req.params as any).id;
    (bookIds ?? []).forEach((bookId: number, i: number) =>
      db.prepare("UPDATE collection_books SET position=? WHERE collection_id=? AND book_id=?").run(i, id, bookId));
    return { ok: true };
  });
  const listQuery = (userId: number) => `SELECT l.*, COUNT(lb.book_id) AS book_count,
    (SELECT lb2.book_id FROM reading_list_books lb2 JOIN books bb ON bb.id=lb2.book_id WHERE lb2.list_id=l.id AND bb.status='ready' ORDER BY lb2.position LIMIT 1) AS cover_book_id,
    SUM(CASE WHEN p.state='read' THEN 1 ELSE 0 END) AS read_count
    FROM reading_lists l LEFT JOIN reading_list_books lb ON lb.list_id=l.id
    LEFT JOIN books b ON b.id=lb.book_id LEFT JOIN reading_progress p ON p.book_id=b.id AND p.user_id=${userId}`;
  const toList = (r: any) => ({ id: r.id, name: r.name, description: r.description, bookCount: r.book_count, coverBookId: r.cover_book_id,
    readCount: r.read_count ?? 0, progressPct: r.book_count ? Math.round(((r.read_count ?? 0) / r.book_count) * 100) : 0 });
  app.get("/api/lists", async (req) => db.prepare(listQuery(sessionUser(req)!) + " GROUP BY l.id ORDER BY l.name COLLATE NOCASE").all().map(toList));
  app.post("/api/lists", async (req, reply) => {
    const { name, description } = req.body as any;
    if (!name?.trim()) return reply.code(400).send({ error: "nome é obrigatório" });
    const id = Number(db.prepare("INSERT INTO reading_lists(name,description) VALUES(?,?)").run(name.trim(), description ?? null).lastInsertRowid);
    return toList(db.prepare(listQuery(sessionUser(req)!) + " WHERE l.id=? GROUP BY l.id").get(id) as any);
  });
  app.get("/api/lists/:id", async (req, reply) => {
    const userId = sessionUser(req)!; const id = +(req.params as any).id;
    const row = db.prepare(listQuery(userId) + " WHERE l.id=? GROUP BY l.id").get(id) as any;
    if (!row) return reply.code(404).send({ error: "lista não encontrada" });
    const books = db.prepare(bookRow(userId) + " JOIN reading_list_books lb ON lb.book_id=b.id WHERE lb.list_id=? ORDER BY lb.position").all(id).map(toDTO);
    return { ...toList(row), books };
  });
  app.put("/api/lists/:id", async (req, reply) => {
    const { name, description } = req.body as any; const id = +(req.params as any).id;
    if (name?.trim()) db.prepare("UPDATE reading_lists SET name=? WHERE id=?").run(name.trim(), id);
    if (description !== undefined) db.prepare("UPDATE reading_lists SET description=? WHERE id=?").run(description, id);
    const row = db.prepare(listQuery(sessionUser(req)!) + " WHERE l.id=? GROUP BY l.id").get(id) as any;
    return row ? toList(row) : reply.code(404).send({ error: "não encontrada" });
  });
  app.delete("/api/lists/:id", async (req) => { db.prepare("DELETE FROM reading_lists WHERE id=?").run(+(req.params as any).id); return { ok: true }; });
  app.post("/api/lists/:id/books/:bookId", async (req) => {
    const { id, bookId } = req.params as any;
    const pos = (db.prepare("SELECT COALESCE(MAX(position),-1)+1 AS p FROM reading_list_books WHERE list_id=?").get(+id) as any).p;
    db.prepare("INSERT OR IGNORE INTO reading_list_books(list_id,book_id,position) VALUES(?,?,?)").run(+id, +bookId, pos);
    return { ok: true };
  });
  app.delete("/api/lists/:id/books/:bookId", async (req) => {
    const { id, bookId } = req.params as any;
    db.prepare("DELETE FROM reading_list_books WHERE list_id=? AND book_id=?").run(+id, +bookId); return { ok: true };
  });
  app.put("/api/lists/:id/order", async (req) => {
    const { bookIds } = req.body as any; const id = +(req.params as any).id;
    (bookIds ?? []).forEach((bookId: number, i: number) =>
      db.prepare("UPDATE reading_list_books SET position=? WHERE list_id=? AND book_id=?").run(i, id, bookId));
    return { ok: true };
  });
  app.post("/api/favorites/:bookId", async (req) => {
    db.prepare("INSERT OR IGNORE INTO favorites(user_id,book_id) VALUES(?,?)").run(sessionUser(req), +(req.params as any).bookId);
    return { ok: true, favorite: true };
  });
  app.delete("/api/favorites/:bookId", async (req) => {
    db.prepare("DELETE FROM favorites WHERE user_id=? AND book_id=?").run(sessionUser(req), +(req.params as any).bookId);
    return { ok: true, favorite: false };
  });
  // Manifesto para download offline no aparelho (páginas entram no Cache API do PWA)
  app.get("/api/books/:id/offline", async (req, reply) => {
    const userId = sessionUser(req)!; const id = +(req.params as any).id;
    const row = db.prepare(bookRow(userId) + " WHERE b.id=?").get(id) as any;
    if (!row || row.status !== "ready") return reply.code(404).send({ error: "edição não pronta para download" });
    return { book: toDTO(row), coverUrl: `/api/books/${id}/cover`,
      pageUrls: Array.from({ length: row.page_count }, (_, i) => `/api/books/${id}/pages/${i}?w=1400`) };
  });
  // Perfil pessoal: estatísticas e missões próprias (sem comunidade)
  app.get("/api/profile/stats", async (req) => {
    const userId = sessionUser(req)!;
    const one = (sql: string, ...a: any[]) => (db.prepare(sql).get(...a) as any)?.n ?? 0;
    const totalBooks = one("SELECT COUNT(*) AS n FROM books WHERE status='ready'");
    const readBooks = one("SELECT COUNT(*) AS n FROM reading_progress WHERE user_id=? AND state='read'", userId);
    const readingBooks = one("SELECT COUNT(*) AS n FROM reading_progress WHERE user_id=? AND state='reading'", userId);
    const pagesRead = one("SELECT COALESCE(SUM(pages_read_total),0) AS n FROM reading_progress WHERE user_id=?", userId);
    const day = (offset: number) => { const d = new Date(); d.setDate(d.getDate() - offset); return d.toISOString().slice(0, 10); };
    const last7Days = Array.from({ length: 7 }, (_, i) => day(6 - i)).map((d) => ({
      day: d, pages: one("SELECT COALESCE(pages,0) AS n FROM reading_days WHERE user_id=? AND day=?", userId, d) }));
    const pagesToday = last7Days[6].pages;
    const pagesThisWeek = last7Days.reduce((a, d) => a + d.pages, 0);
    const booksFinishedThisWeek = one("SELECT COUNT(*) AS n FROM reading_progress WHERE user_id=? AND completed_at >= date('now','-6 days')", userId);
    let streakDays = 0;
    for (let i = pagesToday > 0 ? 0 : 1; ; i++) {
      if (one("SELECT COALESCE(pages,0) AS n FROM reading_days WHERE user_id=? AND day=?", userId, day(i)) > 0) streakDays++;
      else break;
    }
    const mission = (id: string, label: string, current: number, target: number) =>
      ({ id, label, current: Math.min(current, target), target, done: current >= target });
    return { totalBooks, totalSeries: one("SELECT COUNT(DISTINCT series_id) AS n FROM books WHERE status='ready'"),
      readBooks, readingBooks, unreadBooks: Math.max(0, totalBooks - readBooks - readingBooks), pagesRead,
      pagesToday, pagesThisWeek, booksFinishedThisWeek, streakDays, last7Days,
      missions: [mission("paginas-hoje", "Ler 20 páginas hoje", pagesToday, 20),
        mission("paginas-semana", "Ler 100 páginas na semana", pagesThisWeek, 100),
        mission("terminar-semana", "Terminar 1 edição na semana", booksFinishedThisWeek, 1),
        mission("sequencia", "Manter 3 dias seguidos de leitura", streakDays, 3)] };
  });
  app.post("/api/scan", async () => scanLibrary(db, cfg));
  app.get("/api/jobs", async () => db.prepare("SELECT b.id, b.title, b.status, b.error FROM books b WHERE b.status!='ready' ORDER BY b.id DESC LIMIT 50").all());

  // Upload retomável em chunks: init -> PUT chunk?offset -> complete (retoma consultando received)
  app.post("/api/uploads", async (req, reply) => {
    const { filename, size } = req.body as any;
    if (!/\.(cbz|zip|pdf)$/i.test(filename ?? "")) return reply.code(400).send({ error: "formato ainda não suportado (use CBZ, ZIP ou PDF; CBR/CB7 estão no roteiro)" });
    if (!size || size > cfg.maxUploadMb * 1024 * 1024) return reply.code(400).send({ error: `arquivo acima do limite de ${cfg.maxUploadMb} MB` });
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO uploads(id,filename,size) VALUES(?,?,?)").run(id, path.basename(filename), size);
    fs.writeFileSync(path.join(cfg.dataDir, "uploads-tmp", id), "");
    return { id, received: 0 };
  });
  app.get("/api/uploads/:id", async (req, reply) => {
    const up = db.prepare("SELECT * FROM uploads WHERE id=?").get((req.params as any).id) as any;
    return up ? { id: up.id, received: up.received, size: up.size } : reply.code(404).send({ error: "upload não encontrado" });
  });
  app.put("/api/uploads/:id/chunk", async (req, reply) => {
    const up = db.prepare("SELECT * FROM uploads WHERE id=?").get((req.params as any).id) as any;
    if (!up) return reply.code(404).send({ error: "upload não encontrado" });
    const offset = +((req.query as any).offset ?? 0);
    const body = req.body as Buffer;
    const fd = fs.openSync(path.join(cfg.dataDir, "uploads-tmp", up.id), "r+");
    fs.writeSync(fd, body, 0, body.length, offset); fs.closeSync(fd);
    const received = Math.max(up.received, offset + body.length);
    db.prepare("UPDATE uploads SET received=? WHERE id=?").run(received, up.id);
    return { received };
  });
  app.post("/api/uploads/:id/complete", async (req, reply) => {
    const up = db.prepare("SELECT * FROM uploads WHERE id=?").get((req.params as any).id) as any;
    if (!up) return reply.code(404).send({ error: "upload não encontrado" });
    const tmp = path.join(cfg.dataDir, "uploads-tmp", up.id);
    if (fs.statSync(tmp).size < up.size) return reply.code(409).send({ error: "upload incompleto", received: up.received });
    const hash = await sha256File(tmp);
    const dup = db.prepare("SELECT id, title FROM books WHERE hash=?").get(hash) as any;
    db.prepare("DELETE FROM uploads WHERE id=?").run(up.id);
    if (dup) { fs.rmSync(tmp, { force: true }); return { duplicate: true, bookId: dup.id, title: dup.title }; }
    const ext = path.extname(up.filename).toLowerCase();
    const dest = path.join(cfg.libraryDir, `${hash.slice(0, 16)}-${up.filename}`);
    fs.renameSync(tmp, dest);
    const parsed = parseFileName(up.filename);
    const id = Number(db.prepare("INSERT INTO books(series_id,title,number,volume,year,format,path,hash,size) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(getOrCreateSeries(db, parsed.series), parsed.title, parsed.number, parsed.volume, parsed.year, ext === ".zip" ? "cbz" : ext.slice(1), dest, hash, up.size).lastInsertRowid);
    enqueue(db, id);
    return { duplicate: false, bookId: id };
  });

  if (fs.existsSync(cfg.webDir)) {
    await app.register(fastifyStatic, { root: cfg.webDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => req.url.startsWith("/api/")
      ? reply.code(404).send({ error: "rota não encontrada" })
      : reply.sendFile("index.html"));
  }
  const stopWorker = startWorker(db, cfg);
  app.addHook("onClose", async () => stopWorker());
  return { app, db, cfg };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const { app, cfg } = await buildApp();
  await app.listen({ port: cfg.port, host: "0.0.0.0" });
  console.log(`HQ Reader em http://localhost:${cfg.port} (dados em ${cfg.dataDir})`);
}
