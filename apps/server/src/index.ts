import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getOrCreateSeries, loadConfig, openDb, type Config, type DB } from "./db.js";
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

  const bookRow = (userId: number) => `SELECT b.*, s.name AS series_name, COALESCE(p.page,0) AS progress_page, COALESCE(p.state,'unread') AS progress_state
    FROM books b LEFT JOIN series s ON s.id=b.series_id LEFT JOIN reading_progress p ON p.book_id=b.id AND p.user_id=${userId}`;
  const toDTO = (r: any) => ({ id: r.id, seriesId: r.series_id, seriesName: r.series_name, title: r.title, number: r.number, volume: r.volume, year: r.year,
    format: r.format, pageCount: r.page_count, status: r.status, error: r.error, createdAt: r.created_at, progressPage: r.progress_page, progressState: r.progress_state });
  app.get("/api/series", async () => db.prepare(`SELECT s.id, s.name, COUNT(b.id) AS book_count, MIN(b.id) AS cover_book_id
    FROM series s LEFT JOIN books b ON b.series_id=s.id GROUP BY s.id HAVING book_count>0 ORDER BY s.name COLLATE NOCASE`).all()
    .map((r: any) => ({ id: r.id, name: r.name, bookCount: r.book_count, coverBookId: r.cover_book_id })));
  app.get("/api/books", async (req) => {
    const q = req.query as any; const userId = sessionUser(req)!;
    let sql = bookRow(userId) + " WHERE 1=1"; const args: any[] = [];
    if (q.seriesId) { sql += " AND b.series_id=?"; args.push(+q.seriesId); }
    if (q.q) { sql += " AND (b.title LIKE ? OR s.name LIKE ?)"; args.push(`%${q.q}%`, `%${q.q}%`); }
    if (q.shelf === "continue") sql += " AND p.state='reading'";
    if (q.shelf === "recent") sql += " ORDER BY b.created_at DESC, b.id DESC LIMIT 24";
    else sql += " ORDER BY s.name COLLATE NOCASE, b.volume, b.number, b.title";
    return db.prepare(sql).all(...args).map(toDTO);
  });
  app.get("/api/books/:id", async (req, reply) => {
    const row = db.prepare(bookRow(sessionUser(req)!) + " WHERE b.id=?").get(+(req.params as any).id) as any;
    return row ? toDTO(row) : reply.code(404).send({ error: "edição não encontrada" });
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
  app.put("/api/books/:id/progress", async (req) => {
    const { page } = req.body as any; const id = +(req.params as any).id;
    const book = db.prepare("SELECT page_count FROM books WHERE id=?").get(id) as any;
    const state = !book || page <= 0 ? "reading" : page >= book.page_count - 1 ? "read" : "reading";
    db.prepare(`INSERT INTO reading_progress(user_id,book_id,page,state,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id,book_id) DO UPDATE SET page=excluded.page, state=excluded.state, updated_at=CURRENT_TIMESTAMP`)
      .run(sessionUser(req), id, Math.max(0, page | 0), state);
    return { ok: true, state };
  });
  app.delete("/api/books/:id", async (req) => {
    const book = db.prepare("SELECT * FROM books WHERE id=?").get(+(req.params as any).id) as any;
    if (book) { db.prepare("DELETE FROM books WHERE id=?").run(book.id); fs.rmSync(book.path, { force: true }); }
    return { ok: true };
  });
  app.post("/api/scan", async () => scanLibrary(db, cfg));
  app.get("/api/jobs", async () => db.prepare("SELECT b.id, b.title, b.status, b.error FROM books b WHERE b.status!='ready' ORDER BY b.id DESC LIMIT 50").all());

  // Upload retomável em chunks: init -> PUT chunk?offset -> complete (retoma consultando received)
  app.post("/api/uploads", async (req, reply) => {
    const { filename, size } = req.body as any;
    if (!/\.(cbz|zip|pdf)$/i.test(filename ?? "")) return reply.code(400).send({ error: "formato não suportado na Fase 1 (CBZ, ZIP ou PDF)" });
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
