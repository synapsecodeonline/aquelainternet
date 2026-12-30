# Contexto para a IA (Aquela Internet) — uso no Kaggle

Este arquivo é o briefing do projeto para qualquer IA/agente que vá mexer
no código a partir da VM do Kaggle (Ollama `qwen2.5-coder:32b` via SSH, ou
Devin via túnel SSH). Leia `README.md` para o contexto completo — este
arquivo resume o essencial operacional.

## O que é

**A Internet no dia do seu aniversário.** Digite uma data e veja como
estavam Google, UOL, Globo, Wikipedia e mais — renderizados do acervo real
do Wayback Machine (Internet Archive), sem interface do Wayback visível.

Produção: `https://aquelainternet.agitaweb.tech` · Repositório:
`github.com/synapsecodeonline/aquelainternet` (público — `git clone` direto).

## Stack e layout

- **Next.js 14** (App Router, standalone output) + React + Tailwind.
- `app/` — rotas: `[date]` (a data mágica), `buscar` (data+domínio e
  timeline do domínio), `comparar` (duas datas lado a lado), `aniversario`,
  `api/` (snapshots, share-cards OG).
- `lib/` — `wayback.ts` (CDX + snapshots), `search.ts` (regras de
  captura exata/janela ±30d/timeline), `store.ts` + `disk-cache.ts`
  (cache JSON local em `/app/data`, volume Docker), `sites.ts` (lista de
  portais elegíveis), `era.ts`, `parse-headline.ts`, `frame-store.ts`.
- `components/` — cards, grid, share buttons.
- `scripts/test-wayback.ts` — teste manual de integração com o Wayback.

## Comandos

```bash
npm install
npm run dev      # dev server
npm run build    # build de produção (obrigatório antes de commitar)
npm run lint
npm test         # vitest (src/**/*.test.* e lib/__tests__)
```

Docker: `docker compose up --build` — Next standalone + volume `/app/data`.

## Convenções e pontos de atenção

- O projeto **depende do Wayback Machine** (archive.org) que limita
  requisições (429) — já há contorno com `node:http` em vez de `fetch`
  para conteúdo. Preserve os timeouts e o fallback `arquivo.pt`.
- Cache é por `(site, data)` em JSON local — não introduzir banco de
  dados novo; o volume Docker é o estado.
- Validação de conteúdo é regra de produto: páginas estacionadas
  (DomainValet, Sedo), erros do Wayback e HTML vazio são rejeitados —
  só entra o que tem conteúdo real.
- Share cards usam `next/og` (`ImageResponse`) — rotas em `app/*/share`.
- Deploy: VPS Hostinger + Docker + Traefik (mesmo padrão do Agita).
- Nunca commitar segredos; não há `.env` crítico no repo.

## Como trabalhar neste repo via Kaggle

1. `git clone https://github.com/synapsecodeonline/aquelainternet` (público).
2. Para mudanças grandes, trabalhe numa branch e abra PR — ou gere um
   `git diff > melhorias.patch` para o Devin aplicar localmente.
3. Valide SEMPRE com `npm run build` e `npm test` antes de commitar —
   o build do Next pega erros de rota/tipo e o vitest cobre `lib/`.
4. Cuidado ao testar rotas que chamam o Wayback de verdade: a VM do
   Kaggle tem internet, mas archive.org pode limitar o IP — prefira
   testes unitários com fixtures a chamadas reais em loop.

## Sessões paralelas (rodar vários projetos ao mesmo tempo)

Cada notebook `kaggle/kaggle-ollama.ipynb` é **independente**: importar e
rodar os 3 notebooks abre 3 VMs separadas no Kaggle, cada uma com seu
próprio Ollama, sshd e túnel Pinggy. As portas internas (11434, 2222)
são iguais mas **nunca conflitam** — são máquinas diferentes.

- A célula de clone grava `/kaggle/working/PROJETO.txt` e a célula **PG-1**
  imprime `>>> PROJETO:` junto do `tcp://host:porta` — use isso para saber
  qual túnel SSH pertence a qual repo.
- **Cota de GPU é compartilhada** (~30h/semana por conta): 3 sessões
  T4×2 drenam ~3× mais rápido. Para uso esporádico ok; para uso pesado,
  escalone.
- **Pinggy grátis pode limitar túneis simultâneos** — se a PG-1 do 2º/3º
  notebook falhar ou não imprimir endereço, rode a célula de novo; cada
  túnel é independente e expira em ~60min.
- Sessões interativas simultâneas podem ficar na fila do Kaggle — se uma
  VM demorar para subir GPU, é normal; o modelo (~20GB) baixa em minutos
  no datacenter do Kaggle.
