import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import type { Database } from 'sqlite';

const inflateAsync = promisify(zlib.inflate);
const deflateAsync = promisify(zlib.deflate);

const dbDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const dbPath = path.join(dbDir, 'shindex.db');

let db: Database | null = null;
let dbPromise: Promise<Database> | null = null;

// Initialize the database connection safely without concurrent race conditions
export async function getDB(): Promise<Database> {
  if (db) return db;
  if (!dbPromise) {
    dbPromise = (async () => {
      try {
        const sqlite3 = (await import('sqlite3')).default;
        const { open } = await import('sqlite');
        const instance = await open({
          filename: dbPath,
          driver: sqlite3.Database
        });
        // Pragmas for stability and preventing database lock / memory corruption
        await instance.exec('PRAGMA journal_mode = WAL;');
        await instance.exec('PRAGMA busy_timeout = 5000;');
        await instance.exec('PRAGMA synchronous = NORMAL;');
        db = instance;
        return instance;
      } catch (err) {
        dbPromise = null; // Reset so next call can retry
        console.error('[SQLite] Connection error during open:', err);
        throw err;
      }
    })();
  }
  return dbPromise;
}

export async function initSQLiteDB() {
  try {
    const database = await getDB();
    await database.exec('CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT)');

    // Relational table mapping actors/crew from Details pages to their available OpenList movie/show paths
    await database.exec(`
      CREATE TABLE IF NOT EXISTS actors (
        actor_id INTEGER NOT NULL,
        actor_name TEXT NOT NULL,
        profile_path TEXT,
        character_name TEXT,
        department TEXT NOT NULL DEFAULT 'Acting',
        openlist_path TEXT NOT NULL,
        normalized_path TEXT NOT NULL,
        tmdb_id INTEGER,
        media_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT,
        poster_path TEXT,
        release_year TEXT,
        category TEXT,
        cast_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (actor_id, normalized_path)
      )
    `);
    await database.exec('CREATE INDEX IF NOT EXISTS idx_actors_actor_id ON actors(actor_id)');
    await database.exec('CREATE INDEX IF NOT EXISTS idx_actors_normalized_path ON actors(normalized_path)');
    await database.exec('CREATE INDEX IF NOT EXISTS idx_actors_actor_name ON actors(LOWER(actor_name))');
    
    // Purge old heavy caches as requested by user
    await database.exec('DROP TABLE IF EXISTS details_cache');
    await database.exec('DROP TABLE IF EXISTS image_cache');
    
    // Reclaim disk space after dropping tables
    await database.exec('VACUUM');
  } catch (e) {
    console.error('Failed to initialize local SQLite database:', String(e));
  }

  try {
    // Check if data/db.json or db.json exists on disk and import any saved corrections/metadata if SQLite is empty
    let dbJsonPath = path.join(dbDir, 'db.json');
    if (!fs.existsSync(dbJsonPath)) {
      dbJsonPath = path.join(process.cwd(), 'db.json');
    }
    if (fs.existsSync(dbJsonPath)) {
      try {
        const raw = fs.readFileSync(dbJsonPath, 'utf8').trim();
        if (raw) {
          const diskDb = JSON.parse(raw);
          const currentSqliteDb = (await readSQLiteJSON('db')) || {};
          // Start with diskDb as base, but ensure currentSqliteDb entries (which are newer) overwrite diskDb
          const merged = { ...diskDb, ...currentSqliteDb };
          for (const k of Object.keys(currentSqliteDb)) {
            if (currentSqliteDb[k]?._overridden) {
              merged[k] = currentSqliteDb[k];
            }
          }
          await writeSQLiteJSON('db', merged);
        }
      } catch (e) {
        console.error('Failed to sync db.json on startup:', e);
      }
    }

    const migrationFlag = await readSQLiteJSON('_migration_complete');
    if (migrationFlag) {
      return; // Already migrated
    }

    const migrations = [
      { key: 'config', oldPath: 'config.json' },
      { key: 'db', oldPath: 'db.json' },
      { key: 'library_index', oldPath: 'library_index.json' },
      { key: 'genre_backdrops_cache', oldPath: 'genre_backdrops_cache.json' },
      { key: 'users_expirations', oldPath: 'users_expirations.json' },
      { key: 'activity_logs', oldPath: 'activity_logs.json' },
      { key: 'jf_override', oldPath: 'jf_override.json' },
      { key: 'jellyfin_cache', oldPath: 'jellyfin_cache.json' }
    ];

    for (const m of migrations) {
      const p = path.join(process.cwd(), m.oldPath);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
           const raw = fs.readFileSync(p, 'utf8').trim();
           if (raw) {
             const data = JSON.parse(raw);
             await writeSQLiteJSON(m.key, data);
             console.log(`Migrated ${m.oldPath} to SQLite`);
           }
        }
      } catch (e) {
        console.error(`Failed to migrate ${m.oldPath}:`, e);
      }
    }

    const watchlistsDir = path.join(process.cwd(), 'watchlists');
    try {
      if (fs.existsSync(watchlistsDir) && fs.statSync(watchlistsDir).isDirectory()) {
        const files = fs.readdirSync(watchlistsDir);
        for (const f of files) {
          if (f.endsWith('.json')) {
            const userId = f.replace('.json', '');
            const p = path.join(watchlistsDir, f);
            if (fs.statSync(p).isFile()) {
              const data = JSON.parse(fs.readFileSync(p, 'utf8').trim() || '[]');
              await writeSQLiteJSON(`watchlist_${userId}`, data);
            }
          }
        }
        console.log(`Migrated watchlists to SQLite`);
      }
    } catch(e) {
      console.error(`Failed to migrate watchlists:`, e);
    }

    const recommendationsDir = path.join(process.cwd(), 'recommendations');
    try {
      if (fs.existsSync(recommendationsDir) && fs.statSync(recommendationsDir).isDirectory()) {
        const files = fs.readdirSync(recommendationsDir);
        for (const f of files) {
          if (f.endsWith('.json')) {
            const userId = f.replace('.json', '');
            const p = path.join(recommendationsDir, f);
            if (fs.statSync(p).isFile()) {
               const data = JSON.parse(fs.readFileSync(p, 'utf8').trim() || '[]');
               await writeSQLiteJSON(`recommendations_${userId}`, data);
            }
          }
        }
        console.log(`Migrated recommendations to SQLite`);
      }
    } catch(e) {
      console.error(`Failed to migrate recommendations:`, e);
    }

    const watchedDirs = [
      path.join(process.cwd(), 'watched'),
      path.join(process.cwd(), 'data', 'watched')
    ];

    for (const wDir of watchedDirs) {
      try {
        if (fs.existsSync(wDir) && fs.statSync(wDir).isDirectory()) {
          const files = fs.readdirSync(wDir);
          for (const f of files) {
            if (f.endsWith('.json')) {
              const userId = f.replace('.json', '').toLowerCase().trim();
              const p = path.join(wDir, f);
              if (fs.statSync(p).isFile()) {
                const data = JSON.parse(fs.readFileSync(p, 'utf8').trim() || '[]');
                if (Array.isArray(data)) {
                  await writeSQLiteJSON(`watched_${userId}`, data);
                }
              }
            }
          }
          console.log(`Migrated watched items from ${wDir} to SQLite`);
        }
      } catch(e) {
        console.error(`Failed to migrate watched items from ${wDir}:`, e);
      }
    }

    await writeSQLiteJSON('_migration_complete', true);
  } catch (err) {
    console.error("Error during SQLite DB migration check:", err);
  }
}

export async function readSQLiteJSON(key: string) {
  try {
    const database = await getDB();
    const row = await database.get('SELECT value FROM kv_store WHERE key = ?', key);
    if (row && row.value) {
      let valStr = row.value as string;
      if (valStr.startsWith('gz:')) {
        const buffer = Buffer.from(valStr.slice(3), 'base64');
        const inflated = await inflateAsync(buffer);
        valStr = inflated.toString('utf8');
      }
      return JSON.parse(valStr);
    }
  } catch (e) {
    console.error(`Error reading ${key} from SQLite:`, e);
  }
  return null;
}

export async function writeSQLiteJSON(key: string, value: any) {
  try {
    const database = await getDB();
    const str = JSON.stringify(value);
    let valToStore = str;
    
    // We can keep compression to save disk space for huge objects,
    // and it maintains compatibility with existing data
    if (str.length > 30000) {
      const buffer = await deflateAsync(str);
      valToStore = 'gz:' + buffer.toString('base64');
    }
    
    await database.run(
      'INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      [key, valToStore]
    );

    if (key === 'db' && value && typeof value === 'object') {
      try {
        const dbJsonPath = path.join(dbDir, 'db.json');
        fs.writeFileSync(dbJsonPath, JSON.stringify(value, null, 2), 'utf8');
      } catch (err) {
        console.error('Failed to sync data/db.json backup:', err);
      }
    }
  } catch (e) {
    console.error(`Error writing ${key} to SQLite:`, e);
  }
}

export interface ActorEntryInput {
  id: number;
  name: string;
  profilePath?: string | null;
  character?: string | null;
  department?: string | null;
  order?: number | null;
}

export interface ActorMediaInput {
  openlistPath: string;
  tmdbId?: number | null;
  mediaType?: 'movie' | 'tv' | string | null;
  title?: string | null;
  posterPath?: string | null;
  releaseYear?: string | null;
  category?: string | null;
}

export interface ActorMediaRow {
  actor_id: number;
  actor_name: string;
  profile_path: string | null;
  character_name: string | null;
  department: string;
  openlist_path: string;
  normalized_path: string;
  tmdb_id: number | null;
  media_type: string;
  title: string | null;
  poster_path: string | null;
  release_year: string | null;
  category: string | null;
  cast_order: number;
  updated_at: number;
}

export function normalizeActorMediaPath(p: string | null | undefined): string {
  if (!p || typeof p !== 'string') return '';
  try {
    let clean = decodeURIComponent(p).replace(/\\/g, '/').trim();
    clean = clean.replace(/^\/+|\/+$/g, '');
    clean = clean.replace(/^home\//i, '');
    return clean.toLowerCase();
  } catch {
    let clean = p.replace(/\\/g, '/').trim();
    clean = clean.replace(/^\/+|\/+$/g, '');
    clean = clean.replace(/^home\//i, '');
    return clean.toLowerCase();
  }
}

function sanitizeText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function sanitizeImagePath(value: unknown): string | null {
  const cleaned = sanitizeText(value, 512);
  if (!cleaned) return null;
  // Block unsafe URL schemes; allow TMDB relative paths (/) or http(s) URLs only
  if (cleaned.startsWith('/') || /^https?:\/\//i.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export async function upsertActorsForMedia(media: ActorMediaInput, actors: ActorEntryInput[]): Promise<number> {
  const openlistPath = sanitizeText(media?.openlistPath, 1024);
  if (!openlistPath) return 0;

  const normalizedPath = normalizeActorMediaPath(openlistPath);
  if (!normalizedPath || !normalizedPath.includes('/')) return 0;

  const validActors = (Array.isArray(actors) ? actors : [])
    .filter((a) => a && Number.isInteger(Number(a.id)) && Number(a.id) > 0 && typeof a.name === 'string' && a.name.trim().length > 0)
    .slice(0, 50);

  if (validActors.length === 0) return 0;

  const deduped = new Map<number, ActorEntryInput>();
  for (const a of validActors) {
    const id = Number(a.id);
    if (!deduped.has(id)) {
      deduped.set(id, a);
    } else if ((a.department || 'Acting') === 'Acting' && (deduped.get(id)?.department || 'Acting') !== 'Acting') {
      deduped.set(id, a);
    }
  }

  const tmdbIdNum = Number(media.tmdbId);
  const tmdbId = Number.isInteger(tmdbIdNum) && tmdbIdNum > 0 ? tmdbIdNum : null;
  const mediaType = String(media.mediaType || '').toLowerCase() === 'tv' ? 'tv' : 'movie';
  const title = sanitizeText(media.title, 300);
  const posterPath = sanitizeImagePath(media.posterPath);
  const releaseYear = sanitizeText(media.releaseYear, 10);
  const category = sanitizeText(media.category, 64)?.toUpperCase() || null;
  const updatedAt = Date.now();
  const formattedOpenlistPath = openlistPath.startsWith('/') ? openlistPath : `/${openlistPath}`;

  const database = await getDB();
  let inTransaction = false;
  try {
    await database.exec('BEGIN TRANSACTION');
    inTransaction = true;

    // Replace existing links for this OpenList path so metadata overrides never leave stale actors behind
    await database.run('DELETE FROM actors WHERE normalized_path = ?', [normalizedPath]);

    const stmt = await database.prepare(`
      INSERT INTO actors (
        actor_id, actor_name, profile_path, character_name, department,
        openlist_path, normalized_path, tmdb_id, media_type, title,
        poster_path, release_year, category, cast_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(actor_id, normalized_path) DO UPDATE SET
        actor_name = excluded.actor_name,
        profile_path = excluded.profile_path,
        character_name = excluded.character_name,
        department = excluded.department,
        openlist_path = excluded.openlist_path,
        tmdb_id = excluded.tmdb_id,
        media_type = excluded.media_type,
        title = excluded.title,
        poster_path = excluded.poster_path,
        release_year = excluded.release_year,
        category = excluded.category,
        cast_order = excluded.cast_order,
        updated_at = excluded.updated_at
    `);

    try {
      let count = 0;
      for (const [actorId, actor] of deduped.entries()) {
        const actorName = sanitizeText(actor.name, 200);
        if (!actorName) continue;
        const profilePath = sanitizeImagePath(actor.profilePath);
        const characterName = sanitizeText(actor.character, 200);
        const department = sanitizeText(actor.department, 64) || 'Acting';
        const castOrder = Number.isInteger(Number(actor.order)) && Number(actor.order) >= 0 ? Number(actor.order) : count;

        await stmt.run([
          actorId,
          actorName,
          profilePath,
          characterName,
          department,
          formattedOpenlistPath,
          normalizedPath,
          tmdbId,
          mediaType,
          title,
          posterPath,
          releaseYear,
          category,
          castOrder,
          updatedAt
        ]);
        count++;
      }
      await database.exec('COMMIT');
      inTransaction = false;
      return count;
    } finally {
      await stmt.finalize();
    }
  } catch (err) {
    if (inTransaction) {
      try {
        await database.exec('ROLLBACK');
      } catch {}
    }
    console.error('[SQLite] Error upserting actors for media:', err);
    throw err;
  }
}

export async function getMediaByActor(actorId: number): Promise<ActorMediaRow[]> {
  if (!Number.isInteger(actorId) || actorId <= 0) return [];
  const database = await getDB();
  return database.all<ActorMediaRow[]>(
    `SELECT * FROM actors
     WHERE actor_id = ?
     ORDER BY COALESCE(release_year, '') DESC, COALESCE(title, openlist_path) ASC`,
    [actorId]
  );
}

export async function getActorsByMediaPath(openlistPath: string): Promise<ActorMediaRow[]> {
  const normalizedPath = normalizeActorMediaPath(openlistPath);
  if (!normalizedPath) return [];
  const database = await getDB();
  return database.all<ActorMediaRow[]>(
    `SELECT * FROM actors
     WHERE normalized_path = ?
     ORDER BY cast_order ASC, actor_name ASC`,
    [normalizedPath]
  );
}

export async function removeActorsForMediaPath(openlistPath: string): Promise<void> {
  const normalizedPath = normalizeActorMediaPath(openlistPath);
  if (!normalizedPath) return;
  const database = await getDB();
  await database.run('DELETE FROM actors WHERE normalized_path = ?', [normalizedPath]);
}

