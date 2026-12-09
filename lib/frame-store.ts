import { diskCache } from "./disk-cache";

/**
 * Cache de frames (HTML completo dos snapshots) — memória + disco
 * (/app/data/frames). Compartilhado entre /api/frame e o prefetch de
 * lib/cache.ts: quando /api/day baixa o HTML do snapshot para manchete,
 * o mesmo conteúdo já deixa o iframe do card servido sem novo fetch
 * upstream (o archive.org limita IPs de datacenter).
 *
 * Server-only — não importar em client components.
 */

export interface FrameEntry {
  body: Uint8Array;
  contentType: string;
  ts: number;
}

const mem = new Map<string, FrameEntry>();
const MEM_TTL = 7 * 24 * 60 * 60 * 1000; // 7 dias
const MEM_MAX = 300;
// Snapshots são imutáveis: o cache de disco não expira por TTL — um frame
// de 300 dias atrás é tão correto quanto um de ontem. Isso é o
// "stale-if-error" definitivo: se o archive.org cair, tudo que já foi
// baixado continua servindo para sempre (faxina só no sweep de boot).
const DISK_MAX_BYTES = 8_000_000;

interface DiskFrame {
  bodyB64: string;
  contentType: string;
  ts: number;
}

export function getFrame(key: string): FrameEntry | null {
  const e = mem.get(key);
  if (e) {
    if (Date.now() - e.ts <= MEM_TTL) return e;
    mem.delete(key);
  }
  const disk = diskCache().peek("frames", key) as DiskFrame | undefined;
  if (!disk?.bodyB64 || !disk.contentType) return null;
  try {
    const entry: FrameEntry = {
      body: Uint8Array.from(Buffer.from(disk.bodyB64, "base64")),
      contentType: disk.contentType,
      ts: disk.ts,
    };
    mem.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

export function setFrame(key: string, body: Uint8Array, contentType: string): void {
  const entry: FrameEntry = { body, contentType, ts: Date.now() };
  mem.set(key, entry);
  if (mem.size > MEM_MAX) {
    const oldest = mem.keys().next().value;
    if (oldest) mem.delete(oldest);
  }
  if (body.length <= DISK_MAX_BYTES) {
    diskCache().set("frames", key, {
      bodyB64: Buffer.from(body).toString("base64"),
      contentType,
      ts: entry.ts,
    } satisfies DiskFrame);
  }
}
