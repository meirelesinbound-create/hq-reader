# Licenças de terceiros — leitor CBR/CB7 da versão web

A importação de CBR (RAR) e CB7 (7z) na versão web usa, rodando 100% no
aparelho (WebAssembly, nenhum arquivo enviado a servidor):

- **libarchive.js 2.0.2** — https://github.com/nika-begiashvili/libarchivejs
  — licença MIT (texto abaixo). Usamos o glue Emscripten e a classe
  `WasmModule` do pacote, sem modificações de comportamento.
- **libarchive** (compilado para WebAssembly dentro do libarchive.js) —
  https://www.libarchive.org — licença BSD-2-Clause (texto abaixo). O leitor
  de RAR 4/5 e 7z é código próprio do libarchive, **sem código UnRAR**.
- Bibliotecas ligadas estaticamente ao WASM, conforme o pacote:
  zlib (licença zlib), bzip2 (licença bzip2), XZ Utils/liblzma
  (domínio público/0BSD) e OpenSSL (licença OpenSSL/Apache-2.0 conforme a
  versão). Textos completos nos projetos respectivos.

O WASM (~1 MB) vai embutido em base64 num chunk JavaScript preguiçoso
(~1,4 MB, ~620 KB gzip) que só é baixado na primeira importação CBR/CB7 e
depois fica no cache do service worker para uso offline.

## libarchive.js — MIT

```
MIT License

Copyright (c) 2018 ნიკა

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING, BUT NOT LIMITED TO, THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## libarchive — BSD-2-Clause

```
Copyright (c) 2003-2018 Tim Kientzle and the libarchive authors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer
   in this position and unchanged.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR(S) ``AS IS'' AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
IN NO EVENT SHALL THE AUTHOR(S) BE LIABLE FOR ANY DIRECT, INDIRECT,
INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

Alguns arquivos do libarchive têm licenças próprias (3-clause UC Regents,
domínio público ou tripla CC0/OpenSSL/Apache-2.0); ver o arquivo `COPYING`
do projeto.
