import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BookDTO, CollectionDTO, ListDTO, ProfileStats, ReaderDirection, ReaderMode, SeriesDTO } from "@hq/shared";
import { IS_LOCAL, exportBackup, importBackup, importLocalFile, localApi, localImageUrl, localPageUrls, requestPersist, storageInfo } from "./local";
import { detectBalloons } from "./balloons";

const api = async (url: string, init?: RequestInit) => {
  if (IS_LOCAL) return localApi(url, init);
  const r = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `erro ${r.status}`);
  return r.json();
};
const post = (url: string, body: unknown = {}) => api(url, { method: "POST", body: JSON.stringify(body) });
const put = (url: string, body: unknown) => api(url, { method: "PUT", body: JSON.stringify(body) });
const del = (url: string) => api(url, { method: "DELETE" });

/* ---------- offline: downloads no Cache API + fila de progresso ---------- */
const OFFLINE_CACHE = "hq-offline-v1";
interface DownloadMeta { title: string; seriesName: string; pageCount: number; bytes: number; at: string; }
const loadDownloads = (): Record<string, DownloadMeta> => { try { return JSON.parse(localStorage.getItem("hq-downloads") ?? "{}"); } catch { return {}; } };
const saveDownloads = (d: Record<string, DownloadMeta>) => localStorage.setItem("hq-downloads", JSON.stringify(d));
async function downloadBook(book: BookDTO, onProgress: (pct: number) => void) {
  const manifest = await api(`/api/books/${book.id}/offline`);
  const cache = await caches.open(OFFLINE_CACHE);
  const urls = [manifest.coverUrl, ...manifest.pageUrls];
  let bytes = 0;
  for (let i = 0; i < urls.length; i++) {
    const r = await fetch(urls[i]);
    if (!r.ok) throw new Error(`falha ao baixar página ${i}`);
    bytes += (await r.clone().blob()).size;
    await cache.put(urls[i], r);
    onProgress(Math.round(((i + 1) / urls.length) * 100));
  }
  const all = loadDownloads();
  all[book.id] = { title: book.title, seriesName: book.seriesName, pageCount: book.pageCount, bytes, at: new Date().toISOString() };
  saveDownloads(all);
}
async function removeDownload(bookId: number) {
  const cache = await caches.open(OFFLINE_CACHE);
  for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith(`/api/books/${bookId}/`)) await cache.delete(req);
  const all = loadDownloads(); delete all[bookId]; saveDownloads(all);
}
interface QueuedProgress { bookId: number; page: number; clientUpdatedAt: string; }
const loadQueue = (): QueuedProgress[] => { try { return JSON.parse(localStorage.getItem("hq-progress-queue") ?? "[]"); } catch { return []; } };
async function saveProgress(bookId: number, page: number) {
  const entry = { bookId, page, clientUpdatedAt: new Date().toISOString() };
  try { await put(`/api/books/${bookId}/progress`, entry); }
  catch { // sem rede: guarda para sincronizar depois (o servidor ignora escrita antiga)
    const q = loadQueue().filter((e) => e.bookId !== bookId); q.push(entry);
    localStorage.setItem("hq-progress-queue", JSON.stringify(q));
  }
}
async function syncProgressQueue() {
  const q = loadQueue(); if (!q.length) return;
  const rest: QueuedProgress[] = [];
  for (const e of q) { try { await put(`/api/books/${e.bookId}/progress`, e); } catch { rest.push(e); } }
  localStorage.setItem("hq-progress-queue", JSON.stringify(rest));
}

/* ---------- upload retomável (Fase 1) ---------- */
const CHUNK = 4 * 1024 * 1024;
async function uploadFile(file: File, onProgress: (pct: number) => void) {
  const { id } = await post("/api/uploads", { filename: file.name, size: file.size });
  let offset = 0;
  while (offset < file.size) {
    try {
      const r = await fetch(`/api/uploads/${id}/chunk?offset=${offset}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(offset, offset + CHUNK) });
      if (!r.ok) throw new Error("chunk");
      offset = (await r.json()).received; onProgress(Math.round((offset / file.size) * 100));
    } catch { await new Promise((res) => setTimeout(res, 1500)); offset = (await api(`/api/uploads/${id}`)).received; }
  }
  return post(`/api/uploads/${id}/complete`);
}

type Tab = "home" | "library" | "search" | "lists" | "profile";
type View =
  | { kind: "tab" }
  | { kind: "series"; id: number }
  | { kind: "collection"; id: number }
  | { kind: "list"; id: number }
  | { kind: "book"; book: BookDTO };

export default function App() {
  const [auth, setAuth] = useState<{ needsSetup: boolean; authenticated: boolean } | null>(null);
  const [tab, setTab] = useState<Tab>("home");
  const [view, setView] = useState<View>({ kind: "tab" });
  const [reading, setReading] = useState<BookDTO | null>(null);
  const [notice, setNotice] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);
  const notify = useCallback((msg: string) => { setNotice(msg); setTimeout(() => setNotice(""), 5000); }, []);
  useEffect(() => { api("/api/auth/status").then(setAuth).catch(() => setAuth({ needsSetup: false, authenticated: false })); }, []);
  useEffect(() => { if (IS_LOCAL) { requestPersist(); return; }
    syncProgressQueue(); const on = () => syncProgressQueue(); addEventListener("online", on); return () => removeEventListener("online", on); }, []);
  if (!auth) return <main className="center">Carregando…</main>;
  if (!auth.authenticated) return <Auth needsSetup={auth.needsSetup} onDone={() => api("/api/auth/status").then(setAuth)} />;
  if (reading) return <Reader key={reading.id} book={reading} notify={notify}
    onClose={() => { setReading(null); refresh(); }}
    onOpenBook={(b) => setReading(b)} />;
  const openBook = (book: BookDTO) => setView({ kind: "book", book });
  const read = (book: BookDTO) => { if (book.status === "ready") setReading(book); };
  const goTab = (t: Tab) => { setTab(t); setView({ kind: "tab" }); };
  const shared = { refreshKey, refresh, notify, openBook, read,
    openSeries: (id: number) => setView({ kind: "series", id }),
    openCollection: (id: number) => setView({ kind: "collection", id }),
    openList: (id: number) => setView({ kind: "list", id }) };
  return (
    <div className="shell" onDragOver={(e) => e.preventDefault()}
      onDrop={async (e) => { e.preventDefault(); await handleFiles(e.dataTransfer.files, notify); refresh(); }}>
      <main className="content">
        {view.kind === "series" && <SeriesScreen id={view.id} back={() => setView({ kind: "tab" })} {...shared} />}
        {view.kind === "collection" && <CollectionScreen id={view.id} back={() => setView({ kind: "tab" })} {...shared} />}
        {view.kind === "list" && <ListScreen id={view.id} back={() => setView({ kind: "tab" })} {...shared} />}
        {view.kind === "book" && <BookScreen book={view.book} back={() => setView({ kind: "tab" })} {...shared} />}
        {view.kind === "tab" && tab === "home" && <Home {...shared} goTab={goTab} />}
        {view.kind === "tab" && tab === "library" && <Library {...shared} />}
        {view.kind === "tab" && tab === "search" && <Search {...shared} />}
        {view.kind === "tab" && tab === "lists" && <Lists {...shared} />}
        {view.kind === "tab" && tab === "profile" && <Profile {...shared} />}
      </main>
      {notice && <div className="toast" role="status">{notice}</div>}
      <nav className="bottom-nav" aria-label="Navegação principal">
        {([["home", "⌂", "Início"], ["library", "▦", "Biblioteca"], ["search", "⌕", "Buscar"], ["lists", "☰", "Listas"], ["profile", "◉", "Perfil"]] as [Tab, string, string][])
          .map(([t, icon, label]) => (
            <button key={t} className={tab === t && view.kind === "tab" ? "active" : ""} onClick={() => goTab(t)} aria-current={tab === t}>
              <span aria-hidden>{icon}</span>{label}
            </button>))}
      </nav>
    </div>
  );
}
async function handleFiles(files: FileList | null, notify: (m: string) => void) {
  if (!files) return;
  for (const file of Array.from(files)) {
    if (IS_LOCAL) {
      try { notify(`Importando ${file.name}…`);
        const r = await importLocalFile(file, (p) => notify(`Importando ${file.name}: ${p}%`));
        notify(r.duplicate ? `"${file.name}" já estava na biblioteca.`
          : r.error ? `⚠️ "${file.name}": ${r.error}` : `"${file.name}" importado para este aparelho.`);
      } catch (e: any) { notify(`Erro em ${file.name}: ${e.message}`); }
      continue;
    }
    try { notify(`Enviando ${file.name}…`);
      const r = await uploadFile(file, (p) => notify(`Enviando ${file.name}: ${p}%`));
      notify(r.duplicate ? `"${file.name}" já estava na biblioteca.` : `"${file.name}" enviado, processando…`);
    } catch (e: any) { notify(`Erro em ${file.name}: ${e.message}`); }
  }
}
function UploadButtons({ notify, refresh }: { notify: (m: string) => void; refresh: () => void }) {
  return <div className="actions">
    <label className="btn primary">{IS_LOCAL ? "＋ Importar HQs" : "＋ Enviar HQs"}
      {/* Sem accept no modo local: no Safari/iOS, extensões sem UTType
          conhecido (.cbr/.cb7) fazem o seletor esconder os arquivos.
          O formato é validado depois da seleção, arquivo a arquivo. */}
      <input type="file" multiple accept={IS_LOCAL ? undefined : ".cbz,.zip,.pdf"} hidden
        onChange={async (e) => { await handleFiles(e.target.files, notify); refresh(); e.target.value = ""; }} /></label>
    {!IS_LOCAL && <button className="btn" onClick={async () => { const r = await post("/api/scan"); notify(`Varredura: ${r.added} novo(s), ${r.skipped} já conhecido(s).`); refresh(); }}>Varrer pasta</button>}
  </div>;
}
interface Shared { refreshKey: number; refresh: () => void; notify: (m: string) => void;
  openBook: (b: BookDTO) => void; read: (b: BookDTO) => void;
  openSeries: (id: number) => void; openCollection: (id: number) => void; openList: (id: number) => void; }
function useData<T>(url: string, deps: unknown[], fallback: T): T {
  const [data, setData] = useState<T>(fallback);
  useEffect(() => { let live = true; api(url).then((d) => live && setData(d)).catch(() => {}); return () => { live = false; }; }, deps); // eslint-disable-line
  return data;
}
const stateLabel = (b: BookDTO) => b.progressState === "read" ? "Lido" : b.progressState === "reading" ? `Lendo · pág. ${b.progressPage + 1}/${b.pageCount}` : "Não lido";
const pct = (b: BookDTO) => b.pageCount ? Math.min(100, Math.round(((b.progressPage + 1) / b.pageCount) * 100)) : 0;

function Cover({ bookId, title }: { bookId: number | null; title: string }) {
  const [broken, setBroken] = useState(false);
  const [src, setSrc] = useState(IS_LOCAL ? "" : bookId ? `/api/books/${bookId}/cover?size=small` : "");
  useEffect(() => { if (IS_LOCAL && bookId) localImageUrl(bookId, -1).then(setSrc).catch(() => setBroken(true)); }, [bookId]);
  if (!bookId || broken || !src) return <div className="cover placeholder" aria-hidden><span>{title.slice(0, 1).toUpperCase()}</span></div>;
  return <img className="cover" src={src} alt="" loading="lazy" onError={() => setBroken(true)} />;
}
function BookCard({ book, onOpen, wide }: { book: BookDTO; onOpen: () => void; wide?: boolean }) {
  return <button className={`card ${wide ? "wide" : ""}`} onClick={onOpen}>
    <Cover bookId={book.status === "ready" ? book.id : null} title={book.title} />
    {book.favorite && <span className="fav" aria-label="Favorito">★</span>}
    <span className="card-title">{book.title}</span>
    <small>{book.status === "ready" ? `${book.seriesName}${book.year ? ` · ${book.year}` : ""}` :
      book.status === "error" ? `⚠️ ${book.error}` : "processando…"}</small>
    {book.status === "ready" && <small className={`state ${book.progressState}`}>{stateLabel(book)}</small>}
    {book.progressState === "reading" && <div className="bar"><i style={{ width: `${pct(book)}%` }} /></div>}
  </button>;
}
function SeriesCard({ s, onOpen }: { s: SeriesDTO; onOpen: () => void }) {
  return <button className="card" onClick={onOpen}>
    <Cover bookId={s.coverBookId} title={s.name} />
    <span className="card-title">{s.name}</span>
    <small>{s.bookCount} {s.bookCount === 1 ? "item" : "itens"}{s.yearMin ? ` · ${s.yearMin}${s.yearMax && s.yearMax !== s.yearMin ? `–${s.yearMax}` : ""}` : ""}</small>
    {s.progressPct > 0 && <><div className="bar"><i style={{ width: `${s.progressPct}%` }} /></div>
      <small>{s.readCount}/{s.bookCount} lidos</small></>}
  </button>;
}
function CollectionCard({ c, onOpen }: { c: CollectionDTO; onOpen: () => void }) {
  return <button className="card" onClick={onOpen}>
    <Cover bookId={c.coverBookId} title={c.name} />
    <span className="card-title">{c.name}</span>
    <small>{c.kind === "arc" ? "Arco" : "Coleção"} · {c.bookCount} {c.bookCount === 1 ? "item" : "itens"}{c.yearMin ? ` · ${c.yearMin}` : ""}</small>
    {c.progressPct > 0 && <div className="bar"><i style={{ width: `${c.progressPct}%` }} /></div>}
  </button>;
}
function Shelf({ title, children, empty }: { title: string; children: React.ReactNode; empty?: string }) {
  const has = Array.isArray(children) ? children.length > 0 : !!children;
  if (!has && !empty) return null;
  return <section className="shelf"><h2>{title}</h2>
    {has ? <div className="row-scroll">{children}</div> : <p className="muted">{empty}</p>}</section>;
}

function Home(p: Shared & { goTab: (t: Tab) => void }) {
  const home = useData<any>("/api/home", [p.refreshKey], null);
  useEffect(() => { if (IS_LOCAL) return; const t = setInterval(p.refresh, 15000); return () => clearInterval(t); }, []); // eslint-disable-line
  if (!home) return <p className="muted pad">Carregando sua biblioteca…</p>;
  return <div className="pad">
    <header className="hero">
      <div><p className="eyebrow">Sua biblioteca pessoal</p><h1>HQ Reader</h1>
      <p className="muted">{home.totalBooks} {home.totalBooks === 1 ? "edição pronta" : "edições prontas"} para ler{IS_LOCAL ? " neste aparelho" : ", onde você estiver"}.</p></div>
      <UploadButtons notify={p.notify} refresh={p.refresh} />
    </header>
    {home.totalBooks === 0 && <div className="empty-box">
      <h2>Comece sua estante</h2>
      <p>{IS_LOCAL
        ? "Importe arquivos CBZ, CBR, CB7, ZIP ou PDF das suas HQs — eles ficam guardados só neste aparelho, organizados por série e arco automaticamente. Esta versão web não sincroniza com o notebook."
        : "Envie arquivos CBZ, ZIP ou PDF das suas HQs — eles são organizados por série e arco automaticamente, com capa e ordem de leitura."}</p>
      <UploadButtons notify={p.notify} refresh={p.refresh} /></div>}
    <Shelf title="Continuar lendo">{home.continueReading.map((b: BookDTO) => <BookCard key={b.id} book={b} wide onOpen={() => p.read(b)} />)}</Shelf>
    <Shelf title="Séries em destaque">{home.featuredSeries.map((s: SeriesDTO) => <SeriesCard key={s.id} s={s} onOpen={() => p.openSeries(s.id)} />)}</Shelf>
    <Shelf title="Arcos">{home.arcs.map((c: CollectionDTO) => <CollectionCard key={c.id} c={c} onOpen={() => p.openCollection(c.id)} />)}</Shelf>
    <Shelf title="Adicionados recentemente">{home.recent.map((b: BookDTO) => <BookCard key={b.id} book={b} onOpen={() => p.openBook(b)} />)}</Shelf>
    <Shelf title="Favoritos">{home.favorites.map((b: BookDTO) => <BookCard key={b.id} book={b} onOpen={() => p.openBook(b)} />)}</Shelf>
    <Shelf title="Para começar">{home.unread.map((b: BookDTO) => <BookCard key={b.id} book={b} onOpen={() => p.openBook(b)} />)}</Shelf>
  </div>;
}
function Library(p: Shared) {
  const [mode, setMode] = useState<"series" | "arcs">("series");
  const [sort, setSort] = useState("name");
  const series = useData<SeriesDTO[]>(`/api/series?sort=${sort}`, [p.refreshKey, sort], []);
  const arcs = useData<CollectionDTO[]>("/api/collections", [p.refreshKey], []);
  return <div className="pad">
    <h1>Biblioteca</h1>
    <div className="segmented" role="tablist">
      <button className={mode === "series" ? "active" : ""} onClick={() => setMode("series")}>Séries</button>
      <button className={mode === "arcs" ? "active" : ""} onClick={() => setMode("arcs")}>Arcos e coleções</button>
    </div>
    {mode === "series" && <>
      <label className="field">Ordenar
        <select value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="name">Nome</option><option value="recent">Mais recentes</option>
          <option value="count">Mais edições</option><option value="progress">Progresso</option>
          <option value="lastRead">Lidas por último</option>
        </select></label>
      {series.length === 0 ? <p className="muted">Nenhuma série ainda. Envie suas HQs na tela inicial.</p> :
        <div className="grid">{series.map((s) => <SeriesCard key={s.id} s={s} onOpen={() => p.openSeries(s.id)} />)}</div>}
    </>}
    {mode === "arcs" && (arcs.length === 0
      ? <p className="muted">Nenhum arco ainda. Arcos surgem do ComicInfo.xml (StoryArc) ou você cria os seus na aba Listas.</p>
      : <div className="grid">{arcs.map((c) => <CollectionCard key={c.id} c={c} onOpen={() => p.openCollection(c.id)} />)}</div>)}
  </div>;
}
function Search(p: Shared) {
  const [q, setQ] = useState(""); const [status, setStatus] = useState(""); const [year, setYear] = useState("");
  const [sort, setSort] = useState("series"); const [books, setBooks] = useState<BookDTO[]>([]);
  const [series, setSeries] = useState<SeriesDTO[]>([]);
  useEffect(() => {
    const t = setTimeout(async () => {
      const params = new URLSearchParams(); if (q) params.set("q", q); if (status) params.set("status", status);
      if (year) params.set("year", year); params.set("sort", sort);
      setBooks(await api(`/api/books?${params}`).catch(() => []));
      setSeries(q ? await api(`/api/series?q=${encodeURIComponent(q)}`).catch(() => []) : []);
    }, 250);
    return () => clearTimeout(t);
  }, [q, status, year, sort, p.refreshKey]);
  return <div className="pad">
    <h1>Buscar</h1>
    <input className="search-input" aria-label="Buscar" placeholder="Título, série, personagem, editora, arco…"
      value={q} onChange={(e) => setQ(e.target.value)} />
    <div className="chips">
      {[["", "Tudo"], ["unread", "Não lidos"], ["reading", "Lendo"], ["read", "Lidos"]].map(([v, label]) =>
        <button key={v} className={status === v ? "chip active" : "chip"} onClick={() => setStatus(v)}>{label}</button>)}
      <input className="year-input" aria-label="Ano" placeholder="Ano" inputMode="numeric" value={year}
        onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))} />
      <select aria-label="Ordenar" value={sort} onChange={(e) => setSort(e.target.value)}>
        <option value="series">Série e número</option><option value="title">Título</option>
        <option value="recent">Recentes</option><option value="yearDesc">Ano ↓</option><option value="yearAsc">Ano ↑</option>
      </select>
    </div>
    {series.length > 0 && <><h2>Séries</h2><div className="grid">{series.map((s) => <SeriesCard key={s.id} s={s} onOpen={() => p.openSeries(s.id)} />)}</div></>}
    <h2>{books.length} {books.length === 1 ? "edição" : "edições"}</h2>
    {books.length === 0 ? <p className="muted">Nada por aqui com esses filtros.</p> :
      <div className="grid">{books.map((b) => <BookCard key={b.id} book={b} onOpen={() => p.openBook(b)} />)}</div>}
  </div>;
}
function Lists(p: Shared) {
  const lists = useData<ListDTO[]>("/api/lists", [p.refreshKey], []);
  const arcs = useData<CollectionDTO[]>("/api/collections", [p.refreshKey], []);
  const favorites = useData<BookDTO[]>("/api/books?favorite=1", [p.refreshKey], []);
  const [name, setName] = useState(""); const [kind, setKind] = useState<"list" | "arc" | "collection">("list");
  const create = async () => {
    if (!name.trim()) return;
    if (kind === "list") await post("/api/lists", { name }); else await post("/api/collections", { name, kind });
    setName(""); p.notify("Criado."); p.refresh();
  };
  return <div className="pad">
    <h1>Listas e arcos</h1>
    <div className="create-box">
      <input aria-label="Nome" placeholder="Nome da lista, arco ou coleção" value={name} onChange={(e) => setName(e.target.value)} />
      <select aria-label="Tipo" value={kind} onChange={(e) => setKind(e.target.value as any)}>
        <option value="list">Lista de leitura</option><option value="arc">Arco</option><option value="collection">Coleção</option>
      </select>
      <button className="btn primary" onClick={create}>Criar</button>
    </div>
    <Shelf title="Favoritos" empty="Toque na estrela de uma edição para favoritar.">
      {favorites.map((b) => <BookCard key={b.id} book={b} onOpen={() => p.openBook(b)} />)}</Shelf>
    <h2>Listas de leitura</h2>
    {lists.length === 0 ? <p className="muted">Nenhuma lista ainda.</p> : <div className="grid">
      {lists.map((l) => <button key={l.id} className="card" onClick={() => p.openList(l.id)}>
        <Cover bookId={l.coverBookId} title={l.name} /><span className="card-title">{l.name}</span>
        <small>{l.bookCount} {l.bookCount === 1 ? "item" : "itens"}{l.progressPct ? ` · ${l.progressPct}% lido` : ""}</small>
        {l.progressPct > 0 && <div className="bar"><i style={{ width: `${l.progressPct}%` }} /></div>}</button>)}</div>}
    <h2>Arcos e coleções</h2>
    {arcs.length === 0 ? <p className="muted">Nenhum arco ou coleção ainda.</p> :
      <div className="grid">{arcs.map((c) => <CollectionCard key={c.id} c={c} onOpen={() => p.openCollection(c.id)} />)}</div>}
  </div>;
}
function EditionRow({ book, index, onOpen, onRead, extra }: { book: BookDTO; index: number; onOpen: () => void; onRead: () => void; extra?: React.ReactNode }) {
  return <div className="edition-row">
    <button className="edition-main" onClick={onOpen}>
      <Cover bookId={book.status === "ready" ? book.id : null} title={book.title} />
      <span className="edition-info">
        <strong>{index + 1}. {book.title}</strong>
        <small>{book.year ?? ""}{book.pageCount ? ` · ${book.pageCount} páginas` : ""} · {stateLabel(book)}</small>
        {book.progressState === "reading" && <div className="bar"><i style={{ width: `${pct(book)}%` }} /></div>}
      </span>
      <span className={`badge ${book.progressState}`}>{book.progressState === "read" ? "✓" : book.progressState === "reading" ? "◐" : "○"}</span>
    </button>
    {book.status === "ready" && <button className="btn small" onClick={onRead}>{book.progressState === "reading" ? "Continuar" : "Ler"}</button>}
    {extra}
  </div>;
}
function SeriesScreen(p: Shared & { id: number; back: () => void }) {
  const data = useData<any>(`/api/series/${p.id}`, [p.id, p.refreshKey], null);
  if (!data) return <p className="muted pad">Carregando…</p>;
  const next = data.books.find((b: BookDTO) => b.progressState === "reading") ?? data.books.find((b: BookDTO) => b.progressState === "unread");
  return <div className="pad">
    <button className="back" onClick={p.back}>← Voltar</button>
    <div className="detail-head"><Cover bookId={data.coverBookId} title={data.name} />
      <div><h1>{data.name}</h1>
        <p className="muted">{data.bookCount} {data.bookCount === 1 ? "edição" : "edições"}
          {data.yearMin ? ` · ${data.yearMin}${data.yearMax !== data.yearMin ? `–${data.yearMax}` : ""}` : ""}
          {data.publisher ? ` · ${data.publisher}` : ""}</p>
        <p className="muted">{data.readCount} lidas · {data.readingCount} em leitura</p>
        {next && <button className="btn primary" onClick={() => p.read(next)}>
          {next.progressState === "reading" ? `Continuar ${next.title}` : `Começar por ${next.title}`}</button>}
      </div></div>
    <h2>Edições na ordem</h2>
    <div className="edition-list">{data.books.map((b: BookDTO, i: number) =>
      <EditionRow key={b.id} book={b} index={i} onOpen={() => p.openBook(b)} onRead={() => p.read(b)} />)}</div>
  </div>;
}
function CollectionScreen(p: Shared & { id: number; back: () => void }) {
  const data = useData<any>(`/api/collections/${p.id}`, [p.id, p.refreshKey], null);
  if (!data) return <p className="muted pad">Carregando…</p>;
  const move = async (i: number, d: number) => {
    const ids = data.books.map((b: BookDTO) => b.id); const j = i + d;
    if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]];
    await put(`/api/collections/${p.id}/order`, { bookIds: ids }); p.refresh();
  };
  return <div className="pad">
    <button className="back" onClick={p.back}>← Voltar</button>
    <div className="detail-head"><Cover bookId={data.coverBookId} title={data.name} />
      <div><p className="eyebrow">{data.kind === "arc" ? "Arco" : "Coleção"}</p><h1>{data.name}</h1>
        <p className="muted">{data.bookCount} itens{data.yearMin ? ` · ${data.yearMin}` : ""} · {data.progressPct}% lido</p>
        {data.description && <p>{data.description}</p>}
        <button className="btn danger" onClick={async () => { if (confirm("Excluir este arco/coleção? As edições continuam na biblioteca.")) { await del(`/api/collections/${p.id}`); p.refresh(); p.back(); } }}>Excluir</button>
      </div></div>
    <h2>Ordem de leitura</h2>
    <div className="edition-list">{data.books.map((b: BookDTO, i: number) =>
      <EditionRow key={b.id} book={b} index={i} onOpen={() => p.openBook(b)} onRead={() => p.read(b)} extra={<span className="row-tools">
        <button aria-label="Subir" onClick={() => move(i, -1)}>↑</button>
        <button aria-label="Descer" onClick={() => move(i, 1)}>↓</button>
        <button aria-label="Remover do arco" onClick={async () => { await del(`/api/collections/${p.id}/books/${b.id}`); p.refresh(); }}>✕</button>
      </span>} />)}</div>
    {data.books.length === 0 && <p className="muted">Vazio por enquanto — abra uma edição e adicione a este arco.</p>}
  </div>;
}
function ListScreen(p: Shared & { id: number; back: () => void }) {
  const data = useData<any>(`/api/lists/${p.id}`, [p.id, p.refreshKey], null);
  if (!data) return <p className="muted pad">Carregando…</p>;
  const move = async (i: number, d: number) => {
    const ids = data.books.map((b: BookDTO) => b.id); const j = i + d;
    if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]];
    await put(`/api/lists/${p.id}/order`, { bookIds: ids }); p.refresh();
  };
  return <div className="pad">
    <button className="back" onClick={p.back}>← Voltar</button>
    <div className="detail-head"><Cover bookId={data.coverBookId} title={data.name} />
      <div><p className="eyebrow">Lista de leitura</p><h1>{data.name}</h1>
        <p className="muted">{data.bookCount} itens · {data.progressPct}% lido</p>
        <button className="btn danger" onClick={async () => { if (confirm("Excluir esta lista? As edições continuam na biblioteca.")) { await del(`/api/lists/${p.id}`); p.refresh(); p.back(); } }}>Excluir lista</button>
      </div></div>
    <h2>Na ordem</h2>
    <div className="edition-list">{data.books.map((b: BookDTO, i: number) =>
      <EditionRow key={b.id} book={b} index={i} onOpen={() => p.openBook(b)} onRead={() => p.read(b)} extra={<span className="row-tools">
        <button aria-label="Subir" onClick={() => move(i, -1)}>↑</button>
        <button aria-label="Descer" onClick={() => move(i, 1)}>↓</button>
        <button aria-label="Remover da lista" onClick={async () => { await del(`/api/lists/${p.id}/books/${b.id}`); p.refresh(); }}>✕</button>
      </span>} />)}</div>
    {data.books.length === 0 && <p className="muted">Vazia por enquanto — abra uma edição e adicione a esta lista.</p>}
  </div>;
}
function BookScreen(p: Shared & { book: BookDTO; back: () => void }) {
  const [book, setBook] = useState(p.book);
  const [downloaded, setDownloaded] = useState(!!loadDownloads()[p.book.id]);
  const [dlPct, setDlPct] = useState<number | null>(null);
  const lists = useData<ListDTO[]>("/api/lists", [p.refreshKey], []);
  const arcs = useData<CollectionDTO[]>("/api/collections", [p.refreshKey], []);
  useEffect(() => { api(`/api/books/${p.book.id}`).then(setBook).catch(() => {}); }, [p.book.id, p.refreshKey]);
  const meta: [string, string | number | null][] = [["Série", book.seriesName], ["Ano", book.year], ["Editora", book.publisher],
    ["Arco", book.storyArc], ["Personagens", book.characters], ["Roteiro", book.writer], ["Arte", book.penciller],
    ["Gênero", book.genre], ["Páginas", book.pageCount || null], ["Formato", book.format.toUpperCase()]];
  return <div className="pad">
    <button className="back" onClick={p.back}>← Voltar</button>
    <div className="detail-head"><Cover bookId={book.status === "ready" ? book.id : null} title={book.title} />
      <div><h1>{book.title}</h1><p className="muted">{stateLabel(book)}</p>
        {book.summary && <p>{book.summary}</p>}
        <div className="actions">
          {book.status === "ready" && <button className="btn primary" onClick={() => p.read(book)}>
            {book.progressState === "reading" ? `Continuar da pág. ${book.progressPage + 1}` : "Ler agora"}</button>}
          <button className="btn" aria-pressed={book.favorite} onClick={async () => {
            if (book.favorite) await del(`/api/favorites/${book.id}`); else await post(`/api/favorites/${book.id}`);
            setBook({ ...book, favorite: !book.favorite }); p.refresh(); }}>{book.favorite ? "★ Favorito" : "☆ Favoritar"}</button>
          {book.status === "ready" && IS_LOCAL && <span className="btn" aria-label="Guardado neste aparelho">✓ Neste aparelho</span>}
          {book.status === "ready" && !IS_LOCAL && (downloaded
            ? <button className="btn" onClick={async () => { await removeDownload(book.id); setDownloaded(false); p.notify("Download removido do aparelho."); }}>Remover download</button>
            : <button className="btn" disabled={dlPct !== null} onClick={async () => {
                try { setDlPct(0); await downloadBook(book, setDlPct); setDownloaded(true); p.notify("Baixado: dá para ler sem internet."); }
                catch (e: any) { p.notify(`Erro no download: ${e.message}`); } finally { setDlPct(null); } }}>
                {dlPct !== null ? `Baixando ${dlPct}%` : "⬇ Baixar p/ offline"}</button>)}
        </div>
        <div className="actions">
          <button className="btn" onClick={async () => { await put(`/api/books/${book.id}/progress`, { page: book.pageCount - 1, state: "read" }); p.notify("Marcado como lido."); p.refresh(); }}>Marcar lido</button>
          <button className="btn" onClick={async () => { await put(`/api/books/${book.id}/progress`, { page: 0, state: "unread" }); p.notify("Marcado como não lido."); p.refresh(); }}>Marcar não lido</button>
          <button className="btn danger" onClick={async () => { if (confirm("Excluir esta edição e o arquivo?")) { await del(`/api/books/${book.id}`); p.refresh(); p.back(); } }}>Excluir edição</button>
        </div>
      </div></div>
    <dl className="meta">{meta.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    <h2>Adicionar a…</h2>
    <div className="actions">
      <select aria-label="Adicionar a uma lista" defaultValue="" onChange={async (e) => {
        if (!e.target.value) return; await post(`/api/lists/${e.target.value}/books/${book.id}`); p.notify("Adicionado à lista."); e.target.value = ""; }}>
        <option value="">Lista de leitura…</option>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
      <select aria-label="Adicionar a um arco ou coleção" defaultValue="" onChange={async (e) => {
        if (!e.target.value) return; await post(`/api/collections/${e.target.value}/books/${book.id}`); p.notify("Adicionado ao arco/coleção."); e.target.value = ""; }}>
        <option value="">Arco ou coleção…</option>{arcs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <button className="btn" onClick={() => p.openSeries(book.seriesId)}>Ver a série</button>
    </div>
  </div>;
}
function Profile(p: Shared) {
  const stats = useData<ProfileStats | null>("/api/profile/stats", [p.refreshKey], null);
  const [downloads, setDownloads] = useState(loadDownloads());
  const [storage, setStorage] = useState<{ usage: number; quota: number; persisted: boolean } | null>(null);
  useEffect(() => { if (IS_LOCAL) storageInfo().then(setStorage); }, [p.refreshKey]);
  const totalBytes = Object.values(downloads).reduce((a, d) => a + d.bytes, 0);
  const maxDay = Math.max(1, ...(stats?.last7Days.map((d) => d.pages) ?? [1]));
  return <div className="pad">
    <h1>Perfil</h1>
    {!stats ? <p className="muted">Carregando…</p> : <>
      <div className="stat-grid">
        <div className="stat"><strong>{stats.readBooks}</strong><span>edições lidas</span></div>
        <div className="stat"><strong>{stats.pagesRead}</strong><span>páginas lidas</span></div>
        <div className="stat"><strong>{stats.streakDays}</strong><span>dias seguidos</span></div>
        <div className="stat"><strong>{stats.totalBooks}</strong><span>na biblioteca</span></div>
        <div className="stat"><strong>{stats.readingBooks}</strong><span>em leitura</span></div>
        <div className="stat"><strong>{stats.unreadBooks}</strong><span>para ler</span></div>
      </div>
      <h2>Missões pessoais</h2>
      <div className="missions">{stats.missions.map((m) => <div key={m.id} className={`mission ${m.done ? "done" : ""}`}>
        <span>{m.done ? "✓" : "○"} {m.label}</span><small>{m.current}/{m.target}</small>
        <div className="bar"><i style={{ width: `${Math.round((m.current / m.target) * 100)}%` }} /></div></div>)}</div>
      <h2>Últimos 7 dias</h2>
      <div className="week">{stats.last7Days.map((d) => <div key={d.day} className="day">
        <div className="day-bar"><i style={{ height: `${Math.round((d.pages / maxDay) * 100)}%` }} /></div>
        <small>{d.pages}</small><small className="muted">{d.day.slice(8)}/{d.day.slice(5, 7)}</small></div>)}</div>
    </>}
    {IS_LOCAL && <>
      <h2>Armazenamento neste aparelho</h2>
      <p className="muted">Suas HQs e o progresso ficam só neste aparelho (nada é enviado a servidor algum)
        e esta versão não sincroniza com o notebook.
        {storage && <> Uso atual: {(storage.usage / 1024 / 1024).toFixed(1)} MB
          {storage.quota ? ` de ~${(storage.quota / 1024 / 1024 / 1024).toFixed(1)} GB disponíveis` : ""}.
          {storage.persisted ? " Armazenamento persistente concedido." : " Armazenamento persistente ainda não concedido."}</>}
        {" "}Atenção: o iOS pode apagar os dados de sites/apps web se o aparelho ficar sem espaço ou
        muito tempo sem uso — exporte um backup de vez em quando.</p>
      <div className="actions">
        <button className="btn" onClick={async () => {
          const blob = await exportBackup();
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob); a.download = "hq-reader-backup.zip"; a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
          p.notify("Backup exportado.");
        }}>Exportar backup</button>
        <label className="btn">Importar backup
          {/* Sem accept pelo mesmo motivo do importar HQs (iOS esconde
              arquivos); o conteúdo do backup é validado em importBackup. */}
          <input type="file" hidden onChange={async (e) => {
            const f = e.target.files?.[0]; if (!f) return;
            try { const r = await importBackup(f); p.notify(`Backup importado: ${r.books} edição(ões).`); p.refresh(); }
            catch (err: any) { p.notify(`Erro no backup: ${err.message}`); }
            e.target.value = "";
          }} /></label>
        {storage && !storage.persisted && <button className="btn" onClick={async () => {
          const ok = await requestPersist(); setStorage(await storageInfo());
          p.notify(ok ? "Armazenamento persistente concedido." : "O navegador não concedeu armazenamento persistente agora.");
        }}>Proteger dados no aparelho</button>}
      </div>
    </>}
    {!IS_LOCAL && <><h2>Downloads neste aparelho</h2>
    {Object.keys(downloads).length === 0 ? <p className="muted">Nenhuma edição baixada. Abra uma edição e toque em “Baixar p/ offline”.</p> : <>
      <p className="muted">{Object.keys(downloads).length} edição(ões) · {(totalBytes / 1024 / 1024).toFixed(1)} MB</p>
      <div className="edition-list">{Object.entries(downloads).map(([id, d]) => <div key={id} className="edition-row">
        <span className="edition-info"><strong>{d.title}</strong><small>{d.seriesName} · {d.pageCount} páginas · {(d.bytes / 1024 / 1024).toFixed(1)} MB</small></span>
        <button className="btn small" onClick={async () => { await removeDownload(+id); setDownloads(loadDownloads()); }}>Remover</button>
      </div>)}</div></>}</>}
    <h2>Biblioteca</h2>
    <UploadButtons notify={p.notify} refresh={p.refresh} />
    {!IS_LOCAL && <div className="actions" style={{ marginTop: 16 }}>
      <button className="btn" onClick={async () => { await post("/api/auth/logout"); location.reload(); }}>Sair</button>
    </div>}
  </div>;
}
function Auth({ needsSetup, onDone }: { needsSetup: boolean; onDone: () => void }) {
  const [password, setPassword] = useState(""); const [error, setError] = useState("");
  return <main className="center"><form onSubmit={async (e) => { e.preventDefault();
      try { await post(needsSetup ? "/api/auth/setup" : "/api/auth/login", { password }); onDone(); }
      catch (err: any) { setError(err.message); } }}>
    <p className="eyebrow">Biblioteca pessoal</p><h1>HQ Reader</h1>
    <p className="muted">{needsSetup ? "Primeiro acesso: crie a senha do dono (mínimo 10 caracteres)." : "Digite sua senha."}</p>
    <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Senha" />
    {error && <p className="error">{error}</p>}
    <button className="btn primary" type="submit">{needsSetup ? "Criar senha" : "Entrar"}</button>
  </form></main>;
}

/* ---------- zoom guiado: balões detectados, com quadros como fallback ----------
   Balões/legendas claros são detectados localmente em balloons.ts. Quando
   nenhum é encontrado, procura calhas entre quadros; sem calhas claras, usa
   grade 2×3. É heurística local, sem enviar a página a servidor algum. */
interface Region { x: number; y: number; w: number; h: number; }
function fallbackRegions(rtl: boolean): Region[] {
  const out: Region[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++)
    out.push({ x: (rtl ? 1 - c : c) / 2, y: r / 3, w: 0.5, h: 1 / 3 });
  return out;
}
async function detectRegions(img: HTMLImageElement, rtl: boolean): Promise<Region[]> {
  try {
    const W = 160, H = Math.max(80, Math.round((160 * img.naturalHeight) / img.naturalWidth));
    const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const lum = (x: number, y: number) => { const i = (y * W + x) * 4; return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; };
    const blankRow = (y: number) => { let light = 0, dark = 0;
      for (let x = 0; x < W; x += 2) { const l = lum(x, y); if (l > 215) light++; else if (l < 45) dark++; }
      return light > W * 0.42 || dark > W * 0.42; };
    const blankCol = (x: number, y0: number, y1: number) => { let light = 0, dark = 0, n = 0;
      for (let y = y0; y < y1; y += 2) { const l = lum(x, y); n++; if (l > 215) light++; else if (l < 45) dark++; }
      return light > n * 0.85 || dark > n * 0.85; };
    const bands: [number, number][] = []; let start = 0;
    for (let y = 1; y < H; y++) if (blankRow(y) && y - start > H * 0.08) { bands.push([start, y]); start = y + 1; }
    if (H - start > H * 0.05) bands.push([start, H]);
    if (bands.length < 2 || bands.length > 6) return fallbackRegions(rtl);
    const regions: Region[] = [];
    for (const [y0, y1] of bands) {
      const cuts = [0];
      for (let x = 8; x < W - 8; x++) if (blankCol(x, y0, y1) && x - cuts[cuts.length - 1] > W * 0.18) cuts.push(x);
      cuts.push(W);
      const cols: Region[] = [];
      for (let i = 0; i < cuts.length - 1; i++)
        cols.push({ x: cuts[i] / W, y: y0 / H, w: (cuts[i + 1] - cuts[i]) / W, h: (y1 - y0) / H });
      regions.push(...(rtl ? cols.reverse() : cols));
    }
    return regions.length >= 2 && regions.length <= 14 ? regions : fallbackRegions(rtl);
  } catch { return fallbackRegions(rtl); }
}

function Reader({ book, onClose, onOpenBook, notify }: { book: BookDTO; onClose: () => void; onOpenBook: (b: BookDTO) => void; notify: (m: string) => void }) {
  const [page, setPage] = useState(book.progressState === "read" ? 0 : book.progressPage || 0);
  const [mode, setMode] = useState<ReaderMode>("page");
  const [direction, setDirection] = useState<ReaderDirection>("ltr");
  const [showUi, setShowUi] = useState(true);
  const [zoom, setZoom] = useState(1); const [pan, setPan] = useState({ x: 0, y: 0 });
  const [guided, setGuided] = useState(false);
  const [guidedBoxes, setGuidedBoxes] = useState<Region[]>([]);
  const [guidedKind, setGuidedKind] = useState<"balloon" | "region" | null>(null);
  const [regionIdx, setRegionIdx] = useState(-1);
  const [nextBook, setNextBook] = useState<BookDTO | null>(null);
  const [downloaded, setDownloaded] = useState(!!loadDownloads()[book.id]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const lastTap = useRef(0); const pinch = useRef(0); const saveTimer = useRef<any>(null);
  const balloonCache = useRef(new Map<string, Region[]>());
  const regionCache = useRef(new Map<string, Region[]>());
  const rtl = direction === "rtl";
  const [pageUrls, setPageUrls] = useState<string[]>([]);
  useEffect(() => {
    if (IS_LOCAL) localPageUrls(book.id, book.pageCount).then(setPageUrls).catch(() => {});
    else setPageUrls(Array.from({ length: book.pageCount }, (_, i) => `/api/books/${book.id}/pages/${i}?w=1400`));
  }, [book.id, book.pageCount]);
  const pageUrl = (i: number) => pageUrls[i] ?? "";
  const persistPrefs = useCallback((m: ReaderMode, d: ReaderDirection) => {
    put(`/api/series/${book.seriesId}/preferences`, { mode: m, direction: d }).catch(() => {});
  }, [book.seriesId]);
  useEffect(() => { // preferências da série + próxima edição
    api(`/api/series/${book.seriesId}`).then((s) => { if (s.preferences) { setMode(s.preferences.mode); setDirection(s.preferences.direction); } }).catch(() => {});
    api(`/api/books/${book.id}`).then(async (b) => {
      if (b.nextBookId) setNextBook(await api(`/api/books/${b.nextBookId}`).catch(() => null));
    }).catch(() => {});
  }, [book.id, book.seriesId]);
  const save = useCallback((p: number) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => saveProgress(book.id, p), 350);
  }, [book.id]);
  const applyRegion = useCallback((r: Region | null) => {
    const wrap = wrapRef.current, img = imgRef.current;
    if (!r || !wrap || !img) { setZoom(1); setPan({ x: 0, y: 0 }); return; }
    const imgW = img.clientWidth || wrap.clientWidth;
    const imgH = img.clientHeight || wrap.clientHeight;
    const fit = Math.min(wrap.clientWidth / Math.max(1, imgW * r.w), wrap.clientHeight / Math.max(1, imgH * r.h));
    const s = Math.max(1.12, Math.min(5, fit * 0.96));
    setZoom(s);
    // A imagem fica centrada no wrap e a origem da transformação é o centro
    // dela; desloca o centro do balão/quadro para o centro da tela.
    setPan({
      x: -s * (r.x + r.w / 2 - 0.5) * imgW,
      y: -s * (r.y + r.h / 2 - 0.5) * imgH,
    });
  }, []);
  const go = useCallback((p: number) => {
    const next = Math.max(0, Math.min(book.pageCount - 1, p));
    setPage(next); setRegionIdx(-1); setGuidedBoxes([]); setGuidedKind(null);
    setZoom(1); setPan({ x: 0, y: 0 }); save(next);
  }, [book.pageCount, save]);
  const getBalloons = useCallback(async () => {
    const key = `${book.id}:${page}:${rtl ? "rtl" : "ltr"}`;
    const cached = balloonCache.current.get(key);
    if (cached) return cached;
    const img = imgRef.current;
    if (!img) return [];
    try { await img.decode(); } catch { return []; }
    if (!img.naturalWidth) return []; // não cacheia falha de carregamento
    const boxes = await detectBalloons(img, rtl);
    balloonCache.current.set(key, boxes);
    return boxes;
  }, [book.id, page, rtl]);
  const getPanelRegions = useCallback(async () => {
    const key = `${book.id}:${page}:${rtl ? "rtl" : "ltr"}`;
    const cached = regionCache.current.get(key);
    if (cached) return cached;
    const img = imgRef.current;
    if (!img) return fallbackRegions(rtl);
    try { await img.decode(); } catch { return fallbackRegions(rtl); }
    if (!img.naturalWidth) return fallbackRegions(rtl);
    const boxes = await detectRegions(img, rtl);
    regionCache.current.set(key, boxes);
    return boxes;
  }, [book.id, page, rtl]);
  const getGuidedTargets = useCallback(async () => {
    const balloons = await getBalloons();
    if (balloons.length) return { boxes: balloons, kind: "balloon" as const };
    return { boxes: await getPanelRegions(), kind: "region" as const };
  }, [getBalloons, getPanelRegions]);
  const advance = useCallback(async (dir: 1 | -1) => {
    if (guided && mode === "page") {
      const targets = guidedBoxes.length
        ? { boxes: guidedBoxes, kind: guidedKind ?? "region" as const }
        : await getGuidedTargets();
      if (!guidedBoxes.length) { setGuidedBoxes(targets.boxes); setGuidedKind(targets.kind); }
      const nextIdx = regionIdx + dir;
      if (nextIdx >= 0 && nextIdx < targets.boxes.length) {
        setRegionIdx(nextIdx); applyRegion(targets.boxes[nextIdx]); return;
      }
      if (nextIdx >= targets.boxes.length && page < book.pageCount - 1) { go(page + 1); return; }
      if (nextIdx < 0 && page > 0) { go(page - 1); return; }
    }
    go(page + dir);
  }, [guided, mode, guidedBoxes, guidedKind, getGuidedTargets, regionIdx, page, book.pageCount, go, applyRegion]);
  useEffect(() => { setGuidedBoxes([]); setGuidedKind(null); setRegionIdx(-1); }, [page, direction]);
  useEffect(() => {
    if (!guided || mode !== "page") return;
    let cancelled = false;
    getGuidedTargets().then((targets) => {
      if (!cancelled) { setGuidedBoxes(targets.boxes); setGuidedKind(targets.kind); }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [guided, mode, getGuidedTargets]);
  useEffect(() => { [1, 2, 3].forEach((d) => { const u = pageUrl(page + d); if (u) new Image().src = u; }); }, [page, pageUrls]); // eslint-disable-line
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key.toLowerCase() === "f") document.documentElement.requestFullscreen?.().catch(() => {});
      else if (["ArrowRight", " ", "PageDown"].includes(e.key)) advance(rtl ? -1 : 1);
      else if (["ArrowLeft", "PageUp"].includes(e.key)) advance(rtl ? 1 : -1);
    };
    addEventListener("keydown", onKey); return () => removeEventListener("keydown", onKey);
  }, [advance, rtl, onClose]);
  const onPointerDown = (e: React.PointerEvent) => { pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { const [a, b] = [...pointers.current.values()]; pinch.current = Math.hypot(a.x - b.x, a.y - b.y); } };
  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId); if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { const [a, b] = [...pointers.current.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch.current) setZoom((z) => Math.max(1, Math.min(4, z * (d / pinch.current)))); pinch.current = d; }
    else if (zoom > 1) setPan((p) => ({ x: p.x + e.clientX - prev.x, y: p.y + e.clientY - prev.y }));
  };
  const onPointerUp = async (e: React.PointerEvent) => {
    const start = pointers.current.get(e.pointerId); pointers.current.delete(e.pointerId);
    if (!start || pointers.current.size > 0 || mode !== "page") return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (zoom === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return advance((dx < 0) !== rtl ? 1 : -1);
    if (Math.abs(dx) > 12 || Math.abs(dy) > 12) return;
    const now = Date.now();
    if (now - lastTap.current < 300) { // toque duplo: balão tocado, senão quadro/região
      lastTap.current = 0;
      if (zoom > 1) { setZoom(1); setPan({ x: 0, y: 0 }); setRegionIdx(-1); }
      else if (imgRef.current) {
        const rect = imgRef.current.getBoundingClientRect();
        const fx = (e.clientX - rect.left) / rect.width, fy = (e.clientY - rect.top) / rect.height;
        const balloons = await getBalloons();
        const balloonIdx = balloons.findIndex((r) =>
          fx >= r.x - 0.015 && fx <= r.x + r.w + 0.015 &&
          fy >= r.y - 0.012 && fy <= r.y + r.h + 0.012);
        if (balloonIdx >= 0) {
          setGuidedBoxes(balloons); setGuidedKind("balloon");
          setRegionIdx(balloonIdx); applyRegion(balloons[balloonIdx]);
        } else {
          const regs = await getPanelRegions();
          const idx = Math.max(0, regs.findIndex((r) => fx >= r.x && fx <= r.x + r.w && fy >= r.y && fy <= r.y + r.h));
          setGuidedBoxes(regs); setGuidedKind("region");
          setRegionIdx(idx); applyRegion(regs[idx]);
        }
      }
      return;
    }
    lastTap.current = now;
    if (guided) return advance(1);
    const third = innerWidth / 3;
    if (e.clientX < third) advance(rtl ? 1 : -1);
    else if (e.clientX > third * 2) advance(rtl ? -1 : 1);
    else setShowUi((s) => !s);
  };
  const atEnd = page >= book.pageCount - 1;
  return <div className="reader">
    {showUi && <div className="reader-top">
      <button onClick={onClose} aria-label="Voltar">←</button>
      <span className="reader-title">{book.title}<small>{book.seriesName}</small></span>
      <span>{page + 1} / {book.pageCount}</span>
    </div>}
    {showUi && <div className="reader-tools">
      <div className="segmented small">
        <button className={mode === "page" ? "active" : ""} onClick={() => { setMode("page"); persistPrefs("page", direction); }}>Página</button>
        <button className={mode === "webtoon" ? "active" : ""} onClick={() => { setMode("webtoon"); persistPrefs("webtoon", direction); }}>Rolagem</button>
      </div>
      <button className={rtl ? "tool active" : "tool"} aria-pressed={rtl}
        onClick={() => { const d = rtl ? "ltr" : "rtl"; setDirection(d); persistPrefs(mode, d); }}>Mangá RTL</button>
      <button className={guided ? "tool active" : "tool"} aria-pressed={guided}
        title="Percorre balões de fala detectados; sem balões, percorre quadros. Toque duplo num balão amplia só ele."
        onClick={async () => {
          const next = !guided;
          setGuided(next); setRegionIdx(-1);
          if (!next) applyRegion(null);
          else {
            const targets = await getGuidedTargets();
            setGuidedBoxes(targets.boxes); setGuidedKind(targets.kind);
          }
        }}>Zoom guiado</button>
      {guided && <span className="tool" aria-live="polite">
        {guidedKind === "balloon"
          ? `Balão ${Math.max(0, regionIdx + 1)}/${guidedBoxes.length} · toque p/ avançar`
          : guidedKind === "region"
            ? `Quadro ${Math.max(0, regionIdx + 1)}/${guidedBoxes.length} · sem balão detectado`
            : "Procurando balões…"}
      </span>}
      {IS_LOCAL
        ? <span className="tool" aria-label="Guardado neste aparelho">✓ No aparelho</span>
        : <button className="tool" onClick={async () => {
            if (downloaded) { await removeDownload(book.id); setDownloaded(false); notify("Download removido."); }
            else { try { await downloadBook(book, () => {}); setDownloaded(true); notify("Baixado para ler offline."); } catch (e: any) { notify(e.message); } }
          }}>{downloaded ? "✓ Offline" : "⬇ Offline"}</button>}
      {nextBook && <button className="tool" onClick={() => onOpenBook(nextBook)}>Próxima edição ›</button>}
    </div>}
    {mode === "page" ? <>
      <div className="page-wrap" ref={wrapRef} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
        <img key={page} ref={imgRef} src={pageUrl(page)} alt={`Página ${page + 1}`} draggable={false}
          style={{ transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})` }} />
      </div>
      {atEnd && nextBook && <button className="next-edition" onClick={() => onOpenBook(nextBook)}>
        Fim desta edição — ler {nextBook.title} ›</button>}
    </> : <Webtoon book={book} initialPage={page} pageUrl={pageUrl} nextBook={nextBook} onOpenBook={onOpenBook}
      onPage={(p) => { setPage(p); save(p); }} />}
    {showUi && mode === "page" && <div className="reader-bottom">
      <button aria-label="Anterior" onClick={() => advance(rtl ? 1 : -1)}>{rtl ? "›" : "‹"}</button>
      <input type="range" min={0} max={book.pageCount - 1} value={rtl ? book.pageCount - 1 - page : page}
        aria-label="Ir para página" onChange={(e) => go(rtl ? book.pageCount - 1 - +e.target.value : +e.target.value)} />
      <button aria-label="Próxima" onClick={() => advance(rtl ? -1 : 1)}>{rtl ? "‹" : "›"}</button>
    </div>}
  </div>;
}
function Webtoon({ book, initialPage, pageUrl, onPage, nextBook, onOpenBook }:
  { book: BookDTO; initialPage: number; pageUrl: (i: number) => string; onPage: (p: number) => void;
    nextBook: BookDTO | null; onOpenBook: (b: BookDTO) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current; if (!root) return;
    root.querySelector(`[data-page="${initialPage}"]`)?.scrollIntoView();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) onPage(+(e.target as HTMLElement).dataset.page!);
    }, { root, threshold: 0.4 });
    root.querySelectorAll("[data-page]").forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []); // eslint-disable-line
  return <div className="webtoon" ref={ref}>
    {Array.from({ length: book.pageCount }, (_, i) =>
      <img key={i} data-page={i} src={pageUrl(i)} alt={`Página ${i + 1}`} loading={i < 3 ? "eager" : "lazy"} />)}
    <div className="webtoon-end"><p>Fim de {book.title}</p>
      {nextBook && <button className="btn primary" onClick={() => onOpenBook(nextBook)}>Ler {nextBook.title} ›</button>}</div>
  </div>;
}
