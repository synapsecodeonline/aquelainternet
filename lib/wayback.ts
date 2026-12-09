import { SITE_URL } from "@/lib/site";

const UA = `AquelaInternet/1.0 (+${SITE_URL}; contato@aquelainternet.com)`;
const TIMEOUT_MS = 8000;
const DELAY_MS = 300;

// Cache em memória para respostas do CDX API — evita rate limit do archive.org
// (globalThis persiste entre requests no mesmo processo)
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
interface CacheEntry {
  ts: number;
  value: unknown;
}
const globalCache = ((globalThis as Record<string, unknown>).__cdxCache ??= new Map<string, CacheEntry>()) as Map<string, CacheEntry>;

// Camada persistente (lib/disk-cache, instalada via instrumentation.ts no
// server). wayback.ts é importado por client components, então o acesso é
// via globalThis — no browser simplesmente não existe e o cache fica
// só em memória. TTL de disco maior que o de memória: snapshots de datas
// passadas são imutáveis e cada hit evita uma request ao archive.org.
const DISK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias
interface DiskCacheBridge {
  get(dir: string, key: string, ttlMs: number): unknown;
  set(dir: string, key: string, value: unknown): void;
}
function diskCache(): DiskCacheBridge | undefined {
  return (globalThis as Record<string, unknown>).__diskCache as DiskCacheBridge | undefined;
}

// Circuit breaker do archive.org: IPs de datacenter levam 429 em rajadas.
// Após CIRCUIT_THRESHOLD chamadas diretas falhas, o circuito abre por
// CIRCUIT_COOLDOWN_MS e as consultas passam a tentar arquivo.pt PRIMEIRO
// (infra separada, sem o rate limit do archive.org). Ao fim do cooldown a
// próxima chamada sonda o archive.org — se respondeu, o circuito fecha.
// Estado em globalThis: compartilhado entre wayback.ts e /api/frame.
const CIRCUIT = ((globalThis as Record<string, unknown>).__aoCircuit ??= {
  fails: 0,
  openUntil: 0,
}) as { fails: number; openUntil: number };
const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;

export function archiveOrgLimited(): boolean {
  return Date.now() < CIRCUIT.openUntil;
}

export function recordArchiveOrgResult(directOk: boolean): void {
  if (directOk) {
    CIRCUIT.fails = 0;
    CIRCUIT.openUntil = 0;
    return;
  }
  CIRCUIT.fails += 1;
  if (CIRCUIT.fails >= CIRCUIT_THRESHOLD) {
    CIRCUIT.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  }
}

function getCacheKey(url: string): string {
  // Hash simples (djb2) — funciona em Node e browser
  let hash = 5381;
  for (let i = 0; i < url.length; i++) {
    hash = ((hash << 5) + hash) + url.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

function getCached<T>(key: string): T | undefined {
  const entry = globalCache.get(key);
  if (entry && Date.now() - entry.ts <= CACHE_TTL_MS) return entry.value as T;
  const disk = diskCache()?.get("cdx", key, DISK_CACHE_TTL_MS);
  if (disk !== undefined) {
    globalCache.set(key, { ts: Date.now(), value: disk });
    return disk as T;
  }
  return undefined;
}

function setCached<T>(key: string, value: T): void {
  globalCache.set(key, { ts: Date.now(), value });
  diskCache()?.set("cdx", key, value);
  // Limpa entradas antigas se o cache crescer muito
  if (globalCache.size > 1000) {
    const now = Date.now();
    globalCache.forEach((v, k) => {
      if (now - v.ts > CACHE_TTL_MS) globalCache.delete(k);
    });
  }
}

// Proxies públicos como fallback quando archive.org recusa conexão direta
// (rate limit, conn refused). Testados em ordem de confiabilidade.
const PROXIES = [
  (url: string) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url: string) => `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
  (url: string) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
];

let lastCall = 0;

export interface WaybackSnapshot {
  snapshotUrl: string;
  timestamp: string; // YYYYMMDDHHMMSS
  status: string;
}

async function throttle() {
  const wait = DELAY_MS - (Date.now() - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

async function fetchDirect(url: string, init?: RequestInit): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        ...(init?.headers ?? {}),
      },
    });
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchViaProxy(url: string, init?: RequestInit): Promise<Response | null> {
  for (const proxyFn of PROXIES) {
    const proxyUrl = proxyFn(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS * 2); // proxies podem ser mais lentos
    try {
      const res = await fetch(proxyUrl, {
        ...init,
        signal: controller.signal,
        headers: {
          "User-Agent": UA,
          ...(init?.headers ?? {}),
        },
      });
      if (res.ok) return res;
    } catch {
      // tenta próximo proxy
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response | null> {
  // O archive.org responde 429/503 quando limita (IPs de saída serverless
  // são compartilhados e muito requisitados). Retry com backoff evita que
  // uma rajada de consultas vire "sem captura" em massa.
  // Circuit breaker: só chamadas DIRETAS ao archive.org alimentam o
  // contador — proxy salvo não fecha o circuito (o direto segue limitado).
  const isArchiveOrg = url.includes("archive.org");
  for (let attempt = 0; attempt < 3; attempt++) {
    await throttle();

    // Tenta direto primeiro
    const direct = await fetchDirect(url, init);
    if (direct && (direct.ok || (direct.status !== 429 && direct.status < 500))) {
      if (isArchiveOrg) recordArchiveOrgResult(true);
      return direct;
    }

    // Se falhou (conn refused, timeout, 429/5xx), tenta via proxy
    const proxied = await fetchViaProxy(url, init);
    if (proxied && proxied.ok) {
      // proxy salvou, mas o direto ao archive.org segue limitado
      if (isArchiveOrg) recordArchiveOrgResult(false);
      return proxied;
    }

    // Ambos falharam → espera e tenta de novo
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  // Uma chamada = uma falha no circuito (não uma por tentativa)
  if (isArchiveOrg) recordArchiveOrgResult(false);
  return null;
}

/** Fallback: arquivo.pt (arquivo web português) quando archive.org falha.
 *  Tem CDX próprio compatível: /wayback/cdx?url=&from=&to=&limit=.
 *  Resposta em JSON-lines: "urlkey timestamp {json-meta}" — consulta
 *  janela de ±3 dias e ordena: captura do dia exato primeiro, depois a
 *  mais próxima (snapshots fora do dia ganham selo "Fora da data"). */
async function fetchArquivoPt(host: string, date: string, limit: number): Promise<CdxHit[]> {
  try {
    const d = date.replace(/-/g, "");
    const day = Number(d);
    const from = new Date(Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`) - 3 * 86400000)
      .toISOString().slice(0, 10).replace(/-/g, "");
    const to = new Date(Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`) + 3 * 86400000)
      .toISOString().slice(0, 10).replace(/-/g, "");
    const api =
      `https://arquivo.pt/wayback/cdx?url=${encodeURIComponent(host)}` +
      `&from=${from}&to=${to}&limit=${limit * 4}`;
    // arquivo.pt é instável — 2 tentativas antes de desistir
    let text = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(api, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) continue;
        text = await res.text();
        break;
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!text) return [];
    const hits: CdxHit[] = [];
    for (const line of text.split("\n")) {
      const sp1 = line.indexOf(" ");
      const sp2 = line.indexOf(" ", sp1 + 1);
      if (sp1 < 0 || sp2 < 0) continue;
      const timestamp = line.slice(sp1 + 1, sp2);
      let meta: { url?: string; status?: string; digest?: string };
      try {
        meta = JSON.parse(line.slice(sp2 + 1));
      } catch {
        continue;
      }
      if (!meta.url || String(meta.status) !== "200") continue;
      hits.push({
        timestamp,
        original: meta.url,
        status: "200",
        digest: meta.digest ?? "",
        snapshotUrl: `https://arquivo.pt/wayback/${timestamp}/${meta.url}`,
      });
    }
    // exato primeiro, depois mais próximo do dia pedido
    hits.sort((a, b) => {
      const da = a.timestamp.startsWith(d) ? 0 : Math.abs(Number(a.timestamp.slice(0, 8)) - day);
      const db = b.timestamp.startsWith(d) ? 0 : Math.abs(Number(b.timestamp.slice(0, 8)) - day);
      return da - db;
    });
    return hits.slice(0, limit);
  } catch {
    return [];
  }
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

export function normalizeHost(input: string): string {
  try {
    const withProto = input.includes("://") ? input : `https://${input}`;
    const host = new URL(withProto).hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : "";
  } catch {
    return "";
  }
}

export interface CdxHit {
  timestamp: string;
  original: string;
  status: string;
  digest: string;
  snapshotUrl: string;
}

function parseCdxRows(rows: unknown): CdxHit[] {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  return (rows.slice(1) as string[][])
    .filter((r) => r[0] && r[1])
    .map(([ts, original, status, digest]) => ({
      timestamp: ts,
      original,
      status: String(status ?? "200"),
      digest: String(digest ?? ""),
      snapshotUrl: `https://web.archive.org/web/${ts}/${original}`,
    }));
}

/**
 * Capturas do host exato (o CDX canonicaliza www/apex) num range de ±30 dias
 * da data, só status 200. matchType=host/prefix é pesado demais (timeout),
 * então ficamos no exact — que já cobre a homepage e suas variantes.
 */
export async function cdxSearch(
  host: string,
  date: string,
  limit = 200
): Promise<CdxHit[]> {
  const from = new Date(date + "T00:00:00Z");
  const to = new Date(date + "T00:00:00Z");
  from.setUTCDate(from.getUTCDate() - 30);
  to.setUTCDate(to.getUTCDate() + 30);

  const api =
    `http://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(host)}` +
    `&output=json&fl=timestamp,original,statuscode,digest` +
    `&filter=statuscode:200` +
    `&from=${formatDate(from)}&to=${formatDate(to)}&limit=${limit}`;

  // Verifica cache primeiro
  const cacheKey = getCacheKey(api);
  const cached = getCached<CdxHit[]>(cacheKey);
  if (cached) return cached;

  const res = await fetchWithTimeout(api);
  if (!res || !res.ok) return [];
  const rows: unknown = await res.json().catch(() => null);
  const hits = parseCdxRows(rows);
  setCached(cacheKey, hits);
  return hits;
}

/**
 * Capturas do host SOMENTE no dia exato `date` (YYYY-MM-DD), status 200.
 * Usado pela busca data+domínio: só exibe 1 card quando há registro
 * específico para aquele dia — senão cai na timeline do domínio.
 */
export async function cdxExactDay(
  host: string,
  date: string,
  limit = 30
): Promise<CdxHit[]> {
  const d = date.replace(/-/g, "");
  const api =
    `http://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(host)}` +
    `&output=json&fl=timestamp,original,statuscode,digest` +
    `&filter=statuscode:200&from=${d}&to=${d}&limit=${limit}`;

  // Verifica cache primeiro
  const cacheKey = getCacheKey(api);
  const cached = getCached<CdxHit[]>(cacheKey);
  if (cached) return cached;

  const res = await fetchWithTimeout(api);
  if (!res || !res.ok) return [];
  const rows: unknown = await res.json().catch(() => null);
  const hits = parseCdxRows(rows);
  setCached(cacheKey, hits);
  return hits;
}

/**
 * Busca um snapshot para `url` SOMENTE no dia exato `date` (YYYY-MM-DD),
 * via CDX com from=to=data. Se não houver captura naquele dia,
 * retorna null → o card vira "sem registro neste dia".
 */
export async function findSnapshot(
  url: string,
  date: string
): Promise<WaybackSnapshot | null> {
  const d = date.replace(/-/g, "");
  const api =
    `http://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(url)}` +
    `&output=json&fl=timestamp,original,statuscode` +
    `&filter=statuscode:200&from=${d}&to=${d}&limit=3`;

  // Verifica cache primeiro
  const cacheKey = getCacheKey(api);
  const cached = getCached<WaybackSnapshot | null>(cacheKey);
  if (cached !== undefined) return cached;

  const host = normalizeHost(url);
  const tryArchive = async (): Promise<WaybackSnapshot | null> => {
    const res = await fetchWithTimeout(api);
    const rows: unknown = res && res.ok ? await res.json().catch(() => null) : null;
    if (!rows || !Array.isArray(rows) || rows.length < 2) return null;
    const [ts, original, statuscode] = rows[1] as string[];
    if (!ts || !original) return null;
    return {
      snapshotUrl: `https://web.archive.org/web/${ts}/${original}`,
      timestamp: ts,
      status: String(statuscode ?? "200"),
    };
  };
  // arquivo.pt: hits já vêm ordenados — dia exato primeiro, depois o
  // mais próximo dentro de ±3 dias (snapshots fora do dia ganham selo
  // "Fora da data")
  const tryArquivo = async (): Promise<WaybackSnapshot | null> => {
    if (!host) return null;
    const hit = (await fetchArquivoPt(host, date, 5))[0];
    return hit
      ? { snapshotUrl: hit.snapshotUrl, timestamp: hit.timestamp, status: hit.status }
      : null;
  };

  // Circuito aberto (archive.org limitando) → arquivo.pt primeiro e o
  // archive.org só é sondado se o arquivo.pt não cobrir
  const snap = archiveOrgLimited()
    ? ((await tryArquivo()) ?? (await tryArchive()))
    : ((await tryArchive()) ?? (await tryArquivo()));

  // Não cacheia null — falha transitória não pode envenenar por 24h
  if (snap) setCached(cacheKey, snap);
  return snap;
}

/**
 * URL para embed em iframe: modificador `if_` remove a toolbar do Wayback
 * mas mantém os links/assets reescritos (diferente de `id_`, que devolve o HTML cru).
 */
export function iframeUrl(snapshotUrl: string): string {
  return snapshotUrl.replace(/\/web\/(\d+)\//, "/web/$1if_/");
}

/**
 * URL do HTML bruto original (sem toolbar do Wayback), para parsing.
 */
export function rawHtmlUrl(snapshot: WaybackSnapshot, originalUrl?: string): string {
  // arquivo.pt não tem o modificador id_ — noFrame/replay devolve o HTML
  // arquivado cru (a URL /wayback/ devolve a UI de replay, não o conteúdo)
  if (snapshot.snapshotUrl.includes("arquivo.pt")) {
    return snapshot.snapshotUrl.replace(/\/wayback\//, "/noFrame/replay/");
  }
  const target = originalUrl ?? snapshot.snapshotUrl.replace(/^https?:\/\/web\.archive\.org\/web\/\d+\/?/, "");
  return `http://web.archive.org/web/${snapshot.timestamp}id_/${target}`;
}

/** Quanto do HTML basta para manchetes + detecção de página parked/erro.
 *  Portais modernos têm a grade de notícias mais abaixo no documento. */
const HTML_HEAD_BYTES = 300_000;

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Decodifica o HTML respeitando o charset da página. Acervos antigos
 * (geoCities, UOL anos 2000) são majoritariamente windows-1252/latin1 —
 * decodificar como UTF-8 gera mojibake ("conte�do") nas manchetes.
 */
function decodeHtmlBytes(buf: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(buf.subarray(0, Math.min(buf.length, 8192)));
  const declared = /charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(head)?.[1]?.toLowerCase() ?? "";

  let encoding = "utf-8";
  if (/utf-?8/.test(declared)) encoding = "utf-8";
  else if (/utf-?16/.test(declared)) encoding = declared.includes("be") ? "utf-16be" : "utf-16le";
  else if (declared) encoding = "windows-1252"; // iso-8859-1/latin1/windows-1252 → 1252 é superset
  else {
    // Sem declaração: UTF-8 estrito; se falhar, windows-1252 (padrão de sites BR antigos)
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      encoding = "windows-1252";
    }
  }
  try {
    return new TextDecoder(encoding).decode(buf);
  } catch {
    return new TextDecoder("windows-1252").decode(buf);
  }
}

/** Equivalente arquivo.pt (noFrame/replay = HTML cru) de uma URL de
 *  snapshot do archive.org — usada quando o circuito está aberto. */
function arquivoPtRawFor(url: string): string | null {
  const m = /web\.archive\.org\/web\/(\d{14})[^/]*\/(.+)$/i.exec(url);
  if (!m) return null;
  let original = m[2];
  try {
    original = decodeURIComponent(original);
  } catch {
    // já está decodificado
  }
  original = original
    .replace(/^(https?):\/\/([^/:]+):80(\/|$)/i, "$1://$2$3")
    .replace(/^(https?):\/\/([^/:]+):443(\/|$)/i, "$1://$2$3");
  return `https://arquivo.pt/noFrame/replay/${m[1]}/${original}`;
}

export async function fetchRawHtml(
  snapshot: WaybackSnapshot,
  originalUrl?: string
): Promise<string | null> {
  const url = rawHtmlUrl(snapshot, originalUrl);

  // Cache do HTML (primeiros 300KB) — snapshots são imutáveis
  const cacheKey = getCacheKey(`html:${url}`);
  const cached = getCached<string | null>(cacheKey);
  if (cached !== undefined) return cached;

  // Circuito aberto → tenta o mesmo snapshot no arquivo.pt primeiro
  const alt =
    archiveOrgLimited() && url.includes("archive.org")
      ? arquivoPtRawFor(url)
      : null;
  let res = await fetchWithTimeout(alt ?? url);
  if ((!res || !res.ok) && alt) {
    // arquivo.pt não cobriu → sonda o archive.org (pode ter recuperado)
    res = await fetchWithTimeout(url);
  }
  if (!res || !res.ok) return null;
  // Lê só o início do documento — páginas arquivadas podem ter MBs e só
  // precisamos do <head>/início do <body> para validar e extrair manchete.
  if (!res.body) {
    const text = await res.text().catch(() => null);
    if (text) setCached(cacheKey, text);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < HTML_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // stream interrompido — usa o que já leu
  } finally {
    reader.cancel().catch(() => {});
  }
  if (total === 0) return null;
  const html = decodeHtmlBytes(concatBytes(chunks, total)) || null;
  if (html) setCached(cacheKey, html);
  return html;
}

/**
 * Baixa o HTML bruto do snapshot e extrai a manchete (h1 → title → header link).
 */
export async function fetchHeadline(snapshot: WaybackSnapshot, originalUrl?: string): Promise<string | null> {
  const { extractHeadline } = await import("./parse-headline");
  const html = await fetchRawHtml(snapshot, originalUrl);
  if (!html) return null;
  return extractHeadline(html);
}

const PARKED_RE =
  /domainvalet|sedoparking|sedo\.com|parkingcrew|hugedomains|above\.com|bodis\.com|afternic|dan\.com|undeveloped\.com|estibot|domain\s+(is|may be)\s+for sale|buy\s+(this|the)\s+domain|this\s+domain\s+is\s+parked/i;
const WAYBACK_ERROR_RE =
  /wayback machine[^<]{0,120}(error|not archived|blocked|unavailable)|<title>[^<]*wayback machine[^<]*(error|blocked)/i;

/**
 * Detecta páginas que não são "conteúdo de verdade" daquele site:
 * domínio estacionado, página de erro do próprio Wayback ou HTML vazio.
 */
export function isJunkPage(html: string): boolean {
  if (!html || html.length < 500) return true;
  const head = html.slice(0, 60000);
  if (PARKED_RE.test(head)) return true;
  if (WAYBACK_ERROR_RE.test(head)) return true;
  return false;
}


