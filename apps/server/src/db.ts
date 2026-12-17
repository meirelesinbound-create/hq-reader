
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export interface Config { port: number; dataDir: string; libraryDir: string; adminPassword?: string; maxUploadMb: number; webDir: string; }
export function loadConfig(): Config {
  const dataDir = process.env.DATA_DIR ?? path.resolve("data");
  return {
    port: +(process.env.PORT ?? 8080),
    dataDir,
    libraryDir: process.env.LIBRARY_DIR ?? path.join(dataDir, "library"),
    adminPassword: process.env.ADMIN_PASSWORD || undefined,
    maxUploadMb: +(process.env.MAX_UPLOAD_MB ?? 2048),
    webDir: process.env.WEB_DIR ?? path.resolve("apps/web/dist"),
  };
}
export type DB = DatabaseSync;
export function openDb(cfg: Config): DB {
  fs.mkdirSync(path.join(cfg.dataDir, "cache", "covers"), { recursive: true });
  fs.mkdirSync(path.join(cfg.dataDir, "cache", "pages"), { recursive: true });
  fs.mkdirSync(path.join(cfg.dataDir, "uploads-tmp"), { recursive: true });
  fs.mkdirSync(cfg.libraryDir, { recursive: true });
  const db = new DatabaseSync(path.join(cfg.dataDir, "hq-reader.db"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'dono', password_hash TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS series(id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS books(id INTEGER PRIMARY KEY, series_id INTEGER REFERENCES series(id), title TEXT NOT NULL, number REAL, volume REAL, year INTEGER,
    format TEXT NOT NULL, path TEXT NOT NULL UNIQUE, hash TEXT, size INTEGER NOT NULL DEFAULT 0, page_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued', error TEXT, publisher TEXT, summary TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE INDEX IF NOT EXISTS idx_books_hash ON books(hash);
  CREATE TABLE IF NOT EXISTS pages(id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE, idx INTEGER NOT NULL, entry TEXT NOT NULL, width INTEGER, height INTEGER, UNIQUE(book_id, idx));
  CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, book_id INTEGER, status TEXT NOT NULL DEFAULT 'queued', error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, filename TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS reading_progress(user_id INTEGER NOT NULL, book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE, page INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'unread', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, book_id));
  CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(title, series, publisher);
  `);
  return db;
}
export function getOrCreateSeries(db: DB, name: string): number {
  const key = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const row = db.prepare("SELECT id FROM series WHERE name_key=?").get(key) as { id: number } | undefined;
  if (row) return row.id;
  return Number(db.prepare("INSERT INTO series(name,name_key) VALUES(?,?)").run(name, key).lastInsertRowid);
}
