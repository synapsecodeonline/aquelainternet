# Contexto para a IA (Aquela Internet) — uso no Kaggle

Este arquivo é o briefing do projeto para qualquer IA/agente que vá mexer
no código a partir da VM do Kaggle (Ollama `qwen3-coder:30b` via SSH, ou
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

1. O notebook **clona o repo sozinho** em `/kaggle/working/aquelainternet` —
   `git clone` anônimo → `GH_TOKEN` (Kaggle Secret) → tarball do
   `codeload.github.com` (o GitHub às vezes responde 401 para git vinda
   de IP de datacenter; o tarball não pede auth). Se falhar tudo,
   cadastre o secret `GH_TOKEN` (Add-ons → Secrets) e rode a célula 6
   de novo.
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

## Como usar a IA sem digitar (file-based)

`kaggle/ia.py` é um cliente de linha de comando para o Ollama local da VM —
a pergunta vai num **arquivo** e a resposta sai num **arquivo** (ou stdout).
Não precisa de chat interativo.

```bash
# dentro da VM, na raiz do repo clonado:
python3 kaggle/ia.py --ctx --prompt-file /tmp/pergunta.txt --out /tmp/resposta.txt

# multi-turno (historico em chat-history.json):
echo "e agora compara com o client?" | python3 kaggle/ia.py --ctx --chat
```

**Fluxo completo do PC (WSL), sem abrir shell interativo na VM:**

```bash
# 1. escreva a pergunta num arquivo local
cat > /tmp/pergunta.txt << 'FIM'
Leia o CONTEXTO.md e o README deste repo. Analise os 3 arquivos
principais e sugira 5 melhorias concretas com codigo.
FIM

# 2. mande p/ a VM, rode a IA, traga a resposta
scp -i ~/.ssh/kaggle_devin -P <PORTA> /tmp/pergunta.txt root@<HOST>:/tmp/
ssh -i ~/.ssh/kaggle_devin -p <PORTA> root@<HOST> \
  "cd /kaggle/working/<repo> && python3 kaggle/ia.py --ctx --prompt-file /tmp/pergunta.txt --out /tmp/resposta.txt"
scp -i ~/.ssh/kaggle_devin -P <PORTA> root@<HOST>:/tmp/resposta.txt ./resposta.txt
cat resposta.txt
```

Flags úteis do `ia.py`: `--ctx` (injeta CONTEXTO.md+README no system prompt),
`--chat` (memoria entre chamadas), `--model` (outro modelo do Ollama),
`--history <arquivo>` (outro arquivo de historico).

## Chat interativo: Ollama CLI (recomendado)

O Ollama instalado pelo notebook já traz a CLI interativa — é o jeito mais
simples de "conversar" com a IA, igual a um chat de terminal:

```bash
# dentro da VM, na raiz do repo clonado:
bash kaggle/ia-cli.sh list                     # modelos instalados
bash kaggle/ia-cli.sh run qwen3-coder:30b     # chat interativo!
bash kaggle/ia-cli.sh agent                   # AGENTE: executa comandos, edita arquivos,
                                            # roda testes e faz git commit/push
bash kaggle/ia-cli.sh agent "tarefa"          # agente modo one-shot
python3 kaggle/ia-agent.py --help             # idem direto
bash kaggle/ia-cli.sh ps                       # modelo carregado na GPU
```

Dentro do `run`: digite a pergunta e Enter — a resposta vem no terminal.
Comandos do próprio Ollama: `/bye` sai, `/set parameter` ajusta,
`ollama run modelo "pergunta"` faz one-shot sem entrar no chat.

Alternativa sem wrapper (caminhos reais da VM):

```bash
export PATH=/kaggle/working/ollama/bin:$PATH
ollama run qwen3-coder:30b
```

Dica: rode `cd /kaggle/working/<repo>` antes e peça "leia o
kaggle/CONTEXTO.md e o README.md" na primeira mensagem — a IA já entra
sabendo o projeto.

## Acesso SSH + chat com a IA — passo a passo completo

### 1. Subir a VM (no Kaggle, por projeto)

1. Abra `kaggle/kaggle-ollama.ipynb` deste repo no Kaggle
   (File → Import Notebook, ou baixe o arquivo e suba).
2. Settings (painel direito): **Accelerator = GPU T4 x2**, **Internet = ON**.
3. Rode as células **na ordem**: 1 a 5 (GPU + Ollama + modelo ~18GB),
   depois **SSH-1** e **PG-1**.
   > **VM reiniciou?** (voltou depois de horas/parou de responder) — rode
   > **APENAS a última célula (MAGICA)**: ela sobe Ollama + modelo + sshd +
   > túnel Pinggy de uma vez e imprime o `tcp://` novo. As células 1-7 só
   > precisam rodar na primeira vez.

### 2. Escolher o acesso SSH — Tailscale (recomendado) ou Pinggy

#### A) Tailscale — IP fixo, NUNCA expira (recomendado)

Requer conta grátis em **login.tailscale.com** (uma vez só) e o Tailscale
instalado no PC (`sudo apt install tailscale && sudo tailscale up` ou app
oficial). Depois, no Kaggle:

1. Rode as células **TS-1** e **TS-2** (seção Tailscale do notebook).
2. O TS-1 imprime um link `login.tailscale.com/a/xxxxx` — abra no
   navegador e aprove (1x por VM).
3. O TS-2 imprime o **IP fixo** `100.x.x.x` da VM.

Conexão (o IP é permanente enquanto a VM viver — sem túnel, sem expirar):

```bash
kaggle-ssh 100.x.x.x            # porta 2222 assumida automaticamente
# ou salve o IP uma vez e use:  kaggle-ssh ts
```

#### B) Pinggy — fallback (expira ~60min, endereço muda)

A célula **PG-1** imprime o túnel:

```
tcp://xxxxx-34-26-133-182.run.pinggy-free.link:36839
>>> PROJETO: <NOME DO PROJETO> — repo: <repo>
```

Conexão (copie o `tcp://` **novo** a cada vez — o antigo nunca mais resolve):

```bash
kaggle-ssh tcp://<HOST>:<PORTA>
# ex: kaggle-ssh tcp://qwwjt-34-26-133-182.run.pinggy-free.link:40975
```

Dentro da VM, o SSH já abre na pasta do projeto e o Ollama está em
`127.0.0.1:11434` com `qwen3-coder:30b`.

### 3. Conversar com a IA (Ollama CLI — igual chat de terminal)

```bash
cd /kaggle/working/<repo>
bash kaggle/ia-cli.sh run qwen3-coder:30b     # chat interativo
bash kaggle/ia-cli.sh agent                   # AGENTE: executa comandos, edita arquivos,
                                            # roda testes e faz git commit/push
bash kaggle/ia-cli.sh agent "tarefa"          # agente modo one-shot
python3 kaggle/ia-agent.py --help             # idem direto
```

Digite a pergunta e Enter — a IA responde no terminal. `/bye` sai.
Para já entrar sabendo o projeto, comece com:

```
leia kaggle/CONTEXTO.md e o README.md e me resuma as regras deste projeto
```

Outros comandos úteis dentro da VM:

```bash
bash kaggle/ia-cli.sh list      # modelos instalados
bash kaggle/ia-cli.sh ps        # o que está carregado na GPU
nvidia-smi                     # confirma as 2 T4 trabalhando
python3 kaggle/ia.py --help    # modo file-based (prompt/resposta em arquivos)
```

### 4. Rodar os 3 projetos ao mesmo tempo

Cada notebook = **VM separada**: Ollama, sshd e túnel Pinggy próprios.
Importe os 3 notebooks, rode os passos 1-3 em cada um — cada PG-1
imprime um `tcp://` diferente com `>>> PROJETO:` identificando qual
é qual. Único limite compartilhado: cota de GPU da conta (~30h/semana)
e possível limite de túneis simultâneos do Pinggy grátis.

## Modo agente — `ia-cli.sh agent` (ferramentas reais)

O chat simples (`ollama run`) só conversa. O **agente** (`kaggle/ia-agent.py`)
dá ao modelo ferramentas de verdade: `shell` (bash), `read_file`,
`write_file` — ele explora o código, edita, roda `npx tsc`/`npm test`/
`npm run build`, faz `git commit` e `git push` sozinho.

```bash
bash kaggle/ia-cli.sh agent                        # chat interativo agente
bash kaggle/ia-cli.sh agent "adicione testes para src/lib/format.ts"   # one-shot
```

- O system prompt injeta `kaggle/CONTEXTO.md` + `AGENTS.md` + `README.md`
  automaticamente — o modelo já "conhece" o projeto.
- **Push pro GitHub**: se existir `/kaggle/working/.ghtoken` (token do
  GitHub, `chmod 600`), o agente usa nas URLs de push. Crie uma vez por
  sessão: `echo -n TOKEN > /kaggle/working/.ghtoken && chmod 600 /kaggle/working/.ghtoken`
- **Deploy na VPS**: a VM não tem a chave SSH da VPS por padrão — para o
  agente fazer deploy (`ssh vps 'cd /opt/... && git pull && docker compose up -d'`),
  guarde a chave privada da VPS em `/kaggle/working/.vps_key` (chmod 600)
  e peça ao agente para usar `ssh -i /kaggle/working/.vps_key`.
- Limites: ~40 passos por tarefa, modelo 32B é competente mas erra mais
  que um agente frontier — revise o diff antes de dar push.

### Backend mais forte: GitHub Models (gratis, sem GPU)

O `qwen3-coder:30b` local e bom, mas APIs externas sao muito mais
capazes. O **GitHub Models** da inferencia gratuita de GPT-4o/Llama-70B
etc usando seu PAT — sem gastar cota de GPU:

```bash
echo -n SEU_PAT > /kaggle/working/.ghtoken && chmod 600 /kaggle/working/.ghtoken
bash kaggle/ia-cli.sh gh                    # agente com openai/gpt-4o
IA_MODEL=openai/gpt-4.1 bash kaggle/ia-cli.sh gh "tarefa"
```

Outros backends openai-compat (Groq, Gemini OpenAI-compat):
`IA_BACKEND=openai IA_API_BASE=<url> IA_API_KEY=<key> IA_MODEL=<model> python3 kaggle/ia-agent.py`
