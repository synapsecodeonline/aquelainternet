import { NextResponse } from "next/server";
import { diskCache } from "@/lib/disk-cache";
import { archiveOrgLimited, recordArchiveOrgResult } from "@/lib/wayback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const UA = "Mozilla/5.0 (compatible; AquelaInternet/1.0; +https://aquelainternet.vercel.app)";

async function fetchDirect(url: string, timeoutMs = 20000): Promise<Response | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    return res;
  } catch {
    return null;
  }
}

/** Retry direto com backoff: archive.org responde 429/5xx/conn refused
 *  quando limita. */
async function fetchWithRetry(url: string): Promise<Response | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchDirect(url);
    if (res && res.ok) return res;
    if (res && res.status !== 429 && res.status < 500) return res;
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return null;
}

/** Último recurso quando archive.org está fora/limitando: arquivo.pt
 *  (infra separada). O endpoint noFrame/replay resolve sozinho a captura
 *  mais próxima via redirect 307 e serve o HTML cru — um único fetch
 *  substitui consulta CDX + download, e não passa pela UI de replay. */
async function fetchArquivoPtFallback(waybackUrl: string): Promise<Response | null> {
  const m = /web\.archive\.org\/web\/(\d{14})[^/]*\/(.+)$/i.exec(waybackUrl);
  if (!m) return null;
  const [, ts, originalEncoded] = m;
  let original: string;
  try {
    original = decodeURIComponent(originalEncoded);
  } catch {
    original = originalEncoded;
  }
  // arquivo.pt não aceita porta default na URL original
  original = original
    .replace(/^(https?):\/\/([^/:]+):80(\/|$)/i, "$1://$2$3")
    .replace(/^(https?):\/\/([^/:]+):443(\/|$)/i, "$1://$2$3");
  const arquivoUrl = `https://arquivo.pt/noFrame/replay/${ts}/${original}`;

  // arquivo.pt é instável — 2 tentativas antes de desistir
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(arquivoUrl, {
        headers: { "User-Agent": UA, Accept: "text/html,*/*" },
        signal: AbortSignal.timeout(25000),
        redirect: "follow",
      });
      if (!res.ok) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        return null;
      }
      // arquivo.pt serve a captura mais próxima — rejeita se for de
      // outra época (ex.: pediu 2014 e só existe captura de 2005)
      const got = /noFrame\/replay\/(\d{14})\//.exec(res.url)?.[1];
      if (got && Math.abs(Number(got.slice(0, 8)) - Number(ts.slice(0, 8))) > 7) {
        return null;
      }
      return res;
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return null;
}

// Cache de respostas de frame — snapshots são imutáveis, então o HTML
// pode ser servido do cache sem bater no archive.org (que responde 429
// quando o IP acumula requests). Cap generoso p/ VPS com pouca RAM.
interface FrameCacheEntry {
  body: Uint8Array;
  contentType: string;
  ts: number;
}
const frameCache = new Map<string, FrameCacheEntry>();
const FRAME_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 dias
const FRAME_CACHE_MAX = 300;
// Camada persistente em /app/data/frames — snapshots são imutáveis e o
// archive.org limita IPs de datacenter; sobrevive a restart do container.
const DISK_FRAME_TTL = 30 * 24 * 60 * 60 * 1000; // 30 dias
const DISK_FRAME_MAX_BYTES = 3_000_000;

interface DiskFrame {
  bodyB64: string;
  contentType: string;
  ts: number;
}

function frameCacheGet(key: string): FrameCacheEntry | null {
  const e = frameCache.get(key);
  if (e) {
    if (Date.now() - e.ts <= FRAME_CACHE_TTL) return e;
    frameCache.delete(key);
  }
  const disk = diskCache().get("frames", key, DISK_FRAME_TTL) as DiskFrame | undefined;
  if (!disk?.bodyB64 || !disk.contentType) return null;
  try {
    const body = Uint8Array.from(Buffer.from(disk.bodyB64, "base64"));
    const entry: FrameCacheEntry = { body, contentType: disk.contentType, ts: disk.ts };
    frameCache.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

function frameCacheSet(key: string, entry: FrameCacheEntry): void {
  frameCache.set(key, entry);
  if (frameCache.size > FRAME_CACHE_MAX) {
    const oldest = frameCache.keys().next().value;
    if (oldest) frameCache.delete(oldest);
  }
  if (entry.body.length <= DISK_FRAME_MAX_BYTES) {
    diskCache().set("frames", key, {
      bodyB64: Buffer.from(entry.body).toString("base64"),
      contentType: entry.contentType,
      ts: entry.ts,
    } satisfies DiskFrame);
  }
}

// Semáforo: no máximo MAX_CONCURRENT buscas upstream simultâneas.
// Uma página com 10 cards dispara 10 iframes → sem limite isso vira
// rajada no archive.org e ele responde 429 para o IP inteiro da VPS.
const MAX_CONCURRENT = 3;
let activeFetches = 0;
const fetchQueue: (() => void)[] = [];

async function acquireFetch(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT) {
    activeFetches++;
    return;
  }
  // slot será transferido por releaseFetch — não incrementar aqui
  await new Promise<void>((resolve) => fetchQueue.push(resolve));
}

function releaseFetch(): void {
  const next = fetchQueue.shift();
  if (next) {
    next(); // transfere o slot: activeFetches permanece contando este fetch
  } else {
    activeFetches--;
  }
}

/**
 * Proxy same-origin para snapshots do Wayback e arquivo.pt.
 * Injeta <meta name="viewport"> quando a página arquivada não tem uma,
 * fazendo o conteúdo se comportar como no mobile:
 * - páginas responsivas (com viewport próprio) -> layout mobile real
 * - páginas antigas sem viewport -> viewport 980 escalado, igual ao
 *   comportamento clássico dos navegadores mobile
 */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("u");
  if (!raw) return new Response("missing u", { status: 400 });

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return new Response("url inválida", { status: 400 });
  }
  const isWayback =
    /(^|\.)archive\.org$/.test(target.hostname) && target.pathname.startsWith("/web/");
  const isArquivoPt =
    /(^|\.)arquivo\.pt$/.test(target.hostname) && target.pathname.startsWith("/wayback/");
  if (
    (target.protocol !== "https:" && target.protocol !== "http:") ||
    (!isWayback && !isArquivoPt)
  ) {
    return new Response("forbidden", { status: 403 });
  }

  const cacheKey = target.toString();
  const cached = frameCacheGet(cacheKey);
  if (cached) {
    return new NextResponse(cached.body as unknown as BodyInit, {
      headers: {
        "Content-Type": cached.contentType,
        "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
      },
    });
  }

  await acquireFetch();
  let res: Response | null;
  try {
    // arquivo.pt/wayback/<ts>/<url> devolve a UI de replay do arquivo.pt;
    // noFrame/replay serve o HTML cru do snapshot diretamente
    const fetchUrl = isArquivoPt
      ? cacheKey.replace(/\/wayback\//, "/noFrame/replay/")
      : cacheKey;
    if (isWayback && archiveOrgLimited()) {
      // Circuito aberto → arquivo.pt primeiro; archive.org só sonda se falhar
      res = await fetchArquivoPtFallback(cacheKey);
      if (!res || !res.ok) {
        res = await fetchWithRetry(fetchUrl);
        recordArchiveOrgResult(res !== null);
      }
    } else {
      res = await fetchWithRetry(fetchUrl);
      if (isWayback) recordArchiveOrgResult(res !== null);
      // archive.org fora/limitando → mesmo snapshot no arquivo.pt
      if ((!res || !res.ok) && isWayback) {
        res = await fetchArquivoPtFallback(cacheKey);
      }
    }
  } finally {
    releaseFetch();
  }
  if (!res || !res.ok) {
    return new Response("snapshot indisponível", { status: 502 });
  }

  // Só injeta viewport se a página não declarou uma própria
  const hasViewportIn = (s: string) =>
    /<meta[^>]+name\s*=\s*["']?viewport["']?/i.test(s);
  const meta = '<meta name="viewport" content="width=980, initial-scale=1">';

  if (!res.body) {
    const html = await res.text().catch(() => "");
    if (!html) return new Response("snapshot vazio", { status: 502 });
    let out = html;
    if (!hasViewportIn(html)) {
      out = /<head(?:\s[^>]*)?>/i.test(html)
        ? html.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${meta}`)
        : meta + html;
    }
    const body = new TextEncoder().encode(out);
    frameCacheSet(cacheKey, { body, contentType: "text/html; charset=utf-8", ts: Date.now() });
    return new NextResponse(body, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
      },
    });
  }

  // Streaming: bufferiza só até </head> (ou 300KB) para decidir a injeção
  // e já envia — páginas arquivadas grandes renderizam progressivamente
  // em vez de ficar brancas até o download completar.
  const reader = res.body.getReader();
  const latin = new TextDecoder("windows-1252"); // 1 byte = 1 char: índice == offset
  const buffered: Uint8Array[] = [];
  let bufferedLen = 0;
  let scanned = "";
  const SCAN_LIMIT = 300_000;
  let exhausted = false;

  while (bufferedLen < SCAN_LIMIT) {
    const { done, value } = await reader.read();
    if (done) {
      exhausted = true;
      break;
    }
    buffered.push(value);
    bufferedLen += value.length;
    scanned += latin.decode(value);
    if (/<\/head\s*>/i.test(scanned)) break;
  }

  let injectPos = -1;
  if (!hasViewportIn(scanned)) {
    const headOpen = /<head(?:\s[^>]*)?>/i.exec(scanned);
    injectPos = headOpen ? headOpen.index + headOpen[0].length : 0;
  }

  const headBytes = new Uint8Array(bufferedLen);
  {
    let off = 0;
    for (const c of buffered) {
      headBytes.set(c, off);
      off += c.length;
    }
  }
  const metaBytes = new TextEncoder().encode(meta);

  // O archive.org serve "text/html" sem charset — sem declarar o encoding
  // real da página, o browser assume UTF-8 e quebra acentos de sites
  // latin1/windows-1252. Detecta do <meta> (1ª declaração vence, como no
  // browser) e usa windows-1252 como default (padrão HTML5 p/ text/html).
  const bom =
    headBytes[0] === 0xef && headBytes[1] === 0xbb && headBytes[2] === 0xbf
      ? "utf-8"
      : headBytes[0] === 0xff && headBytes[1] === 0xfe
        ? "utf-16le"
        : headBytes[0] === 0xfe && headBytes[1] === 0xff
          ? "utf-16be"
          : null;
  let charset = bom;
  if (!charset) {
    const m = /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(scanned);
    const label = m?.[1];
    if (label) {
      try {
        new TextDecoder(label); // valida que é um encoding conhecido
        charset = label;
      } catch {
        charset = null;
      }
    }
  }
  const contentType = `text/html; charset=${charset ?? "windows-1252"}`;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const collected: Uint8Array[] = [];
      const send = (chunk: Uint8Array) => {
        collected.push(chunk);
        controller.enqueue(chunk);
      };
      try {
        if (injectPos >= 0) {
          send(headBytes.subarray(0, injectPos));
          send(metaBytes);
          send(headBytes.subarray(injectPos));
        } else {
          send(headBytes);
        }
        if (!exhausted) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            send(value);
          }
        }
        controller.close();

        // Snapshot imutável → guarda resposta final p/ próximos pedidos
        const total = collected.reduce((n, c) => n + c.length, 0);
        const body = new Uint8Array(total);
        let off = 0;
        for (const c of collected) {
          body.set(c, off);
          off += c.length;
        }
        frameCacheSet(cacheKey, { body, contentType, ts: Date.now() });
      } catch (e) {
        controller.error(e);
      } finally {
        reader.cancel().catch(() => {});
      }
    },
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    },
  });
}
