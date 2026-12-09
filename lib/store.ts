import fs from "node:fs";
import path from "node:path";

/**
 * Store persistente do cache de snapshots (Wayback) em arquivo JSON.
 * Substitui o Supabase — os dados são só cache, então um arquivo com
 * escrita atômica é suficiente. Localização: SNAPSHOT_DB_PATH ou
 * ./data/snapshots.json (montar volume Docker em /app/data).
 */

export interface SnapshotRow {
  site_slug: string;
  snapshot_timestamp: string;
  snapshot_url: string;
  status_code: number | null;
  headline: string | null;
  available: boolean;
  created_at: string;
}

const DB_PATH =
  process.env.SNAPSHOT_DB_PATH || path.join(process.cwd(), "data", "snapshots.json");
const KEY_SEP = "|";

// chave: `${requested_date}|${site_slug}` → linha
type Store = Record<string, SnapshotRow>;

let cache: Store | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function load(): Store {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(DB_PATH, "utf8")) as Store;
  } catch {
    cache = {};
  }
  return cache;
}

function persist(): void {
  const dir = path.dirname(DB_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache ?? {}));
  fs.renameSync(tmp, DB_PATH);
}

export function getSnapshotRows(date: string): SnapshotRow[] {
  try {
    const store = load();
    const prefix = `${date}${KEY_SEP}`;
    const rows: SnapshotRow[] = [];
    for (const key of Object.keys(store)) {
      if (key.startsWith(prefix)) rows.push(store[key]);
    }
    return rows;
  } catch {
    return [];
  }
}

export function upsertSnapshotRows(
  date: string,
  rows: Array<Omit<SnapshotRow, "created_at">>
): void {
  try {
    const store = load();
    const now = new Date().toISOString();
    for (const row of rows) {
      store[`${date}${KEY_SEP}${row.site_slug}`] = { ...row, created_at: now };
    }
    // Escritas serializadas — evita corrida entre requests concorrentes
    writeQueue = writeQueue.then(() => {
      try {
        persist();
      } catch {
        // disco cheio/permissão: cache segue em memória, próxima escrita tenta de novo
      }
    });
  } catch {
    // store corrompido em memória: próximo load relê o arquivo
    cache = null;
  }
}
