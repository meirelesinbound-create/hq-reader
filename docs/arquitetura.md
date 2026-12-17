# HQ Reader — Proposta de arquitetura (aguardando confirmação)

Data: 2026-12-16. Repositório: meirelesinbound-create/hq-reader (público, vazio).
Princípio do Diego: melhor dentro do gratuito; qualquer custo sinalizado antes.

## Decisões recomendadas

- **Monorepo TypeScript**: `apps/web` (React + Vite + PWA), `apps/server` (Fastify),
  `packages/shared` (tipos, parsing de nomes, ordenação natural).
  Um só idioma nos dois lados = tipos compartilhados e manutenção simples para uso pessoal.
- **Servidor único em Docker** servindo API + arquivos estáticos do PWA.
  `docker compose up` sobe tudo; sem serviços externos obrigatórios.
- **SQLite** (better-sqlite3, WAL) + FTS5 para busca. Fila de jobs em tabela SQLite
  (sem Redis/BullMQ: menos peças, custo zero, suficiente para usuário único).
- **Arquivos em disco local/NAS** por padrão (`/data/library`, `/data/cache`, `/data/db`).
  Storage S3/R2 atrás de interface `StorageDriver`, só se um dia fizer sentido
  (R2 tem custo após o nível gratuito — sinalizar antes).
- **Leitura sem descompactar**: CBZ/ZIP via leitura do diretório central e streaming
  da entrada; PDF via renderização por página com cache. CBR/CB7 na Fase 2
  (bibliotecas nativas mais pesadas e licenças a conferir).
- **Páginas servidas redimensionadas** (sharp) com cache em disco + ETag;
  original sob demanda. Miniaturas WEBP em 2 tamanhos geradas uma vez.
- **Upload retomável**: protocolo tus (servidor embutido) ou chunked próprio simples;
  decidir na Fase 1 pelo menor atrito com Fastify. Dedupe por SHA-256.
- **Auth**: usuário único, senha com Argon2id, sessão por cookie httpOnly;
  TOTP opcional na Fase 1, passkey na Fase 3. Acesso externo recomendado via
  Tailscale/Cloudflare Tunnel (gratuitos para uso pessoal), sem expor porta.
- **Offline**: Service Worker + Cache API para edições baixadas; progresso em
  IndexedDB com fila de sincronização (last-write-wins com timestamp).
- **Testes**: Vitest (unitário/integração) + Playwright (E2E, incl. viewport mobile).

## Modelo de dados (entidades)

- `libraries` — bibliotecas (pasta raiz monitorada ou uploads)
- `series` — série (nome, nome ordenável, editora, idioma, sentido de leitura padrão)
- `volumes` — volume/arco dentro da série (opcional)
- `books` — edição (série, volume, número, título, ano, formato, caminho, hash,
  tamanho, nº de páginas, status de processamento, metadados ComicInfo)
- `pages` — índice de páginas da edição (ordem, nome da entrada, dimensões, tipo)
- `people` + `book_people` — roteirista, desenhista etc. com papel
- `tags` + `book_tags`, `genres` via tags tipadas ou tabela própria
- `collections` + `collection_books` — coleções manuais
- `reading_lists` + `reading_list_books` — listas ordenadas (crossovers)
- `users` — usuário (preparado para perfis futuros)
- `reading_progress` — por usuário+edição: página atual, estado, %, atualizado em
- `bookmarks` — marcadores com nota
- `ratings` / favoritos — por usuário+edição
- `preferences` — globais, por série e por edição (herança)
- `jobs` — fila (tipo, payload, status, tentativas, erro)
- `uploads` — sessões de upload retomável
- `trash` — exclusões com retenção de 30 dias
- `books_fts` — índice FTS5 (título, série, autores, tags, editora)

## Estrutura de pastas

```
hq-reader/
  apps/
    web/            # React + Vite + PWA (biblioteca, leitor, admin)
    server/         # Fastify: API, jobs, processamento de arquivos
  packages/
    shared/         # tipos, parsing de nomes, ordenação natural
  docker-compose.yml
  Dockerfile
  README.md
```

## Fases

1. **MVP**: auth, upload CBZ/ZIP/PDF (retomável), scan de pasta, agrupamento por
   série (ComicInfo > parsing), grade com capas, leitor página única
   (gestos, zoom, teclado), progresso sincronizado, PWA instalável, Docker.
2. **Conforto**: CBR/CB7/CBT, página dupla, mangá RTL, rolagem vertical,
   preferências por série, busca/filtros, coleções/listas, prateleiras, offline.
3. **Refinamento**: edição de metadados + enriquecimento sob demanda (chave do
   usuário), estatísticas, lixeira, backup, EPUB fixo, multiperfil,
   visão guiada experimental.

## Premissas (confirmar)

- Acervo e dispositivos não preenchidos no prompt: assumo iPhone (principal,
  já conhecido) + desktop/notebook; acervo até ~10 mil edições em disco local.
- Hospedagem: máquina em casa (PC/NAS/mini PC) com Docker; acesso externo por
  Tailscale ou Cloudflare Tunnel gratuitos. Nada pago sem sinalizar.
- Repositório público: nenhum segredo ou arquivo pessoal no repo; `.env.example`
  só com nomes. Considerar tornar privado se preferir discrição do acervo/metadados.
- Formatos predominantes: CBZ/ZIP e PDF na Fase 1 cobrem o MVP.

## Dúvidas para o Diego

1. Tamanho do acervo (edições/GB) e formatos predominantes?
2. Onde o servidor vai rodar (PC em casa, NAS, mini PC, VPS)? Já tem Docker aí?
3. Dispositivos além do iPhone (tablet? Android? notebook Windows/Mac/Linux)?
4. Acesso fora de casa é requisito desde o MVP ou só rede local no começo?
5. Manter o repositório público ou tornar privado?


## Fase 2 — experiência de biblioteca (implementada)

- **Modelo novo (migração idempotente sobre o banco da Fase 1):**
  `collections`/`collection_books` (arcos e coleções ordenáveis),
  `reading_lists`/`reading_list_books`, `favorites`, `series_preferences`
  (modo página/webtoon + direção LTR/RTL por série), `reading_days`
  (páginas por dia p/ estatísticas e missões) e colunas de metadados
  ComicInfo em `books` (personagens, gênero, arco, roteiro, arte) +
  `pages_read_total`/`completed_at`/`client_updated_at` em
  `reading_progress`.
- **StoryArc do ComicInfo** cria/vincula o arco automaticamente na
  importação.
- **Offline:** manifesto `GET /api/books/:id/offline`; o PWA guarda capa e
  páginas no Cache API (`hq-offline-v1`), o service worker serve essas URLs
  sem rede e o progresso offline entra numa fila local sincronizada ao
  reconectar, com last-write-wins por `clientUpdatedAt` no servidor.
- **Zoom guiado:** detecção local de calhas (linhas/colunas quase uniformes)
  no canvas para segmentar quadros; fallback grade 2×3. Sem OCR nem promessa
  de detecção perfeita de balões.
- **CBR/CB7 na versão web:** libarchive.js 2.0.2 (MIT) + libarchive
  (BSD-2-Clause, leitor próprio de RAR 4/5 e 7z, sem UnRAR) em WebAssembly,
  embutido em base64 num chunk preguiçoso (~1,4 MB) fora do precache do
  service worker — só baixa na primeira importação CBR/CB7 e depois fica em
  cache para offline. Extração seletiva (só páginas/ComicInfo, resto pulado)
  com limites de entradas/tamanho e rejeição de caminhos `../`. Licenças em
  `docs/licencas-terceiros.md`. Na versão servidor/Docker, CBR/CB7 seguem
  pendentes.
- **Pendente, honesto:** CBR/CB7 no servidor, página dupla, edição manual de
  metadados, perfis múltiplos e visão guiada por balão com OCR.
