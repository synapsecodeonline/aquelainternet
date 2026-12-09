import { getSnapshotRows, upsertSnapshotRows, type SnapshotRow as DbRow } from "./store";
import { sitesForDate, type SiteEntry } from "./sites";
import {
  decodeHtmlBytes,
  fetchFrameHtml,
  fetchRawHtml,
  iframeUrl,
  isJunkPage,
  findSnapshot,
} from "./wayback";
import { getFrame, setFrame } from "./frame-store";
import { extractCardHeadline } from "./parse-headline";
import type { DayResult, SnapshotRecord } from "@/types";

const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
/** Resultados negativos (sem captura) expiram rápido: uma falha transitória
 *  do Wayback não pode envenenar a data por 30 dias. */
const NEGATIVE_TTL_MS = 10 * 60 * 1000; // 10 minutos

function toRecord(site: SiteEntry, date: string, row: DbRow): SnapshotRecord {
  return {
    siteSlug: site.slug,
    siteName: site.name,
    siteColor: site.color,
    requestedDate: date,
    snapshotTimestamp: row.snapshot_timestamp,
    snapshotUrl: row.snapshot_url,
    statusCode: row.status_code,
    headline: row.headline,
    available: row.available,
  };
}

function isFresh(createdAt: string, hasSnapshot: boolean): boolean {
  const age = Date.now() - new Date(createdAt).getTime();
  return hasSnapshot ? age < TTL_MS : age < NEGATIVE_TTL_MS;
}

async function fetchFromWayback(site: SiteEntry, date: string): Promise<SnapshotRecord> {
  const base: SnapshotRecord = {
    siteSlug: site.slug,
    siteName: site.name,
    siteColor: site.color,
    requestedDate: date,
    snapshotTimestamp: "",
    snapshotUrl: "",
    statusCode: null,
    headline: null,
    available: false,
  };

  const snap = await findSnapshot(site.url, date);
  if (!snap) return base;

  // Uma request `if_` entrega o HTML completo: extrai manchete/junk E
  // já aquece o cache de frames — o iframe do card não refaz fetch
  // upstream (archive.org limita IPs de datacenter; cada request conta).
  // Se o frame já está cacheado (disco sobrevive a restart), nem baixa.
  const frameKey = new URL(iframeUrl(snap.snapshotUrl)).toString();
  let frame = getFrame(frameKey);
  if (!frame) {
    const fetched = await fetchFrameHtml(snap).catch(() => null);
    if (fetched) {
      setFrame(frameKey, fetched.body, fetched.contentType);
      frame = { body: fetched.body, contentType: fetched.contentType, ts: Date.now() };
    }
  }
  const html = frame
    ? decodeHtmlBytes(frame.body)
    : await fetchRawHtml(snap, `http://${site.url}/`).catch(() => null);
  const junk = html ? isJunkPage(html) : false;
  const headline = html && !junk ? extractCardHeadline(html, site.name) : null;

  return {
    ...base,
    snapshotTimestamp: snap.timestamp,
    snapshotUrl: snap.snapshotUrl,
    statusCode: Number(snap.status) || 200,
    headline,
    available: !junk,
  };
}

/** Tamanho da amostra de sites consultados por visita (sorteio por request). */
const SAMPLE_SIZE = 14;

function sampleSites(sites: SiteEntry[]): SiteEntry[] {
  if (sites.length <= SAMPLE_SIZE) return sites;
  return [...sites].sort(() => Math.random() - 0.5).slice(0, SAMPLE_SIZE);
}

/**
 * Retorna os snapshots dos sites da lista curada ativos na data.
 * A cada chamada sorteia uma amostra de até SAMPLE_SIZE sites — visitas
 * diferentes à mesma data trazem combinações diferentes de portais.
 * Cache: arquivo JSON persistente (lib/store) por (site_slug, requested_date).
 */
export async function getDay(date: string): Promise<DayResult> {
  const warnings: string[] = [];
  if (Number(date.slice(0, 4)) < 1996) {
    warnings.push("A internet ainda engatinhava — pouco arquivado neste período.");
  }

  const sites = sampleSites(sitesForDate(date));

  // 1. Lê as linhas cacheadas da data
  const dbRows = getSnapshotRows(date);

  const bySlug = new Map(dbRows.map((r) => [r.site_slug, r]));
  const currentYear = new Date().getFullYear();
  const requestYear = Number(date.slice(0, 4));

  const records: SnapshotRecord[] = [];
  const missing: SiteEntry[] = [];
  const stale: SiteEntry[] = [];

  for (const site of sites) {
    const row = bySlug.get(site.slug);
    const fresh = row && isFresh(row.created_at, Boolean(row.snapshot_timestamp));
    // TTL: revalida registros >30 dias APENAS se o snapshot for do ano corrente.
    // Registros negativos (sem snapshot) sempre revalidam após 10 min,
    // mesmo em anos passados — uma falha transitória não pode ficar presa.
    if (row && fresh) {
      records.push(toRecord(site, date, row));
    } else if (row && !fresh && requestYear < currentYear && row.snapshot_timestamp) {
      records.push(toRecord(site, date, row)); // snapshots de anos passados nunca mudam
    } else {
      missing.push(site);
      if (row) stale.push(site);
    }
  }

  // 2. Sites faltantes/stale → consulta Wayback em PARALELO.
  // O throttle global (300ms) já serializa as chamadas ao archive.org,
  // mas os downloads de HTML se sobrepõem — uma data fria cai de ~40s para ~15s.
  const fetched = await Promise.all(missing.map((site) => fetchFromWayback(site, date)));
  for (let i = 0; i < missing.length; i++) {
    records.push(fetched[i]);
  }

  upsertSnapshotRows(
    date,
    missing.map((site, i) => ({
      site_slug: site.slug,
      snapshot_timestamp: fetched[i].snapshotTimestamp,
      snapshot_url: fetched[i].snapshotUrl,
      status_code: fetched[i].statusCode,
      headline: fetched[i].headline,
      available: fetched[i].available,
    }))
  );

  // Ordena conforme a lista curada
  const order = new Map(sites.map((s, i) => [s.slug, i]));
  records.sort((a, b) => (order.get(a.siteSlug) ?? 0) - (order.get(b.siteSlug) ?? 0));

  // Só exibe capturas reais do dia — sem cards "sem registro"
  const visible = records.filter((r) => r.available);
  const result = { date, sites: visible, warnings };

  return result;
}
