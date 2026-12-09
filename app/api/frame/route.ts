import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const UA = "Mozilla/5.0 (compatible; AquelaInternet/1.0; +https://aquelainternet.vercel.app)";

// Proxies públicos como fallback quando archive.org recusa conexão direta
const PROXIES = [
  (url: string) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url: string) => `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
  (url: string) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
];

async function fetchDirect(url: string): Promise<Response | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*" },
      signal: AbortSignal.timeout(35000),
      redirect: "follow",
    });
    return res;
  } catch {
    return null;
  }
}

async function fetchViaProxy(url: string): Promise<Response | null> {
  for (const proxyFn of PROXIES) {
    const proxyUrl = proxyFn(url);
    try {
      const res = await fetch(proxyUrl, {
        headers: { "User-Agent": UA, Accept: "text/html,*/*" },
        signal: AbortSignal.timeout(45000), // proxies podem ser mais lentos
        redirect: "follow",
      });
      if (res.ok) return res;
    } catch {
      // tenta próximo proxy
    }
  }
  return null;
}

/** Retry com backoff: archive.org recusa conexões (429/5xx/conn refused)
 *  quando recebe rajadas. Snapshots lentos podem levar 30s+. */
async function fetchWithRetry(url: string): Promise<Response | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Tenta direto primeiro
    let res = await fetchDirect(url);
    if (res && res.ok) return res;
    if (res && res.status !== 429 && res.status < 500) return res;

    // Se falhou, tenta via proxy
    res = await fetchViaProxy(url);
    if (res && res.ok) return res;

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return null;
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

  const res = await fetchWithRetry(target.toString());
  if (!res || !res.ok) {
    return new Response("snapshot indisponível", { status: 502 });
  }

  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    // snapshots são imutáveis — cache agressivo na borda
    "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
  };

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
    return new NextResponse(out, { headers });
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

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (injectPos >= 0) {
          controller.enqueue(headBytes.subarray(0, injectPos));
          controller.enqueue(metaBytes);
          controller.enqueue(headBytes.subarray(injectPos));
        } else {
          controller.enqueue(headBytes);
        }
        if (!exhausted) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
        }
        controller.close();
      } catch (e) {
        controller.error(e);
      } finally {
        reader.cancel().catch(() => {});
      }
    },
  });

  return new NextResponse(stream, {
    headers: {
      ...headers,
      "Content-Type": `text/html; charset=${charset ?? "windows-1252"}`,
    },
  });
}
