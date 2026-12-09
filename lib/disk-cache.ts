import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Cache genérico persistente: um arquivo JSON por chave em
 * <DATA_DIR>/<dir>/<sha1>.json. Serve de camada durável para os caches
 * em memória — snapshots são imutáveis e o archive.org limita IPs de
 * datacenter, então sobreviver a restart evita novas rajadas de fetch.
 *
 * Server-only (node:fs). Instalado via instrumentation.ts e exposto em
 * globalThis.__diskCache para módulos isomórficos (lib/wayback.ts é
 * importado por client components e não pode importar node:*).
 */

const DATA_DIR =
  process.env.SNAPSHOT_DB_PATH != null
    ? path.dirname(process.env.SNAPSHOT_DB_PATH)
    : path.join(process.cwd(), "data");

export interface DiskCacheAPI {
  get(dir: string, key: string, ttlMs: number): unknown;
  /** Leitura sem TTL e sem deletar — para stale-if-error: snapshots são
   *  imutáveis, uma entrada "expirada" continua correta. */
  peek(dir: string, key: string): unknown;
  set(dir: string, key: string, value: unknown): void;
}

let api: DiskCacheAPI | null = null;

function fileFor(dir: string, key: string): string {
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return path.join(DATA_DIR, dir, `${hash}.json`);
}

/** Remove arquivos cujo mtime (≈ última escrita, arquivos são write-once)
 *  é mais velho que o TTL — stat apenas, sem ler conteúdo. */
function sweep(dir: string, ttlMs: number): void {
  try {
    const d = path.join(DATA_DIR, dir);
    const cutoff = Date.now() - ttlMs;
    for (const f of fs.readdirSync(d)) {
      if (!f.endsWith(".json")) continue;
      try {
        if (fs.statSync(path.join(d, f)).mtimeMs < cutoff) {
          fs.rmSync(path.join(d, f), { force: true });
        }
      } catch {
        // arquivo sumiu entre readdir e stat — ignora
      }
    }
  } catch {
    // dir ainda não existe — normal no primeiro boot
  }
}

function build(): DiskCacheAPI {
  return {
    get(dir, key, ttlMs) {
      try {
        const file = fileFor(dir, key);
        const e = JSON.parse(fs.readFileSync(file, "utf8")) as {
          ts: number;
          value: unknown;
        };
        if (Date.now() - e.ts > ttlMs) {
          fs.rmSync(file, { force: true });
          return undefined;
        }
        return e.value;
      } catch {
        return undefined;
      }
    },
    peek(dir, key) {
      try {
        const e = JSON.parse(
          fs.readFileSync(fileFor(dir, key), "utf8")
        ) as { value: unknown };
        return e.value;
      } catch {
        return undefined;
      }
    },
    set(dir, key, value) {
      try {
        const file = fileFor(dir, key);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ts: Date.now(), value }));
        fs.renameSync(tmp, file);
      } catch {
        // disco cheio/permissão: cache em memória segue funcionando
      }
    },
  };
}

export function installDiskCache(): void {
  if (!api) {
    api = build();
    // Faxina no boot — barato (só stat) e evita acúmulo de expirados.
    // Frames vivem 1 ano: snapshots são imutáveis e o disco é o que
    // sustenta o site quando o archive.org limita o IP.
    sweep("frames", 365 * 24 * 60 * 60 * 1000);
    sweep("cdx", 7 * 24 * 60 * 60 * 1000);
  }
  (globalThis as Record<string, unknown>).__diskCache = api;
}

/** Acesso direto para módulos server-only (route handlers). */
export function diskCache(): DiskCacheAPI {
  installDiskCache();
  return api as DiskCacheAPI;
}
