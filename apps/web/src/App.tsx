import { useCallback, useEffect, useRef, useState } from "react";
import type { BookDTO, SeriesDTO } from "@hq/shared";

const api = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `erro ${r.status}`);
  return r.json();
};
const CHUNK = 4 * 1024 * 1024;
async function uploadFile(file: File, onProgress: (pct: number) => void) {
  const { id } = await api("/api/uploads", { method: "POST", body: JSON.stringify({ filename: file.name, size: file.size }) });
  let offset = 0;
  // retomável: em caso de falha, consulta o servidor e continua de onde parou
  while (offset < file.size) {
    try {
      const r = await fetch(`/api/uploads/${id}/chunk?offset=${offset}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(offset, offset + CHUNK) });
      if (!r.ok) throw new Error("chunk");
      offset = (await r.json()).received; onProgress(Math.round((offset / file.size) * 100));
    } catch { await new Promise((res) => setTimeout(res, 1500)); offset = (await api(`/api/uploads/${id}`)).received; }
  }
  return api(`/api/uploads/${id}/complete`, { method: "POST", body: "{}" });
}

export default function App() {
  const [auth, setAuth] = useState<{ needsSetup: boolean; authenticated: boolean } | null>(null);
  const [series, setSeries] = useState<SeriesDTO[]>([]);
  const [books, setBooks] = useState<BookDTO[]>([]);
  const [continueBooks, setContinueBooks] = useState<BookDTO[]>([]);
  const [openSeries, setOpenSeries] = useState<SeriesDTO | null>(null);
  const [reading, setReading] = useState<BookDTO | null>(null);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = useCallback(async () => {
    setSeries(await api("/api/series"));
    setContinueBooks(await api("/api/books?shelf=continue"));
    setBooks(await api(openSeries ? `/api/books?seriesId=${openSeries.id}` : `/api/books${query ? `?q=${encodeURIComponent(query)}` : ""}`));
  }, [openSeries, query]);
  useEffect(() => { api("/api/auth/status").then(setAuth); }, []);
  useEffect(() => { if (auth?.authenticated) refresh().catch((e) => setNotice(e.message)); }, [auth, refresh]);
  useEffect(() => { const t = setInterval(() => { if (auth?.authenticated && books.some((b) => b.status !== "ready" && b.status !== "error")) refresh(); }, 3000); return () => clearInterval(t); }, [auth, books, refresh]);
  if (!auth) return <main className="center">Carregando…</main>;
  if (!auth.authenticated) return <Auth needsSetup={auth.needsSetup} onDone={() => api("/api/auth/status").then(setAuth)} />;
  if (reading) return <Reader book={reading} onClose={() => { setReading(null); refresh(); }} />;
  const onFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const file of Array.from(files)) {
      try { setNotice(`Enviando ${file.name}…`); const r = await uploadFile(file, (p) => setNotice(`Enviando ${file.name}: ${p}%`));
        setNotice(r.duplicate ? `"${file.name}" já estava na biblioteca.` : `"${file.name}" enviado, processando…`);
      } catch (e: any) { setNotice(`Erro em ${file.name}: ${e.message}`); }
      refresh();
    }
  };
  return (
    <div className="layout" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); onFiles(e.dataTransfer.files); }}>
      <header>
        <h1 onClick={() => setOpenSeries(null)}>📚 HQ Reader</h1>
        <input aria-label="Buscar" placeholder="Buscar título ou série…" value={query} onChange={(e) => { setQuery(e.target.value); setOpenSeries(null); }} />
        <label className="btn">Enviar HQs<input type="file" multiple accept=".cbz,.zip,.pdf" hidden onChange={(e) => onFiles(e.target.files)} /></label>
        <button onClick={async () => { const r = await api("/api/scan", { method: "POST", body: "{}" }); setNotice(`Varredura: ${r.added} novo(s), ${r.skipped} já conhecido(s).`); refresh(); }}>Varrer pasta</button>
        <button onClick={async () => { await api("/api/auth/logout", { method: "POST", body: "{}" }); location.reload(); }}>Sair</button>
      </header>
      {notice && <p className="notice" role="status">{notice}</p>}
      {!openSeries && !query && continueBooks.length > 0 && <>
        <h2>Continuar lendo</h2>
        <div className="grid">{continueBooks.map((b) => <BookCard key={b.id} book={b} onOpen={() => setReading(b)} />)}</div>
      </>}
      <h2>{openSeries ? openSeries.name : query ? "Resultados" : "Séries"}</h2>
      {openSeries || query
        ? <div className="grid">{books.map((b) => <BookCard key={b.id} book={b} onOpen={() => b.status === "ready" && setReading(b)} />)}</div>
        : series.length === 0
          ? <p className="empty">Sua biblioteca está vazia — arraste arquivos CBZ, ZIP ou PDF aqui, ou toque em “Enviar HQs”.</p>
          : <div className="grid">{series.map((s) => (
              <button key={s.id} className="card" onClick={() => setOpenSeries(s)}>
                {s.coverBookId && <img src={`/api/books/${s.coverBookId}/cover?size=small`} alt="" loading="lazy" />}
                <span>{s.name}</span><small>{s.bookCount} edição(ões)</small>
              </button>))}</div>}
    </div>
  );
}
function BookCard({ book, onOpen }: { book: BookDTO; onOpen: () => void }) {
  const pct = book.pageCount ? Math.round(((book.progressPage + 1) / book.pageCount) * 100) : 0;
  return <button className="card" onClick={onOpen}>
    {book.status === "ready" && <img src={`/api/books/${book.id}/cover?size=small`} alt="" loading="lazy" />}
    <span>{book.title}</span>
    <small>{book.status === "ready" ? `${book.pageCount} páginas${book.progressState === "reading" ? ` · ${pct}%` : book.progressState === "read" ? " · lido" : ""}`
      : book.status === "error" ? `⚠️ ${book.error}` : "processando…"}</small>
    {book.progressState === "reading" && <div className="bar"><i style={{ width: `${pct}%` }} /></div>}
  </button>;
}
function Auth({ needsSetup, onDone }: { needsSetup: boolean; onDone: () => void }) {
  const [password, setPassword] = useState(""); const [error, setError] = useState("");
  return <main className="center"><form onSubmit={async (e) => { e.preventDefault();
      try { await api(needsSetup ? "/api/auth/setup" : "/api/auth/login", { method: "POST", body: JSON.stringify({ password }) }); onDone(); }
      catch (err: any) { setError(err.message); } }}>
    <h1>📚 HQ Reader</h1>
    <p>{needsSetup ? "Primeiro acesso: crie a senha do dono (mínimo 10 caracteres)." : "Digite sua senha."}</p>
    <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Senha" />
    {error && <p className="error">{error}</p>}
    <button className="btn primary" type="submit">{needsSetup ? "Criar senha" : "Entrar"}</button>
  </form></main>;
}
function Reader({ book, onClose }: { book: BookDTO; onClose: () => void }) {
  const [page, setPage] = useState(book.progressPage || 0);
  const [zoom, setZoom] = useState(1); const [pan, setPan] = useState({ x: 0, y: 0 });
  const [showUi, setShowUi] = useState(true);
  const pointers = useRef(new Map<number, { x: number; y: number }>()); const lastTap = useRef(0); const pinch = useRef(0);
  const save = useRef<any>(null);
  const go = useCallback((p: number) => {
    const next = Math.max(0, Math.min(book.pageCount - 1, p));
    setPage(next); setZoom(1); setPan({ x: 0, y: 0 });
    clearTimeout(save.current);
    save.current = setTimeout(() => api(`/api/books/${book.id}/progress`, { method: "PUT", body: JSON.stringify({ page: next }) }).catch(() => {}), 400);
  }, [book]);
  useEffect(() => { // pré-carrega próximas páginas
    [1, 2, 3].forEach((d) => { if (page + d < book.pageCount) new Image().src = `/api/books/${book.id}/pages/${page + d}?w=1200`; });
  }, [page, book]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (["ArrowRight", " ", "PageDown"].includes(e.key)) go(page + 1);
      else if (["ArrowLeft", "PageUp"].includes(e.key)) go(page - 1);
      else if (e.key === "Escape") onClose();
      else if (e.key.toLowerCase() === "f") document.documentElement.requestFullscreen?.().catch(() => {});
    };
    addEventListener("keydown", onKey); return () => removeEventListener("keydown", onKey);
  }, [page, go, onClose]);
  const onPointerDown = (e: React.PointerEvent) => { pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { const [a, b] = [...pointers.current.values()]; pinch.current = Math.hypot(a.x - b.x, a.y - b.y); } };
  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId); if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { const [a, b] = [...pointers.current.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch.current) setZoom((z) => Math.max(1, Math.min(4, z * (d / pinch.current)))); pinch.current = d; }
    else if (zoom > 1) setPan((p) => ({ x: p.x + e.clientX - prev.x, y: p.y + e.clientY - prev.y }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const start = pointers.current.get(e.pointerId); pointers.current.delete(e.pointerId);
    if (!start || pointers.current.size > 0) return;
    const dx = e.clientX - start.x;
    if (zoom === 1 && Math.abs(dx) > 60) return go(page + (dx < 0 ? 1 : -1)); // deslizar
    if (Math.abs(dx) > 10) return;
    const now = Date.now();
    if (now - lastTap.current < 300) { setZoom((z) => (z > 1 ? 1 : 2)); setPan({ x: 0, y: 0 }); lastTap.current = 0; return; } // toque duplo
    lastTap.current = now;
    const third = innerWidth / 3;
    if (e.clientX < third) go(page - 1); else if (e.clientX > third * 2) go(page + 1); else setShowUi((s) => !s);
  };
  return <div className="reader">
    {showUi && <div className="reader-top"><button onClick={onClose}>← Biblioteca</button><span>{book.title}</span><span>{page + 1} / {book.pageCount}</span></div>}
    <div className="page-wrap" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
      <img key={page} src={`/api/books/${book.id}/pages/${page}?w=1400`} alt={`Página ${page + 1}`} draggable={false}
        style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }} />
    </div>
    {showUi && <div className="reader-bottom">
      <button aria-label="Página anterior" onClick={() => go(page - 1)}>‹</button>
      <input type="range" min={0} max={book.pageCount - 1} value={page} aria-label="Ir para página" onChange={(e) => go(+e.target.value)} />
      <button aria-label="Próxima página" onClick={() => go(page + 1)}>›</button>
    </div>}
  </div>;
}
