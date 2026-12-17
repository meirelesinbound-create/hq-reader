# 📚 HQ Reader

Biblioteca e leitor de HQs/quadrinhos/mangás **pessoal e self-hosted**, no espírito
de Komga/Kavita/Panels: você sobe seus arquivos, eles são organizados por série
automaticamente e você lê no celular, tablet ou notebook retomando de onde parou.

> **Fase 2 — experiência de biblioteca** (sobre a Fase 1): navegação inferior
> mobile-first (Início, Biblioteca, Buscar, Listas, Perfil), home com
> prateleiras (continuar lendo, destaques, arcos, recentes, favoritos),
> arcos/coleções e listas de leitura com ordem editável, favoritos, busca com
> filtros (status, ano, ordenação; título/série/personagem/editora/arco),
> leitor em modo página ou rolagem (webtoon), direção mangá (RTL) e modo
> salvos por série, zoom em balões de fala detectados na página (com
> quadros como fallback), próxima edição,
> download de edições para ler offline com sincronização de progresso ao
> voltar a rede, e perfil com estatísticas e missões pessoais.
> A Fase 1 segue valendo: autenticação de usuário único, upload retomável de
> CBZ/ZIP/PDF, varredura de pasta, agrupamento por série (ComicInfo.xml ou
> nome do arquivo) e PWA instalável. Banco da Fase 1 é migrado
> automaticamente, sem perder dados.

## Versão web (abrir no iPhone, sem notebook) — local-first

**https://meirelesinbound-create.github.io/hq-reader/**

É a mesma experiência (prateleiras, arcos, listas, favoritos, busca/filtros,
leitor página/webtoon/RTL, zoom guiado, perfil/estatísticas), mas **100% no
aparelho**: você importa CBZ/CBR/CB7/ZIP/RAR/7Z/PDF pelo seletor de arquivos e as HQs, capas
e progresso ficam guardados no navegador do iPhone (IndexedDB). Nenhum arquivo
é enviado a servidor algum — a página pública abre vazia para qualquer pessoa;
a sua biblioteca existe só no seu aparelho.

**Instalar no iPhone:** abra o link no Safari → Compartilhar →
**Adicionar à Tela de Início**. Depois disso abre como app e funciona offline.

> O seletor de arquivos da versão web **não filtra por extensão**: no
> Safari/iOS, filtrar por `.cbr`/`.cb7` faz o sistema esconder os arquivos
> baixados. Todos os arquivos aparecem (inclusive na pasta Downloads) e o
> formato é validado depois da seleção — arquivo não suportado gera erro
> claro sem travar os demais do lote.

Limites honestos desta versão:

- **Não sincroniza** com a versão notebook/Docker — são bibliotecas separadas.
  Para levar a biblioteca de um aparelho a outro, use **Exportar/Importar
  backup** na aba Perfil (arquivo `.zip` com edições, progresso e listas).
- O **iOS pode apagar os dados** de apps web se o aparelho ficar sem espaço ou
  muito tempo sem uso. O app pede armazenamento persistente e mostra o uso na
  aba Perfil, mas backup periódico é a garantia real.
- Formatos: **CBZ, CBR, CB7, ZIP, RAR, 7Z e PDF** (PDF é renderizado no
  aparelho na importação). CBR/CB7 são abertos no próprio aparelho com
  libarchive em WebAssembly (MIT/BSD, sem código UnRAR — ver
  `docs/licencas-terceiros.md`); o leitor (~1,4 MB) só baixa na primeira
  importação CBR/CB7 e depois funciona offline. Arquivo com senha não é
  suportado: remova a senha e importe de novo.
- Arquivo corrompido aparece com o erro, sem travar os demais; repetido é
  detectado por hash e não duplica.

Para gerar/publicar o build estático: `npm run build:web` (gera
`apps/web/dist-web/`; o build publicado fica na raiz da `main`, de onde o GitHub Pages serve).

## Rodar no notebook (Docker) — recomendado

Pré-requisito: [Docker Desktop](https://www.docker.com/products/docker-desktop/) (gratuito para uso pessoal).

```bash
git clone https://github.com/meirelesinbound-create/hq-reader.git
cd hq-reader
cp .env.example .env        # edite e defina ADMIN_PASSWORD (ou deixe vazio e crie no 1º acesso)
docker compose up -d --build
```

Abra <http://localhost:8080>, crie/entre com sua senha e envie suas HQs
(arrastar e soltar, ou botão **Enviar HQs**). Os dados ficam em `./data`
(banco SQLite, biblioteca, capas e cache) — é essa pasta que você faz backup.

Para importar uma pasta que já existe no notebook/NAS, descomente o volume
opcional no `docker-compose.yml` apontando para ela e clique em **Varrer pasta**.

## Acessar do iPhone fora de casa (grátis, sem abrir porta)

O servidor roda no seu notebook; para ler de qualquer lugar, use um túnel
gratuito em vez de expor a porta 8080 na internet:

- **Tailscale** (recomendado): instale no notebook e no iPhone, entre com a
  mesma conta e acesse `http://<nome-do-notebook>:8080` de qualquer rede.
  É uma VPN privada só sua; nada fica público.
- **Cloudflare Tunnel**: `cloudflared tunnel --url http://localhost:8080`
  gera um endereço HTTPS. Como ele fica acessível a quem tiver o link,
  mantenha a senha forte (a tela de login tem limite de tentativas).

No iPhone, abra o endereço no Safari → Compartilhar → **Adicionar à Tela de
Início** para instalar como app (PWA). O progresso sincroniza: pare na página
12 no celular e retome no notebook.

> O notebook precisa estar ligado (e sem suspender) para servir as HQs fora de
> casa. Se um dia quiser 24/7, um mini PC/NAS em casa roda o mesmo compose.

## Rodar sem Docker (desenvolvimento)

Requer Node.js 22+.

```bash
npm install
npm run build
ADMIN_PASSWORD='uma-senha-forte' npm start   # http://localhost:8080
# desenvolvimento com recarga: npm run dev (web em :5173, API em :8080)
```

## Configuração (variáveis de ambiente)

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `8080` | Porta do servidor |
| `DATA_DIR` | `./data` | Banco, biblioteca, cache |
| `LIBRARY_DIR` | `$DATA_DIR/library` | Pasta monitorada/varrida |
| `ADMIN_PASSWORD` | — | Senha inicial (senão, criada no 1º acesso) |
| `MAX_UPLOAD_MB` | `2048` | Limite por arquivo enviado |

Segredos só via `.env`/ambiente — nunca no código. O `.env` está no
`.gitignore`; o repositório é público e não contém dados pessoais.

## Como funciona

- **Formatos (versão servidor/Docker):** CBZ, ZIP e PDF. Páginas são lidas de
  dentro do arquivo, sem descompactar a edição no disco; PDF é renderizado
  por página. **CBR/CB7 na versão servidor ainda não** — por enquanto eles
  funcionam na versão web (acima); no notebook, converter para CBZ resolve.
- **Arcos e metadados:** `ComicInfo.xml` completo é aproveitado — série,
  número, ano, editora, resumo, personagens, roteiro/arte, gênero e
  `StoryArc`, que vira um arco navegável na ordem das edições. Nada é
  inventado: sem ComicInfo, vale o nome do arquivo.
- **Leitor:** página ou rolagem vertical; RTL para mangá; preferências
  guardadas por série. **Toque duplo num balão de fala** amplia só o balão
  (com uma margem pequena); o **zoom guiado** percorre os balões/legendas
  detectados na ordem de leitura, com contador na tela. A detecção roda
  100% no aparelho: procura áreas claras pouco saturadas, com contorno e
  texto escuro no interior, ignorando fundo/calhas brancas. Se nenhum balão
  for detectado, o zoom guiado cai para quadros/regiões (calhas entre
  quadros ou grade). Limitação honesta: balões coloridos, sem contorno ou
  com texto muito claro podem não ser detectados — nesses casos vale o
  fallback por quadro e a pinça manual.
- **Offline:** baixe uma edição no aparelho (Cache API do PWA) e leia sem
  rede; o progresso feito offline sincroniza quando a conexão volta
  (escrita mais antiga nunca sobrescreve a mais nova). Downloads são
  gerenciados na aba Perfil.
- **Perfil:** páginas/edições lidas, sequência de dias, últimos 7 dias e
  missões pessoais — sem comunidade nem ranking, é só seu.
- **Organização:** `ComicInfo.xml` tem prioridade; senão, o nome do arquivo é
  interpretado (`Batman (2016) #050.cbz`, `One Piece v01.cbz`,
  `Saga - Chapter 12.cbz`). Capas e páginas são servidas em WEBP
  redimensionadas para a tela, com cache.
- **Upload retomável:** envio em blocos; se a conexão cair, continua de onde
  parou. Arquivo repetido é detectado por hash SHA-256 e não duplica.
- **Arquivo corrompido** aparece na biblioteca com o erro, sem travar a fila.
- **Segurança:** senha com scrypt, sessão por cookie httpOnly, limite de
  tentativas de login, cabeçalhos de segurança (CSP etc.), limites contra
  zip bomb e páginas gigantes.

## Backup e atualização

- **Backup:** pare o container (`docker compose down`) e copie a pasta
  `./data` inteira. Restaurar = colocar a pasta de volta e subir.
- **Atualizar:** `git pull && docker compose up -d --build` (os dados em
  `./data` são preservados).

## Testes

```bash
npm test          # unitários (parsing/ordenação) + integração ponta a ponta da API
npm run typecheck
```

Os testes geram HQs sintéticas e cobrem scan/agrupamento, capa/página,
upload em blocos com dedupe, progresso entre sessões, bloqueio sem login,
migração de um banco no formato da Fase 1, arco/personagens via ComicInfo,
filtros, próxima edição, preferências por série (webtoon/RTL), listas com
reordenação, favoritos, home, estatísticas/missões, a regra de sincronização
offline e a importação local de CBR/CB7 (fixtures sintéticas RAR/7z com
ComicInfo, dedupe e arquivo corrompido).

## Estrutura

```
apps/web        React + Vite (PWA: biblioteca + leitor)
apps/server     Fastify + SQLite (API, fila de processamento, uploads)
packages/shared Parsing de nomes, ordenação natural, tipos
docs/           Proposta de arquitetura e decisões
```

Decisões e trade-offs: SQLite embutido do Node (`node:sqlite`, sem dependência
nativa), fila de jobs no próprio SQLite (sem Redis), MuPDF em WebAssembly para
PDF e `sharp` para imagens — tudo gratuito e self-hosted, sem custo por uso.
