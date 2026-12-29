import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { DataFrame, FileStore, SessionContext } from "datafusion-typescript";
import { IpcWriter } from "datafusion-typescript/files";
import { DbtError } from "../../core/errors.js";

interface StoredRelation {
  name: string;
  sql?: string;
  frame?: DataFrame;
}

const chunkBytes = 128 * 1024;

// Bound each SQLite value independently of model size. The index finds the first
// overlapping chunk even when the requested range starts inside a batch.
function ranges(db: DatabaseSync, table: "dbt_chunks" | "staged"): StatementSync {
  return db.prepare(`SELECT substr(bytes, max(0, $start - pos) + 1, min($end, pos + length(bytes)) - max($start, pos)) AS part
    FROM ${table} WHERE file = $file AND pos < $end
      AND pos >= (SELECT max(pos) FROM ${table} WHERE file = $file AND pos <= $start) ORDER BY pos`);
}

class ArrowFiles implements FileStore {
  readonly files = new Map<string, { size: number; read: StatementSync }>();

  async info(path: string) {
    const file = this.files.get(path);
    return file ? { path, size: file.size, modified: 0 } : null;
  }

  async list() {
    return [];
  }

  create(): never {
    throw new DbtError("DataFusion model files are read-only", { code: "DATAFUSION_READ_ONLY" });
  }

  async open(path: string) {
    const file = this.files.get(path);
    if (!file) throw new DbtError("Missing DataFusion model file", { code: "DATAFUSION_INVALID_STORE" });
    return {
      size: file.size,
      async read(offset: number, length: number) {
        if (length === 0) return new Uint8Array();
        let bytes: Uint8Array | undefined;
        let count = 0;
        for (const row of file.read.iterate({ $file: path, $start: offset, $end: offset + length })) {
          const part = row.part as Uint8Array;
          if (count === 0 && part.length === length) return part;
          bytes ??= new Uint8Array(length);
          bytes.set(part, count);
          count += part.length;
        }
        if (!bytes || count !== length) throw new DbtError("Incomplete DataFusion model file", { code: "DATAFUSION_INVALID_STORE" });
        return bytes;
      },
    };
  }
}

/** The catalog and all published Arrow batches share one SQLite commit. */
export class DataFusionStore {
  private readonly url = `dbt://${randomUUID()}`;
  private readonly storage = new ArrowFiles();
  private readonly stagedRanges: StatementSync;
  private readonly relations: StoredRelation[] = [];
  private revision = 0;
  private writing = false;
  private closed = false;

  private constructor(
    private readonly db: DatabaseSync,
    private readonly snapshot: DatabaseSync,
    private readonly session: SessionContext,
  ) {
    this.stagedRanges = ranges(db, "staged");
  }

  static async open(path: string, session: SessionContext): Promise<DataFusionStore> {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    let snapshot: DatabaseSync | undefined;
    try {
      db.exec(`PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS dbt_catalog (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, default_catalog TEXT NOT NULL, default_schema TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dbt_relations (
          name TEXT PRIMARY KEY, sql TEXT, file TEXT UNIQUE, size INTEGER,
          CHECK ((sql IS NULL) != (file IS NULL)), CHECK ((file IS NULL) = (size IS NULL))
        );
        CREATE TABLE IF NOT EXISTS dbt_chunks (
          file TEXT REFERENCES dbt_relations(file) ON DELETE CASCADE, pos INTEGER, bytes BLOB NOT NULL, PRIMARY KEY (file, pos)
        ) WITHOUT ROWID;
        CREATE TEMP TABLE staged (file TEXT, pos INTEGER, bytes BLOB NOT NULL, PRIMARY KEY (file, pos)) WITHOUT ROWID;`);
      const catalog = session.state.config.get("catalog.default_catalog")!;
      const schema = session.state.config.get("catalog.default_schema")!;
      db.prepare("INSERT OR IGNORE INTO dbt_catalog VALUES (1, 0, ?, ?)").run(catalog, schema);
      // Existing frames use the opening snapshot. New frames keep their private
      // staged bytes until close, including plans bound before a replace or drop.
      snapshot = path === ":memory:" ? db : new DatabaseSync(path, { readOnly: true });
      if (snapshot !== db) snapshot.exec("BEGIN");
      const store = new DataFusionStore(db, snapshot, session);
      const defaults = snapshot.prepare("SELECT revision, default_catalog, default_schema FROM dbt_catalog WHERE id=1").get()!;
      if (defaults.default_catalog !== catalog || defaults.default_schema !== schema) {
        throw new DbtError(
          `Reopen this DataFusion store with its original database ${JSON.stringify(defaults.default_catalog)} and schema ${JSON.stringify(defaults.default_schema)} so its views resolve the same relations.`,
          { code: "INVALID_PROFILE", filePath: path },
        );
      }
      store.revision = Number(defaults.revision);
      session.registerStore(store.url, store.storage);
      const read = ranges(snapshot, "dbt_chunks");
      for (const row of snapshot.prepare("SELECT name, sql, file, size FROM dbt_relations ORDER BY rowid").all()) {
        const name = String(row.name);
        if (typeof row.sql === "string") store.relations.push({ name, sql: row.sql });
        else store.relations.push({ name, frame: await store.frame(String(row.file), Number(row.size), read) });
      }
      if (snapshot !== db && !store.storage.files.size) snapshot.exec("COMMIT");
      return store;
    } catch (error) {
      if (snapshot !== db) snapshot?.close();
      db.close();
      throw error;
    }
  }

  private async frame(file: string, size: number, read: StatementSync): Promise<DataFrame> {
    this.storage.files.set(file, { size, read });
    return this.session.readArrow(`${this.url}/${file}`);
  }

  async load(): Promise<StoredRelation[]> {
    return this.relations.map((entry) => ({ ...entry }));
  }

  private checkWritable(): void {
    if (this.writing) throw new DbtError("Another DataFusion model write is in progress", { code: "DATAFUSION_WRITE_CONFLICT" });
    if (this.closed) throw new DbtError("DataFusion store is closed", { code: "DATAFUSION_STORE_CLOSED" });
  }

  private publish(action: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.db.prepare("UPDATE dbt_catalog SET revision=revision+1 WHERE id=1 AND revision=?").run(this.revision);
      if (!changed.changes) {
        throw new DbtError("Another writer updated this DataFusion catalog. Reopen it before retrying.", { code: "DATAFUSION_WRITE_CONFLICT" });
      }
      action();
      this.db.exec("COMMIT");
      this.revision++;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async stage(file: string, value: DataFrame): Promise<number> {
    const writer = new IpcWriter(value.schema, { compression: "lz4_frame" });
    const insert = this.db.prepare("INSERT INTO staged VALUES (?, ?, ?)");
    let size = 0;
    const write = (bytes: Uint8Array) => {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        const part = bytes.subarray(offset, offset + chunkBytes);
        insert.run(file, size, part);
        size += part.length;
      }
    };
    for await (const batch of value.batches()) write(writer.encode(batch));
    write(writer.finish());
    return size;
  }

  async save(name: string, value: DataFrame | string, install?: (frame: DataFrame, commit: () => void) => Promise<void>): Promise<DataFrame | undefined> {
    this.checkWritable();
    this.writing = true;
    let file: string | null = null;
    try {
      const entry: StoredRelation = { name };
      let size: number | null = null;
      if (typeof value === "string") entry.sql = value;
      else {
        file = `${randomUUID()}.arrow`;
        size = await this.stage(file, value);
        entry.frame = await this.frame(file, size, this.stagedRanges);
      }
      // Plan dependent views against the actual, immutable Arrow reader. The
      // installer rolls back the in-memory bindings if the SQLite commit fails.
      const commit = () =>
        this.publish(() => {
          this.db.prepare("INSERT OR REPLACE INTO dbt_relations (name, sql, file, size) VALUES (?, ?, ?, ?)").run(name, entry.sql ?? null, file, size);
          if (file) this.db.prepare("INSERT INTO dbt_chunks SELECT * FROM staged WHERE file=?").run(file);
        });
      if (install && entry.frame) await install(entry.frame, commit);
      else commit();
      const previous = this.relations.findIndex((item) => item.name === name);
      if (previous >= 0) this.relations.splice(previous, 1);
      this.relations.push(entry);
      return entry.frame;
    } catch (error) {
      if (file && !this.closed) {
        this.storage.files.delete(file);
        this.db.prepare("DELETE FROM staged WHERE file=?").run(file);
      }
      throw error;
    } finally {
      this.writing = false;
    }
  }

  async drop(names: string[]): Promise<void> {
    this.checkWritable();
    if (names.length === 0) return;
    this.publish(() => {
      const drop = this.db.prepare("DELETE FROM dbt_relations WHERE name=?");
      for (const name of names) drop.run(name);
    });
    const dropped = new Set(names);
    for (let i = this.relations.length - 1; i >= 0; i--) if (dropped.has(this.relations[i]!.name)) this.relations.splice(i, 1);
  }

  async rename(from: string, to: string): Promise<void> {
    this.checkWritable();
    const entry = this.relations.find((item) => item.name === from);
    if (!entry) throw new DbtError(`Missing DataFusion relation ${from}`, { code: "RELATION_NOT_FOUND" });
    this.publish(() => this.db.prepare("UPDATE dbt_relations SET name=? WHERE name=?").run(to, from));
    entry.name = to;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.storage.files.clear();
    if (this.snapshot !== this.db) this.snapshot.close();
    this.db.close();
  }
}
