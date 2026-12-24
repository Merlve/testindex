import 'dotenv/config';

// Global error boundaries and process crash logging for startup & runtime diagnostics
process.on('uncaughtException', (err) => {
  console.error('[FATAL STARTUP/RUNTIME ERROR] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL STARTUP/RUNTIME ERROR] Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('warning', (warning) => {
  console.warn('[Process Warning]:', warning.name, warning.message, warning.stack);
});

import express from 'express';
import { getRecentlyAdded, getLocalItems, initJellyfinCache, setOnJellyfinUpdate } from './jellyfin';
import { getOgMetadataForUrl, injectOgTags } from './og_meta';

import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import Fuse from 'fuse.js';
import dns from 'dns';
import http from 'http';
import https from 'https';
import { spawn } from 'child_process';

dns.setDefaultResultOrder('ipv4first');

// Configure bounded HTTP/HTTPS Keep-Alive agents (LIFO avoids reusing oldest stale sockets; avoid Agent-level timeout which breaks Node 22 keep-alive pools)
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 25,
  maxFreeSockets: 10,
  scheduling: 'lifo'
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 25,
  maxFreeSockets: 10,
  scheduling: 'lifo'
});

const noKeepAliveHttpAgent = new http.Agent({ keepAlive: false });
const noKeepAliveHttpsAgent = new https.Agent({ keepAlive: false });

axios.defaults.httpAgent = httpAgent;
axios.defaults.httpsAgent = httpsAgent;
axios.defaults.timeout = 30000;


const logFile = path.join(process.cwd(), 'app-debug.log');
const logStream = fs.createWriteStream(logFile, { flags: 'a' });

const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

function formatLogMessage(level: string, ...args: any[]) {
    const timestamp = new Date().toISOString();
    const message = args.map(arg => {
        if (arg instanceof Error) {
            return `${arg.message}\n${arg.stack}`;
        }
        return typeof arg === 'object' ? JSON.stringify(arg) : arg;
    }).join(' ');
    return `[${timestamp}] [${level}] ${message}\n`;
}

console.log = function(...args) {
    try {
        originalLog.apply(console, args);
    } catch(e) {}
};

console.error = function(...args) {
    try {
        originalError.apply(console, args);
    } catch(e) {}
};

console.warn = function(...args) {
    try {
        originalWarn.apply(console, args);
    } catch(e) {}
};

const invalidatedTokens = new Set<string>();
let activeUserSessions: Record<string, { token: string, username: string, loginTime: number, ip: string, userAgent?: string }> = {};

function invalidateTokenStr(token: string) {
    if (token && token !== process.env.OPENLIST_API_KEY) {
        invalidatedTokens.add(token);
        let arr = Array.from(invalidatedTokens);
        if (arr.length > 5000) {
            arr = arr.slice(-5000);
            invalidatedTokens.clear();
            arr.forEach(t => invalidatedTokens.add(t));
        }
        writeSQLiteJSON('invalidated_tokens', arr).catch(()=>{});
        
        // Remove from activeUserSessions if present
        let changed = false;
        for (const [key, session] of Object.entries(activeUserSessions)) {
            if (session.token === token) {
                delete activeUserSessions[key];
                changed = true;
            }
        }
        if (changed) {
            writeSQLiteJSON('active_user_sessions', activeUserSessions).catch(()=>{});
        }
    }
}

function markTokenInvalidated(config: any) {
    if (config?.headers?.Authorization || config?.headers?.authorization) {
        const token = config.headers.Authorization || config.headers.authorization;
        invalidateTokenStr(token);
    }
}

function redactUrlSecrets(rawUrl: string): string {
  return String(rawUrl || '').replace(/([?&](?:api_key|token|password|access_token|secret|key)=)[^&]+/gi, '$1***');
}

// Auto-retry outgoing Axios requests on HTTP 429 or transient gateway/socket failures (with non-keepalive fallback)
axios.interceptors.response.use(
  response => {
      if (response.data && response.data.code === 401) {
          markTokenInvalidated(response.config);
      }
      return response;
  },
  async error => {
    const config = error?.config;
    if (error?.response?.status === 401) {
        markTokenInvalidated(config);
    }
    if (error?.response?.status === 429 && config && (config._retryCount || 0) < 3) {
      config._retryCount = (config._retryCount || 0) + 1;
      const delay = config._retryCount * 1200;
      await new Promise(resolve => setTimeout(resolve, delay));
      return axios(config);
    }

    const status = error?.response?.status;
    const errMsg = String(error?.message || '');
    const errCode = String(error?.code || '');
    const isTransientGatewayStatus =
      status === 502 || status === 503 || status === 504 ||
      status === 520 || status === 521 || status === 522 || status === 524;
    const isTransientSocketErr =
      !error?.response &&
      (errCode === 'ECONNRESET' ||
       errCode === 'ETIMEDOUT' ||
       errCode === 'ECONNABORTED' ||
       errCode === 'EPIPE' ||
       errCode === 'EAI_AGAIN' ||
       errMsg.includes('socket') ||
       errMsg.includes('timeout'));

    const method = String(config?.method || 'get').toLowerCase();
    const reqUrl = String(config?.url || '');
    const isSafeReadRequest =
      method === 'get' ||
      (method === 'post' && /\/api\/fs\/(list|get|search)\b/.test(reqUrl));
    const maxSocketRetries = typeof config?._maxSocketRetries === 'number' ? config._maxSocketRetries : 2;

    if ((isTransientGatewayStatus || isTransientSocketErr) && isSafeReadRequest && config && (config._socketRetryCount || 0) < maxSocketRetries) {
      config._socketRetryCount = (config._socketRetryCount || 0) + 1;
      const delay = config._socketRetryCount * 1000;
      await new Promise(resolve => setTimeout(resolve, delay));
      return axios({
        ...config,
        httpAgent: noKeepAliveHttpAgent,
        httpsAgent: noKeepAliveHttpsAgent
      });
    }

    return Promise.reject(error);
  }
);
import crypto from 'crypto';
import { createRequire } from 'module';
import {
  readSQLiteJSON,
  writeSQLiteJSON,
  initSQLiteDB,
  getDB,
  upsertActorsForMedia,
  getMediaByActor,
  getActorsByMediaPath,
  removeActorsForMediaPath
} from './sqlite_db';

const _filename = typeof __filename !== 'undefined' ? __filename : process.cwd();
const _dirname = typeof __dirname !== 'undefined' ? __dirname : process.cwd();





// --- In-Memory Cache Implementation ---
class MemoryCache {
  private cache = new Map<string, { data: any, expiry: number }>();
  private sweepInterval: NodeJS.Timeout;

  constructor() {
    this.sweepInterval = setInterval(() => this.sweep(), 60000);
  }

  get(key: string): any | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  clear() { this.cache.clear(); }

  set(key: string, data: any, ttlSeconds: number) {
    this.cache.set(key, {
      data,
      expiry: Date.now() + ttlSeconds * 1000
    });
  }

  delete(key: string) {
    this.cache.delete(key);
  }

  deleteMatching(pattern: RegExp | string) {
    for (const key of Array.from(this.cache.keys())) {
      if (typeof pattern === 'string' ? key.includes(pattern) : pattern.test(key)) {
        this.cache.delete(key);
      }
    }
  }

  private sweep() {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiry) {
        this.cache.delete(key);
      }
    }
  }
}

const apiCache = new MemoryCache();
let globalMetaVersion = Date.now();
function bumpMetaVersion(clearFullCache: boolean = false) {
  globalMetaVersion = Date.now();
  if (clearFullCache) {
    apiCache.clear();
  } else {
    // Only invalidate metadata, search, and carousel caches.
    // KEEP expensive directory listings (/api/fs/list) warm in memory!
    apiCache.deleteMatching(/(api\/meta|api\/jellyfin|api\/fs\/search)/);
  }
}

setOnJellyfinUpdate(() => {
  bumpMetaVersion();
});

function cacheMiddleware(ttlSeconds: number, isPrivate: boolean = true) {
  return (req: any, res: any, next: any) => {
    if (req.method !== 'GET' && req.method !== 'POST') return next();

    // Do not cache if client explicitly asks for refresh
    const forceRefresh = req.body?.refresh === true || req.query?.refresh === 'true' || req.query?.force === 'true';

    const token = req.headers.authorization || '';

    // Create normal body without refresh flags for standard cache key matching
    const normalBody = req.body ? { ...req.body } : {};
    delete normalBody.refresh;
    delete normalBody.force;

    const normalKeyPayload = {
      path: req.originalUrl.replace(/([?&])(force|refresh)=[^&]*&?/g, (m, p1, p2) => p1 === '?' ? '?' : '').replace(/[?&]$/, ''),
      body: normalBody
    };

    let normalKey = `${req.method}_${JSON.stringify(normalKeyPayload)}`;
    if (isPrivate) {
      normalKey += `_${token}`;
    }

    const keyPayload = {
      path: req.originalUrl.replace(/([?&])(force|refresh)=[^&]*&?/g, (m, p1, p2) => p1 === '?' ? '?' : '').replace(/[?&]$/, ''),
      body: req.body
    };
    
    let key = `${req.method}_${JSON.stringify(keyPayload)}`;
    if (isPrivate) {
      key += `_${token}`;
    }

    if (forceRefresh) {
      apiCache.delete(normalKey);
      apiCache.delete(key);
    }

    const cachedData = forceRefresh ? null : apiCache.get(normalKey);
    if (cachedData) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(cachedData);
    }

    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      if (!res.locals?.skipApiCache && res.statusCode >= 200 && res.statusCode < 300 && (!body || body.code !== 401)) {
        apiCache.set(key, body, ttlSeconds);
        apiCache.set(normalKey, body, ttlSeconds);
        res.setHeader('Cache-Control', 'no-store');
      }
      return originalJson(body);
    });

    next();
  };
}
// ----------------------------------------

const app = express();
const isAIStudio = !!process.env.APPLET_ID;
const PORT = isAIStudio ? 3000 : (Number(process.env.SERVER_PORT) || 3000);

const SERVER_BOOT_ID = Date.now().toString();

app.use(cors());
app.use((req, res, next) => {
  res.setHeader('x-server-boot-id', SERVER_BOOT_ID);
  res.setHeader('Access-Control-Expose-Headers', 'x-server-boot-id');
  next();
});
app.use(express.json({ limit: '50mb' })); app.use(express.urlencoded({ extended: true, limit: '50mb' }));

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (res.statusCode >= 400) { // Only log errors and warnings to prevent log spam
      console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms - IP: ${req.ip}`);
    }
  });
  next();
});

app.use((req, res, next) => {
  const token = req.headers.authorization;
  if (token && invalidatedTokens.has(token)) {
      return res.status(401).json({ code: 401, message: 'Session logged out because a new login occurred on another device.' });
  }
  next();
});

app.use(['/api-docs', '/api/docs'], async (req, res, next) => {
  try {
    const swaggerUi = (await import('swagger-ui-express')).default;
    const YAML = (await import('yamljs')).default;
    const swaggerDocument = YAML.load(path.join(process.cwd(), 'openapi.yaml'));
    const handlers = ([] as any[]).concat(swaggerUi.serve, swaggerUi.setup(swaggerDocument));
    let i = 0;
    const executeNext = (err?: any) => {
      if (err) return next(err);
      if (i < handlers.length) {
        handlers[i++](req, res, executeNext);
      } else {
        next();
      }
    };
    executeNext();
  } catch (e) {
    console.error('Failed to serve Swagger UI', e);
    res.status(500).send('API documentation unavailable');
  }
});

const rateLimitCache = new Map<string, { count: number, resetAt: number }>();
const rateLimitMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown') as string;
  const now = Date.now();
  let entry = rateLimitCache.get(ip);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + 60000 };
  }
  entry.count++;
  rateLimitCache.set(ip, entry);
  if (entry.count > 3000) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  next();
};

app.use('/api', rateLimitMiddleware);

// Simple file-based config storage
let appConfig: Record<string, any> = {
  openlistUrl: process.env.OPENLIST_SERVER_URL || 'https://fox.oplist.org',
  basePath: '/home',
  inactivityTimeout: 0,
  announcement: ''
};


const getOpenlistUrl = () => process.env.OPENLIST_SERVER_URL || appConfig.openlistUrl;
const getOpenlistApiKey = () => process.env.OPENLIST_API_KEY;
const getWebdavHost = () => (process.env.WEBDAV_HOST || 'https://zip.shutter.dpdns.org').replace(/\/+$/, '');
const getWebdavUser = () => process.env.WEBDAV_USER || 'admin';
const getWebdavPass = () => process.env.WEBDAV_PASS || 'bento';

const adminRoleCache = new Map<string, { role: number, expiry: number }>();

const authenticatedMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const token = req.headers.authorization;
  if (!token || isValidGuest(token) || token === 'null' || token === 'undefined') {
    return res.status(401).json({ error: 'Unauthorized: User access required' });
  }
  
  const masterApiKey = getOpenlistApiKey();
  if (token === masterApiKey) {
    return next();
  }

  const cached = adminRoleCache.get(token);
  if (cached && Date.now() < cached.expiry) {
    return next();
  }

  try {
    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/me`;
    let response = await axios.get(url, { headers: { Authorization: token } });
    const role = response.data?.data?.role;
    if (response.data?.code === 200 && role !== undefined) {
      adminRoleCache.set(token, { role, expiry: Date.now() + 5 * 60 * 1000 });
      return next();
    }
  } catch (err) {}

  return res.status(403).json({ error: 'Forbidden: Valid account required' });
};

const adminMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const token = req.headers.authorization;
  if (!token || isValidGuest(token) || token === 'null' || token === 'undefined') {
    return res.status(401).json({ error: 'Unauthorized: Admin access required' });
  }
  
  const masterApiKey = getOpenlistApiKey();
  if (token === masterApiKey) {
    return next();
  }

  const cached = adminRoleCache.get(token);
  if (cached && Date.now() < cached.expiry) {
    if (cached.role === 2) return next();
    return res.status(403).json({ error: 'Forbidden: Admin access required' });
  }

  try {
    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/me`;
    let response = await axios.get(url, { headers: { Authorization: token } });
    const role = response.data?.data?.role;
    if (response.data?.code === 200 && role !== undefined) {
      adminRoleCache.set(token, { role, expiry: Date.now() + 5 * 60 * 1000 });
      if (role === 2) return next();
    }
  } catch (err) {}

  return res.status(403).json({ error: 'Forbidden: Admin access required' });
};



function parseMediaName(rawName: string) {
  const baseName = rawName.replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, "");
  let cleanName = baseName;

  // Strip common season/episode patterns so they don't break TMDB search
  const seMatch = cleanName.match(/(?:^|[._\-\s])([sS]\d{1,2}[eE]\d{1,3}|[sS]\d{1,2}[\s\-]*(?:[eE][pP]?)?\s*\d{1,3}|[eE]\d{1,3}(?:-[eE]?\d{1,3})?|[eE][pP]?(?:isode)?\s*\d{1,3}|[sS]eason\s*\d{1,2})(?:[._\-\s]|$)/i);
  if (seMatch && seMatch.index !== undefined && seMatch.index > 0) {
    cleanName = cleanName.substring(0, seMatch.index);
  } else {
    cleanName = cleanName.replace(/(?:^|[._\-\s])([sS]\d{1,2}[eE]\d{1,3}|[sS]\d{1,2}[\s\-]*(?:[eE][pP]?)?\s*\d{1,3}|[eE]\d{1,3}(?:-[eE]?\d{1,3})?|[eE][pP]?(?:isode)?\s*\d{1,3}|[sS]eason\s*\d{1,2})(?:[._\-\s]|$)/gi, " ");
  }

  const yearRegex = /(?:[._\-\s\(\[])(19\d{2}|20\d{2})(?=[._\-\s\)\]]|$)/g;
  let match;
  let lastMatch = null;
  while ((match = yearRegex.exec(cleanName)) !== null) {
    lastMatch = match;
  }
  let year = '';
  if (lastMatch && lastMatch.index > 0) {
    year = lastMatch[1];
    cleanName = cleanName.substring(0, lastMatch.index);
  }
  
  cleanName = cleanName.replace(/[\(\[].*?[\)\]]/g, " ");
  cleanName = cleanName.replace(/\b(720p|1080p|1080i|2160p|4k|8k|webdl|web-dl|webrip|hdrip|bluray|x264|x265|hevc|aac|dts|hdtv|remux)\b/gi, " ");
  cleanName = cleanName.replace(/[._\-\s]+/g, " ").trim();
  
  if (!cleanName) {
      cleanName = baseName.trim();
  }
  if (!cleanName) {
      cleanName = "Unknown";
  }
  
  return { cleanName, year };
}

function isExactSearchMatch(queryStr: string, rawName: string, cleanName?: string, tmdbTitle?: string | null): boolean {
  if (!queryStr) return false;
  const clean = (s: string) => String(s || '').toLowerCase().trim();
  const toWords = (s: string) => clean(s).replace(/[^a-z0-9]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const toCompact = (s: string) => clean(s).replace(/[^a-z0-9]/gi, '');

  const qRaw = clean(queryStr);
  const qWords = toWords(queryStr);
  const qCompact = toCompact(queryStr);

  if (!qCompact) return false;

  const targets = [rawName, cleanName, tmdbTitle].filter(Boolean) as string[];

  for (const target of targets) {
    const tRaw = clean(target);
    const tWords = toWords(target);
    const tCompact = toCompact(target);

    // 1. Literal substring match
    if (tRaw.includes(qRaw)) return true;

    // 2. Space-delimited word match
    if (tWords.includes(qWords)) return true;

    // 3. Compact match for compound / hyphenated phrases
    if (qCompact.length >= 4 && tCompact.includes(qCompact)) {
      return true;
    }
  }

  return false;
}

async function saveConfig() {
  await writeSQLiteJSON('config', appConfig);
}

// Simple JSON DB for TMDB corrections
// Advanced debouncers to prevent massive CPU spikes and event loop blocking 
// when stringifying huge JSON objects repeatedly during library syncs.
const createDebouncer = (saveFn: () => Promise<void>, waitMs = 5000) => {
  let timeout: NodeJS.Timeout | null = null;
  let promiseResolve: ((value: void) => void) | null = null;
  return () => {
    if (!promiseResolve) {
      // First call in a new batch, start tracking
      promiseResolve = () => {}; 
    }
    if (timeout) clearTimeout(timeout);
    
    timeout = setTimeout(() => {
      timeout = null;
      promiseResolve = null;
      saveFn().catch(err => console.error("Debounced save error:", err));
    }, waitMs);
    
    return Promise.resolve(); // Return immediately, it saves in the background
  };
};

let tmdbCache: Record<string, any> = {};

async function saveDbImmediate() {
  // Purge massive TMDB API data, ONLY save metadata corrections
  const overridesOnly: Record<string, any> = {};
  for (const k of Object.keys(tmdbCache)) {
    if (tmdbCache[k] && tmdbCache[k]._overridden) {
      overridesOnly[k] = tmdbCache[k];
    }
  }
  await writeSQLiteJSON('db', overridesOnly);
}

const saveDb = createDebouncer(async () => {
  await saveDbImmediate();
});

// TV Seasons persistence cache
let tmdbSeasonCache: Record<string, any> = {};
const saveSeasonCache = createDebouncer(async () => {
  // Disabled to save DB space
});

// Actor filmography persistence cache
// Actor caching removed
async function preCacheActorFilmographyMetadata(matchedList: any[], tmdbKey: string) { return; }

// Re-sync saved actor filmographies when new library items are added to the app
async function syncAllActorsWithNewLibraryItems() { return; }

function isGenericCategoryRoot(p: string): boolean {
  if (!p) return true;
  const clean = p.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  const genericRoots = new Set([
    'home',
    'home/movies',
    'home/series',
    'home/anime',
    'home/kdrama',
    'home/adrama',
    'home/tv',
    'home/shows',
    'home/show',
    'home/korean_drama',
    'home/asian_drama',
    'home/cartoon',
    'home/animation',
    'movies',
    'series',
    'anime',
    'kdrama',
    'adrama',
    'tv',
    'shows',
    'show'
  ]);
  if (genericRoots.has(clean)) return true;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 1) return true;
  if (parts.length === 2 && parts[0] === 'home' && ['movies', 'series', 'anime', 'kdrama', 'adrama', 'tv', 'shows', 'show', 'cartoon', 'animation', 'korean_drama', 'asian_drama'].includes(parts[1])) {
    return true;
  }
  return false;
}

function normalizeItemPath(p: string | null | undefined): string {
  if (!p || typeof p !== 'string') return '';
  try {
    let clean = decodeURIComponent(p).replace(/\\/g, '/').trim();
    clean = clean.replace(/^\/+|\/+$/g, '');
    clean = clean.replace(/^home\//i, '');
    return clean.toLowerCase();
  } catch (e) {
    let clean = p.replace(/\\/g, '/').trim();
    clean = clean.replace(/^\/+|\/+$/g, '');
    clean = clean.replace(/^home\//i, '');
    return clean.toLowerCase();
  }
}

function findOverriddenKeyInCache(
  cache: Record<string, any>,
  type: string,
  cleanQuery: string,
  year?: string | number,
  itemPath?: string
): string | null {
  if (!cleanQuery && !itemPath && !year) return null;
  const rawType = (type || '').toUpperCase().trim();
  const cleanYearStr = year ? String(year).trim() : null;

  // 1. EXACT PATH MATCH (HIGHEST PRIORITY - Strictly unique per Openlist item)
  if (itemPath && !isGenericCategoryRoot(itemPath)) {
    const normPath = normalizeItemPath(itemPath);
    if (normPath) {
      const pathCandidates = [
        `path-${normPath}`,
        `path-/${normPath}`,
        `path-home/${normPath}`,
        `path-/home/${normPath}`
      ];
      const rawClean = itemPath.replace(/^\/+/, '').replace(/\/+$/, '');
      const rawCleanNoHome = rawClean.replace(/^home\//i, '');
      pathCandidates.push(
        `path-${rawClean}`,
        `path-/${rawClean}`,
        `path-${rawCleanNoHome}`,
        `path-/${rawCleanNoHome}`,
        `path-home/${rawCleanNoHome}`,
        `path-/home/${rawCleanNoHome}`
      );

      for (const p of pathCandidates) {
        if (cache[p]?._overridden) return p;
      }

      // Check if any overridden item in cache explicitly matches this normalized path
      for (const [k, entry] of Object.entries(cache)) {
        if (entry?._overridden) {
          const entryNorm = entry._normalizedPath || (entry._overriddenPath ? normalizeItemPath(entry._overriddenPath) : null);
          if (entryNorm && entryNorm === normPath) {
            return k;
          }
        }
      }
    }
  }

  // 2. TITLE-BASED OVERRIDE LOOKUP
  // Strict Isolation Rules:
  // - If the candidate override was saved for a specific path (_normalizedPath), and the caller has a path that differs, REJECT!
  // - Category must strictly match (KDRAMA only matches KDRAMA; SERIES only matches SERIES). Never cross-match between separate categories!
  const baseQuery = (cleanQuery || '').toLowerCase().trim();
  const parsed = parseMediaName(baseQuery);
  const queryCandidates = Array.from(new Set([
    baseQuery,
    (parsed.cleanName || '').toLowerCase().trim()
  ].filter(Boolean)));

  const callerNormPath = itemPath ? normalizeItemPath(itemPath) : null;
  const isTvType = ['SERIES', 'TV', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(rawType);
  const typesToCheck = rawType ? [rawType] : (isTvType ? ['TV'] : ['MOVIE']);

  if (cleanYearStr && queryCandidates.length > 0) {
    for (const q of queryCandidates) {
      for (const t of typesToCheck) {
        if (!t) continue;
        const cacheKey = `${t}-${q}-${cleanYearStr}`;
        const candidate = cache[cacheKey];
        if (candidate?._overridden) {
          const candidateNorm = candidate._normalizedPath || (candidate._overriddenPath ? normalizeItemPath(candidate._overriddenPath) : null);
          if (candidateNorm && callerNormPath && candidateNorm !== callerNormPath) {
            continue; // Overridden for a different item path - strictly reject
          }
          const candYear = (candidate.release_date || candidate.first_air_date || '').substring(0, 4);
          if (!candYear || candYear === cleanYearStr) {
            return cacheKey;
          }
        }
      }
    }
  }

  if (queryCandidates.length > 0) {
    for (const q of queryCandidates) {
      for (const t of typesToCheck) {
        if (!t) continue;
        const baseKey = `${t}-${q}`;
        const candidate = cache[baseKey];
        if (candidate?._overridden) {
          const candidateNorm = candidate._normalizedPath || (candidate._overriddenPath ? normalizeItemPath(candidate._overriddenPath) : null);
          if (candidateNorm && callerNormPath && candidateNorm !== callerNormPath) {
            continue; // Overridden for a different item path - strictly reject
          }
          return baseKey;
        }
      }
    }
  }

  return null;
}


// Library Index Cache for fast genre searching
let libraryIndex: any[] = [];
let libraryIndexLastUpdated = 0;


async function saveLibraryIndex() {
  // disabled library_index DB save


}
let libraryFetchPromise: Promise<any[]> | null = null;

async function fetchOpenlistDirectoryAll(openlistUrl: string, dirPath: string, token: string): Promise<any[]> {
  try {
    const subRes = await axios.post(
      `${openlistUrl}/api/fs/list`,
      { path: dirPath, password: "", page: 1, per_page: 0 },
      { headers: { Authorization: token }, timeout: 12000, _maxSocketRetries: 0 } as any
    );
    if (subRes.data?.code === 200 && Array.isArray(subRes.data?.data?.content)) {
      return subRes.data.data.content;
    }
  } catch (err: any) {
    // Fall back immediately to smaller paginated requests when full-directory fetch triggers 502/504/timeout
    const status = err?.response?.status;
    const isGatewayOrTimeout = !status || status === 502 || status === 503 || status === 504 || String(err?.message || '').toLowerCase().includes('timeout');
    if (!isGatewayOrTimeout) throw err;
  }

  const collected: any[] = [];
  const PER_PAGE = 250;
  let page = 1;
  while (true) {
    const pageRes = await axios.post(
      `${openlistUrl}/api/fs/list`,
      { path: dirPath, password: "", page, per_page: PER_PAGE },
      { headers: { Authorization: token }, timeout: 25000 }
    );
    if (pageRes.data?.code !== 200) break;
    const content = pageRes.data?.data?.content || [];
    collected.push(...content);
    const total = Number(pageRes.data?.data?.total || 0);
    if (content.length < PER_PAGE || (total > 0 && collected.length >= total) || page >= 50) {
      break;
    }
    page++;
  }
  return collected;
}

async function getLibraryIndex(token: string, forceRefresh = false) {
   if (!forceRefresh && libraryIndex.length > 0 && (Date.now() - libraryIndexLastUpdated < 15 * 60 * 1000)) {
       return libraryIndex;
   }
   if (libraryFetchPromise && !forceRefresh) {
       return libraryFetchPromise;
   }

   const openlistUrl = getOpenlistUrl().replace(/\/$/, '');
   if (!token || !openlistUrl) {
       return libraryIndex;
   }

   libraryFetchPromise = (async () => {
       try {
            const res = await axios.post(
                `${openlistUrl}/api/fs/list`,
                { path: appConfig.basePath, password: "", page: 1, per_page: 0 },
                { headers: { Authorization: token }, timeout: 25000 }
            );
            if (res.data?.code !== 200) return libraryIndex;
            const dirs: string[] = (res.data.data?.content || []).filter((c: any) => c.is_dir).map((c: any) => c.name);
            
            const catData: Array<{ name: string; items: any[]; failed?: boolean }> = [];
            const BATCH_SIZE = 2;
            for (let i = 0; i < dirs.length; i += BATCH_SIZE) {
                const batch = dirs.slice(i, i + BATCH_SIZE);
                const batchResults = await Promise.all(batch.map(async (dir: string) => {
                    try {
                        const items = await fetchOpenlistDirectoryAll(openlistUrl, `${appConfig.basePath}/${dir}`, token);
                        return { name: dir, items };
                    } catch (e: any) {
                        console.warn(`[Library Index] Keeping cached items for "${dir}" after upstream failure: ${e?.message || e}`);
                        return { name: dir, items: [], failed: true };
                    }
                }));
                catData.push(...batchResults);
            }
            
            let allItems: any[] = [];
            for (const c of catData) {
                if (c.failed) {
                    const prevCatItems = libraryIndex.filter((item: any) => item.category === c.name);
                    allItems.push(...prevCatItems);
                    continue;
                }
                for (const item of c.items) {
                    const { cleanName, year } = parseMediaName(item.name);
                    const openlistPath = item.path || `${appConfig.basePath}/${c.name}/${item.name}`;
                    allItems.push({ ...item, category: c.name, cleanName, year, openlist_path: openlistPath });
                }
            }
            
            if (allItems.length > 0) {
                libraryIndex = allItems;
                libraryIndexLastUpdated = Date.now();
                saveLibraryIndex();
                syncAllActorsWithNewLibraryItems().catch(err => console.warn('Error syncing actors on library update:', err?.message || err));
            }
       } catch(e: any) {
           console.warn(`[Library Index] Failed to refresh library index (${e?.message || 'unknown error'}); keeping ${libraryIndex.length} cached items.`);
       } finally {
           libraryFetchPromise = null;
       }
       return libraryIndex;
   })();
   return libraryFetchPromise;
}


// Recommendations storage

async function loadUserRecommendations(user: string) {
  const userKey = (user || 'guest').toLowerCase().trim();
  return (await readSQLiteJSON(`recommendations_${userKey}`)) || [];
}

async function saveUserRecommendations(user: string, list: any[]) {
  const userKey = (user || 'guest').toLowerCase().trim();
  await writeSQLiteJSON(`recommendations_${userKey}`, list);
}

// Watchlists storage helpers
function normalizeWatchlistPath(p: string | null | undefined): string {
  if (!p || typeof p !== 'string') return '';
  try {
    p = decodeURIComponent(p);
  } catch {}
  return p
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^home\//i, '')
    .toLowerCase()
    .trim();
}

function cleanWatchlistTitle(name: string | null | undefined): string {
  if (!name || typeof name !== 'string') return '';
  try {
    name = decodeURIComponent(name);
  } catch {}
  return name
    .replace(/\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|ts|m2ts)$/i, '')
    .replace(/[._\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
}

function isWatchlistMatch(a: any, b: any): boolean {
  if (!a || !b) return false;

  // 1. Match by TMDb ID if present on both: if both have TMDb IDs, they match IF AND ONLY IF their IDs match
  const aTmdbId = a.tmdbData?.id || a.tmdb?.id || a.item?.tmdbData?.id || a.item?.tmdb?.id || a.id;
  const bTmdbId = b.tmdbData?.id || b.tmdb?.id || b.item?.tmdbData?.id || b.item?.tmdb?.id || b.id;
  if (aTmdbId && bTmdbId) {
    return String(aTmdbId) === String(bTmdbId);
  }

  const aName = a.item?.name || a.name || '';
  const bName = b.item?.name || b.name || '';

  // Strict year mismatch safeguard: If release years differ by more than 1 year, they are different movies
  const aYear = String((a.tmdbData?.release_date || a.tmdbData?.first_air_date || a.item?.year || parseMediaName(aName).year || '')).substring(0, 4);
  const bYear = String((b.tmdbData?.release_date || b.tmdbData?.first_air_date || b.item?.year || parseMediaName(bName).year || '')).substring(0, 4);
  if (aYear && bYear && /^\d{4}$/.test(aYear) && /^\d{4}$/.test(bYear)) {
    if (Math.abs(Number(aYear) - Number(bYear)) > 1) {
      return false;
    }
  }

  const aParent = a.parentPath || a.item?.parent || a.parent || '';
  const aRawPath = a.item?.path || a.path || (aParent ? `${aParent}/${aName}` : aName);
  const aNormPath = normalizeWatchlistPath(aRawPath);

  const bParent = b.parentPath || b.item?.parent || b.parent || '';
  const bRawPath = b.item?.path || b.path || (bParent ? `${bParent}/${bName}` : bName);
  const bNormPath = normalizeWatchlistPath(bRawPath);

  // 2. Full normalized path exact match
  if (aNormPath && bNormPath && aNormPath === bNormPath) {
    return true;
  }

  // 3. Suffix path match (e.g. movies/animals.2026 vs home/movies/animals.2026)
  if (aNormPath && bNormPath) {
    if (aNormPath.endsWith('/' + bNormPath) || bNormPath.endsWith('/' + aNormPath)) {
      return true;
    }
  }

  // 4. File / folder title matching
  if (aName && bName) {
    const aClean = cleanWatchlistTitle(aName);
    const bClean = cleanWatchlistTitle(bName);

    if (aClean && bClean && aClean === bClean) {
      const aNormParent = normalizeWatchlistPath(aParent);
      const bNormParent = normalizeWatchlistPath(bParent);
      if (!aNormParent || !bNormParent) {
        return true;
      }
      if (aNormParent === bNormParent || aNormParent.endsWith(bNormParent) || bNormParent.endsWith(aNormParent)) {
        return true;
      }
    }
  }

  // 5. Raw name exact match (case-insensitive)
  if (aName && bName && aName.toLowerCase().trim() === bName.toLowerCase().trim()) {
    const aNormParent = normalizeWatchlistPath(aParent);
    const bNormParent = normalizeWatchlistPath(bParent);
    if (!aNormParent || !bNormParent || aNormParent === bNormParent) {
      return true;
    }
  }

  return false;
}

function isWatchlistedEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;

  // Explicit unmark / removal flags
  if (entry.watchlisted === false) return false;
  if (entry.isWatchlisted === false) return false;
  if (entry.inWatchlist === false) return false;
  if (entry.unmarked === true) return false;
  if (entry.removed === true) return false;
  if (entry.deleted === true) return false;
  if (entry.status === 'unmarked' || entry.status === 'removed' || entry.status === 'deleted') return false;

  // Check nested item if present
  if (entry.item && typeof entry.item === 'object') {
    if (entry.item.watchlisted === false) return false;
    if (entry.item.isWatchlisted === false) return false;
    if (entry.item.inWatchlist === false) return false;
    if (entry.item.unmarked === true) return false;
    if (entry.item.removed === true) return false;
    if (entry.item.deleted === true) return false;
  }

  // Must have some valid identifier
  const name = entry.item?.name || entry.name;
  const itemPath = entry.item?.path || entry.path || entry.parentPath;
  const tmdbId = entry.tmdbData?.id || entry.tmdb?.id || entry.item?.tmdbData?.id || entry.item?.tmdb?.id;
  if (!name && !itemPath && !tmdbId) return false;

  return true;
}

// Watchlists storage
async function loadUserWatchlist(user: string) {
  const userKey = (user || 'guest').toLowerCase().trim();
  let dbData = await readSQLiteJSON(`watchlist_${userKey}`);
  let list: any[] = [];
  if (dbData && Array.isArray(dbData)) {
    list = dbData;
  } else {
    const filePaths = [
      path.join(process.cwd(), 'data', 'watchlists', `${userKey}.json`),
      path.join(process.cwd(), 'watchlists', `${userKey}.json`)
    ];
    for (const fp of filePaths) {
      if (fs.existsSync(fp)) {
        try {
          const raw = fs.readFileSync(fp, 'utf8').trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              list = parsed;
              break;
            }
          }
        } catch(e) {}
      }
    }
  }

  let modified = false;
  const baseTime = Date.now();
  const cleaned: any[] = [];

  for (let idx = 0; idx < list.length; idx++) {
    const entry = list[idx];
    if (!isWatchlistedEntry(entry)) {
      modified = true;
      continue;
    }

    // Ensure TMDb data is preserved and synchronized on both entry and entry.item
    const entryTmdb = entry.tmdbData || entry.item?.tmdbData || entry.tmdb || entry.item?.tmdb;
    if (entryTmdb) {
      entry.tmdbData = entryTmdb;
      if (entry.item && typeof entry.item === 'object') {
        entry.item.tmdbData = entryTmdb;
      }
    }

    if (!entry.addedAt && !entry.timestamp) {
      entry.addedAt = baseTime - (list.length - idx) * 3600000;
      modified = true;
    }

    // Check for duplicate already in cleaned
    const existingIdx = cleaned.findIndex(c => isWatchlistMatch(c, entry));
    if (existingIdx >= 0) {
      modified = true;
      const bestTmdb = entry.tmdbData || cleaned[existingIdx].tmdbData;
      cleaned[existingIdx] = {
        ...cleaned[existingIdx],
        ...entry,
        tmdbData: bestTmdb,
        item: {
          ...(cleaned[existingIdx].item || {}),
          ...(entry.item || {}),
          tmdbData: bestTmdb
        },
        addedAt: cleaned[existingIdx].addedAt || entry.addedAt || Date.now()
      };
    } else {
      cleaned.push(entry);
    }
  }

  if (modified || cleaned.length !== list.length) {
    await writeSQLiteJSON(`watchlist_${userKey}`, cleaned);
    try {
      const dataDir = path.join(process.cwd(), 'data', 'watchlists');
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, `${userKey}.json`), JSON.stringify(cleaned, null, 2), 'utf8');

      const legacyDir = path.join(process.cwd(), 'watchlists');
      if (!fs.existsSync(legacyDir)) fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, `${userKey}.json`), JSON.stringify(cleaned, null, 2), 'utf8');
    } catch(e) {}
  }

  return cleaned;
}

async function saveUserWatchlist(user: string, list: any[]) {
  const userKey = (user || 'guest').toLowerCase().trim();
  const cleaned: any[] = [];

  for (const entry of list) {
    if (!isWatchlistedEntry(entry)) continue;

    const entryTmdb = entry.tmdbData || entry.item?.tmdbData || entry.tmdb || entry.item?.tmdb;
    if (entryTmdb) {
      entry.tmdbData = entryTmdb;
      if (entry.item && typeof entry.item === 'object') {
        entry.item.tmdbData = entryTmdb;
      }
    }

    const existingIdx = cleaned.findIndex(c => isWatchlistMatch(c, entry));
    if (existingIdx >= 0) {
      const bestTmdb = entry.tmdbData || cleaned[existingIdx].tmdbData;
      cleaned[existingIdx] = {
        ...cleaned[existingIdx],
        ...entry,
        tmdbData: bestTmdb,
        item: {
          ...(cleaned[existingIdx].item || {}),
          ...(entry.item || {}),
          tmdbData: bestTmdb
        },
        addedAt: cleaned[existingIdx].addedAt || entry.addedAt || Date.now()
      };
    } else {
      cleaned.push(entry);
    }
  }

  await writeSQLiteJSON(`watchlist_${userKey}`, cleaned);

  try {
    const dataDir = path.join(process.cwd(), 'data', 'watchlists');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, `${userKey}.json`), JSON.stringify(cleaned, null, 2), 'utf8');

    const legacyDir = path.join(process.cwd(), 'watchlists');
    if (!fs.existsSync(legacyDir)) fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, `${userKey}.json`), JSON.stringify(cleaned, null, 2), 'utf8');
  } catch(e) {}

  return cleaned;
}

// Watched storage
async function loadUserWatched(user: string) {
  const userKey = (user || 'guest').toLowerCase().trim();
  const dbData = await readSQLiteJSON(`watched_${userKey}`);
  if (dbData && Array.isArray(dbData)) return dbData;

  const filePaths = [
    path.join(process.cwd(), 'data', 'watched', `${userKey}.json`),
    path.join(process.cwd(), 'watched', `${userKey}.json`)
  ];
  for (const fp of filePaths) {
    if (fs.existsSync(fp)) {
      try {
        const raw = fs.readFileSync(fp, 'utf8').trim();
        if (raw) {
          const list = JSON.parse(raw);
          if (Array.isArray(list)) {
            await writeSQLiteJSON(`watched_${userKey}`, list);
            return list;
          }
        }
      } catch(e) {}
    }
  }

  return [];
}

async function saveUserWatched(user: string, list: any[]) {
  const userKey = (user || 'guest').toLowerCase().trim();
  await writeSQLiteJSON(`watched_${userKey}`, list);

  try {
    const dataDir = path.join(process.cwd(), 'data', 'watched');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, `${userKey}.json`), JSON.stringify(list, null, 2), 'utf8');

    const legacyDir = path.join(process.cwd(), 'watched');
    if (!fs.existsSync(legacyDir)) fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, `${userKey}.json`), JSON.stringify(list, null, 2), 'utf8');
  } catch(e) {}
}

// Downloads Tracking Storage
let downloadTracker: Record<string, {
  title: string;
  category?: string;
  count: number;
  lastDownloaded: number;
  lastUser?: string;
}> = {};

app.post('/api/downloads/track', async (req, res) => {
  try {
    const userHeader = req.headers['x-user'];
    const username = Array.isArray(userHeader) 
      ? userHeader[0] 
      : (typeof userHeader === 'string' && userHeader ? userHeader : 'Guest');

    let { title, category, isShow, fileName, count } = req.body;
    const addCount = typeof count === 'number' && count > 0 ? count : 1;

    let rawTitle = (title || fileName || '').trim();
    if (!rawTitle) {
      return res.status(400).json({ error: 'Title or fileName required' });
    }

    const catUpper = (category || '').toUpperCase();
    const isShowCategory = isShow || ['SERIES', 'TV', 'ANIME', 'KDRAMA', 'ADRAMA', 'SHOWS'].some(c => catUpper.includes(c));

    let cleanTitle = rawTitle;

    if (isShowCategory) {
      // Remove episode numbers / seasons / extensions to keep ONLY the Show Title
      cleanTitle = cleanTitle
        .replace(/\b(s\d+e\d+|s\d+|\d+x\d+|season\s*\d+|episode\s*\d+|ep\s*\d+).*/i, '')
        .replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, '')
        .replace(/[._-]/g, ' ')
        .trim();
    } else {
      cleanTitle = cleanTitle
        .replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, '')
        .replace(/[._-]/g, ' ')
        .trim();
    }

    if (!cleanTitle) {
      cleanTitle = rawTitle;
    }

    const key = cleanTitle.toLowerCase();

    if (!downloadTracker[key]) {
      downloadTracker[key] = {
        title: cleanTitle,
        category: category || (isShowCategory ? 'SHOW' : 'MOVIE'),
        count: addCount,
        lastDownloaded: Date.now(),
        lastUser: username
      };
    } else {
      downloadTracker[key].count += addCount;
      downloadTracker[key].lastDownloaded = Date.now();
      downloadTracker[key].lastUser = username;
      if (cleanTitle.length > 0 && cleanTitle.toLowerCase() === key && downloadTracker[key].title !== cleanTitle) {
        downloadTracker[key].title = cleanTitle;
      }
    }

    // disabled download tracker DB save

    res.json({ success: true, item: downloadTracker[key] });
  } catch (err: any) {
    console.error('Error tracking download:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


function parseAssTimestamp(ts: string): string {
  const clean = ts.trim();
  const match = clean.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!match) return '00:00:00.000';
  const hours = match[1].padStart(2, '0');
  const minutes = match[2];
  const seconds = match[3];
  let ms = match[4] || '000';
  if (ms.length === 1) ms = ms + '00';
  else if (ms.length === 2) ms = ms + '0';
  else if (ms.length > 3) ms = ms.slice(0, 3);
  return `${hours}:${minutes}:${seconds}.${ms}`;
}

function parseAssToVtt(assContent: string): string {
  const lines = assContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let inEvents = false;
  let formatFields: string[] = [];
  const cues: Array<{ start: string; end: string; text: string; rawStart: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;

    if (rawLine.startsWith('[')) {
      inEvents = rawLine.toLowerCase() === '[events]';
      continue;
    }

    if (inEvents && rawLine.toLowerCase().startsWith('format:')) {
      formatFields = rawLine
        .substring(7)
        .split(',')
        .map(f => f.trim().toLowerCase());
      continue;
    }

    if (inEvents && rawLine.toLowerCase().startsWith('dialogue:')) {
      const colonIdx = rawLine.indexOf(':');
      const rest = rawLine.substring(colonIdx + 1).trim();

      const fieldCount = formatFields.length > 0 ? formatFields.length : 10;
      const parts: string[] = [];
      let current = '';
      let commaCount = 0;

      for (let c = 0; c < rest.length; c++) {
        if (rest[c] === ',' && commaCount < fieldCount - 1) {
          parts.push(current.trim());
          current = '';
          commaCount++;
        } else {
          current += rest[c];
        }
      }
      parts.push(current.trim());

      let startStr = '';
      let endStr = '';
      let textStr = '';
      let styleStr = '';

      if (formatFields.length > 0) {
        const startIdx = formatFields.indexOf('start');
        const endIdx = formatFields.indexOf('end');
        const textIdx = formatFields.indexOf('text');
        const styleIdx = formatFields.indexOf('style');

        startStr = startIdx !== -1 && parts[startIdx] ? parts[startIdx] : parts[1] || '';
        endStr = endIdx !== -1 && parts[endIdx] ? parts[endIdx] : parts[2] || '';
        textStr = textIdx !== -1 && parts[textIdx] !== undefined ? parts[textIdx] : parts[parts.length - 1] || '';
        styleStr = styleIdx !== -1 && parts[styleIdx] ? parts[styleIdx] : parts[3] || '';
      } else {
        startStr = parts[1] || '';
        endStr = parts[2] || '';
        textStr = parts[parts.length - 1] || '';
        styleStr = parts[3] || '';
      }

      if (!startStr || !endStr || !textStr) continue;

      // Filter out wyzie/ad promotion cues
      if (/store\.wyzie\.io|wyzie\.io/i.test(textStr)) {
        continue;
      }

      let cleanedText = textStr
        .replace(/\\N/gi, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\h/g, ' ')
        .replace(/\{\\i1\}/gi, '<i>')
        .replace(/\{\\i0\}/gi, '</i>')
        .replace(/\{\\b1\}/gi, '<b>')
        .replace(/\{\\b0\}/gi, '</b>')
        .replace(/\{\\u1\}/gi, '<u>')
        .replace(/\{\\u0\}/gi, '</u>')
        .replace(/\{[^}]+\}/g, '')
        .trim();

      if (!cleanedText) continue;

      if (styleStr.toLowerCase().includes('italic') && !cleanedText.startsWith('<i>')) {
        cleanedText = `<i>${cleanedText}</i>`;
      }

      const vttStart = parseAssTimestamp(startStr);
      const vttEnd = parseAssTimestamp(endStr);

      if (vttStart === vttEnd) continue;

      const [h, m, restS] = vttStart.split(':');
      const [s, ms] = restS.split('.');
      const startMs = (+h * 3600 + +m * 60 + +s) * 1000 + +ms;

      cues.push({
        start: vttStart,
        end: vttEnd,
        text: cleanedText,
        rawStart: startMs
      });
    }
  }

  cues.sort((a, b) => a.rawStart - b.rawStart);

  let output = 'WEBVTT\n\n';
  cues.forEach((cue, index) => {
    output += `${index + 1}\n${cue.start} --> ${cue.end}\n${cue.text}\n\n`;
  });

  return output.trim() + '\n';
}

function convertSrtToVtt(srtText: string): string {
  const normalized = srtText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(
      /(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{1,3})/g,
      (_match, sH, sM, sS, sMs, eH, eM, eS, eMs) => {
        const startH = (sH || '00').padStart(2, '0');
        const startMs = (sMs || '000').padEnd(3, '0').slice(0, 3);
        const endH = (eH || '00').padStart(2, '0');
        const endMs = (eMs || '000').padEnd(3, '0').slice(0, 3);
        return `${startH}:${sM}:${sS}.${startMs} --> ${endH}:${eM}:${eS}.${endMs}`;
      }
    )
    .replace(/\\h/g, ' ')
    .replace(/\\N/gi, '\n')
    .replace(/\{[^}]+\}/g, '');

  // Filter out promotional and ad cues
  const blocks = normalized.split(/\n\s*\n/);
  const cleanBlocks = blocks.filter(b => !/store\.wyzie\.io|wyzie\.io/i.test(b));

  return `WEBVTT\n\n${cleanBlocks.join('\n\n')}`.trim() + '\n';
}

function convertSubtitlesToVtt(rawText: string): string {
  if (!rawText || !rawText.trim()) {
    return 'WEBVTT\n\n';
  }

  // Strip BOM
  let text = rawText.replace(/^\uFEFF/, '').trim();

  // 1. Detect ASS/SSA format (even if WEBVTT was erroneously prepended)
  if (
    text.includes('[Script Info]') ||
    text.includes('[V4+ Styles]') ||
    text.includes('[Events]') ||
    /^\s*Dialogue:\s*/m.test(text)
  ) {
    return parseAssToVtt(text);
  }

  // 2. Check if it's already compliant WebVTT (starts with WEBVTT)
  if (text.startsWith('WEBVTT')) {
    const blocks = text.split(/\n\s*\n/);
    const cleanBlocks = blocks.filter(b => !/store\.wyzie\.io|wyzie\.io/i.test(b));
    return cleanBlocks.join('\n\n')
      .replace(/\\h/g, ' ')
      .replace(/\\N/gi, '\n')
      .replace(/\{[^}]+\}/g, '')
      .trim() + '\n';
  }

  // 3. Otherwise treat as SRT or generic cue-based format
  return convertSrtToVtt(text);
}

// Shifts all WebVTT cue timestamps by offset (in seconds) so subtitles stay in perfect sync when seeking
function shiftVttBlocks(vtt: string, offset: number): string {
  if (!offset || isNaN(offset) || offset === 0) return vtt;

  const timeRegex = /(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})\s+-->\s+(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})(.*)/;
  function parseSec(h?: string, m?: string, s?: string, ms?: string) {
    return (h ? parseInt(h, 10) : 0) * 3600 + (m ? parseInt(m, 10) : 0) * 60 + (s ? parseInt(s, 10) : 0) + (ms ? parseInt(ms, 10) : 0) / 1000;
  }
  function formatSec(t: number) {
    if (t < 0) t = 0;
    const totalMs = Math.round(t * 1000);
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
  }

  const rawBlocks = vtt.trim().split(/\r?\n\s*\r?\n/);
  const outBlocks: string[] = [];

  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i].trim();
    if (!block) continue;
    if (i === 0 && block.startsWith('WEBVTT')) {
      outBlocks.push(block);
      continue;
    }
    if (block.startsWith('NOTE') || block.startsWith('STYLE') || block.startsWith('REGION')) {
      outBlocks.push(block);
      continue;
    }

    const lines = block.split(/\r?\n/);
    const timeLineIdx = lines.findIndex(l => timeRegex.test(l));
    if (timeLineIdx === -1) {
      outBlocks.push(block);
      continue;
    }

    const timeLine = lines[timeLineIdx];
    const match = timeLine.match(timeRegex);
    if (!match) continue;

    const startSec = parseSec(match[1], match[2], match[3], match[4]);
    const endSec = parseSec(match[5], match[6], match[7], match[8]);
    const settings = match[9] || '';

    const newStart = startSec - offset;
    const newEnd = endSec - offset;

    // Retain cue if it has active presentation after the seek timestamp
    if (newEnd > 0) {
      lines[timeLineIdx] = `${formatSec(Math.max(0, newStart))} --> ${formatSec(newEnd)}${settings}`;
      outBlocks.push(lines.join('\n'));
    }
  }

  return outBlocks.join('\n\n') + '\n';
}

// --- SUBTITLE MATCHING LOGIC (Wyzie API) ---
function detectSourceTag(filename: string): 'WEBRIP' | 'WEB-DL' | 'BLURAY' | null {
  const clean = String(filename || '').toLowerCase();
  if (/web[-._]?rip/i.test(clean)) return 'WEBRIP';
  if (/web[-._]?dl|webdl|\bweb\b/i.test(clean)) return 'WEB-DL';
  if (/blu[-._]?ray|bluray|bd[-._]?rip|bdrip|br[-._]?rip|brrip|uhd[-._]?rip/i.test(clean)) return 'BLURAY';
  return null;
}

function findBestEnglishSubtitle(subtitles: any[], filename: string): any | null {
  if (!Array.isArray(subtitles) || subtitles.length === 0) return null;

  // 1. Filter for English subtitles
  const englishSubs = subtitles.filter(s => {
    const lang = String(s.language || '').toLowerCase().trim();
    const disp = String(s.display || '').toLowerCase().trim();
    return lang === 'en' || lang.startsWith('en') || disp.includes('english');
  });

  const candidates = englishSubs.length > 0 ? englishSubs : subtitles;
  const targetTag = detectSourceTag(filename);

  const scored = candidates.map(sub => {
    let score = 0;
    const allText = [
      sub.origin || '',
      sub.release || '',
      Array.isArray(sub.releases) ? sub.releases.join(' ') : '',
      sub.fileName || ''
    ].join(' ').toLowerCase();

    // Tag matching: WEB-DL, BLURAY, WEBRIP based on openlist filename tag
    if (targetTag === 'WEBRIP') {
      if (/web[-._]?rip/i.test(allText)) {
        score += 150;
      } else if (/web[-._]?dl|webdl|\bweb\b/i.test(allText) || (sub.origin && /web/i.test(sub.origin))) {
        score += 50;
      }
    } else if (targetTag === 'WEB-DL') {
      if (/web[-._]?dl|webdl/i.test(allText)) {
        score += 150;
      } else if (sub.origin && /web/i.test(sub.origin)) {
        score += 80;
      } else if (/web[-._]?rip/i.test(allText)) {
        score += 50;
      }
    } else if (targetTag === 'BLURAY') {
      if (/blu[-._]?ray|bluray|bd[-._]?rip|bdrip|br[-._]?rip|brrip/i.test(allText) || (sub.origin && /bluray/i.test(sub.origin))) {
        score += 150;
      }
    }

    // Resolution bonus
    const resMatch = filename.match(/\b(2160p|4k|1080p|720p|480p)\b/i);
    if (resMatch) {
      const resVal = resMatch[1].toLowerCase();
      if (allText.includes(resVal)) score += 30;
    }

    // Codec bonus
    const codecMatch = filename.match(/\b(x264|h264|x265|h265|hevc|av1)\b/i);
    if (codecMatch) {
      const codecVal = codecMatch[1].toLowerCase();
      if (allText.includes(codecVal)) score += 15;
    }

    // Release group bonus (e.g. SPARKS, YTS, PSA, GECKOS, ION10, etc.)
    const groupMatch = filename.match(/-([a-zA-Z0-9]+)(?:\.[a-zA-Z0-9]{2,4})?$/);
    if (groupMatch && groupMatch[1] && groupMatch[1].length >= 3) {
      if (allText.includes(groupMatch[1].toLowerCase())) {
        score += 40;
      }
    }

    // Prefer non-hearing impaired unless requested
    if (!sub.isHearingImpaired) {
      score += 5;
    }

    // Downloads tie-breaker
    if (typeof sub.downloadCount === 'number' && sub.downloadCount > 0) {
      score += Math.min(20, Math.log10(sub.downloadCount + 1) * 3);
    }

    return { sub, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.sub || candidates[0];
}

// Zero-copy Fragmented MP4 Transmuxer for MKV streaming on Android and PC browsers
app.get('/api/stream/mkv', (req, res) => {
  const { url, ss, audio } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).send('Missing url parameter');
  }

  let inputSource = url;
  if (inputSource.startsWith('/')) {
    if (!fs.existsSync(inputSource)) {
      const port = process.env.PORT || 3000;
      inputSource = `http://127.0.0.1:${port}${inputSource}`;
    }
  }

  const ssNum = parseFloat(String(ss || '0'));
  const audioMode = String(audio || 'aac');

  const args: string[] = [
    '-hide_banner',
    '-loglevel', 'error',
  ];

  // Fast seek if offset is provided
  if (!isNaN(ssNum) && ssNum > 0) {
    args.push('-ss', ssNum.toString());
  }

  // Network reconnection resilience and Cloudflare CDN bypass for remote HTTP(S) video URLs
  if (inputSource.startsWith('http://') || inputSource.startsWith('https://')) {
    args.push(
      '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      '-headers', 'Accept: */*\r\nConnection: keep-alive\r\n\r\n',
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5'
    );
  }

  args.push(
    '-i', inputSource,
    '-map', '0:v:0',
    '-c:v', 'copy',
    '-map', '0:a:0?',
    '-c:a', 'copy',
    '-sn'
  );

  // Fragmented MP4 flags for direct HTML5 streaming
  args.push(
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-avoid_negative_ts', 'make_zero',
    '-f', 'mp4',
    'pipe:1'
  );

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');

  let clientDisconnected = false;
  const ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpeg.stdout.pipe(res);

  ffmpeg.stderr.on('data', (chunk) => {
    // Normal socket closure happens when user seeks, pauses or navigates away
    if (clientDisconnected || req.destroyed || res.writableEnded) return;
    const msg = chunk.toString();
    if (msg.includes('Broken pipe') || msg.includes('Conversion failed') || msg.includes('Input/output error')) {
      return;
    }
    if (msg.trim()) {
      console.log(`[MKV Transmuxer] ${msg.trim()}`);
    }
  });

  const cleanup = () => {
    clientDisconnected = true;
    try {
      if (!ffmpeg.killed) {
        ffmpeg.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  };

  req.on('close', cleanup);
  res.on('finish', cleanup);
  res.on('error', cleanup);
  ffmpeg.stdout.on('error', cleanup);
  ffmpeg.on('error', (err) => {
    if (clientDisconnected || req.destroyed) return;
    console.error('[FFmpeg MKV Transmuxer Error]:', err);
    if (!res.headersSent) {
      res.status(500).send('FFmpeg stream error');
    }
  });
});

// Duration probe cache to avoid repetitive ffprobe calls
const durationCache = new Map<string, number>();

// Probe exact duration of media streams (especially MKV / fragmented MP4)
app.get('/api/stream/duration', (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  let inputSource = url;
  if (inputSource.startsWith('/')) {
    if (!fs.existsSync(inputSource)) {
      const port = process.env.PORT || 3000;
      inputSource = `http://127.0.0.1:${port}${inputSource}`;
    }
  }

  if (durationCache.has(inputSource)) {
    return res.json({ duration: durationCache.get(inputSource) });
  }

  const args: string[] = [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
  ];

  if (inputSource.startsWith('http://') || inputSource.startsWith('https://')) {
    args.push(
      '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      '-headers', 'Accept: */*\r\nConnection: keep-alive\r\n\r\n'
    );
  }

  args.push(inputSource);

  try {
    const ffprobe = spawn('ffprobe', args);
    let output = '';

    const timer = setTimeout(() => {
      try {
        ffprobe.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 10000);

    ffprobe.stdout.on('data', (d) => {
      output += d.toString();
    });

    ffprobe.on('close', (code) => {
      clearTimeout(timer);
      const parsed = parseFloat(output.trim());
      if (!isNaN(parsed) && parsed > 0) {
        durationCache.set(inputSource, parsed);
        return res.json({ duration: parsed });
      }
      return res.json({ duration: null });
    });

    ffprobe.on('error', () => {
      clearTimeout(timer);
      return res.json({ duration: null });
    });
  } catch {
    return res.json({ duration: null });
  }
});

// Keyframe index cache to align MKV seek timestamps and guarantee frame-accurate subtitle synchronization
const keyframeIndexCache = new Map<string, number[]>();

async function getNearestKeyframe(url: string, targetTime: number): Promise<number> {
  if (targetTime <= 0) return 0;

  let inputSource = url;
  if (inputSource.startsWith('/')) {
    if (!fs.existsSync(inputSource)) {
      const port = process.env.PORT || 3000;
      inputSource = `http://127.0.0.1:${port}${inputSource}`;
    }
  }

  // Check cache for keyframe at or immediately before targetTime
  const cachedList = keyframeIndexCache.get(inputSource);
  if (cachedList && cachedList.length > 0) {
    const valid = cachedList.filter(k => k <= targetTime);
    if (valid.length > 0) {
      const best = valid[valid.length - 1];
      // If the best cached keyframe is within 6 seconds of targetTime, use it immediately
      if (targetTime - best <= 6.0) {
        return best;
      }
    }
  }

  const rangeStart = Math.max(0, targetTime - 8);
  const rangeEnd = targetTime + 0.5;

  const args: string[] = [
    '-v', 'error',
    '-skip_frame', 'nokey',
    '-select_streams', 'v:0',
    '-show_entries', 'frame=pkt_pts_time',
    '-of', 'default=noprint_wrappers=1:nokey=1',
  ];

  if (inputSource.startsWith('http://') || inputSource.startsWith('https://')) {
    args.push(
      '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      '-headers', 'Accept: */*\r\nConnection: keep-alive\r\n\r\n'
    );
  }

  args.push('-read_intervals', `${rangeStart}%${rangeEnd}`, inputSource);

  return new Promise<number>((resolve) => {
    try {
      const ffprobe = spawn('ffprobe', args);
      let output = '';

      const timer = setTimeout(() => {
        try { ffprobe.kill('SIGKILL'); } catch {}
        resolve(targetTime);
      }, 4000);

      ffprobe.stdout.on('data', (d) => {
        output += d.toString();
      });

      ffprobe.on('close', () => {
        clearTimeout(timer);
        const parsed = output
          .split('\n')
          .map(s => parseFloat(s.trim()))
          .filter(n => !isNaN(n) && n >= 0);

        if (parsed.length > 0) {
          const currentList = keyframeIndexCache.get(inputSource) || [];
          const merged = Array.from(new Set([...currentList, ...parsed])).sort((a, b) => a - b);
          keyframeIndexCache.set(inputSource, merged);

          const valid = parsed.filter(k => k <= targetTime);
          if (valid.length > 0) {
            return resolve(valid[valid.length - 1]);
          }
        }
        resolve(targetTime);
      });

      ffprobe.on('error', () => {
        clearTimeout(timer);
        resolve(targetTime);
      });
    } catch {
      resolve(targetTime);
    }
  });
}

// Fast keyframe lookup endpoint for zero-delay stream seeking and subtitle sync
app.get('/api/stream/keyframe', async (req, res) => {
  const { url, time } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  const targetTime = parseFloat(String(time || '0'));
  if (isNaN(targetTime) || targetTime <= 0) {
    return res.json({ keyframe: 0 });
  }

  try {
    const kf = await getNearestKeyframe(url, targetTime);
    return res.json({ keyframe: kf });
  } catch {
    return res.json({ keyframe: targetTime });
  }
});

app.get('/api/subtitles', async (req, res) => {
  try {
    const { tmdb_id, type, season, episode, language = 'en', filename = '', url: customUrl, offset, sub_delay, video_url } = req.query;
    let offsetSec = parseFloat(String(offset || '0'));
    const subDelaySec = parseFloat(String(sub_delay || '0'));

    // Align offset to exact keyframe for MKV transmuxed streams so subtitles match with frame-level accuracy
    if (!isNaN(offsetSec) && offsetSec > 0 && video_url && typeof video_url === 'string') {
      const isMkvStream = video_url.toLowerCase().includes('.mkv') || !video_url.toLowerCase().includes('.mp4');
      if (isMkvStream) {
        try {
          const exactKeyframe = await getNearestKeyframe(video_url, offsetSec);
          if (typeof exactKeyframe === 'number' && exactKeyframe >= 0 && exactKeyframe <= offsetSec) {
            offsetSec = exactKeyframe;
          }
        } catch {
          // fallback to raw offsetSec
        }
      }
    }

    const totalShift = offsetSec - (isNaN(subDelaySec) ? 0 : subDelaySec);

    const sendVtt = (text: string) => {
      const shifted = (!isNaN(totalShift) && totalShift !== 0) ? shiftVttBlocks(text, totalShift) : text;
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.send(shifted);
    };

    // Check local cache directory
    const subsDir = path.join(process.cwd(), 'data', 'subtitles');
    if (!fs.existsSync(subsDir)) {
      fs.mkdirSync(subsDir, { recursive: true });
    }

    // If a direct Wyzie subtitle URL was provided
    if (customUrl) {
      const targetUrl = String(customUrl);
      const urlHash = crypto.createHash('md5').update(targetUrl).digest('hex');
      const directCachePath = path.join(subsDir, `wyzie_${urlHash}.vtt`);

      if (fs.existsSync(directCachePath)) {
        return sendVtt(fs.readFileSync(directCachePath, 'utf8'));
      }

      try {
        const subRes = await fetch(targetUrl);
        if (subRes.ok) {
          let subText = await subRes.text();
          subText = convertSubtitlesToVtt(subText);
          fs.writeFileSync(directCachePath, subText, 'utf8');
          return sendVtt(subText);
        }
      } catch (err) {
        console.error('Failed to fetch direct subtitle URL:', err);
      }
    }

    if (!tmdb_id) return res.status(400).json({ error: 'tmdb_id is required' });

    const safeFilenameHash = filename ? crypto.createHash('md5').update(String(filename)).digest('hex').substring(0, 8) : 'default';
    const cacheKey = `${tmdb_id}_${type}_${season || 0}_${episode || 0}_${language}_${safeFilenameHash}.vtt`;
    const cachePath = path.join(subsDir, cacheKey);

    if (fs.existsSync(cachePath)) {
      let cachedSub = fs.readFileSync(cachePath, 'utf8');
      
      // If cached file is unconverted ASS/SSA or malformed, convert it and update the cache file
      if (
        cachedSub.includes('[Script Info]') ||
        cachedSub.includes('[Events]') ||
        /^\s*Dialogue:\s*/m.test(cachedSub) ||
        !cachedSub.trim().startsWith('WEBVTT')
      ) {
        cachedSub = convertSubtitlesToVtt(cachedSub);
        try {
          fs.writeFileSync(cachePath, cachedSub, 'utf8');
        } catch (e) {
          console.error('Failed to update subtitle cache file:', e);
        }
      } else {
        cachedSub = cachedSub.replace(/\\h/g, ' ').replace(/\{[^}]+\}/g, '');
      }

      return sendVtt(cachedSub);
    }

    const apiKey = process.env.WYZIE_API_KEY || '';

    // Wyzie Subs API Search
    let searchUrl = `https://sub.wyzie.io/search?id=${tmdb_id}&language=${language}`;
    if (apiKey) searchUrl += `&key=${apiKey}`;
    if (type === 'episode' || type === 'tv') {
      if (season) searchUrl += `&season=${season}`;
      if (episode) searchUrl += `&episode=${episode}`;
    }

    const searchResponse = await fetch(searchUrl);

    if (!searchResponse.ok) {
      return sendVtt('WEBVTT\n\nNOTE\nFailed to search subtitles');
    }

    const searchData = await searchResponse.json();

    if (!Array.isArray(searchData) || searchData.length === 0) {
      return sendVtt('WEBVTT\n\nNOTE\nNo subtitles found');
    }

    // Pick best match using filename and scoring logic
    const bestSub = findBestEnglishSubtitle(searchData, String(filename || ''));
    const downloadLink = bestSub?.url || searchData[0]?.url;
    
    if (downloadLink) {
      const subRes = await fetch(downloadLink);
      let subText = await subRes.text();
      
      // Convert ASS, SSA, or SRT subtitles to compliant WebVTT
      subText = convertSubtitlesToVtt(subText);

      // Save to cache
      fs.writeFileSync(cachePath, subText, 'utf8');

      return sendVtt(subText);
    } else {
      return sendVtt('WEBVTT\n\nNOTE\nNo download link found');
    }
  } catch (error) {
    console.error('Subtitle API error:', error);
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    return res.send('WEBVTT\n\nNOTE\nInternal error');
  }
});

// List all available subtitles from Wyzie Subs with ranked best match
app.get('/api/subtitles/list', async (req, res) => {
  try {
    const { tmdb_id, type, season, episode, language = 'en', filename = '' } = req.query;
    if (!tmdb_id) return res.status(400).json({ error: 'tmdb_id is required' });

    const apiKey = process.env.WYZIE_API_KEY || '';
    let searchUrl = `https://sub.wyzie.io/search?id=${tmdb_id}&language=${language}`;
    if (apiKey) searchUrl += `&key=${apiKey}`;
    if (type === 'episode' || type === 'tv') {
      if (season !== undefined && season !== null && season !== '') searchUrl += `&season=${season}`;
      if (episode !== undefined && episode !== null && episode !== '') searchUrl += `&episode=${episode}`;
    }

    let searchResponse: any = null;
    try {
      searchResponse = await fetch(searchUrl);
    } catch (e: any) {
      console.warn('Wyzie search fetch failed:', e.message);
      return res.json({ subtitles: [], bestMatch: null });
    }

    if (!searchResponse || !searchResponse.ok) {
      return res.json({ subtitles: [], bestMatch: null });
    }

    const searchData = await searchResponse.json().catch(() => null);
    if (!Array.isArray(searchData) || searchData.length === 0) {
      return res.json({ subtitles: [], bestMatch: null });
    }

    // Identify best match using tag & score
    const bestSub = findBestEnglishSubtitle(searchData, String(filename || ''));

    const list = searchData.map((s: any, idx: number) => {
      const isBest = bestSub && (s.id === bestSub.id || s.url === bestSub.url);
      const label = s.display || s.language || 'English';
      const releaseName = s.release || (Array.isArray(s.releases) ? s.releases.join(', ') : '') || s.origin || '';
      return {
        id: s.id || `wyzie-${idx}`,
        url: s.url,
        display: label,
        language: s.language || 'en',
        release: releaseName,
        origin: s.origin || '',
        isHearingImpaired: !!s.isHearingImpaired,
        downloadCount: s.downloadCount || 0,
        isBestMatch: isBest,
        vttUrl: `/api/subtitles?tmdb_id=${tmdb_id}&type=${type || ''}&season=${season || ''}&episode=${episode || ''}&language=${s.language || 'en'}&url=${encodeURIComponent(s.url)}`
      };
    });

    list.sort((a: any, b: any) => {
      if (a.isBestMatch) return -1;
      if (b.isBestMatch) return 1;
      return (b.downloadCount || 0) - (a.downloadCount || 0);
    });

    return res.json({
      subtitles: list,
      bestMatch: list.find((s: any) => s.isBestMatch) || list[0] || null
    });
  } catch (error: any) {
    console.error('Subtitle list API error:', error);
    return res.status(500).json({ error: error.message, subtitles: [] });
  }
});

// --- SUBTITLE DOWNLOAD & QUOTA (Wyzie API) ---
let subtitleDownloadsDaily: Record<string, { date: string; count: number; timestamps: number[] }> = {};

// Check Subtitle Daily Quota
app.get('/api/subtitles/quota', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user || user === 'guest') {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const isAdmin = await isUserAdmin(user);
    const today = new Date().toISOString().slice(0, 10);
    const normUser = user.trim().toLowerCase();
    const userRec = subtitleDownloadsDaily[normUser];
    const used = (userRec && userRec.date === today) ? (userRec.count || 0) : 0;
    const limit = 20;
    const remaining = isAdmin ? 999999 : Math.max(0, limit - used);

    return res.json({
      username: user,
      isAdmin,
      limit: isAdmin ? 'unlimited' : limit,
      used,
      remaining: isAdmin ? 'unlimited' : remaining
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Download Subtitle matched to tag with daily user limit (20 daily, admins exempt)
app.get('/api/subtitles/download', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user || user === 'guest') {
      return res.status(401).json({ error: 'Please sign in to download subtitles' });
    }

    const isAdmin = await isUserAdmin(user);
    const today = new Date().toISOString().slice(0, 10);
    const normUser = user.trim().toLowerCase();
    const userRec = subtitleDownloadsDaily[normUser];
    const currentCount = (userRec && userRec.date === today) ? (userRec.count || 0) : 0;

    // Daily limit: 20 per day (admins exempt)
    if (!isAdmin && currentCount >= 20) {
      return res.status(429).json({
        error: 'Daily subtitle download limit reached (20/20). Please try again tomorrow.',
        limit: 20,
        used: currentCount,
        remaining: 0
      });
    }

    const { tmdb_id, type, season, episode, language = 'en', filename = '' } = req.query;
    if (!tmdb_id) {
      return res.status(400).json({ error: 'tmdb_id is required' });
    }

    const apiKey = process.env.WYZIE_API_KEY || '';
    let searchUrl = `https://sub.wyzie.io/search?id=${tmdb_id}&language=${language}`;
    if (apiKey) searchUrl += `&key=${apiKey}`;
    if (type === 'episode' || type === 'tv') {
      if (season !== undefined && season !== null && season !== '') searchUrl += `&season=${season}`;
      if (episode !== undefined && episode !== null && episode !== '') searchUrl += `&episode=${episode}`;
    }

    let searchResponse: any = null;
    try {
      searchResponse = await fetch(searchUrl);
    } catch (e) {
      return res.status(404).json({ error: 'no subtitles available' });
    }
    if (!searchResponse || !searchResponse.ok) {
      return res.status(404).json({ error: 'no subtitles available' });
    }

    const searchData = await searchResponse.json().catch(() => null);
    if (!Array.isArray(searchData) || searchData.length === 0) {
      return res.status(404).json({ error: 'no subtitles available' });
    }

    // Match to WEB-DL, BLURAY, or WEBRIP depending on filename tag
    const bestSub = findBestEnglishSubtitle(searchData, String(filename || ''));
    if (!bestSub || !bestSub.url) {
      return res.status(404).json({ error: 'no subtitles available' });
    }

    // Fetch subtitle file content from Wyzie CDN
    let subRes: any = null;
    try {
      subRes = await fetch(bestSub.url);
    } catch (e) {
      return res.status(404).json({ error: 'no subtitles available' });
    }
    if (!subRes || !subRes.ok) {
      return res.status(404).json({ error: 'no subtitles available' });
    }

    const subText = await subRes.text();

    // Deduct quota / record usage for non-admin users
    if (!isAdmin) {
      if (!subtitleDownloadsDaily[normUser] || subtitleDownloadsDaily[normUser].date !== today) {
        subtitleDownloadsDaily[normUser] = {
          date: today,
          count: 1,
          timestamps: [Date.now()]
        };
      } else {
        subtitleDownloadsDaily[normUser].count += 1;
        subtitleDownloadsDaily[normUser].timestamps.push(Date.now());
      }
      writeSQLiteJSON('subtitle_downloads_daily', subtitleDownloadsDaily).catch(() => {});
    }

    // Activity log
    addLog('subtitle_download', user, `Downloaded English subtitle for "${filename || tmdb_id}" (tag match: ${detectSourceTag(String(filename)) || 'standard'}, origin: ${bestSub.origin || 'unknown'})`);

    // Determine downloaded filename: rename subtitle to the filename on openlist (don't rename extension)
    const rawFilename = String(filename || '').trim();
    let baseName = rawFilename;
    if (baseName) {
      baseName = baseName.replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, '');
    } else {
      baseName = `Subtitle-${tmdb_id}`;
    }

    const subExt = bestSub.format ? `.${bestSub.format.replace(/^\./, '')}` : (path.extname(bestSub.fileName || '') || '.srt');
    const finalFilename = `${baseName}${subExt}`;

    const remainingCount = isAdmin ? 'unlimited' : String(Math.max(0, 20 - (currentCount + 1)));

    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(finalFilename)}"; filename*=UTF-8''${encodeURIComponent(finalFilename)}`);
    res.setHeader('X-Subtitle-Filename', encodeURIComponent(finalFilename));
    res.setHeader('X-Subtitles-Remaining', remainingCount);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Subtitle-Filename, X-Subtitles-Remaining');
    return res.send(subText);
  } catch (err: any) {
    console.error('[Subtitle Download] Error:', err);
    return res.status(404).json({ error: 'no subtitles available' });
  }
});

const failedImageProxyCache = new Map<string, { status: number; expiresAt: number }>();

app.get('/api/image-proxy', async (req, res) => {
  try {
    const imageUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!imageUrl) {
      return res.status(400).json({ error: 'URL is required' });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(imageUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid image URL' });
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return res.status(400).json({ error: 'Unsupported URL protocol' });
    }

    const hostname = parsedUrl.hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname === '0.0.0.0' ||
      hostname.startsWith('127.') ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
    ) {
      return res.status(403).json({ error: 'Forbidden host' });
    }

    const cachedFailure = failedImageProxyCache.get(imageUrl);
    if (cachedFailure && Date.now() < cachedFailure.expiresAt) {
      return res.status(cachedFailure.status).json({ error: 'Image not available' });
    }

    const response = await axios({
      method: 'GET',
      url: imageUrl,
      responseType: 'arraybuffer',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        ...(hostname.includes('tmdb.org') ? {} : { 'Referer': `${parsedUrl.origin}/` })
      },
      timeout: 12000,
      _quietRetry: true,
      _maxSocketRetries: 1,
      validateStatus: () => true
    } as any);

    if (response.status >= 400) {
      if (response.status === 404 || response.status === 410) {
        failedImageProxyCache.set(imageUrl, { status: response.status, expiresAt: Date.now() + 5 * 60 * 1000 });
        if (failedImageProxyCache.size > 500) {
          const now = Date.now();
          for (const [k, v] of failedImageProxyCache.entries()) {
            if (now >= v.expiresAt) failedImageProxyCache.delete(k);
          }
        }
      }
      return res.status(response.status).json({ error: 'Image not available' });
    }

    const contentType = (response.headers['content-type'] as string) || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.send(response.data);
  } catch (err: any) {
    const status = err?.response?.status;
    if (status && status >= 400) {
      return res.status(status).json({ error: 'Image not available' });
    }
    return res.status(502).json({ error: 'Failed to fetch image' });
  }
});

app.get('/api/downloads/top', async (req, res) => {
  try {
    const list = Object.values(downloadTracker || {});
    list.sort((a, b) => b.count - a.count || b.lastDownloaded - a.lastDownloaded);
    const top15 = list.slice(0, 15);
    res.json({ topDownloads: top15, totalTracked: list.length });
  } catch (err: any) {
    console.error('Error getting top downloads:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/downloads/clear', adminMiddleware, async (req, res) => {
  try {
    downloadTracker = {};
    // disabled download tracker DB save
    res.json({ success: true, message: 'Download tracking history cleared' });
  } catch (err: any) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// WebDAV ZIP folder download endpoint
app.get(['/api/webdav/download-zip', '/api/webdav/download-zip/:filename'], async (req, res) => {
  try {
    const rawToken = req.headers.authorization || (req.query.token as string);
    const token = typeof rawToken === 'string' ? rawToken.replace(/^Bearer\s+/i, '').trim() : '';

    if (!token || isValidGuest(token) || token === 'null' || token === 'undefined') {
      return res.status(401).json({ error: 'Unauthorized: Valid account required to download folder as ZIP' });
    }

    const masterApiKey = getOpenlistApiKey();
    let isAuthorized = false;

    if (masterApiKey && token === masterApiKey) {
      isAuthorized = true;
    } else {
      const cached = adminRoleCache.get(token);
      if (cached && Date.now() < cached.expiry) {
        isAuthorized = true;
      } else {
        try {
          const checkUrl = `${getOpenlistUrl().replace(/\/$/, '')}/api/me`;
          const response = await axios.get(checkUrl, { headers: { Authorization: token }, timeout: 8000 });
          const role = response.data?.data?.role;
          if (response.data?.code === 200 && role !== undefined) {
            adminRoleCache.set(token, { role, expiry: Date.now() + 5 * 60 * 1000 });
            isAuthorized = true;
          }
        } catch (authErr) {
          console.warn('[WebDAV ZIP] Token validation error:', (authErr as any)?.message);
        }
      }
    }

    if (!isAuthorized) {
      return res.status(401).json({ error: 'Unauthorized: Please log in to download folder as ZIP' });
    }

    let folderPath = (req.query.path as string || '').trim();
    if (!folderPath) {
      return res.status(400).json({ error: 'Path parameter is required' });
    }

    // Fully decode path in case it was encoded once or multiple times
    try {
      let prev = '';
      while (folderPath !== prev && folderPath.includes('%')) {
        prev = folderPath;
        folderPath = decodeURIComponent(folderPath);
      }
    } catch (e) {}

    folderPath = folderPath.replace(/\\/g, '/');
    folderPath = folderPath.replace(/^\/+/, '').replace(/\/+$/, '');

    // In the WebDAV url path, there is no /home, but just the path that follows after
    if (folderPath.toLowerCase().startsWith('home/')) {
      folderPath = folderPath.substring(5);
    } else if (folderPath.toLowerCase() === 'home') {
      return res.status(400).json({ error: 'Cannot download root home folder' });
    }
    folderPath = folderPath.replace(/^\/+/, '').replace(/\/+$/, '');

    if (!folderPath) {
      return res.status(400).json({ error: 'Valid directory path is required' });
    }

    // Encoding helper for WebDAV path segments (spaces -> %20, ( -> %28, ) -> %29, etc.)
    const encodeWebdavSegment = (seg: string) => {
      return encodeURIComponent(seg)
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\[/g, '%5B')
        .replace(/\]/g, '%5D')
        .replace(/'/g, '%27')
        .replace(/!/g, '%21')
        .replace(/\*/g, '%2A');
    };

    const segments = folderPath.split('/').filter(Boolean);
    const encodedPath = segments.map(encodeWebdavSegment).join('/');

    // Derive correct human-readable zip filename
    let customFilename = (req.params.filename as string || '').trim();
    if (customFilename) {
      try {
        while (customFilename.includes('%')) {
          const dec = decodeURIComponent(customFilename);
          if (dec === customFilename) break;
          customFilename = dec;
        }
      } catch (e) {}
    }

    const folderName = segments[segments.length - 1] || 'download';
    const baseZipName = customFilename || (folderName.endsWith('.zip') ? folderName : `${folderName}.zip`);
    const zipFilename = baseZipName.endsWith('.zip') ? baseZipName : `${baseZipName}.zip`;

    // WebDAV folder zip download url format: https://zip.shutter.dpdns.org/PATH/?download=zip
    const webdavUrl = `${getWebdavHost()}/${encodedPath}/?download=zip`;
    console.log(`[WebDAV ZIP] Proxying download for "${folderPath}" via "${webdavUrl}" (filename: "${zipFilename}")`);

    const authHeader = 'Basic ' + Buffer.from(`${getWebdavUser()}:${getWebdavPass()}`).toString('base64');
    const parsed = new URL(webdavUrl);

    const clientReq = https.request({
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'Authorization': authHeader,
        'User-Agent': 'ShutterApp/1.0',
        'Accept': '*/*'
      }
    }, (webdavRes) => {
      const statusCode = webdavRes.statusCode || 200;
      if (statusCode >= 400) {
        console.error(`[WebDAV ZIP] Upstream returned status ${statusCode} for ${webdavUrl}`);
        return res.status(statusCode).json({ error: `WebDAV server returned error code ${statusCode}` });
      }

      // Safe ASCII filename without quotes, backslashes, or semicolons
      const safeAsciiFilename = zipFilename.replace(/["\\;\r\n]/g, '_');
      // RFC 5987 UTF-8 encoded filename for modern browsers
      const rfc5987Filename = encodeURIComponent(zipFilename)
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\[/g, '%5B')
        .replace(/\]/g, '%5D')
        .replace(/'/g, '%27');

      res.setHeader('Content-Type', webdavRes.headers['content-type'] || 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeAsciiFilename}"; filename*=UTF-8''${rfc5987Filename}`);
      if (webdavRes.headers['content-length']) {
        res.setHeader('Content-Length', webdavRes.headers['content-length']);
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

      webdavRes.pipe(res);
    });

    clientReq.on('error', (err) => {
      console.error('[WebDAV ZIP] Upstream connection error:', err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to connect to WebDAV server' });
      }
    });

    res.on('close', () => {
      clientReq.destroy();
    });

    clientReq.end();
  } catch (err: any) {
    console.error('[WebDAV ZIP] Error handling download:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to process ZIP download' });
    }
  }
});

app.get('/api/webdav/status', (req, res) => {
  res.json({
    enabled: Boolean(getWebdavHost()),
    host: getWebdavHost()
  });
});

app.get('/api/watchlist', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const list = await loadUserWatchlist(user);
    res.json(list.filter(isWatchlistedEntry));
  } catch (err) {
    res.json([]);
  }
});

app.post('/api/watchlist/toggle', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    
    const { item, category, parentPath, action, watchlisted, inWatchlist, tmdbData, addedAt } = req.body;
    let list = await loadUserWatchlist(user);
    
    const targetTmdbData = tmdbData || item?.tmdbData || item?.tmdb || req.body.tmdb;
    let finalTmdb = targetTmdbData;
    if (!finalTmdb) {
      const itemClean = (item?.name || req.body.name || '').toLowerCase();
      const rawItemPath = item?.path || req.body.path || (parentPath ? `${parentPath}/${item?.name}` : '');
      const pathK = rawItemPath ? `path-/${rawItemPath.replace(/^\/+/, '')}` : null;
      if (pathK && tmdbCache[pathK]) {
        finalTmdb = tmdbCache[pathK];
      } else {
        const cat = (category || item?.category || 'MOVIES').toLowerCase();
        const baseK = `${cat}-${itemClean}`;
        if (tmdbCache[baseK]) {
          finalTmdb = tmdbCache[baseK];
        }
      }
    }

    const itemToStore = {
      ...(item || {}),
      tmdbData: finalTmdb || item?.tmdbData
    };

    const targetObj = {
      item: itemToStore,
      name: item?.name || req.body.name,
      path: item?.path || req.body.path,
      parentPath: parentPath || item?.parent || '',
      tmdbData: finalTmdb,
      category: category || item?.category
    };

    const isExplicitRemove = 
      action === 'remove' || 
      action === 'unmark' || 
      action === 'delete' ||
      watchlisted === false || 
      inWatchlist === false ||
      item?.watchlisted === false ||
      item?.inWatchlist === false;

    const isExplicitAdd = 
      action === 'add' || 
      watchlisted === true || 
      inWatchlist === true;

    const matchingCount = list.filter(i => isWatchlistMatch(i, targetObj)).length;

    if (isExplicitRemove) {
      list = list.filter(i => !isWatchlistMatch(i, targetObj));
      const saved = await saveUserWatchlist(user, list);
      return res.json({ success: true, watchlist: saved, added: false, removed: true });
    }

    if (isExplicitAdd) {
      if (matchingCount === 0) {
        list.push({
          item: itemToStore,
          category,
          parentPath,
          tmdbData: finalTmdb,
          addedAt: addedAt || Date.now()
        });
      }
      const saved = await saveUserWatchlist(user, list);
      return res.json({ success: true, watchlist: saved, added: true });
    }

    // Toggle: if it already matches, remove ALL matching entries. If not, add it.
    if (matchingCount > 0) {
      list = list.filter(i => !isWatchlistMatch(i, targetObj));
      const saved = await saveUserWatchlist(user, list);
      return res.json({ success: true, watchlist: saved, added: false, removed: true });
    } else {
      list.push({ 
        item: itemToStore, 
        category, 
        parentPath,
        tmdbData: finalTmdb,
        addedAt: addedAt || Date.now()
      });
      const saved = await saveUserWatchlist(user, list);
      return res.json({ success: true, watchlist: saved, added: true });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update watchlist' });
  }
});

app.post('/api/watchlist/remove', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { item, parentPath, path: queryPath, name } = req.body;
    let list = await loadUserWatchlist(user);
    const targetObj = {
      item,
      name: name || item?.name,
      path: queryPath || item?.path,
      parentPath: parentPath || item?.parent,
      tmdbData: req.body.tmdbData || item?.tmdbData
    };
    list = list.filter(i => !isWatchlistMatch(i, targetObj));
    await saveUserWatchlist(user, list);
    res.json({ success: true, watchlist: list, removed: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to remove from watchlist' });
  }
});

app.delete('/api/watchlist', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { name, parentPath, path: queryPath, tmdbId } = req.query as any;
    let list = await loadUserWatchlist(user);
    const targetObj = {
      name,
      path: queryPath,
      parentPath,
      tmdbData: tmdbId ? { id: Number(tmdbId) } : undefined
    };
    list = list.filter(i => !isWatchlistMatch(i, targetObj));
    await saveUserWatchlist(user, list);
    res.json({ success: true, watchlist: list, removed: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to remove from watchlist' });
  }
});

app.get('/api/watchlist/check', async (req, res) => {
  try {
    const user = getRequestUser(req);
    const { name, parentPath, path: queryPath, tmdbId } = req.query as any;
    if (!user) return res.json({ inWatchlist: false });
    const list = await loadUserWatchlist(user);

    const targetObj = {
      name,
      parentPath,
      path: queryPath,
      tmdbData: tmdbId ? { id: Number(tmdbId) } : undefined
    };

    const exists = list.some(i => isWatchlistMatch(i, targetObj));
    res.json({ inWatchlist: exists });
  } catch (err) {
    res.json({ inWatchlist: false });
  }
});

function getRequestUser(req: any): string | null {
  const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'];
  if (rawUser && typeof rawUser === 'string' && rawUser.trim()) {
    return rawUser.trim();
  }
  if (req.headers.authorization) {
    const token = String(req.headers.authorization).replace(/^Bearer\s+/i, '').trim();
    const session = Object.values(activeUserSessions).find(s => s.token === token);
    if (session && session.username) return session.username;
  }
  return null;
}

app.get('/api/watched', async (req, res) => {
  try {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    res.json(await loadUserWatched(user));
  } catch (err) {
    res.json([]);
  }
});

app.post('/api/watched/toggle', async (req, res) => {
  const user = getRequestUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  
  const { name, parentPath, tmdbData, showName, showPath, tmdbId, action } = req.body;
  if (!name || !parentPath) return res.status(400).json({ error: 'Missing name or parentPath' });

  const list = await loadUserWatched(user);
  const cleanParent = String(parentPath).replace(/^\/+/, '').replace(/\/+$/, '');
  
  const existingIndex = list.findIndex(i => 
    i.name === name && 
    String(i.parentPath || '').replace(/^\/+/, '').replace(/\/+$/, '') === cleanParent
  );
  
  if (action === 'record') {
    const watchedItem = { 
      name, 
      parentPath: cleanParent, 
      timestamp: Date.now(),
      ...(tmdbData ? { tmdbData } : {}),
      ...(showName ? { showName } : {}),
      ...(showPath ? { showPath: String(showPath).replace(/^\/+/, '') } : {}),
      ...(tmdbId ? { tmdbId } : {})
    };
    if (existingIndex >= 0) {
      const existing = list[existingIndex];
      list.splice(existingIndex, 1);
      list.push({
        ...existing,
        ...watchedItem,
        tmdbData: tmdbData || existing.tmdbData,
        showName: showName || existing.showName,
        showPath: showPath ? String(showPath).replace(/^\/+/, '') : existing.showPath,
        tmdbId: tmdbId || existing.tmdbId,
        timestamp: Date.now()
      });
    } else {
      list.push(watchedItem);
    }
  } else if (existingIndex >= 0) {
    list.splice(existingIndex, 1);
  } else {
    list.push({ 
      name, 
      parentPath: cleanParent, 
      timestamp: Date.now(),
      ...(tmdbData ? { tmdbData } : {}),
      ...(showName ? { showName } : {}),
      ...(showPath ? { showPath: String(showPath).replace(/^\/+/, '') } : {}),
      ...(tmdbId ? { tmdbId } : {})
    });
  }
  
  await saveUserWatched(user, list);
  res.json({ success: true, watched: list, added: existingIndex < 0 || action === 'record' });
});

app.post('/api/watched/record', async (req, res) => {
  const user = getRequestUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  
  const { name, parentPath, tmdbData, showName, showPath, tmdbId } = req.body;
  if (!name || !parentPath) return res.status(400).json({ error: 'Missing name or parentPath' });

  const list = await loadUserWatched(user);
  const cleanParent = String(parentPath).replace(/^\/+/, '').replace(/\/+$/, '');
  
  const existingIndex = list.findIndex(i => 
    i.name === name && 
    String(i.parentPath || '').replace(/^\/+/, '').replace(/\/+$/, '') === cleanParent
  );
  
  const watchedItem = { 
    name, 
    parentPath: cleanParent, 
    timestamp: Date.now(),
    ...(tmdbData ? { tmdbData } : {}),
    ...(showName ? { showName } : {}),
    ...(showPath ? { showPath: String(showPath).replace(/^\/+/, '') } : {}),
    ...(tmdbId ? { tmdbId } : {})
  };

  if (existingIndex >= 0) {
    const existing = list[existingIndex];
    list.splice(existingIndex, 1);
    list.push({
      ...existing,
      ...watchedItem,
      tmdbData: tmdbData || existing.tmdbData,
      showName: showName || existing.showName,
      showPath: showPath ? String(showPath).replace(/^\/+/, '') : existing.showPath,
      tmdbId: tmdbId || existing.tmdbId,
      timestamp: Date.now()
    });
  } else {
    list.push(watchedItem);
  }
  
  await saveUserWatched(user, list);
  res.json({ success: true, watched: list });
});

app.post('/api/watched/bulk-toggle', async (req, res) => {
  const user = getRequestUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  
  const { items } = req.body; // Array of { name, parentPath }
  if (!items || !Array.isArray(items)) return res.status(400).json({ error: 'Missing items array' });

  const list = await loadUserWatched(user);
  
  let changed = false;
  for (const item of items) {
    const existingIndex = list.findIndex(i => i.name === item.name && i.parentPath === item.parentPath);
    if (item.watched && existingIndex < 0) {
      list.push({ 
        name: item.name, 
        parentPath: item.parentPath, 
        timestamp: Date.now(),
        ...(item.tmdbData ? { tmdbData: item.tmdbData } : {}),
        ...(item.showName ? { showName: item.showName } : {}),
        ...(item.showPath ? { showPath: item.showPath } : {}),
        ...(item.tmdbId ? { tmdbId: item.tmdbId } : {})
      });
      changed = true;
    } else if (!item.watched && existingIndex >= 0) {
      list.splice(existingIndex, 1);
      changed = true;
    }
  }
  
  if (changed) {
    await saveUserWatched(user, list);
  }
  res.json({ success: true, watched: list });
});

app.get('/api/recommendations', async (req, res) => {
  try {
    const user = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'];
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    
    const refresh = req.query.refresh === 'true';
    const existingRecs = await loadUserRecommendations(user);
    
    if (!refresh && existingRecs && existingRecs.length > 0) {
        return res.json({ results: existingRecs });
    }
    
    const watchlist = await loadUserWatchlist(user);
    if (watchlist.length < 5) {
        return res.json({ results: [], message: 'ADD_MORE', count: watchlist.length });
    }
    
    const allRecs = [];
    for (const w of watchlist) {
        let tmdbId = w.tmdbData?.id;
        let type = w.category === 'SERIES' || w.category === 'ANIME' || w.category === 'KDRAMA' || w.category === 'ADRAMA' ? 'tv' : 'movie';
        if (!tmdbId && w.item?.name) {
            const { cleanName, year } = parseMediaName(w.item.name);
            const cacheKey = `${w.category}-${cleanName.toLowerCase()}${year ? `-${year}` : ''}`;
            const baseKey = `${w.category}-${cleanName.toLowerCase()}`;
            let cached = tmdbCache[cacheKey] || tmdbCache[baseKey];
            if (!cached) {
                 const overriddenKey = findOverriddenKeyInCache(tmdbCache, w.category, cleanName, year);
                 if (overriddenKey) cached = tmdbCache[overriddenKey];
            }
            if (cached && cached.id) {
                tmdbId = cached.id;
            }
        }
        if (!tmdbId) continue;
        try {
            const recsUrl = `https://api.themoviedb.org/3/${type}/${tmdbId}/recommendations?api_key=${process.env.TMDB_API_KEY}`;
            const res = await axios.get(recsUrl);
            if (res.data && res.data.results) {
                allRecs.push(...res.data.results.slice(0, 5));
            }
        } catch (e: any) {
            console.error("Failed to get recs for", w.tmdbData?.id, e.message);
        }
    }
    
    const uniqueRecs = Array.from(new Map(allRecs.map(r => [r.id, r])).values());
    uniqueRecs.sort(() => Math.random() - 0.5);
    
    const openlistUrlTarget = getOpenlistUrl().replace(/\/$/, '');
    const adminToken = getOpenlistApiKey();
    const localItems = getLocalItems();
    
    const searchPromises = uniqueRecs.map(async (rec) => {
        let foundPath = null;
        let foundName = null;
        let foundCat = null;
        let foundIsDir = true;
        let hasLocal = false;
        
        const recTitle = rec.title || rec.name || rec.original_name || '';
        const title = (rec.title || rec.name || '').toLowerCase();
        const origTitle = (rec.original_title || rec.original_name || '').toLowerCase();
        const releaseDate = rec.release_date || rec.first_air_date || '';
        const tmdbYear = releaseDate ? releaseDate.substring(0, 4) : '';

        const existingLocalItem = localItems.find(i => {
            if (i._jf && String(i._jf.tmdbId) === String(rec.id)) return true;
            let searchName = i._jf_name || i.name;
            if (/^(s\d+|season\s*\d+)$/i.test(i.name)) {
                const parentParts = (i.parent || i._parent || "").split('/').filter(Boolean);
                if (parentParts.length > 0) searchName = parentParts[parentParts.length - 1];
            }
            
            const { cleanName, year: myYear } = parseMediaName(searchName);
            const myTitle = cleanName.toLowerCase();
            
            if (!title && !origTitle) return false;
            
            if (myTitle === title || myTitle === origTitle || myTitle.includes(title) || title.includes(myTitle)) {
               const finalYear = (i._jf && i._jf.year) ? String(i._jf.year) : myYear;
               if (tmdbYear && finalYear && tmdbYear !== finalYear) {
                   return false;
               }
               return true;
            }
            return false;
        });
        
        if (existingLocalItem) {
            foundName = existingLocalItem.name;
            foundPath = existingLocalItem.parent || existingLocalItem._parent;
            foundCat = existingLocalItem._cat || (rec.media_type === 'tv' ? 'SERIES' : 'MOVIES');
            foundIsDir = existingLocalItem.is_dir;
            hasLocal = true;
        } else if (adminToken) {
            try {
                const res = await axios.post(`${openlistUrlTarget}/api/fs/search`, {
                    parent: appConfig.basePath,
                    keywords: recTitle,
                    scope: 1, 
                    page: 1,
                    per_page: 5,
                    password: ""
                }, { headers: { Authorization: adminToken } });
                
                if (res.data?.data?.content?.length > 0) {
                    for (const item of res.data.data.content) {
                        const { cleanName: myTitleRaw, year: myYear } = parseMediaName(item.name);
                        const myTitle = myTitleRaw.toLowerCase();
                        
                        if (myTitle === title || myTitle === origTitle || myTitle.includes(title) || title.includes(myTitle)) {
                            if (tmdbYear && myYear && tmdbYear !== myYear) {
                                continue;
                            }
                            foundName = item.name;
                            foundPath = item.parent;
                            foundIsDir = item.is_dir;
                            foundCat = rec.media_type === 'tv' ? 'SERIES' : 'MOVIES';
                            if (foundPath.toUpperCase().includes('ANIME')) foundCat = 'ANIME';
                            else if (foundPath.toUpperCase().includes('KDRAMA')) foundCat = 'KDRAMA';
                            else if (foundPath.toUpperCase().includes('ADRAMA')) foundCat = 'ADRAMA';
                            
                            hasLocal = true;
                            break;
                        }
                    }
                }
            } catch(e) {}
        }
        
        return { rec, foundName, foundPath, foundCat, foundIsDir, hasLocal };
    });
    
    const searchResults = await Promise.all(searchPromises);
    
    const formattedRecs = searchResults.filter(result => result.hasLocal).map(result => {
        const { rec, foundName, foundPath, foundCat, foundIsDir, hasLocal } = result;
        
        let name = foundName || rec.title || rec.name || rec.original_name || 'Unknown';
        let parentPath = foundPath || `${appConfig.basePath === '/' ? '' : appConfig.basePath}/${rec.media_type === 'tv' ? 'SERIES' : 'MOVIES'}`;
        let category = foundCat || (rec.media_type === 'tv' ? 'SERIES' : 'MOVIES');
        let is_dir = hasLocal ? foundIsDir : true;
        
        return {
            item: { name, is_dir, _rec: !hasLocal },
            category,
            parentPath,
            tmdbData: rec
        };
    });
    
    await saveUserRecommendations(user, formattedRecs);
    
    res.json({ results: formattedRecs });
  } catch (err: any) {
    console.error('[API Recommendations Error]', err.message);
    res.json({ results: [] });
  }
});

// API: Config
app.get('/api/config', (req, res) => {
  res.json({
    openlistUrl: getOpenlistUrl(),
    basePath: appConfig.basePath,
    inactivityTimeout: appConfig.inactivityTimeout || 0,
    announcement: appConfig.announcement || '',
    unreleasedTmdbIds: appConfig.unreleasedTmdbIds || [],
    digitalReleasePaths: appConfig.digitalReleasePaths || {}
  });
});
app.post('/api/meta/unrelease', adminMiddleware, (req, res) => {
  const { tmdbId, unrelease } = req.body;
  if (!appConfig.unreleasedTmdbIds) appConfig.unreleasedTmdbIds = [];
  if (unrelease) {
    if (!appConfig.unreleasedTmdbIds.includes(Number(tmdbId))) {
      appConfig.unreleasedTmdbIds.push(Number(tmdbId));
    }
  } else {
    appConfig.unreleasedTmdbIds = appConfig.unreleasedTmdbIds.filter((id: any) => Number(id) !== Number(tmdbId));
  }
  saveConfig();
  res.json({ success: true, unreleasedTmdbIds: appConfig.unreleasedTmdbIds });
});
app.post('/api/meta/digital-path', adminMiddleware, (req, res) => {
  const { tmdbId, path: manualPath } = req.body;
  if (!appConfig.digitalReleasePaths) appConfig.digitalReleasePaths = {};
  if (manualPath) {
    appConfig.digitalReleasePaths[Number(tmdbId)] = manualPath;
  } else {
    delete appConfig.digitalReleasePaths[Number(tmdbId)];
  }
  bumpMetaVersion(); saveConfig();
  res.json({ success: true, digitalReleasePaths: appConfig.digitalReleasePaths });
});
app.post('/api/config', adminMiddleware, (req, res) => {
  if (req.body.openlistUrl !== undefined) appConfig.openlistUrl = req.body.openlistUrl;
  if (req.body.basePath !== undefined) appConfig.basePath = req.body.basePath;
  if (req.body.inactivityTimeout !== undefined) appConfig.inactivityTimeout = Number(req.body.inactivityTimeout) || 0;
  if (req.body.announcement !== undefined) appConfig.announcement = String(req.body.announcement);
  saveConfig();
  addLog('Config Updated', 'Admin', 'Updated application configuration settings.');
  res.json({ success: true, config: appConfig });
});


// --- User Expirations ---
let userExpirations: Record<string, string> = {};

interface UserLockoutInfo {
  failedAttempts: number;
  locked: boolean;
  lockedAt?: number;
  lastAttemptAt?: number;
}
let userLockouts: Record<string, UserLockoutInfo> = {};

const adminUsernamesCache = new Set<string>(['admin']);
let lastAdminCacheUpdate = 0;

async function refreshAdminUsernamesCache(force = false) {
  const now = Date.now();
  if (!force && now - lastAdminCacheUpdate < 5 * 60 * 1000 && adminUsernamesCache.size > 0) {
    return;
  }
  const masterApiKey = getOpenlistApiKey();
  if (!masterApiKey) return;
  try {
    const listRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/list?page=1&per_page=100`, {
      headers: { Authorization: masterApiKey },
      timeout: 6000
    });
    const users = listRes.data?.data?.content || [];
    adminUsernamesCache.clear();
    adminUsernamesCache.add('admin');
    for (const u of users) {
      if (u.role === 2 && u.username) {
        adminUsernamesCache.add(u.username.trim().toLowerCase());
      }
    }
    lastAdminCacheUpdate = Date.now();
  } catch (e: any) {
    console.warn(`[refreshAdminUsernamesCache] Error: ${e.message}`);
  }
}

async function isUserAdmin(username: string): Promise<boolean> {
  const normalized = (username || '').trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === 'admin') return true;
  if (adminUsernamesCache.has(normalized)) return true;

  if (Date.now() - lastAdminCacheUpdate > 60000) {
    await refreshAdminUsernamesCache(true);
    if (adminUsernamesCache.has(normalized)) return true;
  }
  return false;
}

async function checkAndEnforceExpirations() {
  try {
    const adminToken = getOpenlistApiKey();
    if (!adminToken) return;

    const now = Date.now();
    const hasDueExpiration = Object.values(userExpirations || {}).some((expDateStr: any) => {
      if (!expDateStr) return false;
      const expTime = new Date(expDateStr).getTime();
      return !isNaN(expTime) && expTime <= now;
    });
    if (!hasDueExpiration) return;

    const targetUrl = `${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/list`;
    const listRes = await axios.get(targetUrl, { headers: { Authorization: adminToken }, timeout: 15000 });
    const users = listRes.data?.data?.content || [];
    
    let updated = false;

    for (const user of users) {
      const expDateStr = userExpirations[user.id] || userExpirations[String(user.id)];
      if (expDateStr) {
        const expTime = new Date(expDateStr).getTime();
        if (!isNaN(expTime) && expTime <= now) {
          if (!user.disabled) {
            console.log(`[EXPIRATION] Disabling expired user ${user.username} (ID: ${user.id}). Expired at: ${expDateStr}`);
            const updateUrl = `${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/update`;
            await axios.post(updateUrl, {
              ...user,
              disabled: true
            }, { headers: { Authorization: adminToken }, timeout: 15000 });
            addLog('cron_disable', 'System/Cron', `User ${user.username} was disabled automatically (expired at ${expDateStr}).`);
          }
          delete userExpirations[user.id];
          delete userExpirations[String(user.id)];
          updated = true;
        }
      }
    }
    if (updated) {
      await writeSQLiteJSON('users_expirations', userExpirations);
    }
  } catch (e: any) {
    const status = e?.response?.status;
    if (status === 502 || status === 503 || status === 504 || String(e?.message || '').toLowerCase().includes('timeout')) {
      console.warn(`[EXPIRATION CHECK] Skipped (${e?.message || status}); will retry on next interval.`);
    } else {
      console.error('[EXPIRATION CHECK ERROR]:', e.message);
    }
  }
}

app.get('/api/users/expirations', adminMiddleware, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json(userExpirations);
});

app.post('/api/users/expirations', adminMiddleware, async (req, res) => {
  const { userId, expirationDate } = req.body;
  if (userId === undefined || userId === null) return res.status(400).json({ error: 'Missing userId' });
  
  if (expirationDate) {
    const d = new Date(expirationDate);
    const storedDate = !isNaN(d.getTime()) ? d.toISOString() : expirationDate;
    userExpirations[String(userId)] = storedDate;
  } else {
    delete userExpirations[String(userId)];
    delete userExpirations[userId];
  }
  await writeSQLiteJSON('users_expirations', userExpirations);
  addLog('User Expiration Set', 'Admin', `Set expiration for user ${userId} to ${expirationDate || 'none'}`);
  
  await checkAndEnforceExpirations();
  res.json({ success: true });
});

// --- Lockout Management Endpoints ---
app.get('/api/users/lockouts', adminMiddleware, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json(userLockouts);
});

app.post('/api/users/reset-lockout', adminMiddleware, async (req, res) => {
  const { username, userId, reEnable } = req.body;
  if (!username && !userId) {
    return res.status(400).json({ error: 'Username or userId is required' });
  }

  let targetUsername = (username || '').trim().toLowerCase();
  const masterApiKey = getOpenlistApiKey();

  if (masterApiKey && (!targetUsername || userId || reEnable)) {
    try {
      const listRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/list`, {
        headers: { Authorization: masterApiKey },
        timeout: 5000
      });
      const users = listRes.data?.data?.content || [];
      const userObj = users.find((u: any) => (userId && u.id === userId) || (targetUsername && u.username?.toLowerCase() === targetUsername));
      if (userObj) {
        targetUsername = userObj.username?.toLowerCase();
        // If reEnable is requested or user is disabled, re-enable user on Openlist
        if (reEnable && userObj.disabled) {
          await axios.post(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/update`, {
            ...userObj,
            disabled: false
          }, { headers: { Authorization: masterApiKey } });
        }
      }
    } catch (err: any) {
      console.warn('[RESET LOCKOUT] Error looking up user in Openlist:', err.message);
    }
  }

  if (targetUsername) {
    delete userLockouts[targetUsername];
    if (userId) {
      delete userLockouts[String(userId)];
    }
    await writeSQLiteJSON('users_lockout', userLockouts);
    addLog('Lockout Reset', targetUsername, `Admin reset login lockout and cleared failed login attempts for user ${targetUsername}.`);
    return res.json({ success: true, message: `Lockout reset successfully for ${targetUsername}` });
  }

  res.status(404).json({ error: 'User not found' });
});

app.post('/api/users/batch-reset-lockout', adminMiddleware, async (req, res) => {
  const { userIds, usernames, reEnable } = req.body;
  let count = 0;
  const masterApiKey = getOpenlistApiKey();

  let openlistUsers: any[] = [];
  if (masterApiKey && reEnable) {
    try {
      const listRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/list`, {
        headers: { Authorization: masterApiKey },
        timeout: 5000
      });
      openlistUsers = listRes.data?.data?.content || [];
    } catch (e) {}
  }

  if (Array.isArray(usernames)) {
    for (const u of usernames) {
      const norm = String(u).trim().toLowerCase();
      if (userLockouts[norm]) {
        delete userLockouts[norm];
        count++;
      }
    }
  }

  if (Array.isArray(userIds)) {
    for (const id of userIds) {
      delete userLockouts[String(id)];
      if (openlistUsers.length > 0) {
        const uObj = openlistUsers.find((u: any) => u.id === id);
        if (uObj) {
          const norm = uObj.username?.toLowerCase();
          if (norm && userLockouts[norm]) {
            delete userLockouts[norm];
            count++;
          }
          if (reEnable && uObj.disabled) {
            try {
              await axios.post(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/update`, {
                ...uObj,
                disabled: false
              }, { headers: { Authorization: masterApiKey } });
            } catch (e) {}
          }
        }
      }
    }
  }

  await writeSQLiteJSON('users_lockout', userLockouts);
  addLog('Batch Lockout Reset', 'Admin', `Admin batch reset login lockout for selected users.`);
  res.json({ success: true, count });
});

// Expiration checking job (runs every 30 seconds to disable expired users)
setInterval(() => {
  checkAndEnforceExpirations().catch(console.error);
}, 30 * 1000);

// Jellyfin auto-fetch job (runs every 3 minutes)
setInterval(() => {
  getRecentlyAdded(getOpenlistUrl, getOpenlistApiKey, appConfig.basePath, false, jfOverrides).catch((err) => {
    console.error('[Jellyfin Auto-Fetch Interval Error]', err.message || err);
  });
}, 3 * 60 * 1000);

let isSyncingLibrary = false;
async function syncLibraryToDatabase(forceRefresh = false) {
  if (isSyncingLibrary) return;
  const tmdbKey = process.env.TMDB_API_KEY;
  const openlistKey = getOpenlistApiKey();
  if (!tmdbKey || !openlistKey) return;
  
  isSyncingLibrary = true;
  try {
    const items = await getLibraryIndex(openlistKey, forceRefresh);
    if (!items || items.length === 0) return;
    let newItemsAdded = false;
    
    for (const item of items) {
      if (!item.cleanName || !item.category) continue;
      
      const type = item.category;
      const baseQuery = item.cleanName.toLowerCase().trim();
      const year = item.year;
      const baseKey = `${type}-${baseQuery}`;
      const cacheKey = `${type}-${baseQuery}${year ? `-${year}` : ''}`;
      
      const overriddenKey = findOverriddenKeyInCache(tmdbCache, type, baseQuery, year);
      
      if (!overriddenKey && !tmdbCache[cacheKey] && !tmdbCache[baseKey] && tmdbCache[cacheKey] !== null) {
          let searchType = 'multi';
          const typeLower = type.toLowerCase();
          if (typeLower.includes('movie')) searchType = 'movie';
          else if (typeLower.includes('show') || typeLower.includes('series') || typeLower.includes('anime')) searchType = 'tv';
          
          let url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(item.cleanName)}`;
          if (year && searchType === 'movie') url += `&primary_release_year=${year}`;
          else if (year && searchType === 'tv') url += `&first_air_date_year=${year}`;
          
          try {
             let response = await axios.get(url);
             if (response.data && response.data.results && response.data.results.length > 0) {
                 tmdbCache[cacheKey] = response.data.results[0];
                 newItemsAdded = true;
             } else {
                 tmdbCache[cacheKey] = null;
                 newItemsAdded = true;
             }
             await new Promise(r => setTimeout(r, 200));
          } catch (e: any) {
             console.warn(`Error syncing ${item.cleanName} to DB:`, e?.message || e);
          }
      }
    }
    
    if (newItemsAdded) {
      await saveDb();
      console.log('TMDB Database sync complete, new items added.');
    }
  } catch (e: any) {
    console.warn('Error in library sync job:', e?.message || e);
  } finally {
    isSyncingLibrary = false;
  }
}

// Run initial sync after 30 seconds (uses cached index if already fresh)
setTimeout(() => {
  syncLibraryToDatabase(false).catch(err => console.warn('Initial library sync failed:', err?.message || err));
}, 30 * 1000);

// Run sync every 15 minutes
setInterval(() => {
  syncLibraryToDatabase(true).catch(err => console.warn('Scheduled library sync failed:', err?.message || err));
}, 15 * 60 * 1000);

// ------------------------

// --- Activity Logs ---
let activityLogs: any[] = [];

async function addLog(action: string, username: string, details: string) {
  const log = { id: Date.now().toString(), timestamp: new Date().toISOString(), action, username, details };
  activityLogs.unshift(log);
  if (activityLogs.length > 500) activityLogs = activityLogs.slice(0, 500);
  await writeSQLiteJSON('activity_logs', activityLogs);
}

app.get('/api/admin/sessions', adminMiddleware, (req, res) => {
  const sessionsList = Object.values(activeUserSessions).map(s => ({
    username: s.username,
    token: s.token,
    loginTime: s.loginTime,
    ip: s.ip,
    userAgent: s.userAgent
  }));
  res.json(sessionsList);
});

app.post('/api/admin/sessions/terminate', adminMiddleware, (req, res) => {
  const { token } = req.body;
  if (!token) {
    return res.status(400).json({ error: 'Token is required' });
  }
  const session = activeUserSessions[token];
  if (session) {
    invalidateTokenStr(token);
    addLog('Admin Action', session.username, `Admin manually terminated session from IP ${session.ip}`);
    res.json({ success: true });
  } else {
    res.status(404).json({ error: 'Session not found' });
  }
});

app.get('/api/admin/logs', adminMiddleware, (req, res) => {
  res.json(activityLogs);
});

app.get('/api/admin/logs/download', adminMiddleware, (req, res) => {
  if (fs.existsSync(logFile)) {
    res.download(logFile, 'app-debug.log');
  } else {
    res.status(404).json({ error: 'Log file not found' });
  }
});

app.post('/api/admin/logs/clear-debug', adminMiddleware, async (req, res) => {
  try {
    if (fs.existsSync(logFile)) {
      fs.writeFileSync(logFile, '');
    }
    await addLog('Clear Debug Logs', 'Admin', 'Cleared app-debug.log file on disk');
    res.json({ success: true, message: 'Debug logs cleared successfully' });
  } catch (e: any) {
    console.error('Failed to clear debug logs:', e);
    res.status(500).json({ error: e.message || 'Failed to clear debug logs' });
  }
});

app.post('/api/admin/log', adminMiddleware, async (req, res) => {
  const { action, username, details } = req.body;
  addLog(action, username || 'System/Admin', details);
  res.json({ success: true });
});

app.post('/api/admin/clear-cache', adminMiddleware, (req, res) => {
  bumpMetaVersion(true);
  addLog('Clear All Caches', 'Admin', 'Forced global cache reset for all clients');
  res.json({ success: true, version: globalMetaVersion });
});

app.get('/api/admin/db/download', adminMiddleware, async (req, res) => {
  const dbPath = path.join(process.cwd(), 'data', 'shindex.db');
  if (fs.existsSync(dbPath)) {
    addLog('Download Database', 'Admin', 'Downloaded shindex.db backup');
    res.download(dbPath, `shindex_backup_${Date.now()}.db`);
  } else {
    res.status(404).send('Database file not found');
  }
});

app.get('/api/admin/diagnostic', adminMiddleware, async (req, res) => {
  const result: any = {
    sqliteFileAccessible: false,
    sqliteDbQueryable: false,
    dbPath: path.join(process.cwd(), 'data', 'shindex.db')
  };

  try {
    const actualPath = result.dbPath;
    result.sqliteFileAccessible = fs.existsSync(actualPath);
    if (result.sqliteFileAccessible) {
      const stats = fs.statSync(actualPath);
      result.fileStats = { size: stats.size, mtime: stats.mtime };
    }
  } catch (e: any) {
    result.sqliteFileAccessibleError = e.message;
  }

  try {
    
    const database = await getDB();
    const rs = await database.get('SELECT count(*) as count FROM kv_store');
    result.sqliteDbQueryable = true;
    result.kvStoreCount = rs.count;
  } catch (e: any) {
    result.sqliteDbQueryableError = e.message;
  }

  res.json(result);
});



// API: Openlist Proxy - Admin
app.all('/api/admin/*', adminMiddleware, async (req, res) => {
  try {
    const targetUrl = `${getOpenlistUrl().replace(/\/$/, '')}${req.originalUrl}`;
    let token = req.headers.authorization;
    const masterApiKey = getOpenlistApiKey();
    if (!token || isValidGuest(token) || token === 'null' || token === 'undefined') {
      token = masterApiKey;
    }

    let response: any;
    try {
      response = await axios({
        method: req.method as any,
        url: targetUrl,
        data: req.body,
        headers: { Authorization: token || '' }
      });
    } catch (reqErr: any) {
      if (masterApiKey && token !== masterApiKey) {
        response = await axios({
          method: req.method as any,
          url: targetUrl,
          data: req.body,
          headers: { Authorization: masterApiKey }
        });
      } else {
        throw reqErr;
      }
    }

    // If Openlist returned non-200 code inside payload (e.g. 401 or 403 "You are not an admin"), retry with master admin key
    if (response.data?.code !== 200 && masterApiKey && token !== masterApiKey) {
      const fallbackResponse = await axios({
        method: req.method as any,
        url: targetUrl,
        data: req.body,
        headers: { Authorization: masterApiKey }
      });
      if (fallbackResponse.data?.code === 200) {
        response = fallbackResponse;
      }
    }

    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && response.data?.code === 200) {
      let action = 'Admin Action';
      let details = `Endpoint: ${req.originalUrl}`;
      if (req.originalUrl.includes('/user/update')) action = 'User Updated';
      else if (req.originalUrl.includes('/user/create')) action = 'User Created';
      else if (req.originalUrl.includes('/user/delete')) action = 'User Deleted';
      
      addLog(action, 'Admin', details);
    }

    if (req.originalUrl.includes('/user/')) {
      checkAndEnforceExpirations().catch(console.error);
    }

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }

    res.json(response.data);
  } catch (error: any) {
    if (error.response?.data) {
      return res.status(error.response.status).json(error.response.data);
    }
    res.status(500).json({ error: 'Proxy error' });
  }
});

// API: Openlist Proxy - Login
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || typeof username !== 'string' || !username.trim()) {
    return res.status(400).json({ code: 400, message: 'Username is required' });
  }
  const normalizedUser = username.trim().toLowerCase();

  try {
    await checkAndEnforceExpirations();

    const isAdmin = await isUserAdmin(normalizedUser);

    // Admin accounts are exempt from unsuccessful login attempts restrictions
    if (isAdmin) {
      if (userLockouts[normalizedUser]) {
        delete userLockouts[normalizedUser];
        writeSQLiteJSON('users_lockout', userLockouts).catch(() => {});
      }
    } else {
      // Non-admin accounts: enforce lockout restriction ONLY for this specific user account
      const lockout = userLockouts[normalizedUser];
      if (lockout && (lockout.locked || lockout.failedAttempts >= 5)) {
        addLog('Login Blocked', username, `Login blocked: Account "${normalizedUser}" is locked due to ${lockout.failedAttempts} unsuccessful login attempts.`);
        return res.status(403).json({
          code: 403,
          status: 403,
          locked: true,
          failedAttempts: lockout.failedAttempts,
          message: 'Account is locked due to too many unsuccessful login attempts. Please contact an administrator to reset your lockout.'
        });
      }
    }

    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/auth/login`;
    console.log(`[LOGIN] Attempting to login via Openlist for "${normalizedUser}" at: ${url}`);

    let response: any;
    try {
      response = await axios.post(url, { username, password }, { timeout: 10000 });
    } catch (openlistErr: any) {
      const errData = openlistErr.response?.data;
      const errMsg = (errData?.message || (typeof errData === 'string' ? errData : '') || openlistErr.message || '').toLowerCase();
      if (errMsg.includes('disabled') || errMsg.includes('expired') || errMsg.includes('subscription')) {
        addLog('Login Failed', username, 'Login blocked: Account is disabled or subscription expired on Openlist.');
        return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
      }

      // Check if OpenList is returning an upstream rate limit (e.g. IP-based limit from OpenList)
      const isUpstreamRateLimit = 
        openlistErr.response?.status === 429 ||
        errMsg.includes('too many') ||
        errMsg.includes('unsuccessful sign-in attempts') ||
        errMsg.includes('rate limit');

      if (isUpstreamRateLimit) {
        console.warn(`[LOGIN] Upstream rate limit reached from Openlist for user "${normalizedUser}": ${errMsg}`);
        // Do NOT blame or increment failed attempts for this individual account
        return res.status(429).json({
          code: 429,
          status: 429,
          locked: false,
          message: 'Upstream login rate limit reached. Please wait a moment and try again.'
        });
      }

      // Record failed attempt ONLY for non-admin accounts when it's an actual credential rejection
      if (!isAdmin) {
        const current = userLockouts[normalizedUser] || { failedAttempts: 0, locked: false };
        current.failedAttempts = (current.failedAttempts || 0) + 1;
        current.lastAttemptAt = Date.now();
        const MAX_ATTEMPTS = 5;
        if (current.failedAttempts >= MAX_ATTEMPTS) {
          current.locked = true;
          current.lockedAt = Date.now();
          addLog('Account Locked', username, `Non-admin account "${normalizedUser}" locked after ${current.failedAttempts} unsuccessful login attempts.`);
        } else {
          addLog('Login Failed', username, `Login failed: Invalid credentials for "${normalizedUser}" (Attempt ${current.failedAttempts}/${MAX_ATTEMPTS})`);
        }
        userLockouts[normalizedUser] = current;
        await writeSQLiteJSON('users_lockout', userLockouts);

        if (current.locked) {
          return res.status(403).json({
            code: 403,
            status: 403,
            locked: true,
            failedAttempts: current.failedAttempts,
            message: 'Account is locked due to too many unsuccessful login attempts. Please contact an administrator to reset your lockout.'
          });
        }

        const remaining = Math.max(0, MAX_ATTEMPTS - current.failedAttempts);
        const originalMsg = errData?.message || 'Invalid username or password';
        return res.status(openlistErr.response?.status || 401).json({
          ...(typeof errData === 'object' ? errData : {}),
          code: openlistErr.response?.status || 401,
          locked: false,
          failedAttempts: current.failedAttempts,
          remainingAttempts: remaining,
          message: `${originalMsg}. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining before account lockout.`
        });
      }

      throw openlistErr;
    }

    const initialMsg = (response.data?.message || (typeof response.data === 'string' ? response.data : '') || '').toLowerCase();
    if (response.data?.disabled || initialMsg.includes('disabled') || initialMsg.includes('expired') || initialMsg.includes('subscription')) {
      addLog('Login Failed', username, 'Login blocked: Account is disabled or subscription expired.');
      return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
    }
    
    if (response.data.code === 200) {
      // Clear failed login attempts counter on successful login for non-admins
      if (!isAdmin && userLockouts[normalizedUser]) {
        delete userLockouts[normalizedUser];
        writeSQLiteJSON('users_lockout', userLockouts).catch(() => {});
      }

      const token = response.data.data?.token;
      const masterApiKey = getOpenlistApiKey();
      if (masterApiKey) {
        try {
          const listRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/admin/user/list?page=1&per_page=100`, {
            headers: { Authorization: masterApiKey },
            timeout: 5000
          });
          const userObj = listRes.data?.data?.content?.find((u: any) => u.username === username);
          if (userObj && userObj.disabled) {
            addLog('Login Failed', username, 'Login blocked: Account is disabled or subscription expired.');
            return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
          }
        } catch (e) {}
      }

      if (token) {
        // Also verify the user's status directly with their token in Openlist
        try {
          const meRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/me`, { headers: { Authorization: token }, timeout: 5000 });
          if (meRes.data?.data?.disabled) {
            addLog('Login Failed', username, 'Login blocked: Account is disabled.');
            return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
          }
          const meMsg = (meRes.data?.message || '').toLowerCase();
          if (meMsg.includes('disabled') || meMsg.includes('expired') || meMsg.includes('subscription')) {
            addLog('Login Failed', username, 'Login blocked: Account is disabled.');
            return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
          }
        } catch (meErr: any) {
          const errMsg = (meErr.response?.data?.message || meErr.message || '').toLowerCase();
          if (errMsg.includes('disabled') || errMsg.includes('expired') || errMsg.includes('subscription')) {
            addLog('Login Failed', username, 'Login blocked: Account is disabled.');
            return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
          }
        }

        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown') as string;
        const userAgent = req.headers['user-agent'] || 'Unknown';
        try {
          const meRes = await axios.get(`${getOpenlistUrl().replace(/\/$/, '')}/api/me`, { headers: { Authorization: token }, timeout: 5000 });
          const role = meRes.data?.data?.role;
          
          if (role !== 2) {
            const oldSession = Object.values(activeUserSessions).find(s => s.username === username);
            if (oldSession && oldSession.token !== token) {
              invalidateTokenStr(oldSession.token);
              addLog('Session Terminated', username, 'Previous session was terminated because a new login occurred.');
            }
          }
          activeUserSessions[token] = { token, username, loginTime: Date.now(), ip, userAgent };
          writeSQLiteJSON('active_user_sessions', activeUserSessions).catch(()=>{});
        } catch(e) {
          const oldSession = Object.values(activeUserSessions).find(s => s.username === username);
          if (oldSession && oldSession.token !== token) {
            invalidateTokenStr(oldSession.token);
          }
          activeUserSessions[token] = { token, username, loginTime: Date.now(), ip, userAgent };
          writeSQLiteJSON('active_user_sessions', activeUserSessions).catch(()=>{});
        }
      }

      addLog('Login Success', username, 'User logged in successfully.');
    } else {
      // Response code from OpenList is not 200
      const isUpstreamRateLimit = 
        response.data?.code === 429 ||
        initialMsg.includes('too many') ||
        initialMsg.includes('unsuccessful sign-in attempts') ||
        initialMsg.includes('rate limit');

      if (isUpstreamRateLimit) {
        console.warn(`[LOGIN] Upstream rate limit message for user "${normalizedUser}": ${initialMsg}`);
        // Do NOT blame or increment failed attempts for this individual account
        return res.status(429).json({
          ...response.data,
          code: 429,
          status: 429,
          locked: false,
          message: 'Upstream login rate limit reached. Please wait a moment and try again.'
        });
      }

      if (!isAdmin) {
        const current = userLockouts[normalizedUser] || { failedAttempts: 0, locked: false };
        current.failedAttempts = (current.failedAttempts || 0) + 1;
        current.lastAttemptAt = Date.now();
        const MAX_ATTEMPTS = 5;
        if (current.failedAttempts >= MAX_ATTEMPTS) {
          current.locked = true;
          current.lockedAt = Date.now();
          addLog('Account Locked', username, `Non-admin account "${normalizedUser}" locked after ${current.failedAttempts} unsuccessful login attempts.`);
        } else {
          addLog('Login Failed', username, `Login failed: ${response.data.message || 'Invalid credentials'} for "${normalizedUser}" (Attempt ${current.failedAttempts}/${MAX_ATTEMPTS})`);
        }
        userLockouts[normalizedUser] = current;
        await writeSQLiteJSON('users_lockout', userLockouts);

        if (current.locked) {
          return res.status(403).json({
            code: 403,
            status: 403,
            locked: true,
            failedAttempts: current.failedAttempts,
            message: 'Account is locked due to too many unsuccessful login attempts. Please contact an administrator to reset your lockout.'
          });
        }

        const remaining = Math.max(0, MAX_ATTEMPTS - current.failedAttempts);
        const originalMsg = response.data.message || 'Invalid credentials';
        return res.json({
          ...response.data,
          locked: false,
          failedAttempts: current.failedAttempts,
          remainingAttempts: remaining,
          message: `${originalMsg}. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining before account lockout.`
        });
      }

      addLog('Login Failed', username, `Login failed: ${response.data.message || 'Invalid credentials'}`);
    }
    
    res.json(response.data);
  } catch (error: any) {
    const targetUrl = `${getOpenlistUrl().replace(/\/$/, '')}/api/auth/login`;
    console.error(`[LOGIN ERROR] Target URL: ${targetUrl} | Status: ${error.response?.status} | Message: ${error.message}`);
    
    addLog('Login Failed', username, `Error: ${error.message}`);
    
    const errData = error.response?.data;
    const errMsg = (errData?.message || (typeof errData === 'string' ? errData : '') || error.message || '').toLowerCase();
    if (errMsg.includes('disabled') || errMsg.includes('expired') || errMsg.includes('subscription')) {
      return res.json({ code: 403, status: 403, disabled: true, message: 'Subscription is Expired' });
    }
    
    // Pass through the original error response from Openlist if available
    if (error.response?.data) {
      return res.status(error.response.status).json({
        ...error.response.data,
        locked: false
      });
    }
    
    res.status(error.response?.status || 500).json({ 
      locked: false,
      message: `Error ${error.response?.status || 500}: Failed to reach Openlist at ${targetUrl}. Check your OPENLIST_SERVER_URL environment variable.`,
      details: error.message
    });
  }
});

const guestLoginCache = new Map<string, number>();
const guestSessions = new Map<string, { expiresAt: number, ip: string }>();

function isValidGuest(token: string) {
  if (!token || !token.startsWith('guest_')) return false;
  const session = guestSessions.get(token);
  if (session && session.expiresAt > Date.now()) {
    return true;
  }
  guestSessions.delete(token);
  return false;
}

app.post('/api/auth/guest_login', async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown') as string;
  const lastLogin = guestLoginCache.get(ip);
  if (lastLogin) {
    const timePassed = Date.now() - lastLogin;
    const hoursPassed = timePassed / (1000 * 60 * 60);
    if (hoursPassed < 24) {
      const hoursLeft = Math.ceil(24 - hoursPassed);
      return res.status(429).json({ error: `Guest access is limited to once per 24 hours per IP. Please try again in ${hoursLeft} hours.` });
    }
  }

  try {
    const testRes = await axios.post(`${getOpenlistUrl().replace(/\/$/, '')}/api/fs/list`, 
      { path: '/', password: '', page: 1, per_page: 0 },
      { headers: { Authorization: getOpenlistApiKey() || '' } }
    );
    
    if (testRes.data.code === 200) {
      guestLoginCache.set(ip, Date.now());
      const guestToken = `guest_${crypto.randomBytes(16).toString('hex')}`;
      guestSessions.set(guestToken, { expiresAt: Date.now() + 24 * 60 * 60 * 1000, ip });
      return res.json({ success: true, token: guestToken });
    } else {
      return res.status(500).json({ error: 'Guest access is currently unavailable.' });
    }
  } catch (error) {
    return res.status(500).json({ error: 'Guest access is currently unavailable.' });
  }
});

// API: Openlist Proxy - Check Auth
const handleAuthMe = async (req: express.Request, res: express.Response) => {
  try {
    let token = req.headers.authorization;
    if (isValidGuest(token || '')) {
       return res.json({
           code: 200,
           message: 'success',
           data: {
               id: 0,
               username: 'guest',
               role: 0,
               base_path: appConfig.basePath,
               permission: 0
           }
       });
    }
    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/me`;
    let response = await axios.get(url, {
      headers: { Authorization: token }
    });
    if (response.data?.data?.disabled) {
      return res.status(401).json({ code: 401, message: 'Subscription is Expired', disabled: true });
    }
    res.json(response.data);
  } catch (error: any) {
    res.status(error.response?.status || 500).json(error.response?.data || { error: 'Failed to verify auth' });
  }
};

app.get('/api/auth/me', handleAuthMe);
app.get('/api/me', handleAuthMe);



// API: Save Details to SQLite Cache
app.post('/api/details/save', async (req, res) => {
  try {
    const { fullPath, tmdbData, baseItems, seasonItems } = req.body;
    if (!fullPath) return res.status(400).json({ error: 'Missing fullPath' });
    const cacheKey = `details_${fullPath}`;
    await writeSQLiteJSON(cacheKey, { tmdbData, baseItems, seasonItems });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save cache' });
  }
});

// API: Unified Details Preload with Local SQLite Cache (Deprecated)
app.post('/api/details/preload', async (req, res) => {
  try {
    // We no longer use details_cache to save disk space and reduce DB load
    res.json({ source: 'network', data: null });
  } catch (error) {
    res.status(500).json({ error: 'Failed to preload details' });
  }
});

// API: Openlist Proxy - FS List
const fsListStaleCache = new Map<string, any>();
const fsListLastBgRefresh = new Map<string, number>();
const fsListBgInFlight = new Set<string>();

app.post('/api/fs/list', cacheMiddleware(30, true), async (req, res) => {
  try {
    let token = req.headers.authorization;
    const isGuest = isValidGuest(token || '');
    if (isGuest) token = getOpenlistApiKey();
    let { reqPath, refresh } = req.body;
    reqPath = reqPath || appConfig.basePath;
    if (!reqPath.startsWith('/')) reqPath = '/' + reqPath;
    
    const normalizedPath = path.posix.normalize(reqPath);
    const basePathNorm = path.posix.normalize(appConfig.basePath);
    if (isGuest && !normalizedPath.startsWith(basePathNorm)) {
       return res.status(403).json({ error: 'Forbidden' });
    }
    
    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/fs/list`;
    const payload: any = { path: reqPath, password: "", page: 1, per_page: 0 };
    if (refresh) payload.refresh = true;
    
    const cacheKey = `fs_list_shared_${normalizedPath}`;
    const staleCacheKey = `fs_list_stale_${normalizedPath}`;
    const masterApiKey = getOpenlistApiKey();

    if (refresh) {
        apiCache.delete(cacheKey);
    } else {
        const cached = apiCache.get(cacheKey);
        if (cached) {
            const content = cached.data?.content;
            if (content && Array.isArray(content) && content.length > 0) {
                res.json(cached);

                // Coalesced, throttled background refresh (at most once every 3 minutes per path)
                const lastBgRefresh = fsListLastBgRefresh.get(normalizedPath) || 0;
                if (!fsListBgInFlight.has(normalizedPath) && (Date.now() - lastBgRefresh >= 180000)) {
                  fsListBgInFlight.add(normalizedPath);
                  fsListLastBgRefresh.set(normalizedPath, Date.now());
                  axios.post(url, { ...payload, refresh: true }, { headers: { Authorization: masterApiKey || token || '' }, timeout: 20000 })
                    .then(response => {
                      if (response.data?.code === 200 && response.data?.data) {
                        apiCache.set(cacheKey, response.data, 60);
                        fsListStaleCache.set(staleCacheKey, response.data);
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      fsListBgInFlight.delete(normalizedPath);
                    });
                }
                return;
            }
        }
    }

    // In Openlist (AList), forcing driver cache refresh (refresh: true) requires admin privilege.
    // Non-admin tokens will receive 403 "permission denied" if they attempt to refresh driver cache directly.
    // Use masterApiKey when refreshing if available so all authenticated users can refresh folder contents.
    let authHeader = (refresh && masterApiKey) ? masterApiKey : (token || masterApiKey || '');
    let response: any;

    try {
      response = await axios.post(url, payload, {
        headers: authHeader ? { Authorization: authHeader } : {},
        timeout: 20000
      });
    } catch (openlistErr: any) {
      if (masterApiKey && authHeader !== masterApiKey) {
        try {
          authHeader = masterApiKey;
          response = await axios.post(url, payload, {
            headers: { Authorization: masterApiKey },
            timeout: 20000
          });
        } catch (retryErr: any) {
          if (payload.refresh) {
            response = await axios.post(url, { ...payload, refresh: false }, {
              headers: token ? { Authorization: token } : (masterApiKey ? { Authorization: masterApiKey } : {}),
              timeout: 20000
            });
          } else {
            throw retryErr;
          }
        }
      } else if (payload.refresh) {
        response = await axios.post(url, { ...payload, refresh: false }, {
          headers: token ? { Authorization: token } : (masterApiKey ? { Authorization: masterApiKey } : {}),
          timeout: 20000
        });
      } else {
        throw openlistErr;
      }
    }

    // Handle case where Openlist returned HTTP 200 but payload body code indicates failure (e.g. 403 permission denied)
    if (response.data?.code !== 200) {
      if (masterApiKey && authHeader !== masterApiKey) {
        try {
          const fallbackRes = await axios.post(url, payload, {
            headers: { Authorization: masterApiKey },
            timeout: 20000
          });
          if (fallbackRes.data?.code === 200) {
            response = fallbackRes;
          }
        } catch (e) {}
      }
      if (response.data?.code !== 200 && payload.refresh) {
        try {
          const fallbackNoRefresh = await axios.post(url, { ...payload, refresh: false }, {
            headers: token ? { Authorization: token } : (masterApiKey ? { Authorization: masterApiKey } : {}),
            timeout: 20000
          });
          if (fallbackNoRefresh.data?.code === 200) {
            response = fallbackNoRefresh;
          }
        } catch (e) {}
      }
    }

    if (response.data?.code === 200) {
        apiCache.set(cacheKey, response.data, 60); // 60 seconds short-lived memory cache
        fsListStaleCache.set(staleCacheKey, response.data);
    }

    res.json(response.data);
  } catch (error: any) {
    let reqPath = req.body?.reqPath || appConfig.basePath;
    if (!reqPath.startsWith('/')) reqPath = '/' + reqPath;
    const stale = fsListStaleCache.get(`fs_list_stale_${path.posix.normalize(reqPath)}`);
    if (stale) {
      res.locals.skipApiCache = true;
      return res.json(stale);
    }
    res.status(error.response?.status || 500).json(error.response?.data || { error: 'Failed to list files' });
  }
});

// API: Openlist Proxy - FS Get (for signed URLs)
app.post('/api/fs/get', cacheMiddleware(600, true), async (req, res) => {
  try {
    let token = req.headers.authorization;
    const isGuest = isValidGuest(token || '');
    if (isGuest) token = getOpenlistApiKey();
    let { reqPath } = req.body;
    if (!reqPath) return res.status(400).json({ error: 'Path required' });
    if (!reqPath.startsWith('/')) reqPath = '/' + reqPath;

    const normalizedPath = path.posix.normalize(reqPath);
    const basePathNorm = path.posix.normalize(appConfig.basePath);
    if (isGuest && !normalizedPath.startsWith(basePathNorm)) {
       return res.status(403).json({ error: 'Forbidden' });
    }

    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/fs/get`;
    
    const cacheKey = `fs_get_${token}_${normalizedPath}`;
    
    let cached = apiCache.get(cacheKey);
    if (!cached) {
        const sqliteCached = await readSQLiteJSON(cacheKey);
        if (sqliteCached) {
            cached = sqliteCached;
            apiCache.set(cacheKey, sqliteCached, 7200);
        }
    }
    
    if (cached) {
        res.json(cached);
        
        // Background refresh
        axios.post(url, { path: reqPath, password: "" }, { headers: { Authorization: token } }).then(response => {
            if (response.data?.code === 200) {
                apiCache.set(cacheKey, response.data, 7200);
                // writeSQLiteJSON disabled
            }
        }).catch(() => {});
        return;
    }

    let response = await axios.post(url, { path: reqPath, password: "" }, {
      headers: { Authorization: token }
    });
    
    if (response.data?.code === 200) {
        apiCache.set(cacheKey, response.data, 7200);
        // writeSQLiteJSON disabled
    }

    res.json(response.data);
  } catch (error: any) {
    res.status(error.response?.status || 500).json(error.response?.data || { error: 'Failed to get file info' });
  }
});

// API: Openlist Proxy - FS Remove
app.post('/api/fs/remove', async (req, res) => {
  try {
    let token = req.headers.authorization;
    const isGuest = isValidGuest(token || '');
    if (isGuest) {
       return res.status(403).json({ error: 'Guests cannot remove files' });
    }
    const { names, dir } = req.body;
    if (!names || !dir) return res.status(400).json({ error: 'Names and dir required' });

    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/fs/remove`;
    let response = await axios.post(url, { names, dir }, {
      headers: { Authorization: token }
    });
    res.json(response.data);
  } catch (error: any) {
    res.status(error.response?.status || 500).json(error.response?.data || { error: 'Failed to remove files' });
  }
});

// Helper: Parse IMDb or TMDB external IDs from search inputs or URLs
// CRITICAL: Pure numbers like 1883, 1923, 2012 are titles/years, NOT TMDB IDs!
function parseExternalIds(input: string | any, allowPureNumbers: boolean = false) {
  if (!input || typeof input !== 'string') return null;
  const q = input.trim();

  // 1. IMDb ID (tt followed by 6 to 10 digits)
  const imdbMatch = q.match(/\b(tt\d{6,10})\b/i) || q.match(/imdb\.com\/title\/(tt\d{6,10})/i);
  if (imdbMatch) {
    return { type: 'imdb' as const, id: imdbMatch[1].toLowerCase() };
  }

  // 2. TMDB URL pattern: themoviedb.org/(movie|tv)/(\d+)
  const tmdbUrlMatch = q.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
  if (tmdbUrlMatch) {
    const mType = tmdbUrlMatch[1].toLowerCase() === 'tv' ? ('tv' as const) : ('movie' as const);
    return { type: 'tmdb' as const, mediaType: mType, id: Number(tmdbUrlMatch[2]) };
  }

  // 3. TMDB prefix: tmdb:12345, tmdb-12345, id:12345
  const tmdbPrefixMatch = q.match(/^(?:tmdb[:\-_]|id[:\-_])(\d+)$/i);
  if (tmdbPrefixMatch) {
    return { type: 'tmdb' as const, id: Number(tmdbPrefixMatch[1]) };
  }

  // 4. Pure numeric digits: only allowed when allowPureNumbers is explicitly true (search/fix metadata),
  // and ONLY for 5+ digits (to avoid hijacking shows/movies titled 1883, 1923, 2012, 300, 1917, 1408, etc.)
  if (allowPureNumbers && /^\d{5,9}$/.test(q)) {
    return { type: 'tmdb' as const, id: Number(q) };
  }

  return null;
}

// API: Openlist Proxy - FS Search
app.post('/api/fs/search', cacheMiddleware(120, true), async (req, res) => {
  try {
    let token = req.headers.authorization;
    const isGuest = isValidGuest(token || '');
    if (isGuest) token = getOpenlistApiKey();
    const { keywords, parent, includeNestedFiles } = req.body;

    const targetParent = parent || appConfig.basePath;
    const normalizedPath = path.posix.normalize(targetParent);
    const basePathNorm = path.posix.normalize(appConfig.basePath);
    if (isGuest && !normalizedPath.startsWith(basePathNorm)) {
       return res.status(403).json({ error: 'Forbidden' });
    }

    // Check if keywords might be an IMDb ID or a TMDB ID
    let resolvedTmdbId: number | null = null;
    let resolvedImdbId: string | null = null;
    let tmdbTitleForId: string | null = null;
    let resolvedMediaType: 'movie' | 'tv' | null = null;
    let resolvedYear: string | null = null;

    const tmdbKey = process.env.TMDB_API_KEY;
    const parsedExt = parseExternalIds(keywords);
    if (parsedExt && tmdbKey) {
      if (parsedExt.type === 'imdb') {
        try {
          const findRes = await axios.get(`https://api.themoviedb.org/3/find/${parsedExt.id}?api_key=${tmdbKey}&external_source=imdb_id`);
          const m = findRes.data?.movie_results?.[0];
          const t = findRes.data?.tv_results?.[0];
          if (m) {
            resolvedTmdbId = m.id;
            resolvedImdbId = parsedExt.id;
            tmdbTitleForId = m.title || m.original_title;
            resolvedMediaType = 'movie';
            resolvedYear = (m.release_date || '').substring(0, 4);
          } else if (t) {
            resolvedTmdbId = t.id;
            resolvedImdbId = parsedExt.id;
            tmdbTitleForId = t.name || t.original_name;
            resolvedMediaType = 'tv';
            resolvedYear = (t.first_air_date || '').substring(0, 4);
          }
        } catch (e) {}
      } else if (parsedExt.type === 'tmdb') {
        resolvedTmdbId = parsedExt.id;
        const targetType = parsedExt.mediaType || 'movie';
        const altType = targetType === 'tv' ? 'movie' : 'tv';
        try {
          let tRes = await axios.get(`https://api.themoviedb.org/3/${targetType}/${parsedExt.id}?api_key=${tmdbKey}`).catch(() => null);
          if (!tRes?.data?.id) {
            tRes = await axios.get(`https://api.themoviedb.org/3/${altType}/${parsedExt.id}?api_key=${tmdbKey}`).catch(() => null);
            if (tRes?.data?.id) resolvedMediaType = altType;
          } else {
            resolvedMediaType = targetType;
          }
          if (tRes?.data) {
            tmdbTitleForId = tRes.data.title || tRes.data.name || tRes.data.original_title || tRes.data.original_name;
            resolvedYear = (tRes.data.release_date || tRes.data.first_air_date || '').substring(0, 4);
            resolvedImdbId = tRes.data.imdb_id || null;
          }
        } catch (e) {}
      }
    }

    const url = `${getOpenlistUrl().replace(/\/$/, '')}/api/fs/search`;
    
    const reqBodyBase = { 
      parent: targetParent, 
      scope: 0, // 0 = all, 1 = folder, 2 = file
      page: 1,
      per_page: 10000,
      password: "" 
    };

    const getUniqId = (item: any) => '/' + (item.parent || '').replace(/^\/+/, '') + '/' + item.name;
    const seenUids = new Set<string>();
    let content: any[] = [];
    let response1: any = null;

    // Collect variations of the search keyword to ensure filesystem delimiter differences
    // (such as dashes vs spaces vs dots vs compound names, e.g. Spider-Man vs Spider Man vs Spider.Man vs Spiderman)
    // are all queried against the filesystem.
    const searchVariants = new Set<string>();
    if (keywords && typeof keywords === 'string') {
      const trimmed = keywords.trim();
      searchVariants.add(trimmed);
      if (trimmed.includes('-')) {
        searchVariants.add(trimmed.replace(/-/g, ' '));
        searchVariants.add(trimmed.replace(/-/g, '.'));
      }
      if (trimmed.includes('.')) {
        searchVariants.add(trimmed.replace(/\./g, ' '));
      }
      if (trimmed.includes(' ')) {
        searchVariants.add(trimmed.replace(/\s+/g, '.'));
        searchVariants.add(trimmed.replace(/\s+/g, '-'));
      }
      if (trimmed.includes('&')) {
        searchVariants.add(trimmed.replace(/&/g, 'and'));
      } else if (trimmed.match(/\band\b/i)) {
        searchVariants.add(trimmed.replace(/\band\b/ig, '&'));
      }
      // Compact variant for hyphenated / compound words like Spider-Man -> Spiderman
      const compact = trimmed.replace(/[\s\-_.]+/g, '');
      if (compact.length >= 4 && compact !== trimmed) {
        searchVariants.add(compact);
      }
    }

    for (const kw of searchVariants) {
      try {
        const resp = await axios.post(url, { ...reqBodyBase, keywords: kw }, { headers: { Authorization: token } });
        if (resp.data?.code === 200 && resp.data?.data?.content) {
          if (!response1) response1 = resp;
          for (const item of resp.data.data.content) {
            const uid = getUniqId(item);
            if (!seenUids.has(uid)) {
              seenUids.add(uid);
              content.push(item);
            }
          }
        }
      } catch (e) {}
    }
    
    let originalContentCount = content.length;

    // Fuzzy search using local libraryIndex
    if (keywords && typeof keywords === 'string' && keywords.length >= 2) {
       try {
           const libIndex = await getLibraryIndex(token).catch(() => []);
           if (libIndex && libIndex.length > 0) {
               const fuse = new Fuse(libIndex, {
                   keys: ['name', 'cleanName'],
                   threshold: 0.4,
                   distance: 100,
                   includeScore: true
               });
               const fuzzyResults = fuse.search(keywords);
               for (const res of fuzzyResults.slice(0, 30)) {
                   const item: any = res.item;
                   let itemParent = item.parent;
                   if (!itemParent && item.openlist_path) {
                       const parts = item.openlist_path.split('/');
                       parts.pop();
                       itemParent = parts.join('/');
                   } else if (!itemParent && item.category) {
                       itemParent = `${appConfig.basePath}/${item.category}`;
                   }
                   
                   const mappedItem = {
                       ...item,
                       parent: itemParent
                   };
                   const uid = getUniqId(mappedItem);
                   if (!seenUids.has(uid)) {
                       seenUids.add(uid);
                       content.push(mappedItem);
                   }
               }
           }
       } catch (e) {
           console.error("Fuzzy search error", e);
       }
    }
    
    if (tmdbTitleForId) {
      try {
        const response3 = await axios.post(url, { ...reqBodyBase, keywords: tmdbTitleForId }, { headers: { Authorization: token } });
        if (response3.data?.code === 200 && response3.data?.data?.content) {
          for (const item of response3.data.data.content) {
            const uid = getUniqId(item);
            if (!seenUids.has(uid)) {
              seenUids.add(uid);
              content.push(item);
            }
          }
        }
      } catch (err) {}
    }

    // MATCH BY TMDB ID OR IMDB ID IN LIBRARY INDEX
    if (resolvedTmdbId) {
      try {
        const libIndex = await getLibraryIndex(token).catch(() => []);
        if (libIndex && libIndex.length > 0) {
          const getUniqId = (item: any) => '/' + (item.parent || '').replace(/^\/+/, '') + '/' + item.name;
          const seen = new Set(content.map(getUniqId));
          for (const item of libIndex) {
            const itemTmdbId = item._jf?.tmdbId || item.tmdbId;
            if (itemTmdbId && Number(itemTmdbId) === Number(resolvedTmdbId)) {
              let itemParent = item.parent;
              if (!itemParent && item.openlist_path) {
                const parts = item.openlist_path.split('/');
                parts.pop();
                itemParent = parts.join('/');
              } else if (!itemParent && item.category) {
                itemParent = `${appConfig.basePath}/${item.category}`;
              }
              const mappedItem = {
                ...item,
                parent: itemParent,
                isExact: true
              };
              const uid = getUniqId(mappedItem);
              if (!seen.has(uid)) {
                content.unshift(mappedItem);
                seen.add(uid);
              }
            }
          }
        }
      } catch (e) {}
    }

    // MATCH BY TMDB ID OR IMDB ID IN TMDB CACHE
    if (resolvedTmdbId || resolvedImdbId) {
      try {
        const getUniqId = (item: any) => '/' + (item.parent || '').replace(/^\/+/, '') + '/' + item.name;
        const seen = new Set(content.map(getUniqId));
        for (const [key, entry] of Object.entries<any>(tmdbCache)) {
          if (!entry) continue;
          const matchId = (resolvedTmdbId && Number(entry.id) === Number(resolvedTmdbId)) ||
                          (resolvedImdbId && entry.imdb_id && String(entry.imdb_id).toLowerCase() === resolvedImdbId.toLowerCase());
          if (matchId && key.startsWith('path-')) {
            const rawPath = key.substring(5);
            const parts = rawPath.split('/').filter(Boolean);
            const name = parts.pop() || '';
            const parent = '/' + parts.join('/');
            const mappedItem = {
              name,
              parent,
              is_dir: true,
              isExact: true,
              customTitle: entry.custom_title || entry.title || entry.name
            };
            const uid = getUniqId(mappedItem);
            if (!seen.has(uid)) {
              content.unshift(mappedItem);
              seen.add(uid);
            }
          }
        }
      } catch (e) {}
    }

    // MATCH IN DIGITAL RELEASE PATHS
    if (resolvedTmdbId && appConfig.digitalReleasePaths?.[resolvedTmdbId]) {
      try {
        const manualPath = appConfig.digitalReleasePaths[resolvedTmdbId];
        const parts = manualPath.split('/').filter(Boolean);
        const name = parts.pop() || '';
        const parent = '/' + parts.join('/');
        const getUniqId = (item: any) => '/' + (item.parent || '').replace(/^\/+/, '') + '/' + item.name;
        const seen = new Set(content.map(getUniqId));
        const mappedItem = {
          name,
          parent,
          is_dir: true,
          isExact: true,
          customTitle: tmdbTitleForId || name
        };
        const uid = getUniqId(mappedItem);
        if (!seen.has(uid)) {
          content.unshift(mappedItem);
          seen.add(uid);
        }
      } catch (e) {}
    }
    
    // NEW LOGIC: SEARCH TMDB CACHE for titles available on the app
    try {
      const cleanStr = (s: any) => String(s || '').replace(/[^a-z0-9\s]/ig, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const q = cleanStr(keywords || '');
      const qTitle = tmdbTitleForId ? cleanStr(tmdbTitleForId) : null;
      if (q.length >= 2 || qTitle) {
        const matchingKeys = Object.keys(tmdbCache).filter(key => {
          const entry = tmdbCache[key];
          if (!entry) return false;
          
          if (resolvedTmdbId && Number(entry.id) === Number(resolvedTmdbId)) return true;
          
          const title = cleanStr(entry.title || '');
          const name = cleanStr(entry.name || '');
          const orig = cleanStr(entry.original_name || entry.original_title || '');
          
          if (q.length >= 2 && (title.includes(q) || name.includes(q) || orig.includes(q))) return true;
          if (qTitle && (title.includes(qTitle) || name.includes(qTitle) || orig.includes(qTitle))) return true;
          
          return false;
        });

        if (matchingKeys.length > 0) {
          const extractedCleanNames = new Set<string>();
          for (const key of matchingKeys) {
            const catMatch = key.match(/^([^-]+)-/);
            if (catMatch) {
               let cleanName = key.substring(catMatch[1].length + 1);
               if (/\-\d{4}$/.test(cleanName)) {
                 cleanName = cleanName.substring(0, cleanName.length - 5);
               }
               if (cleanName.length >= 2) {
                 extractedCleanNames.add(cleanName);
               }
            }
          }

          if (keywords && typeof keywords === 'string' && keywords.length >= 2 && process.env.TMDB_API_KEY) {
             try {
                const multiRes = await axios.get(`https://api.themoviedb.org/3/search/multi?api_key=${process.env.TMDB_API_KEY}&query=${encodeURIComponent(keywords.trim())}`);
                if (multiRes.data && multiRes.data.results) {
                   const topResults = multiRes.data.results.slice(0, 2);
                   for (const r of topResults) {
                       if (r.title && r.title.length >= 2) extractedCleanNames.add(r.title.toLowerCase());
                       if (r.name && r.name.length >= 2) extractedCleanNames.add(r.name.toLowerCase());
                       if (r.original_title && r.original_title.length >= 2) extractedCleanNames.add(r.original_title.toLowerCase());
                       if (r.original_name && r.original_name.length >= 2) extractedCleanNames.add(r.original_name.toLowerCase());
                   }
                }
             } catch(e) {}
          }

          for (const cleanName of extractedCleanNames) {
             const reqBodyClean = { ...reqBodyBase, keywords: cleanName };
             try {
                const responseClean = await axios.post(url, reqBodyClean, { headers: { Authorization: token } });
                if (responseClean.data && responseClean.data.code === 200 && responseClean.data.data && responseClean.data.data.content) {
                   const contentClean = responseClean.data.data.content;
                   const getUniqId = (item: any) => '/' + (item.parent || '').replace(/^\/+/, '') + '/' + item.name;
                   const seen = new Set(content.map(getUniqId));
                   for (const item of contentClean) {
                      const uid = getUniqId(item);
                      if (!seen.has(uid)) {
                          content.push(item);
                          seen.add(uid);
                      }
                   }
                }
             } catch (err) {}
          }
        }
      }
    } catch (e) {
       console.error("TMDB Cache search error", e);
    }

    // Standardize, roll up subfolders (e.g. SEASON 1 or nested episodes) to their parent media title,
    // and filter results so only true media titles (e.g. /home/SERIES/Bosch.2015) appear in search results.
    const isVideo = (name: any) => /\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i.test(String(name));
    const isSeasonOrSubfolderName = (name: any) => {
      const n = String(name || '').trim();
      return /^(s\d+|season\s*\d+|series\s*\d+|specials?|extras?|featurettes?|bonus|trailers?|sample|subs?|subtitles?|cd\d+|disc\d+)$/i.test(n);
    };

    const normalizedBasePath = path.posix.normalize(appConfig.basePath || '/home').replace(/\/+$/, '');
    const basePathParts = normalizedBasePath.split('/').filter(Boolean);

    const canonicalContent: any[] = [];
    for (const rawItem of content) {
      if (!rawItem || !rawItem.name) continue;

      const rawParent = (rawItem.parent || '').replace(/\\/g, '/');
      const normParent = ('/' + rawParent.replace(/^\/+/, '')).replace(/\/+$/, '');
      const rawName = String(rawItem.name).trim();
      const fullPath = normParent + '/' + rawName;
      const fullParts = fullPath.split('/').filter(Boolean);

      // Extract parts relative to base path (e.g. /home)
      let relParts: string[] = [];
      if (basePathParts.length > 0 && fullParts.length >= basePathParts.length &&
          basePathParts.every((bp, i) => bp.toLowerCase() === fullParts[i].toLowerCase())) {
        relParts = fullParts.slice(basePathParts.length);
      } else if (fullParts.length > 0 && fullParts[0].toLowerCase() === 'home') {
        relParts = fullParts.slice(1);
      } else {
        relParts = fullParts;
      }

      // We need at least 2 parts: [Category, MediaTitle] (e.g. ['SERIES', 'Bosch.2015'])
      // Skip the root base folder or a category folder itself (e.g. /home or /home/SERIES)
      if (relParts.length < 2) continue;

      const category = relParts[0];
      const catUpper = category.toUpperCase();
      const titleName = relParts[1];
      const basePrefix = basePathParts.length > 0 ? '/' + basePathParts.join('/') : '';
      const canonicalParent = `${basePrefix}/${category}`;

      if (relParts.length === 2) {
        // Direct child under category (e.g. /home/SERIES/Bosch.2015 or /home/MOVIES/Inception.mkv)
        // Never allow a season or extra subfolder to be treated as a title
        if (isSeasonOrSubfolderName(rawName)) continue;

        if (!rawItem.is_dir) {
          if (!isVideo(rawName)) continue;
          if (['KDRAMA', 'ANIME', 'SERIES'].includes(catUpper)) {
            // Loose files directly under series categories are skipped
            continue;
          }
        }

        canonicalContent.push({
          ...rawItem,
          name: rawName,
          parent: canonicalParent,
          openlist_path: `${canonicalParent}/${rawName}`,
          is_dir: Boolean(rawItem.is_dir)
        });
      } else {
        // relParts.length > 2: This is a subfolder (like /home/SERIES/Bosch.2015/SEASON 1)
        // or a nested file (like /home/SERIES/Bosch.2015/SEASON 1/ep01.mkv).
        if (isSeasonOrSubfolderName(titleName)) continue;

        const parentFolder = relParts[relParts.length - 2] || '';
        const isMultiMovieSubfolder =
          Boolean(includeNestedFiles) &&
          !rawItem.is_dir &&
          isVideo(rawName) &&
          !isSeasonOrSubfolderName(parentFolder) &&
          !/\b(?:s\d{1,2}e\d{1,3}|e\d{1,3}|ep\.?\s*\d{1,3})\b/i.test(rawName) &&
          (
            /\b(collection|trilogy|quadrilogy|duology|anthology|franchise|saga|complete|pack|box\s*set)\b/i.test(parentFolder) ||
            parseMediaName(parentFolder).cleanName.toLowerCase() !== parseMediaName(rawName).cleanName.toLowerCase()
          );

        if (isMultiMovieSubfolder) {
          canonicalContent.push({
            ...rawItem,
            name: rawName,
            parent: normParent,
            openlist_path: fullPath,
            is_dir: false
          });
        } else {
          // Roll it up to the parent series/movie title!
          canonicalContent.push({
            name: titleName,
            parent: canonicalParent,
            openlist_path: `${canonicalParent}/${titleName}`,
            is_dir: true,
            ...(rawItem.isExact ? { isExact: true } : {})
          });
        }
      }
    }

    // Dedup canonicalContent by lowercase (parent + '/' + name)
    const finalSeen = new Set<string>();
    const filteredContent: any[] = [];
    for (const item of canonicalContent) {
      const uid = (item.parent + '/' + item.name).toLowerCase();
      if (!finalSeen.has(uid)) {
        finalSeen.add(uid);
        filteredContent.push(item);
      }
    }
    
    // If no local folder was found but an ID search resolved a title, add a virtual item so the user can open it
    if (filteredContent.length === 0 && resolvedTmdbId && tmdbTitleForId) {
      const targetCat = resolvedMediaType === 'tv' ? 'SERIES' : 'MOVIES';
      const cleanTitle = tmdbTitleForId.replace(/'/g, '').replace(/[^a-zA-Z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
      const folderName = resolvedYear ? `${cleanTitle}.${resolvedYear}` : cleanTitle;
      filteredContent.push({
        name: folderName,
        parent: `${appConfig.basePath}/${targetCat}`,
        is_dir: true,
        isExact: true,
        _rec: false,
        _digital_release: true,
        id: resolvedTmdbId,
        tmdbId: resolvedTmdbId,
        customTitle: tmdbTitleForId,
        releaseDate: resolvedYear ? `${resolvedYear}-01-01` : undefined
      });
    }

    // Attach known metadata (overrides, cached TMDB entries, titles, posters, tmdbId) to search results
    filteredContent.forEach((item: any) => {
      const parentParts = (item.parent || '').split('/').filter(Boolean);
      let cat = parentParts.length > 1 ? parentParts[1].toUpperCase() : 'MOVIES';
      const cleanPath = (item.parent ? `${item.parent}/${item.name}` : item.name).replace(/^\/+/, '');
      const parsed = parseMediaName(item.name);
      
      const overriddenKey = findOverriddenKeyInCache(tmdbCache, cat, parsed.cleanName, parsed.year, cleanPath);
      let entry = null;
      if (overriddenKey && tmdbCache[overriddenKey]) {
        entry = tmdbCache[overriddenKey];
      } else if (tmdbCache[`path-${cleanPath}`]?._overridden) {
        entry = tmdbCache[`path-${cleanPath}`];
      } else if (tmdbCache[`path-/${cleanPath}`]?._overridden) {
        entry = tmdbCache[`path-/${cleanPath}`];
      }

      // If not manually overridden, check regular cached TMDB metadata
      if (!entry) {
        const pathKey1 = `path-${cleanPath}`;
        const pathKey2 = `path-/${cleanPath}`;
        const cacheKeyYear = parsed.year ? `${cat}-${parsed.cleanName.toLowerCase()}-${parsed.year}` : null;
        const cacheKeyBase = `${cat}-${parsed.cleanName.toLowerCase()}`;
        
        if (tmdbCache[pathKey1]) entry = tmdbCache[pathKey1];
        else if (tmdbCache[pathKey2]) entry = tmdbCache[pathKey2];
        else if (cacheKeyYear && tmdbCache[cacheKeyYear]) entry = tmdbCache[cacheKeyYear];
        else if (tmdbCache[cacheKeyBase]) {
          const cand = tmdbCache[cacheKeyBase];
          const candYear = (cand.release_date || cand.first_air_date || '').substring(0, 4);
          if (!parsed.year || !candYear || candYear === parsed.year) {
            entry = cand;
          }
        }
      }

      if (entry) {
        // Strict year guard: if item has a parsed year, ensure entry matches that year!
        const entryYear = (entry.release_date || entry.first_air_date || '').substring(0, 4);
        if (!parsed.year || !entryYear || parsed.year === entryYear) {
          if (!item.customTitle && (entry.custom_title || entry.title || entry.name)) {
            item.customTitle = entry.custom_title || entry.title || entry.name;
          }
          if (entry.title || entry.name) {
            item.tmdbTitle = entry.title || entry.name;
          }
          if (entry.poster_path) {
            item.poster_path = entry.poster_path;
          }
          if (entry.custom_backdrop) {
            item.custom_backdrop = entry.custom_backdrop;
          }
          if (entry.backdrop_path) {
            item.backdrop_path = entry.backdrop_path;
          }
          if (!item.poster_path && entry.custom_backdrop) {
            item.poster_path = entry.custom_backdrop;
          }
          if (entry.id) {
            item.tmdbId = entry.id;
          }
        }
      }

      // Compute exact match: does keywords match raw file/folder name, clean title, or TMDB title?
      const isExact = isExactSearchMatch(
        keywords,
        item.name,
        parsed.cleanName,
        item.tmdbTitle || item.customTitle
      );
      if (isExact) {
        item.isExact = true;
        item.isFuzzy = false;
      } else {
        item.isExact = false;
        item.isFuzzy = true;
      }
    });

    const searchStr = (tmdbTitleForId || keywords || '').toLowerCase().trim();
    if (searchStr) {
      filteredContent.sort((a, b) => {
        // 1. Exact matches strictly above fuzzy matches
        if (a.isExact && !b.isExact) return -1;
        if (!a.isExact && b.isExact) return 1;

        const aTitle = (a.customTitle || a.tmdbTitle || a.name || '').toLowerCase();
        const bTitle = (b.customTitle || b.tmdbTitle || b.name || '').toLowerCase();
        const aParsed = parseMediaName(a.name).cleanName.toLowerCase().trim();
        const bParsed = parseMediaName(b.name).cleanName.toLowerCase().trim();
        
        // 2. Exact equality on title or parsed name
        const aExact = aTitle === searchStr || aParsed === searchStr;
        const bExact = bTitle === searchStr || bParsed === searchStr;
        if (aExact && !bExact) return -1;
        if (!aExact && bExact) return 1;
        
        // 3. Starts-with
        const aStarts = aTitle.startsWith(searchStr) || aParsed.startsWith(searchStr);
        const bStarts = bTitle.startsWith(searchStr) || bParsed.startsWith(searchStr);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;
        
        // 4. Contains
        const aContains = aTitle.includes(searchStr) || aParsed.includes(searchStr);
        const bContains = bTitle.includes(searchStr) || bParsed.includes(searchStr);
        if (aContains && !bContains) return -1;
        if (!aContains && bContains) return 1;
        
        return 0;
      });
    }

    if (!response1.data || !response1.data.data) {
      response1.data = {
        code: 200,
        message: 'success',
        data: { content: filteredContent }
      };
    } else {
      response1.data.data.content = filteredContent;
    }
    if (originalContentCount === 0 && filteredContent.length > 0) {
      response1.data.data.isFuzzyFallback = true;
    }

    res.json(response1.data);
  } catch (error) {
    res.status(error.response?.status || 500).json(error.response?.data || { error: 'Failed to search files' });
  }
});

// API: TMDB Proxy with Cache
app.get('/api/meta/search_all', cacheMiddleware(3600, true), async (req, res) => {
  const { query, type, year, forceType } = req.query;
  if (!query || typeof query !== 'string') return res.status(400).json({ error: 'Query required' });
  
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) {
    return res.json({ results: [] });
  }

  try {
    const typeStr = (type as string || '').toUpperCase();
    const isTvType = (t: string) => {
      if (!t) return false;
      const upper = t.toUpperCase();
      return ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'EPISODE', 'DRAMA', 'ANIMES', 'SHOWS', 'CARTOON', 'ANIMATION', 'ASIAN_DRAMA', 'KOREAN_DRAMA', 'DOCUSERIES'].includes(upper) ||
        upper.includes('TV') || upper.includes('SHOW') || upper.includes('SERIES') || upper.includes('DRAMA') || upper.includes('ANIME') || upper.includes('CARTOON') || upper.includes('ANIMATION');
    };
    let searchType = isTvType(typeStr) ? 'tv' : 'movie';
    if (forceType && (forceType === 'movie' || forceType === 'tv')) {
       searchType = forceType;
    }
    
    // Check if query is an IMDb ID or TMDB ID (in search/fix metadata)
    const parsedExt = parseExternalIds(String(query || ''), true);
    if (parsedExt) {
      if (parsedExt.type === 'imdb') {
        try {
          const findRes = await axios.get(`https://api.themoviedb.org/3/find/${parsedExt.id}?api_key=${tmdbKey}&external_source=imdb_id`);
          const movieResults = (findRes.data?.movie_results || []).map((m: any) => ({ ...m, media_type: 'movie', imdb_id: parsedExt.id }));
          const tvResults = (findRes.data?.tv_results || []).map((t: any) => ({ ...t, media_type: 'tv', imdb_id: parsedExt.id }));
          const combined = searchType === 'tv' ? [...tvResults, ...movieResults] : [...movieResults, ...tvResults];
          if (combined.length > 0) {
            return res.json({ results: combined, page: 1, total_results: combined.length, total_pages: 1 });
          }
        } catch (e) {}
      } else if (parsedExt.type === 'tmdb') {
        try {
          const targetType = parsedExt.mediaType || searchType;
          const altType = targetType === 'tv' ? 'movie' : 'tv';
          let foundItem = null;
          try {
            const r1 = await axios.get(`https://api.themoviedb.org/3/${targetType}/${parsedExt.id}?api_key=${tmdbKey}`);
            if (r1.data && r1.data.id) {
              foundItem = { ...r1.data, media_type: targetType };
            }
          } catch (e1) {
            try {
              const r2 = await axios.get(`https://api.themoviedb.org/3/${altType}/${parsedExt.id}?api_key=${tmdbKey}`);
              if (r2.data && r2.data.id) {
                foundItem = { ...r2.data, media_type: altType };
              }
            } catch (e2) {}
          }
          if (foundItem) {
            return res.json({ results: [foundItem], page: 1, total_results: 1, total_pages: 1 });
          }
        } catch (e) {}
      }
    }

    let idResult = null;
    if (req.query.tmdbId) {
        try {
            const idRes = await axios.get(`https://api.themoviedb.org/3/${searchType}/${req.query.tmdbId}?api_key=${tmdbKey}`);
            idResult = idRes.data ? { ...idRes.data, media_type: searchType } : null;
        } catch(e) {
            try {
              const altType = searchType === 'tv' ? 'movie' : 'tv';
              const idResAlt = await axios.get(`https://api.themoviedb.org/3/${altType}/${req.query.tmdbId}?api_key=${tmdbKey}`);
              idResult = idResAlt.data ? { ...idResAlt.data, media_type: altType } : null;
            } catch (e2) {}
        }
    }

    let url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(query as string)}`;
    if (year && typeof year === 'string') {
      url += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
    }
    let response = await axios.get(url);
    
    let results = response.data.results || [];
    
    if (results.length === 0) {
      let altQuery = null;
      if (query.includes('&')) {
        altQuery = query.replace(/&/g, 'and');
      } else if (query.match(/\band\b/i)) {
        altQuery = query.replace(/\band\b/ig, '&');
      }
      
      if (altQuery) {
        let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
        if (year && typeof year === 'string') {
          altUrl += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
        }
        try {
          const altResponse = await axios.get(altUrl);
          if (altResponse.data && altResponse.data.results && altResponse.data.results.length > 0) {
            results = altResponse.data.results;
          }
        } catch(e) {}
      }
    }

    if (idResult) {
       results = results.filter((r: any) => String(r.id) !== String(idResult.id));
       results.unshift(idResult);
    }

    res.json({ ...response.data, results });
  } catch (error: any) {
    console.error('TMDB Error', error.message);
    res.json({ results: [] });
  }
});


app.post('/api/meta/batch', adminMiddleware, async (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Array required' });

  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json({});

  const results = {};
  const toFetch = [];

  for (const item of items) {
    const { query, type, year, originalName } = item;
    if (!query) continue;
    const baseQuery = query.toLowerCase().trim();
    const baseKey = `${type}-${baseQuery}`;
    
    const itemPath = item.path || (item.parent ? `${item.parent}/${item.name || originalName}` : undefined) || (item.parentPath ? `${item.parentPath}/${item.name || originalName}` : undefined);
    const normPath = itemPath ? normalizeItemPath(itemPath) : null;

    const overriddenKey = findOverriddenKeyInCache(tmdbCache, type, baseQuery, year, itemPath);
    if (overriddenKey) {
      results[originalName] = { ...tmdbCache[overriddenKey], _synced: true };
    } else {
      const pathMatch = normPath ? (tmdbCache[`path-${normPath}`] || tmdbCache[`path-home/${normPath}`]) : null;
      if (pathMatch) {
        results[originalName] = { ...pathMatch, _synced: true };
      } else {
        const cacheKey = `${type}-${baseQuery}${year ? `-${year}` : ''}`;
        const titleCandidate = tmdbCache[cacheKey];
        const isMismatchedPath = titleCandidate?._normalizedPath && normPath && titleCandidate._normalizedPath !== normPath;
        if (titleCandidate && !isMismatchedPath) {
          results[originalName] = { ...titleCandidate, _synced: true };
        } else if (year && tmdbCache[baseKey] && (!tmdbCache[baseKey]._normalizedPath || !normPath || tmdbCache[baseKey]._normalizedPath === normPath)) {
          results[originalName] = { ...tmdbCache[baseKey], _synced: true };
        } else if (tmdbCache[cacheKey] === null) {
          results[originalName] = null;
        } else {
          toFetch.push({ ...item, cacheKey, normPath });
        }
      }
    }
  }

  const chunk = 10;
  for (let i = 0; i < toFetch.length; i += chunk) {
    const batch = toFetch.slice(i, i + chunk);
    await Promise.all(batch.map(async (item) => {
      try {
        const typeStr = (item.type || '').toUpperCase();
        const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(typeStr) ? 'tv' : 'movie';
        let url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(item.query)}`;
        if (item.year) {
          url += searchType === 'movie' ? `&primary_release_year=${item.year}` : `&first_air_date_year=${item.year}`;
        }
        
        let response = await axios.get(url);
        let data = response.data;
        
        if (data.results && data.results.length === 0) {
          let altQuery = null;
          if (item.query.includes('&')) {
            altQuery = item.query.replace(/&/g, 'and');
          } else if (item.query.match(/\band\b/i)) {
            altQuery = item.query.replace(/\band\b/ig, '&');
          }
          if (altQuery) {
            let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
            if (item.year) {
              altUrl += searchType === 'movie' ? `&primary_release_year=${item.year}` : `&first_air_date_year=${item.year}`;
            }
            try {
              const altResponse = await axios.get(altUrl);
              if (altResponse.data && altResponse.data.results && altResponse.data.results.length > 0) {
                 data = altResponse.data;
              }
            } catch(e) {}
          }
        }
        
        if (data.results && data.results.length > 0) {
           let topResult = data.results[0];
           if (searchType === 'tv' && topResult.id && !topResult.status) {
               try {
                   const idRes = await axios.get(`https://api.themoviedb.org/3/tv/${topResult.id}?api_key=${tmdbKey}`);
                   if (idRes.data && idRes.data.status) {
                       topResult.status = idRes.data.status;
                       topResult.in_production = idRes.data.in_production;
                   }
               } catch(e) {}
           }
           if (item.normPath) {
             tmdbCache[`path-${item.normPath}`] = topResult;
             tmdbCache[`path-home/${item.normPath}`] = topResult;
           }
           tmdbCache[item.cacheKey] = topResult;
           results[item.originalName] = { ...topResult, _synced: false };
        } else {
           if (item.normPath) {
             tmdbCache[`path-${item.normPath}`] = null;
             tmdbCache[`path-home/${item.normPath}`] = null;
           }
           tmdbCache[item.cacheKey] = null;
           results[item.originalName] = null;
        }
      } catch (e) {
        if (item.normPath) {
          tmdbCache[`path-${item.normPath}`] = null;
          tmdbCache[`path-home/${item.normPath}`] = null;
        }
        tmdbCache[item.cacheKey] = null;
        results[item.originalName] = null;
      }
    }));
    saveDb();
  }

  res.json(results);
});

// Helper to attach status, credits, and images if missing in full mode
async function attachFullDataToItem(item: any, searchType: string, tmdbKey: string) {
   if (!item || !item.id || !tmdbKey) return false;
   let modified = false;
   const isTv = searchType === 'tv' || Boolean(item.first_air_date) || Boolean(item.name && !item.title) || Array.isArray(item.seasons) || item.media_type === 'tv' || item.number_of_seasons !== undefined;
   if (isTv && (!item.status || !item.seasons)) {
       try {
           const idRes = await axios.get(`https://api.themoviedb.org/3/tv/${item.id}?api_key=${tmdbKey}`);
           if (idRes.data) {
               if (idRes.data.status) {
                   item.status = idRes.data.status;
                   item.in_production = idRes.data.in_production;
               }
               if (idRes.data.seasons) {
                   item.seasons = idRes.data.seasons;
               }
               if (idRes.data.number_of_seasons) {
                   item.number_of_seasons = idRes.data.number_of_seasons;
               }
               if (idRes.data.number_of_episodes) {
                   item.number_of_episodes = idRes.data.number_of_episodes;
               }
               if (idRes.data.episode_run_time) {
                   item.episode_run_time = idRes.data.episode_run_time;
               }
               modified = true;
           }
       } catch(e) {}
   }
   
   if (!isTv && (!item.runtime || !item.status)) {
       try {
           const mRes = await axios.get(`https://api.themoviedb.org/3/movie/${item.id}?api_key=${tmdbKey}`, { timeout: 3500 });
           if (mRes.data) {
               if (mRes.data.runtime) {
                   item.runtime = mRes.data.runtime;
               }
               if (mRes.data.status && !item.status) {
                   item.status = mRes.data.status;
               }
               if (mRes.data.tagline && !item.tagline) {
                   item.tagline = mRes.data.tagline;
               }
               if (mRes.data.genres && (!item.genres || item.genres.length === 0)) {
                   item.genres = mRes.data.genres;
               }
               modified = true;
           }
       } catch(e) {}
   }

   if (!isTv && !item.digital_release_date) {
       try {
           const { data: rData } = await fetchMovieReleaseDates(item.id, tmdbKey, 3500);
           const usDates = rData?.results?.find((r: any) => r.iso_3166_1 === 'US') || rData?.results?.[0];
           if (usDates?.release_dates) {
               const type4 = usDates.release_dates
                   .filter((d: any) => d.type === 4 && d.release_date)
                   .map((d: any) => ({
                       rawDate: d.release_date.split('T')[0],
                       time: new Date(d.release_date).getTime()
                   }))
                   .sort((a: any, b: any) => a.time - b.time);
               if (type4.length > 0) {
                   item.digital_release_date = type4[0].rawDate;
                   modified = true;
               }
           }
       } catch(e) {}
   }
   
   if (!item.images || !item.images.logos || item.images.logos.length === 0) {
       try {
           const finalSearchType = isTv ? 'tv' : searchType;
           const imagesRes = await axios.get(`https://api.themoviedb.org/3/${finalSearchType}/${item.id}/images?api_key=${tmdbKey}&include_image_language=en,null`);
           if (imagesRes.data) {
               item.images = imagesRes.data;
               modified = true;
           }
       } catch(e) {}
   }
   return modified;
}

const tmdbReleaseDatesCache = new MemoryCache();
async function fetchMovieReleaseDates(
  movieId: string | number,
  tmdbKey: string,
  timeoutMs: number = 5000
): Promise<{ data: any; fromCache: boolean; upstreamError: boolean }> {
  const cacheKey = `rd_${movieId}`;
  const cached = tmdbReleaseDatesCache.get(cacheKey);
  if (cached) {
    return { data: cached, fromCache: true, upstreamError: false };
  }
  try {
    const rRes = await axios.get(
      `https://api.themoviedb.org/3/movie/${movieId}/release_dates?api_key=${tmdbKey}`,
      { timeout: timeoutMs, _quietRetry: true, _maxSocketRetries: 1 } as any
    );
    if (rRes.data) {
      tmdbReleaseDatesCache.set(cacheKey, rRes.data, 43200);
    }
    return { data: rRes.data, fromCache: false, upstreamError: false };
  } catch (err: any) {
    const status = err?.response?.status;
    const isUpstreamFail = !status || status >= 500 || status === 429;
    return { data: null, fromCache: false, upstreamError: isUpstreamFail };
  }
}

app.get('/api/meta/release_dates', cacheMiddleware(86400, true), async (req, res) => {
  const id = req.query.id;
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!id || !tmdbKey) return res.json({ digital_release_date: null });

  try {
    const { data: rData, upstreamError } = await fetchMovieReleaseDates(String(id), tmdbKey, 3500);
    if (upstreamError) {
      res.locals.skipApiCache = true;
      return res.json({ digital_release_date: null });
    }
    const usDates = rData?.results?.find((r: any) => r.iso_3166_1 === 'US') || rData?.results?.[0];
    if (usDates?.release_dates) {
      const type4Dates = usDates.release_dates
        .filter((d: any) => d.type === 4 && d.release_date)
        .map((d: any) => ({
          rawDate: d.release_date.split('T')[0],
          time: new Date(d.release_date).getTime()
        }))
        .sort((a: any, b: any) => a.time - b.time);
      if (type4Dates.length > 0) {
        return res.json({ digital_release_date: type4Dates[0].rawDate });
      }
    }
    res.json({ digital_release_date: null });
  } catch (e) {
    res.locals.skipApiCache = true;
    res.json({ digital_release_date: null });
  }
});

app.get('/api/meta/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({ version: globalMetaVersion });
});

app.get('/api/meta/search', cacheMiddleware(3600, true), async (req, res) => {
  const { query, type, year, tmdbId, full, path: itemPath } = req.query; // type can be 'movie' or 'tv'
  if (!query || typeof query !== 'string') return res.status(400).json({ error: 'Query required' });
  
  const baseQuery = query.toLowerCase().trim();
  const baseKey = `${type}-${baseQuery}`;
  const cacheKey = `${type}-${baseQuery}${year ? `-${year}` : ''}`;
  
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) {
    return res.json(null);
  }

  const typeStr = (type as string || '').toUpperCase();
  const isTvType = (t: string) => {
    if (!t) return false;
    const upper = t.toUpperCase();
    return ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'EPISODE', 'DRAMA', 'ANIMES', 'SHOWS', 'CARTOON', 'ANIMATION', 'ASIAN_DRAMA', 'KOREAN_DRAMA', 'DOCUSERIES'].includes(upper) ||
      upper.includes('TV') || upper.includes('SHOW') || upper.includes('SERIES') || upper.includes('DRAMA') || upper.includes('ANIME') || upper.includes('CARTOON') || upper.includes('ANIMATION');
  };
  const searchType = isTvType(typeStr) ? 'tv' : 'movie';

  const rawPath = itemPath ? (itemPath as string).trim() : null;
  const isGeneric = rawPath ? isGenericCategoryRoot(rawPath) : true;
  const cleanPath = (rawPath && !isGeneric) ? rawPath.replace(/^\/+/, '') : null;
  const pathKey1 = cleanPath ? `path-${cleanPath}` : null;
  const pathKey2 = cleanPath ? `path-/${cleanPath}` : null;
  const pathKey = cleanPath ? `path-/${cleanPath}` : null;

  const attachFullData = async (item: any) => {
     return await attachFullDataToItem(item, searchType, tmdbKey);
  };

  const overriddenKey = findOverriddenKeyInCache(tmdbCache, type as string, baseQuery, year ? String(year).trim() : null, rawPath);

  // ALWAYS prioritize manually overridden items
  const normPath = cleanPath ? normalizeItemPath(cleanPath) : null;
  const pathCandidates = normPath ? [
    `path-${normPath}`,
    `path-/${normPath}`,
    `path-home/${normPath}`,
    `path-/home/${normPath}`,
    pathKey1,
    pathKey2
  ].filter(Boolean) as string[] : [];

  let cachedItem = null;
  let cacheKeyToUpdate = null;
  if (overriddenKey && tmdbCache[overriddenKey]) {
    cachedItem = tmdbCache[overriddenKey];
    cacheKeyToUpdate = overriddenKey;
  } else if (pathCandidates.length > 0) {
    for (const pk of pathCandidates) {
      if (tmdbCache[pk] !== undefined && tmdbCache[pk] !== null) {
        cachedItem = tmdbCache[pk];
        cacheKeyToUpdate = pk;
        break;
      }
    }
  }
  
  if (!cachedItem && tmdbCache[cacheKey] !== undefined) {
    const cand = tmdbCache[cacheKey];
    const candNorm = cand?._normalizedPath || (cand?._overriddenPath ? normalizeItemPath(cand._overriddenPath) : null);
    if (!candNorm || !normPath || candNorm === normPath) {
      const candYear = (cand?.release_date || cand?.first_air_date || '').substring(0, 4);
      if (!year || !candYear || String(year).trim() === candYear) {
        cachedItem = cand;
        cacheKeyToUpdate = cacheKey;
      }
    }
  } else if (!cachedItem && !year && tmdbCache[baseKey] !== undefined) {
    const cand = tmdbCache[baseKey];
    const candNorm = cand?._normalizedPath || (cand?._overriddenPath ? normalizeItemPath(cand._overriddenPath) : null);
    if (!candNorm || !normPath || candNorm === normPath) {
      cachedItem = cand;
      cacheKeyToUpdate = baseKey;
    }
  }

  // Strict year mismatch safeguard: If caller requested a specific year and non-overridden cachedItem has a contradicting year, discard cachedItem!
  if (cachedItem && !cachedItem._overridden && year) {
    const candYear = (cachedItem.release_date || cachedItem.first_air_date || '').substring(0, 4);
    if (candYear && candYear !== String(year).trim()) {
      cachedItem = null;
      cacheKeyToUpdate = null;
    }
  }

  if (cachedItem !== undefined && cachedItem !== null) {
      if (full === 'true') {
          try {
              const modified = await attachFullData(cachedItem);
              if (modified && cacheKeyToUpdate) {
                  tmdbCache[cacheKeyToUpdate] = cachedItem;
                  saveDb();
              }
          } catch (e) {}
      }
      return res.json({ ...cachedItem, _synced: true });
  } else if (cachedItem === null && cacheKeyToUpdate) {
      return res.json(null);
  }

  try {
    let data: any = { results: [] };
    // Openlist folder names must ONLY be matched by title, NEVER parsed as TMDB or IMDb IDs!
    // tmdbId is only used when explicitly passed via query parameter (e.g. from Jellyfin or manual path override)
    const targetTmdbId = tmdbId ? Number(tmdbId) : null;
    if (targetTmdbId && !isNaN(targetTmdbId)) {
        try {
            const idRes = await axios.get(`https://api.themoviedb.org/3/${searchType}/${targetTmdbId}?api_key=${tmdbKey}`);
            if (idRes.data) {
                data = { results: [idRes.data] };
            }
        } catch(e) {
            try {
              const altType = searchType === 'tv' ? 'movie' : 'tv';
              const idResAlt = await axios.get(`https://api.themoviedb.org/3/${altType}/${targetTmdbId}?api_key=${tmdbKey}`);
              if (idResAlt.data) {
                data = { results: [idResAlt.data] };
              }
            } catch (e2) {}
        }
    }
    
    if (data.results.length === 0) {
        let url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}`;
        if (year && typeof year === 'string') {
          url += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
        }
        try {
            let response = await axios.get(url);
            data = response.data;
        } catch(e) {}
    }
    
    if (data.results && data.results.length === 0) {
      let altQuery = null;
      if (query.includes('&')) {
        altQuery = query.replace(/&/g, 'and');
      } else if (query.match(/\band\b/i)) {
        altQuery = query.replace(/\band\b/ig, '&');
      }
      if (altQuery) {
        let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
        if (year && typeof year === 'string') {
          altUrl += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
        }
        try {
          const altResponse = await axios.get(altUrl);
          if (altResponse.data && altResponse.data.results && altResponse.data.results.length > 0) {
             data = altResponse.data;
          }
        } catch(e) {}
      }
    }
    
    if (data.results && data.results.length === 0 && year && typeof year === 'string') {
      const prevYear = (parseInt(year) - 1).toString();
      let urlPrevYear = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}`;
      urlPrevYear += searchType === 'movie' ? `&primary_release_year=${prevYear}` : `&first_air_date_year=${prevYear}`;
      try {
        const prevRes = await axios.get(urlPrevYear);
        if (prevRes.data?.results?.length > 0) {
          data = prevRes.data;
        } else {
          // STILL failing, try entirely WITHOUT a year but only accept candidates close to requested year!
          let urlNoYear = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}`;
          try {
            const noYearRes = await axios.get(urlNoYear);
            if (noYearRes.data?.results?.length > 0) {
              if (year && typeof year === 'string') {
                const reqYear = parseInt(year);
                const matchingResults = noYearRes.data.results.filter((cand: any) => {
                  const candYear = parseInt((cand.release_date || cand.first_air_date || '').substring(0, 4));
                  return candYear && Math.abs(candYear - reqYear) <= 1;
                });
                if (matchingResults.length > 0) {
                  data = { results: matchingResults };
                }
              } else {
                data = noYearRes.data;
              }
            } else {
                let altQuery = null;
                if (query.includes('&')) altQuery = query.replace(/&/g, 'and');
                else if (query.match(/\band\b/i)) altQuery = query.replace(/\band\b/ig, '&');
                if (altQuery) {
                  let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
                  const altPrevRes = await axios.get(altUrl);
                  if (altPrevRes.data?.results?.length > 0) {
                    if (year && typeof year === 'string') {
                      const reqYear = parseInt(year);
                      const matchingAlt = altPrevRes.data.results.filter((cand: any) => {
                        const candYear = parseInt((cand.release_date || cand.first_air_date || '').substring(0, 4));
                        return candYear && Math.abs(candYear - reqYear) <= 1;
                      });
                      if (matchingAlt.length > 0) data = { results: matchingAlt };
                    } else {
                      data = altPrevRes.data;
                    }
                  }
                }
            }
          } catch(e) {}
        }
      } catch(e) {}
    }
    
    // If still no results, try opposite media type (e.g. TV show searched as movie or vice versa)
    if (data.results && data.results.length === 0) {
      const oppType = searchType === 'tv' ? 'movie' : 'tv';
      let oppUrl = `https://api.themoviedb.org/3/search/${oppType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}`;
      if (year && typeof year === 'string') {
        oppUrl += oppType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
      }
      try {
        const oppRes = await axios.get(oppUrl);
        if (oppRes.data?.results?.length > 0) {
          data = oppRes.data;
        } else {
          // Try oppType without year
          const oppNoYearRes = await axios.get(`https://api.themoviedb.org/3/search/${oppType}?api_key=${tmdbKey}&query=${encodeURIComponent(query)}`);
          if (oppNoYearRes.data?.results?.length > 0) {
            if (year && typeof year === 'string') {
              const reqYear = parseInt(year);
              const matchingOpp = oppNoYearRes.data.results.filter((cand: any) => {
                const candYear = parseInt((cand.release_date || cand.first_air_date || '').substring(0, 4));
                return candYear && Math.abs(candYear - reqYear) <= 1;
              });
              if (matchingOpp.length > 0) data = { results: matchingOpp };
            } else {
              data = oppNoYearRes.data;
            }
          }
        }
      } catch (e) {}
    }
    
    if (data.results && data.results.length > 0) {
       if (full === 'true') await attachFullData(data.results[0]);
       if (normPath) {
           tmdbCache[`path-${normPath}`] = data.results[0];
           tmdbCache[`path-home/${normPath}`] = data.results[0];
           if (pathKey) tmdbCache[pathKey] = data.results[0];
       } else {
           tmdbCache[cacheKey] = data.results[0];
       }
       saveDb();
       return res.json({ ...data.results[0], _synced: false });
    }
    res.json(null);
  } catch (error: any) {
    res.json(null);
  }
});

app.get('/api/meta/videos', cacheMiddleware(3600, true), async (req, res) => {
  const { id, type } = req.query;
  if (!id || !type) return res.status(400).json({ error: 'id and type required' });
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json(null);

  try {
    const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(String(type).toUpperCase()) ? 'tv' : 'movie';
    let response = await axios.get(`https://api.themoviedb.org/3/${searchType}/${id}/videos?api_key=${tmdbKey}`);
    res.json(response.data);
  } catch (err: any) {
    res.json(null);
  }
});

// Credits endpoint for Cast & Crew (cached for fast repeated loads)
app.get('/api/meta/credits', cacheMiddleware(86400, true), async (req, res) => {
  const { id, type } = req.query;
  if (!id) return res.status(400).json({ error: 'id required' });
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json({ id, cast: [], crew: [] });

  try {
    const typeStr = String(type || '').toUpperCase();
    const isTv = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'EPISODE'].includes(typeStr) || String(type).toLowerCase() === 'tv';
    const searchType = isTv ? 'tv' : 'movie';
    const altType = searchType === 'tv' ? 'movie' : 'tv';

    let response: any = null;
    try {
      response = await axios.get(`https://api.themoviedb.org/3/${searchType}/${id}/credits?api_key=${tmdbKey}`, { timeout: 4500 });
    } catch (e) {
      try {
        response = await axios.get(`https://api.themoviedb.org/3/${altType}/${id}/credits?api_key=${tmdbKey}`, { timeout: 4500 });
      } catch (e2) {}
    }

    if (response?.data) {
      return res.json(response.data);
    }
    res.json({ id, cast: [], crew: [] });
  } catch (err: any) {
    res.json({ id, cast: [], crew: [] });
  }
});

// Person details endpoint for actor and director profiles
app.get('/api/meta/person/:id', cacheMiddleware(86400, true), async (req, res) => {
  const { id } = req.params;
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!id || !tmdbKey) return res.status(404).json({ error: 'Not found' });

  try {
    const response = await axios.get(`https://api.themoviedb.org/3/person/${id}?api_key=${tmdbKey}&append_to_response=combined_credits`, { timeout: 4500 });
    res.json(response.data);
  } catch (err: any) {
    res.status(404).json({ error: 'Person not found' });
  }
});

// Sync actors shown on a movie/show Details page into the local SQLite `actors` table
app.post('/api/actors/sync', authenticatedMiddleware, async (req, res) => {
  try {
    const { openlistPath, tmdbId, mediaType, title, posterPath, releaseYear, category, actors } = req.body || {};
    if (typeof openlistPath !== 'string' || !openlistPath.trim() || isGenericCategoryRoot(openlistPath)) {
      return res.status(400).json({ error: 'A valid OpenList media path is required' });
    }
    if (!Array.isArray(actors) || actors.length === 0) {
      return res.json({ success: true, count: 0 });
    }

    const count = await upsertActorsForMedia(
      {
        openlistPath: openlistPath.trim(),
        tmdbId: tmdbId !== undefined && tmdbId !== null ? Number(tmdbId) : null,
        mediaType: typeof mediaType === 'string' ? mediaType : 'movie',
        title: typeof title === 'string' ? title : null,
        posterPath: typeof posterPath === 'string' ? posterPath : null,
        releaseYear: typeof releaseYear === 'string' || typeof releaseYear === 'number' ? String(releaseYear) : null,
        category: typeof category === 'string' ? category : null
      },
      actors
    );

    res.json({ success: true, count });
  } catch (err: any) {
    console.error('[Actors Sync Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to save actor links' });
  }
});

// Read all local library movies/shows linked to an actor directly from SQLite (zero external API calls)
app.get('/api/actors/:actorId/media', authenticatedMiddleware, async (req, res) => {
  try {
    const actorId = Number(req.params.actorId);
    if (!Number.isInteger(actorId) || actorId <= 0) {
      return res.status(400).json({ error: 'Invalid actor ID' });
    }
    const items = await getMediaByActor(actorId);
    res.json({ success: true, actorId, items });
  } catch (err: any) {
    console.error('[Actors Lookup Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to fetch actor media' });
  }
});

// Read actors linked to a specific OpenList movie/show path directly from SQLite
app.get('/api/actors/by-path', authenticatedMiddleware, async (req, res) => {
  try {
    const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    if (!rawPath || isGenericCategoryRoot(rawPath)) {
      return res.status(400).json({ error: 'A valid OpenList path is required' });
    }
    const actors = await getActorsByMediaPath(rawPath);
    res.json({ success: true, path: rawPath, actors });
  } catch (err: any) {
    console.error('[Actors Path Lookup Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to fetch actors for path' });
  }
});

app.get('/api/meta/images', cacheMiddleware(3600, true), async (req, res) => {
  const { id, type, lang } = req.query;
  if (!id || !type) return res.status(400).json({ error: 'id and type required' });
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json(null);

  try {
    const typeStr = String(type).toUpperCase();
    const isTv = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW'].includes(typeStr) || String(type).toLowerCase() === 'tv';
    const searchType = isTv ? 'tv' : 'movie';
    const altType = searchType === 'tv' ? 'movie' : 'tv';
    const imageLangs = typeof lang === 'string' && lang.trim() ? lang.trim() : 'null,en,ja,ko,zh,es,fr,de,it,pt';
    
    let response: any = null;
    try {
      response = await axios.get(`https://api.themoviedb.org/3/${searchType}/${id}/images?api_key=${tmdbKey}&include_image_language=${imageLangs}`);
    } catch (e) {
      try {
        response = await axios.get(`https://api.themoviedb.org/3/${altType}/${id}/images?api_key=${tmdbKey}&include_image_language=${imageLangs}`);
      } catch (e2) {}
    }

    // Fallback: if no logos found with language filter, query without language filter
    if (!response?.data?.logos || response.data.logos.length === 0) {
      try {
        const fallbackRes = await axios.get(`https://api.themoviedb.org/3/${searchType}/${id}/images?api_key=${tmdbKey}`);
        if (fallbackRes.data?.logos && fallbackRes.data.logos.length > 0) {
          response = fallbackRes;
        } else {
          const fallbackAltRes = await axios.get(`https://api.themoviedb.org/3/${altType}/${id}/images?api_key=${tmdbKey}`);
          if (fallbackAltRes.data?.logos && fallbackAltRes.data.logos.length > 0) {
            response = fallbackAltRes;
          }
        }
      } catch (e3) {}
    }

    res.json(response?.data || { id, logos: [], backdrops: [], posters: [] });
  } catch (err: any) {
    res.json({ id, logos: [], backdrops: [], posters: [] });
  }
});

let filesScanJob = {
  isRunning: false,
  message: '',
  count: 0,
  total: 0,
  failedItems: [] as string[]
};

app.get('/api/meta/scan_files/status', (req, res) => {
  res.json(filesScanJob);
});

app.post('/api/meta/scan_files/start', adminMiddleware, async (req, res) => {
  if (filesScanJob.isRunning) {
    return res.json({ success: false, message: 'Already running' });
  }

  const token = getOpenlistApiKey();
  if (!token) return res.status(500).json({ error: 'Openlist API key missing' });

  filesScanJob = {
    isRunning: true,
    message: 'Starting files & folders scan...',
    count: 0,
    total: 0,
    failedItems: []
  };
  
  (async () => {
    try {
      const index = await getLibraryIndex(token, true); // true forces refresh of library root
      filesScanJob.total = index.length;
      
      const openlistUrl = getOpenlistUrl().replace(/\/$/, '');
      const listUrl = `${openlistUrl}/api/fs/list`;
      
      for (let i = 0; i < index.length; i++) {
        if (!filesScanJob.isRunning) break;
        
        const item = index[i];
        filesScanJob.message = `Scanning folder: ${item.name} (${i + 1}/${index.length})`;
        
        const reqPath = item.openlist_path || (item.path ? item.path : `${appConfig.basePath}/${item.category}/${item.name}`);
        const normalizedPath = path.posix.normalize(reqPath);
        
        try {
            const payload: any = { path: normalizedPath, password: "", refresh: true };
            let response = await axios.post(listUrl, payload, {
              headers: { Authorization: token }
            });
            
            if (response.data?.code === 200) {
                const cacheKey = `fs_list_shared_${normalizedPath}`;
                apiCache.set(cacheKey, response.data, 86400); // cache for 24 hours
                // writeSQLiteJSON disabled
                filesScanJob.count++;
                
                // If TV series, optionally scan seasons recursively
                const isTvCategory = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'EPISODE'].includes((item.category || '').toUpperCase());
                if (isTvCategory && response.data.data?.content) {
                    const content = response.data.data.content;
                    
                    // Attempt to find TMDB ID for fetching episode metadata
                    let tvId = null;
                    const { cleanName, year } = parseMediaName(item.name);
                    const baseQuery = cleanName.toLowerCase().trim();
                    const searchType = 'tv';
                    const cacheKeyItem = `${searchType}-${baseQuery}${year ? `-${year}` : ''}`;
                    const baseKey = `${searchType}-${baseQuery}`;
                    
                    const cleanPathForOverride = normalizedPath.replace(/^\/+/, '');
                    const overriddenKey = findOverriddenKeyInCache(tmdbCache, searchType, baseQuery, year, cleanPathForOverride);
                    
                    let cachedTmdb = null;
                    if (overriddenKey && tmdbCache[overriddenKey]) {
                        cachedTmdb = tmdbCache[overriddenKey];
                    } else if (tmdbCache[cacheKeyItem]) {
                        cachedTmdb = tmdbCache[cacheKeyItem];
                    } else if (year && tmdbCache[baseKey]) {
                        cachedTmdb = tmdbCache[baseKey];
                    } else if (tmdbCache[`path-${cleanPathForOverride}`]) {
                        cachedTmdb = tmdbCache[`path-${cleanPathForOverride}`];
                    } else if (tmdbCache[`path-/${cleanPathForOverride}`]) {
                        cachedTmdb = tmdbCache[`path-/${cleanPathForOverride}`];
                    }
                    if (cachedTmdb) tvId = cachedTmdb.id;
                    const tmdbKey = process.env.TMDB_API_KEY;

                    for (const subItem of content) {
                        if (subItem.is_dir) {
                            const seasonPath = `${normalizedPath}/${subItem.name}`;
                            const seasonNormPath = path.posix.normalize(seasonPath);
                            
                            try {
                                const subPayload: any = { path: seasonNormPath, password: "", refresh: true, page: 1, per_page: 0 };
                                const subRes = await axios.post(listUrl, subPayload, { headers: { Authorization: token } });
                                if (subRes.data?.code === 200) {
                                    const subCacheKey = `fs_list_shared_${seasonNormPath}`;
                                    apiCache.set(subCacheKey, subRes.data, 86400);
                                    // writeSQLiteJSON disabled
                                }
                            } catch (e) {}

                            // --- Fetch Episode Metadata & Images ---
                            if (tvId && tmdbKey) {
                                const sMatch = subItem.name.match(/season\s*(\d+)/i) || subItem.name.match(/^s(\d+)/i);
                                let seasonNum = sMatch ? parseInt(sMatch[1], 10) : null;
                                if (seasonNum === null && subItem.name.toLowerCase().includes('specials')) {
                                   seasonNum = 0;
                                }
                                
                                if (seasonNum !== null) {
                                    try {
                                        const tmdbSeasonCacheKey = `${tvId}_${seasonNum}`;
                                        let seasonData = tmdbSeasonCache[tmdbSeasonCacheKey];
                                        
                                        if (!seasonData) {
                                            const seasonUrl = `https://api.themoviedb.org/3/tv/${tvId}/season/${seasonNum}?api_key=${tmdbKey}`;
                                            const tmdbRes = await axios.get(seasonUrl);
                                            if (tmdbRes.data) {
                                                tmdbSeasonCache[tmdbSeasonCacheKey] = tmdbRes.data;
                                                // tmdbSeasonCache save disabled
                                                seasonData = tmdbRes.data;
                                            }
                                        }

                                        // Background image pre-caching is disabled to save disk space and DB load.
                                        // The client will fetch directly from TMDB API.
                                    } catch (e) {
                                        console.error(`Failed to fetch TMDB episode metadata for TV ${tvId} Season ${seasonNum}`);
                                    }
                                }
                            }

                            await new Promise(resolve => setTimeout(resolve, 200));
                        }
                    }
                }
            }
        } catch (err) {
            filesScanJob.failedItems.push(item.name);
        }
        
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      
      filesScanJob.isRunning = false;
      filesScanJob.message = `Finished files scan. Processed ${filesScanJob.count} folders.`;
    } catch (error: any) {
      filesScanJob.isRunning = false;
      filesScanJob.message = `Error during scan: ${error.message}`;
    }
  })();
  
  res.json({ success: true, message: 'Started' });
});

app.post('/api/meta/scan_files/stop', adminMiddleware, (req, res) => {
  filesScanJob.isRunning = false;
  filesScanJob.message = 'Scan stopped.';
  res.json({ success: true, message: 'Stopped' });
});

let creditsScanJob = {
  isRunning: false,
  message: '',
  count: 0,
  total: 0,
  failedItems: [] as string[]
};

// scan_credits status removed

// scan_credits start removed

// scan_credits stop removed

let imagesScanJob = {
  isRunning: false,
  message: '',
  count: 0,
  total: 0,
  failedItems: [] as string[]
};

app.get('/api/meta/scan_images/status', (req, res) => {
  res.json(imagesScanJob);
});

app.post('/api/meta/scan_images/start', adminMiddleware, (req, res) => {
  if (imagesScanJob.isRunning) {
    return res.json({ success: false, message: 'Already running' });
  }

  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.status(500).json({ error: 'TMDB key missing' });

  imagesScanJob = {
    isRunning: true,
    message: 'Starting images/logos scan...',
    count: 0,
    total: 0,
    failedItems: []
  };
  
  (async () => {
    try {
      const keys = Object.keys(tmdbCache).filter(k => tmdbCache[k] && tmdbCache[k].id);
      
      const keysToScan = keys.filter(k => {
          const item = tmdbCache[k];
          return item && item.id && !item.images;
      });

      imagesScanJob.total = keysToScan.length;
      
      let modified = false;
      for (let i = 0; i < keysToScan.length; i++) {
        if (!imagesScanJob.isRunning) break;
        
        const key = keysToScan[i];
        const item = tmdbCache[key];
        
        if (item && item.id) {
          const category = key.split('-')[0];
          if (category) {
            imagesScanJob.message = `Scanning images for: ${item.title || item.name} (${i + 1}/${keysToScan.length})`;
            
            try {
              const isTvType = (t: string) => ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'EPISODE'].includes(t.toUpperCase());
              const searchType = isTvType(category) ? 'tv' : 'movie';
              let response = await axios.get(`https://api.themoviedb.org/3/${searchType}/${item.id}/images?api_key=${tmdbKey}&include_image_language=en,null`);
              if (response.data) {
                tmdbCache[key].images = response.data;
                modified = true;
                imagesScanJob.count++;
              }
            } catch (err) {
               imagesScanJob.failedItems.push(item.title || item.name || String(item.id));
            }
            
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        }
      }
      
      if (modified) {
        await saveDb();
      }
      
      imagesScanJob.isRunning = false;
      imagesScanJob.message = `Finished images scan. Processed ${imagesScanJob.count} items.`;
    } catch (error: any) {
      imagesScanJob.isRunning = false;
      imagesScanJob.message = `Error during scan: ${error.message}`;
    }
  })();
  
  res.json({ success: true, message: 'Started' });
});

app.post('/api/meta/scan_images/stop', adminMiddleware, (req, res) => {
  imagesScanJob.isRunning = false;
  imagesScanJob.message = 'Scan stopped.';
  res.json({ success: true, message: 'Stopped' });
});

// Credits endpoint removed

// Person endpoint removed

app.get('/api/meta/tv_details', cacheMiddleware(3600, true), async (req, res) => {
  const { tvId } = req.query;
  if (!tvId) return res.status(400).json({ error: 'tvId required' });
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json(null);

  try {
    let response = await axios.get(`https://api.themoviedb.org/3/tv/${tvId}?api_key=${tmdbKey}`);
    res.json(response.data);
  } catch (err: any) {
    res.json(null);
  }
});

app.get('/api/meta/movie_details', cacheMiddleware(3600, true), async (req, res) => {
  const { movieId } = req.query;
  if (!movieId) return res.status(400).json({ error: 'movieId required' });
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json(null);

  try {
    let response = await axios.get(`https://api.themoviedb.org/3/movie/${movieId}?api_key=${tmdbKey}`);
    res.json(response.data);
  } catch (err: any) {
    res.json(null);
  }
});

app.get('/api/meta/tv_season', cacheMiddleware(3600, true), async (req, res) => {
  const { tvId, season } = req.query;
  if (!tvId || !season) return res.status(400).json({ error: 'tvId and season required' });
  
  const cacheKey = `${tvId}_${season}`;
  if (tmdbSeasonCache[cacheKey]) {
      return res.json(tmdbSeasonCache[cacheKey]);
  }

  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json(null);

  try {
    let response = await axios.get(`https://api.themoviedb.org/3/tv/${tvId}/season/${season}?api_key=${tmdbKey}`);
    if (response.data) {
        tmdbSeasonCache[cacheKey] = response.data;
        saveSeasonCache();
    }
    res.json(response.data);
  } catch (err: any) {
    res.json(null);
  }
});

app.get('/api/meta/collections', cacheMiddleware(3600, true), (req, res) => {
  const collections: Record<number, any> = {};
  for (const key in tmdbCache) {
    const item = tmdbCache[key];
    if (item && item.belongs_to_collection) {
      const cId = item.belongs_to_collection.id;
      if (!collections[cId]) {
        collections[cId] = {
           id: cId,
           name: item.belongs_to_collection.name,
           poster_path: item.belongs_to_collection.poster_path,
           backdrop_path: item.belongs_to_collection.backdrop_path,
           queries: new Set<string>()
        };
      }
      const match = key.match(/^[a-zA-Z]+-(.+?)(?:-\d{4})?$/);
      if (match) {
          collections[cId].queries.add(match[1]);
      } else {
          collections[cId].queries.add(key.replace(/^[a-zA-Z]+-/, ''));
      }
    }
  }
  
  const result = Object.values(collections).map(c => ({
    ...c,
    queries: Array.from(c.queries)
  }));
  
  res.json({ success: true, collections: result });
});

// User Custom Collections Persistence & OpenList Path Reconciliation
const COLLECTION_PATH_VERSION = 2;
const collectionPathAttemptCooldown = new Map<string, number>();
let collectionReconcileInFlight: Promise<boolean> | null = null;

function isCollectionVideoFile(name: any): boolean {
  return /\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i.test(String(name || ''));
}

function isCollectionExtraOrSample(name: any): boolean {
  return /\b(sample|trailer|featurette|bonus|behind[\s._-]*the[\s._-]*scenes|deleted[\s._-]*scenes)\b/i.test(String(name || ''));
}

function isCollectionPackDirName(dirName: string): boolean {
  return /\b(collection|trilogy|quadrilogy|duology|pentalogy|hexalogy|anthology|franchise|saga|complete|pack|box\s*set|series|movies|films|4k|uhd|1080p)\b/i.test(String(dirName || ''));
}

function normalizeCollectionSlashes(p: any): string {
  if (!p || typeof p !== 'string') return '';
  let clean = p.replace(/\\/g, '/').trim();
  if (!clean) return '';
  if (!clean.startsWith('/')) clean = '/' + clean;
  return clean.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
}

function extractCategoryFromOpenlistPath(fullOrParentPath: string, fallback = 'MOVIES'): string {
  const parts = String(fullOrParentPath || '').replace(/^\/+/, '').split('/').filter(Boolean);
  if (parts.length === 0) return fallback;
  if (parts[0].toLowerCase() === 'home') {
    return parts[1] || fallback;
  }
  return parts[0] || fallback;
}

function normalizeMatchText(s: any): string {
  return String(s || '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripMediaExtension(name: any): string {
  return String(name || '').replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, '').trim();
}

function extractStoredCollectionPathInfo(item: any): {
  explicitFullPath: string | null;
  explicitParent: string | null;
  candidatePath: string | null;
} {
  const rawFull = [item?.openlist_path, item?.path, item?.detailsPath, item?.fullPath]
    .find((v) => typeof v === 'string' && v.trim().length > 0);
  const rawParent = [item?.parentPath, item?.parent, item?._parent]
    .find((v) => typeof v === 'string' && v.trim().length > 0);

  let explicitFullPath: string | null = null;
  if (rawFull) {
    const normFull = normalizeCollectionSlashes(rawFull);
    if (/^\/home(?:\/|$)/i.test(normFull) || normFull.split('/').filter(Boolean).length >= 2) {
      explicitFullPath = normFull;
    }
  }

  let explicitParent: string | null = null;
  if (rawParent) {
    const normParent = normalizeCollectionSlashes(rawParent);
    if (/^\/home(?:\/|$)/i.test(normParent) || normParent.split('/').filter(Boolean).length >= 1) {
      explicitParent = normParent;
    }
  }

  let candidatePath: string | null = null;
  if (explicitFullPath) {
    candidatePath = explicitFullPath;
  } else if (explicitParent && item?.name) {
    candidatePath = `${explicitParent}/${String(item.name).trim()}`.replace(/\/+/g, '/');
  }

  return { explicitFullPath, explicitParent, candidatePath };
}

function normalizeCollectionItemSync(item: any): { item: any; changed: boolean } {
  if (!item || typeof item !== 'object') return { item, changed: false };
  let changed = false;
  const next = { ...item };

  const { explicitFullPath, explicitParent } = extractStoredCollectionPathInfo(next);
  if (explicitFullPath) {
    const parts = explicitFullPath.split('/').filter(Boolean);
    const leaf = parts[parts.length - 1] || next.name;
    const parent = parts.length > 1 ? '/' + parts.slice(0, -1).join('/') : '/home';

    if (!next.parentPath || next.parentPath !== parent) {
      next.parentPath = parent;
      changed = true;
    }
    if (next.openlist_path !== explicitFullPath) {
      next.openlist_path = explicitFullPath;
      changed = true;
    }
    if (next.path !== explicitFullPath) {
      next.path = explicitFullPath;
      changed = true;
    }
    if (leaf && !next.name) {
      next.name = leaf;
      changed = true;
    }
    const inferredCat = extractCategoryFromOpenlistPath(parent, next.category || 'MOVIES');
    if (inferredCat && (!next.category || next.category.toLowerCase() === 'movies' && inferredCat !== next.category)) {
      next.category = inferredCat;
      changed = true;
    }
  } else if (explicitParent) {
    if (next.parentPath !== explicitParent) {
      next.parentPath = explicitParent;
      changed = true;
    }
    if (next.name) {
      const full = `${explicitParent}/${String(next.name).trim()}`.replace(/\/+/g, '/');
      if (!next.openlist_path) {
        next.openlist_path = full;
        changed = true;
      }
      if (!next.path) {
        next.path = full;
        changed = true;
      }
    }
    const inferredCat = extractCategoryFromOpenlistPath(explicitParent, next.category || 'MOVIES');
    if (inferredCat && !next.category) {
      next.category = inferredCat;
      changed = true;
    }
  }

  return { item: next, changed };
}

function needsOpenlistPathResolution(item: any): boolean {
  if (!item || typeof item !== 'object' || (!item.name && !item.title)) return false;
  if (Number(item._pathResolvedV2 || 0) >= COLLECTION_PATH_VERSION && item.parentPath && item.openlist_path) {
    return false;
  }
  return true;
}

async function checkOpenlistObject(
  openlistUrl: string,
  targetPath: string,
  token: string
): Promise<{ status: 'found'; data: any } | { status: 'not_found' } | { status: 'auth_error' } | { status: 'transient_error' }> {
  try {
    const res = await axios.post(
      `${openlistUrl}/api/fs/get`,
      { path: targetPath, password: '' },
      { headers: { Authorization: token }, timeout: 6000, _maxSocketRetries: 0 } as any
    );
    const code = res.data?.code;
    if (code === 200 && res.data?.data?.name) {
      return { status: 'found', data: res.data.data };
    }
    if (code === 401 || code === 403) {
      return { status: 'auth_error' };
    }
    return { status: 'not_found' };
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 401 || status === 403) return { status: 'auth_error' };
    if (status === 404) return { status: 'not_found' };
    return { status: 'transient_error' };
  }
}

function scoreOpenlistMatch(
  candName: string,
  candParent: string,
  candIsDir: boolean,
  item: any
): number {
  if (!candName || isCollectionExtraOrSample(candName)) return -Infinity;
  const isSeasonOnly = /^(s\d+|season\s*\d+|series\s*\d+|specials?|extras?|cd\d+|disc\d+)$/i.test(candName.trim());
  if (candIsDir && isSeasonOnly) return -Infinity;
  if (!candIsDir && !isCollectionVideoFile(candName)) return -Infinity;

  const itemName = String(item.name || '').trim();
  const itemTitle = String(item.title || '').trim();
  const parsedItem = parseMediaName(itemName || itemTitle);
  const parsedTitle = itemTitle ? parseMediaName(itemTitle) : null;

  const targetYearStr = String(item.year || parsedItem.year || parsedTitle?.year || '').trim().substring(0, 4);
  const targetYear = /^\d{4}$/.test(targetYearStr) ? Number(targetYearStr) : null;

  const parsedCand = parseMediaName(candName);
  const candYearStr = String(parsedCand.year || '').substring(0, 4);
  const candYear = /^\d{4}$/.test(candYearStr) ? Number(candYearStr) : null;

  if (targetYear && candYear && Math.abs(targetYear - candYear) > 1) {
    return -Infinity;
  }

  let score = 0;
  const candLower = candName.toLowerCase();
  const itemLower = itemName.toLowerCase();

  if (itemLower && candLower === itemLower) {
    score += 1000;
  } else if (itemLower && stripMediaExtension(candLower) === stripMediaExtension(itemLower)) {
    score += 850;
  }

  const candCleanNorm = normalizeMatchText(parsedCand.cleanName || candName);
  const targetNorms = Array.from(
    new Set(
      [
        normalizeMatchText(parsedItem.cleanName),
        normalizeMatchText(stripMediaExtension(itemName)),
        normalizeMatchText(parsedTitle?.cleanName),
        normalizeMatchText(itemTitle)
      ].filter((t) => t.length >= 2)
    )
  );

  let bestNameScore = 0;
  for (const tNorm of targetNorms) {
    if (candCleanNorm === tNorm) {
      bestNameScore = Math.max(bestNameScore, 600);
    } else {
      const tWords = tNorm.split(' ').filter(Boolean);
      const cWords = candCleanNorm.split(' ').filter(Boolean);
      if (tWords.length >= 2 && tWords.every((w) => cWords.includes(w))) {
        const extraPenalty = Math.max(0, cWords.length - tWords.length) * 35;
        bestNameScore = Math.max(bestNameScore, Math.max(100, 420 - extraPenalty));
      } else if (cWords.length >= 2 && cWords.every((w) => tWords.includes(w))) {
        const missingPenalty = Math.max(0, tWords.length - cWords.length) * 40;
        bestNameScore = Math.max(bestNameScore, Math.max(100, 380 - missingPenalty));
      }
    }
  }

  if (bestNameScore === 0 && score === 0) {
    return -Infinity;
  }
  score += bestNameScore;

  if (targetYear && candYear && targetYear === candYear) {
    score += 250;
  } else if (targetYear && !candYear && candName.includes(String(targetYear))) {
    score += 180;
  }

  // Penalize generic collection folders if the item is a specific title/year unless score already strong
  if (candIsDir && isCollectionPackDirName(candName) && bestNameScore < 550) {
    score -= 300;
  }

  // Prefer matching media category when known
  const cat = extractCategoryFromOpenlistPath(candParent, '').toUpperCase();
  if (item.mediaType === 'tv' && ['SERIES', 'ANIME', 'KDRAMA', 'ADRAMA', 'TV', 'SHOWS'].includes(cat)) {
    score += 30;
  } else if (item.mediaType === 'movie' && ['MOVIES', 'MOVIE', '4K', 'UHD', 'COLLECTIONS'].includes(cat)) {
    score += 25;
  }

  return score;
}

async function resolveDetailsTargetFromOpenlistHit(
  openlistUrl: string,
  hit: { name: string; parent: string; is_dir?: boolean },
  token: string,
  dirListCache: Map<string, any[]>
): Promise<{
  name: string;
  parentPath: string;
  openlist_path: string;
  path: string;
  is_dir: boolean;
  category: string;
} | null> {
  const normParent = normalizeCollectionSlashes(hit.parent || appConfig.basePath || '/home');
  const rawName = String(hit.name || '').trim();
  if (!rawName) return null;

  const fullPath = `${normParent}/${rawName}`.replace(/\/+/g, '/');
  const baseNorm = normalizeCollectionSlashes(appConfig.basePath || '/home');
  const baseParts = baseNorm.split('/').filter(Boolean);
  const fullParts = fullPath.split('/').filter(Boolean);

  let relParts: string[];
  if (
    baseParts.length > 0 &&
    fullParts.length >= baseParts.length &&
    baseParts.every((bp, idx) => bp.toLowerCase() === fullParts[idx].toLowerCase())
  ) {
    relParts = fullParts.slice(baseParts.length);
  } else if (fullParts[0]?.toLowerCase() === 'home') {
    relParts = fullParts.slice(1);
  } else {
    relParts = fullParts;
  }

  if (relParts.length < 2) return null;
  const category = relParts[0];
  const basePrefix = baseParts.length > 0 ? '/' + baseParts.join('/') : '/home';
  const isSeasonOrSub = (n: string) =>
    /^(s\d+|season\s*\d+|series\s*\d+|specials?|extras?|featurettes?|bonus|trailers?|sample|subs?|subtitles?|cd\d+|disc\d+)$/i.test(
      String(n || '').trim()
    );

  if (hit.is_dir) {
    if (relParts.length >= 3 && isSeasonOrSub(rawName)) {
      const rolledParent = `${basePrefix}/${category}`;
      const rolledName = relParts[1];
      const rolledFull = `${rolledParent}/${rolledName}`;
      return {
        name: rolledName,
        parentPath: rolledParent,
        openlist_path: rolledFull,
        path: rolledFull,
        is_dir: true,
        category
      };
    }
    return {
      name: rawName,
      parentPath: normParent,
      openlist_path: fullPath,
      path: fullPath,
      is_dir: true,
      category
    };
  }

  // Video file directly inside /home/<CATEGORY>/<file.mkv>
  if (relParts.length === 2) {
    return {
      name: rawName,
      parentPath: normParent,
      openlist_path: fullPath,
      path: fullPath,
      is_dir: false,
      category
    };
  }

  // Nested video file inside /home/<CATEGORY>/<SubFolder>/.../<file.mkv>
  const immediateParentName = relParts[relParts.length - 2] || '';
  if (isSeasonOrSub(immediateParentName) && relParts.length >= 4) {
    const showName = relParts[1];
    const showParent = `${basePrefix}/${category}`;
    const showFull = `${showParent}/${showName}`;
    return {
      name: showName,
      parentPath: showParent,
      openlist_path: showFull,
      path: showFull,
      is_dir: true,
      category
    };
  }

  // Inspect immediate parent folder to determine if it's a single-movie folder vs a multi-movie collection folder
  if (relParts.length >= 3 && !isCollectionPackDirName(immediateParentName)) {
    let dirContent = dirListCache.get(normParent);
    if (!dirContent) {
      try {
        const listRes = await axios.post(
          `${openlistUrl}/api/fs/list`,
          { path: normParent, password: '', page: 1, per_page: 100 },
          { headers: { Authorization: token }, timeout: 6000, _maxSocketRetries: 0 } as any
        );
        if (listRes.data?.code === 200 && Array.isArray(listRes.data?.data?.content)) {
          dirContent = listRes.data.data.content;
          dirListCache.set(normParent, dirContent);
        }
      } catch {}
    }

    const videosInParent = (dirContent || []).filter(
      (f: any) => f && !f.is_dir && isCollectionVideoFile(f.name) && !isCollectionExtraOrSample(f.name)
    );
    const distinctMovieKeys = new Set(
      videosInParent.map((f: any) => {
        const p = parseMediaName(f.name);
        return `${normalizeMatchText(p.cleanName)}|${p.year || ''}`;
      })
    );

    const parentParsed = parseMediaName(immediateParentName);
    const fileParsed = parseMediaName(rawName);
    const parentNorm = normalizeMatchText(parentParsed.cleanName || immediateParentName);
    const fileNorm = normalizeMatchText(fileParsed.cleanName || rawName);

    if (
      distinctMovieKeys.size <= 1 &&
      (parentNorm === fileNorm ||
        (parentNorm.length >= 3 && fileNorm.includes(parentNorm)) ||
        (fileNorm.length >= 3 && parentNorm.includes(fileNorm)))
    ) {
      const parentParts = normParent.split('/').filter(Boolean);
      const grandParent = parentParts.length > 1 ? '/' + parentParts.slice(0, -1).join('/') : `${basePrefix}/${category}`;
      return {
        name: immediateParentName,
        parentPath: grandParent,
        openlist_path: normParent,
        path: normParent,
        is_dir: true,
        category
      };
    }
  }

  // Multi-movie collection folder or deep path: keep exact video file path as details page path
  return {
    name: rawName,
    parentPath: normParent,
    openlist_path: fullPath,
    path: fullPath,
    is_dir: false,
    category
  };
}

async function resolveCollectionItemWithOpenlist(
  item: any,
  openlistUrl: string,
  token: string,
  dirListCache: Map<string, any[]>
): Promise<{ item: any; changed: boolean; resolved: boolean; transientError?: boolean }> {
  const syncNorm = normalizeCollectionItemSync(item);
  const current = syncNorm.item;
  let changed = syncNorm.changed;

  const { candidatePath } = extractStoredCollectionPathInfo(current);

  // 1. If the item has an explicit stored path, verify it exists on OpenList first
  if (candidatePath) {
    const check = await checkOpenlistObject(openlistUrl, candidatePath, token);
    if (check.status === 'auth_error' || check.status === 'transient_error') {
      return { item: current, changed, resolved: false, transientError: true };
    }
    if (check.status === 'found') {
      const verifiedName = String(check.data.name || current.name || '').trim();
      const idx = candidatePath.lastIndexOf('/');
      const verifiedParent = idx > 0 ? candidatePath.substring(0, idx) : '/home';
      const verifiedFull = `${verifiedParent}/${verifiedName}`.replace(/\/+/g, '/');
      const verifiedIsDir = Boolean(check.data.is_dir);
      const verifiedCat = extractCategoryFromOpenlistPath(verifiedParent, current.category || 'MOVIES');

      const updated = {
        ...current,
        name: verifiedName || current.name,
        parentPath: verifiedParent,
        openlist_path: verifiedFull,
        path: verifiedFull,
        is_dir: verifiedIsDir,
        category: verifiedCat,
        _pathResolvedV2: COLLECTION_PATH_VERSION
      };
      return { item: updated, changed: true, resolved: true };
    }
    // candidatePath returned not_found on OpenList -> fall through to search!
  }

  // 2. Check configured digitalReleasePaths by TMDB ID
  const numericTmdbId = /^\d+$/.test(String(current.tmdbId || current.id || ''))
    ? Number(current.tmdbId || current.id)
    : null;
  if (numericTmdbId && appConfig.digitalReleasePaths?.[numericTmdbId]) {
    const manualPath = normalizeCollectionSlashes(appConfig.digitalReleasePaths[numericTmdbId]);
    if (manualPath) {
      const check = await checkOpenlistObject(openlistUrl, manualPath, token);
      if (check.status === 'found') {
        const idx = manualPath.lastIndexOf('/');
        const parent = idx > 0 ? manualPath.substring(0, idx) : '/home';
        const resolvedTarget = await resolveDetailsTargetFromOpenlistHit(
          openlistUrl,
          { name: check.data.name, parent, is_dir: check.data.is_dir },
          token,
          dirListCache
        );
        if (resolvedTarget) {
          return {
            item: {
              ...current,
              ...resolvedTarget,
              _pathResolvedV2: COLLECTION_PATH_VERSION
            },
            changed: true,
            resolved: true
          };
        }
      }
    }
  }

  // 3. Collect OpenList candidates from libraryIndex + raw OpenList /api/fs/search
  const candidateMap = new Map<string, { name: string; parent: string; is_dir: boolean; score: number }>();
  const addCandidate = (candName: string, candParent: string, candIsDir: boolean) => {
    const normParent = normalizeCollectionSlashes(candParent);
    if (!candName || !normParent) return;
    const score = scoreOpenlistMatch(candName, normParent, candIsDir, current);
    if (score < 350) return;
    const uid = `${normParent}/${candName}`.toLowerCase();
    const existing = candidateMap.get(uid);
    if (!existing || score > existing.score) {
      candidateMap.set(uid, { name: candName, parent: normParent, is_dir: candIsDir, score });
    }
  };

  try {
    const libIndex = await getLibraryIndex(token).catch(() => []);
    for (const entry of libIndex) {
      if (!entry?.name) continue;
      const entryParent =
        entry.parent ||
        (entry.openlist_path
          ? normalizeCollectionSlashes(entry.openlist_path).replace(/\/[^/]+$/, '')
          : `${appConfig.basePath || '/home'}/${entry.category || 'MOVIES'}`);
      addCandidate(entry.name, entryParent, Boolean(entry.is_dir));
    }
  } catch {}

  const parsedItemName = parseMediaName(current.name || current.title || '');
  const searchTerms = new Set<string>();
  if (current.name) {
    searchTerms.add(String(current.name).trim());
    const stem = stripMediaExtension(current.name);
    if (stem) {
      searchTerms.add(stem);
      if (stem.includes('.')) searchTerms.add(stem.replace(/\./g, ' ').trim());
    }
  }
  if (parsedItemName.cleanName && parsedItemName.cleanName !== 'Unknown') {
    searchTerms.add(parsedItemName.cleanName);
    const noApos = parsedItemName.cleanName.replace(/['’`]/g, '');
    if (noApos !== parsedItemName.cleanName) searchTerms.add(noApos);
    searchTerms.add(noApos.replace(/\s+/g, '.'));
  }
  if (current.title) {
    const t = String(current.title).trim();
    searchTerms.add(t);
    const tNoApos = t.replace(/['’`]/g, '');
    if (tNoApos !== t) searchTerms.add(tNoApos);
  }

  let sawTransientError = false;
  const searchUrl = `${openlistUrl}/api/fs/search`;
  const searchRoot = normalizeCollectionSlashes(appConfig.basePath || '/home');

  for (const kw of searchTerms) {
    if (!kw || kw.length < 2) continue;
    try {
      const resp = await axios.post(
        searchUrl,
        { parent: searchRoot, scope: 0, page: 1, per_page: 200, password: '', keywords: kw },
        { headers: { Authorization: token }, timeout: 6000, _maxSocketRetries: 0 } as any
      );
      if (resp.data?.code === 401 || resp.data?.code === 403) {
        return { item: current, changed, resolved: false, transientError: true };
      }
      if (resp.data?.code === 200 && Array.isArray(resp.data?.data?.content)) {
        for (const hit of resp.data.data.content) {
          if (hit?.name && hit?.parent) {
            addCandidate(hit.name, hit.parent, Boolean(hit.is_dir));
          }
        }
        // Stop extra search queries if we already found an exact filename or high-confidence match
        const bestSoFar = Array.from(candidateMap.values()).sort((a, b) => b.score - a.score)[0];
        if (bestSoFar && bestSoFar.score >= 850) break;
      }
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 401 || status === 403 || !status || status >= 500) {
        sawTransientError = true;
      }
    }
  }

  // 4. Fallback check tmdbCache path-* entries if OpenList search didn't find anything
  if (candidateMap.size === 0) {
    for (const [key, entry] of Object.entries<any>(tmdbCache)) {
      if (!entry || !key.startsWith('path-')) continue;
      const rawPath = normalizeCollectionSlashes(key.substring(5));
      if (!rawPath || rawPath.split('/').filter(Boolean).length < 2) continue;
      const idx = rawPath.lastIndexOf('/');
      const cName = rawPath.substring(idx + 1);
      const cParent = rawPath.substring(0, idx);
      if (numericTmdbId && Number(entry.id) === numericTmdbId) {
        candidateMap.set(rawPath.toLowerCase(), { name: cName, parent: cParent, is_dir: !isCollectionVideoFile(cName), score: 900 });
      } else {
        addCandidate(cName, cParent, !isCollectionVideoFile(cName));
      }
    }
  }

  const ranked = Array.from(candidateMap.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Slight preference for direct file match if equal score, else dir
    return (b.is_dir ? 1 : 0) - (a.is_dir ? 1 : 0);
  });

  if (ranked.length > 0) {
    const best = ranked[0];
    const resolvedTarget = await resolveDetailsTargetFromOpenlistHit(openlistUrl, best, token, dirListCache);
    if (resolvedTarget) {
      return {
        item: {
          ...current,
          ...resolvedTarget,
          _pathResolvedV2: COLLECTION_PATH_VERSION
        },
        changed: true,
        resolved: true
      };
    }
  }

  if (sawTransientError) {
    return { item: current, changed, resolved: false, transientError: true };
  }

  // Not found on OpenList (maybe deleted or external); mark checked if it had a candidatePath, or leave retryable
  return { item: current, changed, resolved: false };
}

async function reconcileUserCollectionsPaths(
  collections: any[],
  token?: string | null,
  options?: { targetCollectionId?: string; timeoutBudgetMs?: number; force?: boolean }
): Promise<{ collections: any[]; changed: boolean }> {
  const effectiveToken =
    token && !isValidGuest(token) && token !== 'null' && token !== 'undefined'
      ? token
      : getOpenlistApiKey();
  const openlistUrl = getOpenlistUrl().replace(/\/$/, '');

  if (!effectiveToken || !openlistUrl || !Array.isArray(collections) || collections.length === 0) {
    return { collections, changed: false };
  }

  const now = Date.now();
  const timeoutBudgetMs = options?.timeoutBudgetMs ?? 8000;
  const startTime = Date.now();
  const dirListCache = new Map<string, any[]>();
  let anyChanged = false;

  const targetCollections = options?.targetCollectionId
    ? collections.filter((c) => c.id === options.targetCollectionId)
    : collections;

  for (const col of targetCollections) {
    if (!col || !Array.isArray(col.items) || col.items.length === 0) continue;
    for (let i = 0; i < col.items.length; i++) {
      if (Date.now() - startTime > timeoutBudgetMs) {
        break;
      }
      const item = col.items[i];
      if (!options?.force && !needsOpenlistPathResolution(item)) continue;

      const cooldownKey = `${col.id}:${item.id || item.name || i}`;
      const lastAttempt = collectionPathAttemptCooldown.get(cooldownKey) || 0;
      if (!options?.force && now - lastAttempt < 60 * 1000) continue;
      collectionPathAttemptCooldown.set(cooldownKey, now);

      const res = await resolveCollectionItemWithOpenlist(item, openlistUrl, effectiveToken, dirListCache);
      if (res.changed) {
        col.items[i] = res.item;
        anyChanged = true;
      }
      if (res.transientError) {
        // Back off briefly if OpenList returned transient gateway/auth error
        break;
      }
    }
    if (Date.now() - startTime > timeoutBudgetMs) {
      break;
    }
  }

  if (anyChanged) {
    await saveUserCollections(collections);
  }
  return { collections, changed: anyChanged };
}

async function loadUserCollections() {
  const cols = await readSQLiteJSON('user_collections');
  if (cols && Array.isArray(cols)) {
    let anyNormalized = false;
    for (const col of cols) {
      if (col && Array.isArray(col.items)) {
        for (let i = 0; i < col.items.length; i++) {
          const res = normalizeCollectionItemSync(col.items[i]);
          if (res.changed) {
            col.items[i] = res.item;
            anyNormalized = true;
          }
        }
      }
    }
    if (anyNormalized) {
      await writeSQLiteJSON('user_collections', cols);
    }
    return cols;
  }

  const initial = [
    {
      id: 'col_epic_historical',
      name: 'Epic Historical & Period Adventures',
      description: 'Sweeping stories from the great eras of war, royalty, exploration and honour, on the grandest scale.',
      authorName: 'PF-Admin',
      createdBy: 'admin',
      isPublic: true,
      categoryTag: 'Lists',
      upvotes: ['admin', 'guest', 'user1', 'cinema_fan'],
      createdAt: Date.now() - 30 * 86400000,
      updatedAt: Date.now() - 2 * 86400000,
      items: [
        {
          id: 'item_lawrence',
          name: 'Lawrence of Arabia (1962).mkv',
          title: 'Lawrence of Arabia',
          year: 1962,
          runtime: '3h 47m',
          mediaType: 'movie',
          overview: 'The story of T.E. Lawrence, the English officer who successfully united and led the diverse Arab tribes during World War I.',
          rating: 8.3,
          voteCount: 12500,
          contentRating: 'PG',
          genres: ['Adventure', 'Biography', 'Drama', 'History'],
          posterPath: '/a1DO7TstXj6V3D17d7bZlZc1eE4.jpg',
          backdropPath: '/a1DO7TstXj6V3D17d7bZlZc1eE4.jpg'
        },
        {
          id: 'item_braveheart',
          name: 'Braveheart (1995).mkv',
          title: 'Braveheart',
          year: 1995,
          runtime: '2h 58m',
          mediaType: 'movie',
          overview: 'Scottish warrior William Wallace leads his countrymen in a rebellion to free his homeland from the tyranny of King Edward I of England.',
          rating: 8.3,
          voteCount: 15400,
          contentRating: 'R',
          genres: ['Action', 'Biography', 'Drama', 'History', 'War'],
          posterPath: '/or1gYi8j31qch1GvY2P9ych09VI.jpg',
          backdropPath: '/or1gYi8j31qch1GvY2P9ych09VI.jpg'
        },
        {
          id: 'item_gladiator',
          name: 'Gladiator (2000).mkv',
          title: 'Gladiator',
          year: 2000,
          runtime: '2h 35m',
          mediaType: 'movie',
          overview: 'A former Roman General sets out to exact vengeance against the corrupt emperor who murdered his family and sent him into slavery.',
          rating: 8.5,
          voteCount: 19200,
          contentRating: 'R',
          genres: ['Action', 'Adventure', 'Drama'],
          posterPath: '/ty8TTH2rmRxc2wTVBxfs02UkF6E.jpg',
          backdropPath: '/ty8TTH2rmRxc2wTVBxfs02UkF6E.jpg'
        },
        {
          id: 'item_mohicans',
          name: 'The Last of the Mohicans (1992).mkv',
          title: 'The Last of the Mohicans',
          year: 1992,
          runtime: '1h 52m',
          mediaType: 'movie',
          overview: 'Three trappers protect the daughters of a British Colonel in the midst of the French and Indian War.',
          rating: 7.7,
          voteCount: 8900,
          contentRating: 'R',
          genres: ['Action', 'Adventure', 'Drama', 'History', 'Romance'],
          posterPath: '/e4u1xP38tL618C5Xj2e6F7m5f7a.jpg',
          backdropPath: '/e4u1xP38tL618C5Xj2e6F7m5f7a.jpg'
        },
        {
          id: 'item_kingdom_heaven',
          name: 'Kingdom of Heaven (2005).mkv',
          title: 'Kingdom of Heaven',
          year: 2005,
          runtime: '2h 24m',
          mediaType: 'movie',
          overview: 'Balian of Ibelin travels to Jerusalem during the Crusades of the 12th century, where he finds himself as the defender of the city.',
          rating: 7.3,
          voteCount: 11000,
          contentRating: 'R',
          genres: ['Action', 'Adventure', 'Drama', 'History', 'War'],
          posterPath: '/z6o6G1lF5p46hJ3b7R0Pq2vLg7j.jpg',
          backdropPath: '/z6o6G1lF5p46hJ3b7R0Pq2vLg7j.jpg'
        }
      ]
    },
    {
      id: 'col_scifi_cyberpunk',
      name: 'Mind-Bending Sci-Fi & Cyberpunk',
      description: 'Futuristic visionaries, dystopian realities, time paradoxes, and deep space philosophical journeys.',
      authorName: 'NeonRider',
      createdBy: 'admin',
      isPublic: true,
      categoryTag: 'Lists',
      upvotes: ['admin', 'guest', 'user2'],
      createdAt: Date.now() - 20 * 86400000,
      updatedAt: Date.now() - 1 * 86400000,
      items: [
        {
          id: 'item_blade_runner',
          name: 'Blade Runner 2049 (2017).mkv',
          title: 'Blade Runner 2049',
          year: 2017,
          runtime: '2h 44m',
          mediaType: 'movie',
          overview: 'Young Blade Runner K discovers a long-buried secret that leads him to track down former Blade Runner Rick Deckard.',
          rating: 8.0,
          voteCount: 14200,
          contentRating: 'R',
          genres: ['Sci-Fi', 'Drama', 'Mystery'],
          posterPath: '/gajva2L0rPYkEWjzgFlBXCAVBE5.jpg'
        },
        {
          id: 'item_interstellar',
          name: 'Interstellar (2014).mkv',
          title: 'Interstellar',
          year: 2014,
          runtime: '2h 49m',
          mediaType: 'movie',
          overview: 'A team of explorers travel through a wormhole in space in an attempt to ensure humanity\'s survival.',
          rating: 8.7,
          voteCount: 35000,
          contentRating: 'PG-13',
          genres: ['Adventure', 'Drama', 'Sci-Fi'],
          posterPath: '/gEU2QniE6E77NI6lCU6MxlNBvIx.jpg'
        },
        {
          id: 'item_matrix',
          name: 'The Matrix (1999).mkv',
          title: 'The Matrix',
          year: 1999,
          runtime: '2h 16m',
          mediaType: 'movie',
          overview: 'When a beautiful stranger leads computer hacker Neo to a forbidding underworld, he discovers the shocking truth.',
          rating: 8.7,
          voteCount: 26000,
          contentRating: 'R',
          genres: ['Action', 'Sci-Fi'],
          posterPath: '/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg'
        },
        {
          id: 'item_inception',
          name: 'Inception (2010).mkv',
          title: 'Inception',
          year: 2010,
          runtime: '2h 28m',
          mediaType: 'movie',
          overview: 'A thief who steals corporate secrets through the use of dream-sharing technology is given the inverse task of planting an idea.',
          rating: 8.8,
          voteCount: 38000,
          contentRating: 'PG-13',
          genres: ['Action', 'Sci-Fi', 'Adventure'],
          posterPath: '/ljs26ipKGh9u9sR4GFxWsgiojTe.jpg'
        }
      ]
    }
  ];
  await writeSQLiteJSON('user_collections', initial);
  return initial;
}

async function saveUserCollections(collections: any[]) {
  await writeSQLiteJSON('user_collections', collections);
}

// User Custom Collections API Routes
app.get('/api/user-collections', async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || '';
    const user = rawUser.trim().toLowerCase();
    let collections = await loadUserCollections();

    const authToken = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    const hasPending = collections.some((col: any) => Array.isArray(col.items) && col.items.some(needsOpenlistPathResolution));
    if (hasPending) {
      if (!collectionReconcileInFlight) {
        collectionReconcileInFlight = reconcileUserCollectionsPaths(collections, authToken, { timeoutBudgetMs: 5000 })
          .then((r) => r.changed)
          .catch(() => false)
          .finally(() => {
            collectionReconcileInFlight = null;
          });
      }
      const didChange = await collectionReconcileInFlight;
      if (didChange) {
        collections = await loadUserCollections();
      }
    }

    // Filter out private collections that don't belong to current user
    const filtered = collections.filter(col => {
      if (col.isPublic) return true;
      if (!user) return false;
      return (col.createdBy || '').trim().toLowerCase() === user || user === 'admin';
    });
    
    res.json({ success: true, collections: filtered });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user-collections', async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || 'guest';
    const user = rawUser.trim().toLowerCase() || 'guest';
    const { name, description, authorName, isPublic, categoryTag, items } = req.body;
    
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Collection name is required' });
    }
    if (!authorName || typeof authorName !== 'string' || !authorName.trim()) {
      return res.status(400).json({ error: 'Author name is required' });
    }

    const normalizedItems = Array.isArray(items)
      ? items.map((it) => normalizeCollectionItemSync(it).item)
      : [];

    const collections = await loadUserCollections();
    const newCol = {
      id: `col_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      name: name.trim(),
      description: (description || '').trim(),
      authorName: authorName.trim(),
      createdBy: user,
      isPublic: isPublic !== false, // default true unless false
      categoryTag: categoryTag || 'Lists',
      items: normalizedItems,
      upvotes: [user],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    collections.unshift(newCol);
    await saveUserCollections(collections);
    res.json({ success: true, collection: newCol });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/user-collections/:id', async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || '';
    const user = rawUser.trim().toLowerCase();
    const { id } = req.params;
    let collections = await loadUserCollections();
    let col = collections.find(c => c.id === id);
    
    if (!col) return res.status(404).json({ error: 'Collection not found' });
    if (!col.isPublic && (col.createdBy || '').trim().toLowerCase() !== user && user !== 'admin') {
      return res.status(403).json({ error: 'Private collection' });
    }

    const authToken = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    if (Array.isArray(col.items) && col.items.some(needsOpenlistPathResolution)) {
      if (collectionReconcileInFlight) {
        await collectionReconcileInFlight;
        collections = await loadUserCollections();
        col = collections.find(c => c.id === id) || col;
      }
      if (Array.isArray(col.items) && col.items.some(needsOpenlistPathResolution)) {
        collectionReconcileInFlight = reconcileUserCollectionsPaths(collections, authToken, { targetCollectionId: id, timeoutBudgetMs: 7000 })
          .then((r) => r.changed)
          .catch(() => false)
          .finally(() => {
            collectionReconcileInFlight = null;
          });
        const didChange = await collectionReconcileInFlight;
        if (didChange) {
          collections = await loadUserCollections();
          col = collections.find(c => c.id === id) || col;
        }
      }
    }

    res.json({ success: true, collection: col });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user-collections/repair-paths', authenticatedMiddleware, async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || '';
    const user = rawUser.trim().toLowerCase();
    const { collectionId, force } = req.body || {};
    const collections = await loadUserCollections();

    if (collectionId) {
      const target = collections.find((c) => c.id === collectionId);
      if (!target) return res.status(404).json({ error: 'Collection not found' });
      if ((target.createdBy || '').trim().toLowerCase() !== user && user !== 'admin') {
        return res.status(403).json({ error: 'Only author or admin can repair this collection' });
      }
    } else if (user !== 'admin') {
      return res.status(403).json({ error: 'Admin access required to repair all collections' });
    }

    const authToken = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    const result = await reconcileUserCollectionsPaths(collections, authToken, {
      targetCollectionId: collectionId,
      timeoutBudgetMs: 25000,
      force: Boolean(force)
    });

    res.json({ success: true, changed: result.changed });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/user-collections/:id', async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || '';
    const user = rawUser.trim().toLowerCase();
    const { id } = req.params;
    const { name, description, authorName, isPublic, categoryTag, items } = req.body;

    const collections = await loadUserCollections();
    const index = collections.findIndex(c => c.id === id);
    if (index < 0) return res.status(404).json({ error: 'Collection not found' });

    const col = collections[index];
    if ((col.createdBy || '').trim().toLowerCase() !== user && user !== 'admin') {
      return res.status(403).json({ error: 'Only author can modify this collection' });
    }

    if (name !== undefined) col.name = name.trim();
    if (description !== undefined) col.description = description.trim();
    if (authorName !== undefined) col.authorName = authorName.trim();
    if (isPublic !== undefined) col.isPublic = !!isPublic;
    if (categoryTag !== undefined) col.categoryTag = categoryTag;
    if (items !== undefined && Array.isArray(items)) {
      col.items = items.map((it) => normalizeCollectionItemSync(it).item);
    }
    col.updatedAt = Date.now();

    collections[index] = col;
    await saveUserCollections(collections);
    res.json({ success: true, collection: col });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/user-collections/:id', async (req, res) => {
  try {
    const rawUser = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || '';
    const user = rawUser.trim().toLowerCase();
    const { id } = req.params;

    let collections = await loadUserCollections();
    const col = collections.find(c => c.id === id);
    if (!col) return res.status(404).json({ error: 'Collection not found' });
    
    if ((col.createdBy || '').trim().toLowerCase() !== user && user !== 'admin') {
      return res.status(403).json({ error: 'Only author can delete this collection' });
    }

    collections = collections.filter(c => c.id !== id);
    await saveUserCollections(collections);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user-collections/:id/upvote', async (req, res) => {
  try {
    const user = Array.isArray(req.headers['x-user']) ? req.headers['x-user'][0] : req.headers['x-user'] || 'guest';
    const { id } = req.params;

    const collections = await loadUserCollections();
    const col = collections.find(c => c.id === id);
    if (!col) return res.status(404).json({ error: 'Collection not found' });

    if (!Array.isArray(col.upvotes)) col.upvotes = [];
    const idx = col.upvotes.indexOf(user);
    if (idx >= 0) {
      col.upvotes.splice(idx, 1);
    } else {
      col.upvotes.push(user);
    }

    await saveUserCollections(collections);
    res.json({ success: true, upvotesCount: col.upvotes.length, isUpvoted: col.upvotes.includes(user) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Genre Backdrops Cache
let genreBackdropsCache: { time: number, data: any[] } | null = null;

app.get('/api/meta/genres/backdrops', cacheMiddleware(3600, true), async (req, res) => {
  try {
    const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
    if (genreBackdropsCache && (Date.now() - genreBackdropsCache.time < SEVEN_DAYS)) {
        return res.json({ success: true, genres: genreBackdropsCache.data });
    }

    const genres: Record<number, string> = {
      28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
      99: "Documentary", 18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History",
      27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
      10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure",
      10762: "Kids", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy", 10766: "Soap",
      10767: "Talk", 10768: "War & Politics"
    };

    let token = req.headers.authorization;
    if (isValidGuest(token || '')) token = getOpenlistApiKey();
    
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const items = await getLibraryIndex(token);
    const genreBackdrops: any[] = [];
    
    const tmdbKeys = Object.keys(tmdbCache);
    const overriddenKeys = tmdbKeys.filter(k => tmdbCache[k]?._overridden);

    const itemsWithCache = items.map((item: any) => {
       const type = item.category;
       const baseQuery = (item.cleanName || '').toLowerCase().trim();
       const year = item.year;
       const baseKey = `${type}-${baseQuery}`;
       
       let cached = null;
       const overriddenKey = findOverriddenKeyInCache(tmdbCache, type, baseQuery, year);
       if (overriddenKey) {
          cached = tmdbCache[overriddenKey];
       } else {
          const cacheKey = `${type}-${baseQuery}${year ? `-${year}` : ''}`;
          if (tmdbCache[cacheKey]) {
             cached = tmdbCache[cacheKey];
          } else if (year && tmdbCache[baseKey]) {
             cached = tmdbCache[baseKey];
          }
       }
       return { ...item, _cached: cached };
    }).filter((item: any) => item._cached && item._cached.backdrop_path);
    
    Object.keys(genres).forEach(idStr => {
       const genreId = parseInt(idStr, 10);
       const matched = itemsWithCache.filter((item: any) => {
           const cached = item._cached;
           return (cached.genres && cached.genres.some((g: any) => g.id === genreId)) || 
                  (cached.genre_ids && cached.genre_ids.includes(genreId));
       });
       
       if (matched.length > 0) {
          const randomItem = matched[Math.floor(Math.random() * matched.length)];
          genreBackdrops.push({
              id: genreId,
              name: genres[genreId as keyof typeof genres],
              backdrop_path: randomItem._cached.backdrop_path
          });
       }
    });

    genreBackdropsCache = { time: Date.now(), data: genreBackdrops };
    res.json({ success: true, genres: genreBackdrops });
  } catch (err: any) {
    res.json({ success: false, genres: [] });
  }
});

app.get('/api/meta/genre/:genreId', async (req, res) => {
  try {
    const genreId = parseInt(req.params.genreId, 10);
    
    let token = req.headers.authorization;
    if (isValidGuest(token || '')) token = getOpenlistApiKey();
    
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const items = await getLibraryIndex(token);

    const matchedItems = items.filter((item: any) => {
       if (!item.cleanName || !item.category) return false;
       
       const type = item.category;
       const baseQuery = item.cleanName.toLowerCase().trim();
       const year = item.year;
       const baseKey = `${type}-${baseQuery}`;
       
       let cached = null;
       
       const overriddenKey = findOverriddenKeyInCache(tmdbCache, type, baseQuery, year);
       if (overriddenKey) {
          cached = tmdbCache[overriddenKey];
       } else {
          const cacheKey = `${type}-${baseQuery}${year ? `-${year}` : ''}`;
          if (tmdbCache[cacheKey]) {
             cached = tmdbCache[cacheKey];
          } else if (year && tmdbCache[baseKey]) {
             cached = tmdbCache[baseKey];
          }
       }
       
       if (cached) {
          const hasGenre = (cached.genres && cached.genres.some((g: any) => g.id === genreId)) ||
                           (cached.genre_ids && cached.genre_ids.includes(genreId));
          return hasGenre;
       }
       return false;
    });

    res.json({ success: true, genreId, items: matchedItems });
  } catch (err: any) {
    res.json({ success: false, genreId: req.params.genreId, items: [] });
  }
});

const inFlightStrictReleases = new Map<string, Promise<{ results: any[]; abortedByUpstream: boolean }>>();
const lastGoodStrictReleases = new Map<string, any[]>();

async function getStrictReleaseFallback(rangeKey: string): Promise<any[] | null> {
  const mem = lastGoodStrictReleases.get(rangeKey);
  if (Array.isArray(mem) && mem.length > 0) return mem;
  try {
    const persisted = await readSQLiteJSON(`strict_releases_${rangeKey}`);
    if (Array.isArray(persisted) && persisted.length > 0) {
      lastGoodStrictReleases.set(rangeKey, persisted);
      return persisted;
    }
  } catch {
    // ignore sqlite read error
  }
  return null;
}

app.get('/api/meta/digital-releases-strict', cacheMiddleware(3600, true), async (req, res) => {
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json({ results: [] });

  const gte = String(req.query.gte || '');
  const lte = String(req.query.lte || '');
  if (!gte || !lte) return res.json({ results: [] });

  const rangeKey = `${gte}_${lte}`;

  try {
    let pending = inFlightStrictReleases.get(rangeKey);
    if (!pending) {
      pending = (async () => {
        const rawResults: any[] = [];
        let discoverFailed = false;

        for (let page = 1; page <= 3; page++) {
          const params = new URLSearchParams({
            api_key: tmdbKey,
            with_release_type: '4',
            region: 'US',
            'release_date.gte': gte,
            'release_date.lte': lte,
            sort_by: 'popularity.desc',
            include_adult: 'false',
            without_genres: '10770',
            page: page.toString()
          });

          try {
            const discoverRes = await axios.get(
              `https://api.themoviedb.org/3/discover/movie?${params.toString()}`,
              { timeout: 10000, _quietRetry: true, _maxSocketRetries: 3 } as any
            );
            rawResults.push(...(discoverRes.data?.results || []));
            if (page >= (discoverRes.data?.total_pages || 1)) break;
          } catch {
            discoverFailed = true;
            break;
          }
        }

        if (rawResults.length === 0 && discoverFailed) {
          return { results: [], abortedByUpstream: true };
        }

        const strictResults: any[] = [];
        const chunkSize = 4;
        const gteTime = new Date(gte).getTime();
        const lteTime = new Date(lte).getTime() + 86400000;
        let consecutiveFailedChunks = 0;
        let abortedByUpstream = discoverFailed;

        for (let i = 0; i < rawResults.length; i += chunkSize) {
          const chunk = rawResults.slice(i, i + chunkSize);
          let uncachedAttempted = 0;
          let uncachedFailed = 0;

          const resolved = await Promise.all(chunk.map(async (movie) => {
            try {
              const { data: rData, fromCache, upstreamError } = await fetchMovieReleaseDates(movie.id, tmdbKey, 6000);
              if (!fromCache) {
                uncachedAttempted++;
                if (upstreamError) uncachedFailed++;
              }
              if (!rData) return null;

              const usDates = rData?.results?.find((r: any) => r.iso_3166_1 === 'US') || rData?.results?.[0];
              if (!usDates || !Array.isArray(usDates.release_dates)) return null;

              const type4Dates = usDates.release_dates
                .filter((d: any) => d.type === 4 && d.release_date)
                .map((d: any) => ({
                  rawDate: d.release_date.split('T')[0],
                  time: new Date(d.release_date).getTime()
                }))
                .sort((a: any, b: any) => a.time - b.time);

              if (type4Dates.length === 0) return null;

              const earliestType4 = type4Dates[0];
              if (earliestType4.time < gteTime) return null;

              let hasEarlierWorldwide = false;
              for (const country of rData?.results || []) {
                for (const d of country.release_dates || []) {
                  if (d.type === 4 && d.release_date) {
                    const t = new Date(d.release_date).getTime();
                    if (t < gteTime - 86400000 * 2) {
                      hasEarlierWorldwide = true;
                      break;
                    }
                  }
                }
                if (hasEarlierWorldwide) break;
              }
              if (hasEarlierWorldwide) return null;

              if (earliestType4.time >= gteTime && earliestType4.time <= lteTime) {
                return {
                  ...movie,
                  digital_release_date: earliestType4.rawDate
                };
              }
              return null;
            } catch {
              return null;
            }
          }));

          strictResults.push(...resolved.filter(Boolean));

          if (uncachedAttempted > 0 && uncachedFailed === uncachedAttempted) {
            consecutiveFailedChunks++;
            if (consecutiveFailedChunks >= 2) {
              abortedByUpstream = true;
              break;
            }
            await new Promise(r => setTimeout(r, 400));
          } else {
            if (uncachedAttempted > 0) consecutiveFailedChunks = 0;
            if (uncachedAttempted > 0 && i + chunkSize < rawResults.length) {
              await new Promise(r => setTimeout(r, 100));
            }
          }
        }

        if (strictResults.length > 0 && !abortedByUpstream) {
          lastGoodStrictReleases.set(rangeKey, strictResults);
          writeSQLiteJSON(`strict_releases_${rangeKey}`, strictResults).catch(() => {});
        }
        return { results: strictResults, abortedByUpstream };
      })().finally(() => {
        inFlightStrictReleases.delete(rangeKey);
      });

      inFlightStrictReleases.set(rangeKey, pending);
    }

    const { results, abortedByUpstream } = await pending;
    if (abortedByUpstream) {
      res.locals.skipApiCache = true;
      if (results.length === 0) {
        const fallback = await getStrictReleaseFallback(rangeKey);
        if (fallback) {
          return res.json({ results: fallback });
        }
      }
    }
    res.json({ results });
  } catch (error: any) {
    res.locals.skipApiCache = true;
    const fallback = await getStrictReleaseFallback(rangeKey);
    if (fallback) {
      return res.json({ results: fallback });
    }
    const status = error?.response?.status;
    const isTransientUpstream = !error?.response || status === 429 || (typeof status === 'number' && status >= 500);
    if (!isTransientUpstream) {
      console.warn('Digital Releases Strict Error:', error?.message || error);
    }
    res.json({ results: [] });
  }
});

app.get('/api/meta/discover', cacheMiddleware(3600, true), async (req, res) => {
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json({ results: [] });
  
  try {
    const params = new URLSearchParams(req.query as any);
    params.set('api_key', tmdbKey);
    const url = `https://api.themoviedb.org/3/discover/movie?${params.toString()}`;
    let response = await axios.get(url);
    res.json(response.data);
  } catch (error: any) {
    console.error('TMDB Discover Error', error.message);
    res.json({ results: [] });
  }
});

app.get('/api/meta/trending', cacheMiddleware(3600, true), async (req, res) => {
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.json({ results: [] });
  
  try {
    const url = `https://api.themoviedb.org/3/trending/all/day?api_key=${tmdbKey}`;
    let response = await axios.get(url);
    res.json(response.data);
  } catch (error: any) {
    console.error('TMDB Trending Error', error.message);
    res.json({ results: [] });
  }
});

// Admin correction for TMDB
app.post('/api/meta/correct', adminMiddleware, async (req, res) => {
  const { query, type, year, data } = req.body;
  if (!query || !data) return res.status(400).json({ error: 'Invalid data' });
  const cacheKey = `${type}-${query.toLowerCase().trim()}${year ? `-${year}` : ''}`;
  const baseKey = `${type}-${query.toLowerCase().trim()}`;
  data._overridden = true;
  data._synced = true;
  tmdbCache[cacheKey] = data;
  if (!year) {
    tmdbCache[baseKey] = data;
  }
  bumpMetaVersion();
  await saveDbImmediate();
  addLog('TMDB Corrected', 'Admin', `Corrected TMDB data for query: ${query} (Type: ${type})`);
  res.json({ success: true, data });
});

// Admin override for TMDB by ID
app.post('/api/meta/override', authenticatedMiddleware, async (req, res) => {
  const { query, type, year, tmdbId, customTitle, customYear, customLogo, customBackdrop, path: itemPath, updateLogoOnly, updateBackdropOnly, currentData } = req.body;
  if (!query || (!tmdbId && !customTitle && !customYear && customLogo === undefined && customBackdrop === undefined)) return res.status(400).json({ error: 'Invalid data' });

  try {
    const lowerQuery = query.toLowerCase().trim();
    const typeStr = (type as string || '').toUpperCase();
    const cacheKey = `${typeStr}-${lowerQuery}${year ? `-${year}` : ''}`;
    const baseKey = `${typeStr}-${lowerQuery}`;
    const rawPath = itemPath ? (itemPath as string).trim() : null;
    const isGeneric = rawPath ? isGenericCategoryRoot(rawPath) : true;
    const cleanPath = (rawPath && !isGeneric) ? rawPath.replace(/^\/+/, '') : null;
    const pathKey1 = cleanPath ? `path-${cleanPath}` : null;
    const pathKey2 = cleanPath ? `path-/${cleanPath}` : null;

    // Clear server response cache so all GET queries get fresh data immediately
    bumpMetaVersion();

    const applyLogoToData = (dataToUpdate: any, logoVal: any) => {
      if (typeof logoVal === 'string' && logoVal.trim()) {
        const cleanLogo = logoVal.trim();
        dataToUpdate.custom_logo = cleanLogo;
        dataToUpdate.logo_path = cleanLogo;
        dataToUpdate.no_logo = false;
        dataToUpdate.images = dataToUpdate.images || {};
        dataToUpdate.images.logos = dataToUpdate.images.logos || [];
        dataToUpdate.images.logos = dataToUpdate.images.logos.filter((l: any) => l.file_path !== cleanLogo);
        dataToUpdate.images.logos.unshift({ file_path: cleanLogo, iso_639_1: 'en' });
      } else if (logoVal === '' || logoVal === null) {
        dataToUpdate.custom_logo = '';
        dataToUpdate.logo_path = '';
        dataToUpdate.no_logo = true;
        if (dataToUpdate.images) {
          dataToUpdate.images.logos = [];
        }
      }
    };

    const applyBackdropToData = (dataToUpdate: any, backdropVal: any) => {
      if (typeof backdropVal === 'string' && backdropVal.trim()) {
        const cleanBackdrop = backdropVal.trim();
        dataToUpdate.custom_backdrop = cleanBackdrop;
        dataToUpdate.backdrop_path = cleanBackdrop;
        if (!dataToUpdate.poster_path) {
          dataToUpdate.poster_path = cleanBackdrop;
        }
        dataToUpdate.images = dataToUpdate.images || {};
        dataToUpdate.images.backdrops = dataToUpdate.images.backdrops || [];
        dataToUpdate.images.backdrops = dataToUpdate.images.backdrops.filter((b: any) => b.file_path !== cleanBackdrop);
        dataToUpdate.images.backdrops.unshift({ file_path: cleanBackdrop });
      } else if (backdropVal === '' || backdropVal === null) {
        dataToUpdate.custom_backdrop = '';
        dataToUpdate.backdrop_path = '';
      }
    };

    const normPath = cleanPath ? normalizeItemPath(cleanPath) : null;

    const setOverriddenDataInCache = (dataToStore: any) => {
      dataToStore._overridden = true;
      dataToStore._synced = true;
      
      const parsedMedia = parseMediaName(query);
      const cleanQ = (parsedMedia.cleanName || query).toLowerCase().trim();
      const rawQ = query.toLowerCase().trim();
      const qYear = year ? String(year).trim() : (parsedMedia.year ? String(parsedMedia.year).trim() : '');
      const tmdbReleaseYear = (dataToStore.release_date || dataToStore.first_air_date || '').substring(0, 4);

      if (cleanPath && normPath) {
        dataToStore._overriddenPath = rawPath || cleanPath;
        dataToStore._normalizedPath = normPath;
        dataToStore._category = typeStr;

        // Path-specific override keys ONLY tied to this specific item path
        const pathKeys = [
          `path-${normPath}`,
          `path-/${normPath}`,
          `path-home/${normPath}`,
          `path-/home/${normPath}`,
          `path-${cleanPath}`,
          `path-/${cleanPath}`
        ];
        
        const withoutHome = cleanPath.replace(/^home\//i, '');
        const withHome = `home/${withoutHome}`;
        pathKeys.push(`path-${withoutHome}`, `path-/${withoutHome}`, `path-${withHome}`, `path-/${withHome}`);

        for (const k of pathKeys) {
          tmdbCache[k] = dataToStore;
        }

        // CRITICAL: When an override is tied to a specific Openlist path,
        // it must NOT pollute or overwrite global title keys that other paths could accidentally inherit!
        // We do NOT set generic title keys when a unique item path is provided.
        // Instead, the override remains strictly and purely tied to this unique item path.
      } else {
        // Only if NO specific path is provided (e.g. pure title override):
        const keysToSet = new Set<string>();
        keysToSet.add(cacheKey);
        if (qYear) {
          keysToSet.add(`${typeStr}-${cleanQ}-${qYear}`);
          keysToSet.add(`${typeStr}-${rawQ}-${qYear}`);
        }
        if (tmdbReleaseYear) {
          keysToSet.add(`${typeStr}-${cleanQ}-${tmdbReleaseYear}`);
          keysToSet.add(`${typeStr}-${rawQ}-${tmdbReleaseYear}`);
        }
        keysToSet.add(`${typeStr}-${cleanQ}`);
        keysToSet.add(`${typeStr}-${rawQ}`);

        for (const k of keysToSet) {
          tmdbCache[k] = dataToStore;
        }
      }
    };

    const isMovieCategory = (type || '').toUpperCase() === 'MOVIES';

    if (updateLogoOnly || updateBackdropOnly || ((customTitle || customYear || customLogo !== undefined || customBackdrop !== undefined) && !tmdbId)) {
      // Just override title/year/logo/backdrop in existing cache or create a mock.
      // Prioritize this exact path's existing data first!
      let existingData = null;
      if (normPath) {
        existingData = tmdbCache[`path-${normPath}`] || tmdbCache[`path-home/${normPath}`] || (pathKey1 ? tmdbCache[pathKey1] : null) || (pathKey2 ? tmdbCache[pathKey2] : null);
      }
      if (!existingData) {
        existingData = tmdbCache[cacheKey] || tmdbCache[baseKey] || currentData || {};
      }
      let data = { ...existingData };
      
      if (customTitle) {
        data.title = customTitle;
        if (!isMovieCategory) {
          data.name = customTitle; // tv uses name
        }
      }
      if (customYear) {
        data.release_date = customYear + '-01-01'; // approximate for movie
        if (!isMovieCategory) {
          data.first_air_date = customYear + '-01-01'; // approximate for tv
        }
      }
      if (customLogo !== undefined) {
        applyLogoToData(data, customLogo);
      }
      if (customBackdrop !== undefined) {
        applyBackdropToData(data, customBackdrop);
      }
      
      try {
          setOverriddenDataInCache(data);
      } catch (err: any) {
          console.error("Error in setOverriddenDataInCache:", err.message);
      }
      
      try {
          await saveDbImmediate();
      } catch (err: any) {
          console.error("Error in saveDbImmediate:", err.message);
      }
      
      try {
          addLog('TMDB Overridden', 'Admin', `Overrode TMDB data for query: ${query} (Custom title: ${customTitle || 'N/A'}, Custom year: ${customYear || 'N/A'}, Logo: ${customLogo !== undefined ? (customLogo || 'Removed') : 'N/A'}, Backdrop: ${customBackdrop !== undefined ? customBackdrop : 'N/A'})`);
      } catch (err: any) {
          console.error("Error in addLog:", err.message);
      }
      
      try {
          return res.json({ success: true, data });
      } catch (err: any) {
          console.error("Error in res.json:", err.message);
          return res.status(500).json({ error: 'Failed to serialize JSON' });
      }
    }

    const tmdbKey = process.env.TMDB_API_KEY;
    if (!tmdbKey) return res.status(500).json({ error: 'TMDB Key missing' });

    const primaryType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(typeStr) ? 'tv' : 'movie';
    const secondaryType = primaryType === 'tv' ? 'movie' : 'tv';
    
    let data = null;
    try {
      let response = await axios.get(`https://api.themoviedb.org/3/${primaryType}/${tmdbId}?api_key=${tmdbKey}&append_to_response=images&include_image_language=en,null,ja,ko,zh,es,fr,de,it`);
      data = response.data;
    } catch (e) {
      try {
        let response = await axios.get(`https://api.themoviedb.org/3/${secondaryType}/${tmdbId}?api_key=${tmdbKey}&append_to_response=images&include_image_language=en,null,ja,ko,zh,es,fr,de,it`);
        data = response.data;
      } catch (e2) {
        return res.status(404).json({ error: 'Not found on TMDB' });
      }
    }
    
    if (data) {
       if (customTitle) {
         data.title = customTitle;
         if (!isMovieCategory) {
           data.name = customTitle;
         }
       }
       if (customYear) {
         data.release_date = customYear + '-01-01';
         if (!isMovieCategory) {
           data.first_air_date = customYear + '-01-01';
         }
       }
       if (customLogo !== undefined) {
         applyLogoToData(data, customLogo);
       }
       if (customBackdrop !== undefined) {
         applyBackdropToData(data, customBackdrop);
       }
       
       const tmdbKey = process.env.TMDB_API_KEY;
       if (tmdbKey) {
           try {
               await attachFullDataToItem(data, primaryType, tmdbKey);
           } catch(err: any) {
               console.error("Error in attachFullDataToItem:", err.message);
           }
       }
       
       try {
           setOverriddenDataInCache(data);
       } catch (err: any) {
           console.error("Error in setOverriddenDataInCache:", err.message);
       }

       if (cleanPath) {
           try {
               await removeActorsForMediaPath(cleanPath);
           } catch (err: any) {
               console.error("Error clearing stale actor links on override:", err.message);
           }
       }
       
       try {
           await saveDbImmediate();
       } catch (err: any) {
           console.error("Error in saveDbImmediate:", err.message);
       }
       
       try {
           addLog('TMDB Overridden', 'Admin', `Overrode TMDB data for query: ${query} with ID: ${tmdbId}`);
       } catch (err: any) {
           console.error("Error in addLog:", err.message);
       }
       
       try {
           return res.json({ success: true, data });
       } catch (err: any) {
           console.error("Error in res.json:", err.message);
           return res.status(500).json({ error: 'Failed to serialize JSON' });
       }
    }
    res.status(404).json({ error: 'Not found' });
  } catch (error: any) {
    console.error('TMDB Override Error:', error && error.stack ? error.stack : error);
    res.status(500).json({ error: error.message || 'TMDB fetch failed' });
  }
});


let collectionScanJob = {
  isRunning: false,
  message: '',
  count: 0,
  total: 0
};

app.get('/api/meta/scan_collections/status', (req, res) => {
  res.json(collectionScanJob);
});

app.post('/api/meta/scan_collections/start', adminMiddleware, (req, res) => {
  if (collectionScanJob.isRunning) {
    return res.json({ success: false, message: 'Already running' });
  }

  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return res.status(500).json({ error: 'TMDB key missing' });

  collectionScanJob.isRunning = true;
  collectionScanJob.message = 'Starting collection and actor filmography scan...';
  collectionScanJob.count = 0;
  
  (async () => {
    try {
      const keys = Object.keys(tmdbCache).filter(k => k.startsWith('movie-') || (tmdbCache[k] && tmdbCache[k].title));
      const actorIds: string[] = [];
      collectionScanJob.total = keys.length + actorIds.length;
      
      let modified = false;
      for (const key of keys) {
        if (!collectionScanJob.isRunning) break;
        
        const item = tmdbCache[key];
        if (item && item.id && item.belongs_to_collection === undefined && !item._collection_checked) {
          try {
            const movieRes = await axios.get(`https://api.themoviedb.org/3/movie/${item.id}?api_key=${tmdbKey}`);
            if (movieRes.data) {
              const fullMovie = movieRes.data;
              fullMovie._collection_checked = true;
              tmdbCache[key] = { ...item, ...fullMovie };
              modified = true;
            }
          } catch(e) {
            tmdbCache[key]._collection_checked = true;
            modified = true;
          }
          await new Promise(r => setTimeout(r, 100)); // 10 req/s, well within 50/s
        }
        collectionScanJob.count++;
        collectionScanJob.message = `Scanning collections... ${collectionScanJob.count} / ${collectionScanJob.total}`;
      }
      
      if (modified) await saveDb();

      collectionScanJob.message = `Finished scan. Processed ${collectionScanJob.count} items.`;
    } catch(e: any) {
      collectionScanJob.message = `Error: ${e.message}`;
    } finally {
      collectionScanJob.isRunning = false;
    }
  })();
  
  res.json({ success: true });
});

app.post('/api/meta/scan_collections/stop', adminMiddleware, (req, res) => {
  collectionScanJob.isRunning = false;
  collectionScanJob.message = 'Scan stopped.';
  res.json({ success: true, message: 'Stopped' });
});

let actorSyncJob = {
  isRunning: false,
  message: '',
  count: 0,
  total: 0
};

// scan_actors status removed

// scan_actors start removed

// scan_actors stop removed

let autoFetchJob = {
  isRunning: false,
  message: '',
  targetPath: '',
  count: 0,
  failedItems: [] as { name: string, path: string }[]
};

app.get('/api/meta/autofetch/status', (req, res) => {
  res.json(autoFetchJob);
});

app.post('/api/meta/autofetch/start', adminMiddleware, (req, res) => {
  if (autoFetchJob.isRunning) {
    return res.json({ success: false, message: 'Already running' });
  }

  let token = req.headers.authorization;
  addLog("Autofetch Started", "Admin", "Started TMDB autofetch");
  if (isValidGuest(token || '')) token = getOpenlistApiKey();

  let { targetPath } = req.body;
  targetPath = targetPath || appConfig.basePath || '/home';

  autoFetchJob = {
    isRunning: true,
    message: 'Starting auto-fetch...',
    targetPath,
    count: 0,
    failedItems: []
  };

  const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

  const runAutoFetch = async () => {
    try {
      const openlistUrl = getOpenlistUrl().replace(/\/$/, '');
      const tmdbKey = process.env.TMDB_API_KEY;

      const scanCategory = async (catPath: string, catName: string) => {
        if (!autoFetchJob.isRunning) return;
        autoFetchJob.message = `Scanning category: ${catName} at ${catPath}...`;
        const listUrl = `${openlistUrl}/api/fs/list`;
        const catRes = await axios.post(listUrl, { path: catPath, password: "" }, { headers: { Authorization: token } });
        const items = catRes.data?.data?.content || [];
        
        for (const item of items) {
          if (!autoFetchJob.isRunning) break;
          const { cleanName, year } = parseMediaName(item.name);
          autoFetchJob.message = `Checking metadata for: ${cleanName}...`;
          
          try {
            // Check cache first
            const cacheKey = `${catName}-${cleanName.toLowerCase().trim()}${year ? `-${year}` : ''}`;
            if (!tmdbCache[cacheKey] && tmdbKey) {
              const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes((catName || '').toUpperCase()) ? 'tv' : 'movie';
              let url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(cleanName)}`;
              if (year) {
                url += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
              }
              let response = await axios.get(url);
              let data = response.data;

              if (data.results && data.results.length === 0) {
                let altQuery = null;
                if (cleanName.includes('&')) altQuery = cleanName.replace(/&/g, 'and');
                else if (cleanName.match(/\band\b/i)) altQuery = cleanName.replace(/\band\b/ig, '&');
                
                if (altQuery) {
                  let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
                  if (year) altUrl += searchType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
                  try {
                    const altRes = await axios.get(altUrl);
                    if (altRes.data?.results?.length > 0) data = altRes.data;
                  } catch(e) {}
                }
              }

              if (data.results && data.results.length === 0 && year) {
                const prevYear = (parseInt(year) - 1).toString();
                let urlPrevYear = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(cleanName)}`;
                urlPrevYear += searchType === 'movie' ? `&primary_release_year=${prevYear}` : `&first_air_date_year=${prevYear}`;
                try {
                  const prevRes = await axios.get(urlPrevYear);
                  if (prevRes.data?.results?.length > 0) {
                    data = prevRes.data;
                  } else {
                    let altQuery = null;
                    if (cleanName.includes('&')) altQuery = cleanName.replace(/&/g, 'and');
                    else if (cleanName.match(/\band\b/i)) altQuery = cleanName.replace(/\band\b/ig, '&');
                    if (altQuery) {
                      let altUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(altQuery)}`;
                      altUrl += searchType === 'movie' ? `&primary_release_year=${prevYear}` : `&first_air_date_year=${prevYear}`;
                      const altPrevRes = await axios.get(altUrl);
                      if (altPrevRes.data?.results?.length > 0) data = altPrevRes.data;
                    }
                  }
                } catch(e) {}
              }

              if (data.results && data.results.length > 0) {
                let topResult = data.results[0];
                if (searchType === 'tv' && topResult.id && (!topResult.status || !topResult.seasons)) {
                    try {
                        const idRes = await axios.get(`https://api.themoviedb.org/3/tv/${topResult.id}?api_key=${tmdbKey}`);
                        if (idRes.data) {
                            if (idRes.data.status) {
                                topResult.status = idRes.data.status;
                                topResult.in_production = idRes.data.in_production;
                            }
                            if (idRes.data.seasons) {
                                topResult.seasons = idRes.data.seasons;
                            }
                        }
                    } catch(e) {}
                }
                tmdbCache[cacheKey] = topResult;
                saveDb();
              } else {
                autoFetchJob.failedItems.push({ name: item.name, path: catPath });
              }
              await delay(400); // Rate limit protection
            }
            autoFetchJob.count++;
          } catch (e) {
            console.error(`Failed to fetch tmdb for ${cleanName}`, e);
            autoFetchJob.failedItems.push({ name: item.name, path: catPath });
          }
        }
      };

      if (targetPath === appConfig.basePath || targetPath === '/home') {
        const listUrl = `${openlistUrl}/api/fs/list`;
        const homeRes = await axios.post(listUrl, { path: targetPath, password: "" }, { headers: { Authorization: token } });
        const categories = (homeRes.data?.data?.content || []).filter((c: any) => c.is_dir).map((c: any) => c.name);
        for (const cat of categories) {
          if (!autoFetchJob.isRunning) break;
          await scanCategory(`${targetPath === '/' ? '' : targetPath}/${cat}`, cat);
        }
      } else {
        const parts = targetPath.split('/').filter(Boolean);
        const catName = parts[parts.length - 1] || 'UNKNOWN';
        await scanCategory(targetPath, catName);
      }

      if (autoFetchJob.isRunning) {
        autoFetchJob.message = `Finished auto-fetching metadata for ${autoFetchJob.count} items!`;
      }
    } catch (e: any) {
      autoFetchJob.message = `Error during auto-fetch: ${e.message}`;
    } finally {
      autoFetchJob.isRunning = false;
    }
  };

  runAutoFetch();
  res.json({ success: true, message: 'Started' });
});

app.post('/api/meta/autofetch/stop', adminMiddleware, (req, res) => {
  autoFetchJob.isRunning = false;
  addLog("Autofetch Stopped", "Admin", "Stopped TMDB autofetch");
  autoFetchJob.message = 'Auto-fetch stopped.';
  res.json({ success: true, message: 'Stopped' });
});

// API: Gemini Chatbot

// API: Jellyfin Recently Added
let isPrefetchingRecentTmdb = false;
app.get('/api/jellyfin/recently-added', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const force = req.query.force === 'true' || req.query.refresh === 'true';
    let userToken = req.headers.authorization as string | undefined;
    if (userToken && userToken.startsWith('Bearer ')) userToken = userToken.substring(7);
    const getToken = () => process.env.OPENLIST_API_KEY || userToken;

    const items = await getRecentlyAdded(getOpenlistUrl, getToken, appConfig.basePath, force, jfOverrides);
    if (force) {
      bumpMetaVersion();
    }
    
    // Proactively fetch TMDB metadata for all recent items so they are instantly ready and cached
    const tmdbKey = process.env.TMDB_API_KEY;
    if (tmdbKey && !isPrefetchingRecentTmdb) {
        isPrefetchingRecentTmdb = true;
        (async () => {
            let modified = false;
            try {
              for (const item of items) {
                  try {
                      let searchName = item.name;
                      if (/^(s\d+|season\s*\d+)$/i.test(item.name)) {
                          const parentParts = item._parent.split('/').filter(Boolean);
                          if (parentParts.length > 0) {
                              searchName = parentParts[parentParts.length - 1];
                          }
                      }
                      
                      let cleanName = searchName.replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|ts|m2ts|iso)$/i, "");
                      const yearRegex = /(?:^|[._\-\s\(])(19\d{2}|20\d{2})(?:[._\-\s\)]|$)/g;
                      let match;
                      let lastMatch = null;
                      while ((match = yearRegex.exec(cleanName)) !== null) {
                          lastMatch = match;
                      }
                      let year = '';
                      if (lastMatch) {
                          year = lastMatch[1];
                          cleanName = cleanName.substring(0, lastMatch.index);
                      }
                      cleanName = cleanName.replace(/[\(\[].*?[\)\]]/g, " ");
                      cleanName = cleanName.replace(/\b(720p|1080p|1080i|2160p|4k|8k|webdl|web-dl|webrip|hdrip|bluray|x264|x265|hevc|aac|dts|hdtv|remux)\b/gi, " ");
                      cleanName = cleanName.replace(/[._\-\s]+/g, " ").trim();
                      
                      const searchYear = item._jf?.year || year;
                      const type = item._cat || '';
                      
                      const itemPath = item.openlist_path || item.path || (item._parent ? `${item._parent}/${item.name}` : item.name);
                      const normPath = itemPath ? normalizeItemPath(itemPath) : null;
                      const pathCacheKey = normPath ? `path-${normPath}` : null;
                      const cleanItemPath = itemPath ? itemPath.replace(/^\/+/, '') : null;
                      
                      const baseQuery = cleanName.toLowerCase().trim();
                      const baseKey = `${type}-${baseQuery}`;
                      const cacheKey = `${type}-${baseQuery}${searchYear ? `-${searchYear}` : ''}`;
                      
                      const overriddenKey = findOverriddenKeyInCache(tmdbCache, type, baseQuery, searchYear, itemPath);
                      if (overriddenKey || (pathCacheKey && tmdbCache[pathCacheKey] !== undefined) || tmdbCache[cacheKey] !== undefined) {
                          continue; // Already cached or overridden
                      }
                      
                      // Fetch from TMDB
                      const typeStr = type.toUpperCase();
                      const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(typeStr) ? 'tv' : 'movie';
                      
                      let url = '';
                      if (item._jf?.tmdbId) {
                          url = `https://api.themoviedb.org/3/${searchType}/${item._jf.tmdbId}?api_key=${tmdbKey}`;
                      } else {
                          url = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(cleanName)}`;
                          if (searchYear) {
                              url += searchType === 'movie' ? `&primary_release_year=${searchYear}` : `&first_air_date_year=${searchYear}`;
                          }
                      }

                      const setCacheKeys = async (dataObj: any) => {
                          if (dataObj && typeof dataObj === 'object') {
                              await attachFullDataToItem(dataObj, searchType, tmdbKey);
                              tmdbCache[cacheKey] = dataObj;
                              tmdbCache[baseKey] = dataObj;
                              if (pathCacheKey) tmdbCache[pathCacheKey] = dataObj;
                              if (cleanItemPath) {
                                  tmdbCache[`path-${cleanItemPath}`] = dataObj;
                                  tmdbCache[`path-/${cleanItemPath}`] = dataObj;
                              }
                          } else {
                              tmdbCache[cacheKey] = dataObj;
                              if (pathCacheKey) tmdbCache[pathCacheKey] = dataObj;
                          }
                          modified = true;
                      };

                      let response = await axios.get(url);
                      if (item._jf?.tmdbId && response.data) {
                          const targetData = response.data.results ? response.data.results[0] || response.data : response.data;
                          await setCacheKeys(targetData);
                      } else if (response.data?.results?.length > 0) {
                          await setCacheKeys(response.data.results[0]);
                      } else if (searchYear) {
                          const noYearUrl = `https://api.themoviedb.org/3/search/${searchType}?api_key=${tmdbKey}&query=${encodeURIComponent(cleanName)}`;
                          try {
                              const noYearRes = await axios.get(noYearUrl);
                              if (noYearRes.data?.results?.length > 0) {
                                  await setCacheKeys(noYearRes.data.results[0]);
                              } else {
                                  await setCacheKeys(null);
                              }
                          } catch(e) {
                              await setCacheKeys(null);
                          }
                      } else {
                          await setCacheKeys(null);
                      }
                      await new Promise(r => setTimeout(r, 120));
                  } catch(e) {}
              }
              if (modified) saveDb();
            } finally {
              isPrefetchingRecentTmdb = false;
            }
        })();
    }
    
    res.json({ success: true, data: items });
  } catch (error: any) {
    const cached = getLocalItems();
    if (Array.isArray(cached) && cached.length > 0) {
      console.warn('[Jellyfin API Warning] Returning cached items after upstream error:', error?.message || error);
      return res.json({ success: true, data: cached, stale: true });
    }
    console.warn('[Jellyfin API Warning]', error?.message || error);
    res.status(500).json({ success: false, message: error?.message || 'Failed to fetch recently added items' });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, history } = req.body;
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });
    const chat = ai.chats.create({
      model: 'gemini-3.5-flash',
      config: {
        systemInstruction: "You are SHUTTER!'s helpful assistant. You help users find movies, series, anime, and answer questions about the platform.",
      },
      history: history || [] // Format expected by GenAI? Actually history is passed to create() differently. We will just pass full content in generateContent if chat is hard to reconstruct.
    });
    
    const response = await chat.sendMessage({ message });
    res.json({ text: response.text });
  } catch (error: any) {
    console.error(error);
    res.status(500).json({ error: 'Failed to chat' });
  }
});


let jfOverrides: Record<string, any> = {};

export async function initSQLiteState() {
  try {
    await initSQLiteDB();
    await initJellyfinCache().catch(e => console.error("Error init Jellyfin cache:", e));
    const loadedConfig = await readSQLiteJSON('config');
    if (loadedConfig) appConfig = { ...appConfig, ...loadedConfig };
    tmdbCache = (await readSQLiteJSON('db')) || {};
    if (!tmdbCache || Object.keys(tmdbCache).length === 0) {
      try {
        const dbJsonPath = path.join(process.cwd(), 'data', 'db.json');
        const altJsonPath = path.join(process.cwd(), 'db.json');
        const p = fs.existsSync(dbJsonPath) ? dbJsonPath : (fs.existsSync(altJsonPath) ? altJsonPath : null);
        if (p) {
          const raw = fs.readFileSync(p, 'utf8').trim();
          if (raw) {
            tmdbCache = JSON.parse(raw);
            await writeSQLiteJSON('db', tmdbCache);
          }
        }
      } catch (e) {
        console.error('Error fallback loading db.json:', e);
      }
    }
    if (tmdbCache && typeof tmdbCache === 'object') {
      let cleanedBadKeys = false;
      for (const k of Object.keys(tmdbCache)) {
        // --- CLEANUP OF OLD BAD OVERRIDES & NORMALIZE PATHS ---
        if (k.startsWith('path-')) {
          const p = k.replace(/^path-/, '');
          if (isGenericCategoryRoot(p)) {
            console.log('Auto-cleaning bad broad path override at startup:', k);
            delete tmdbCache[k];
            cleanedBadKeys = true;
            continue;
          }
          const normP = normalizeItemPath(p);
          const item = tmdbCache[k];
          if (item && typeof item === 'object') {
            if (!item._overriddenPath) item._overriddenPath = p;
            if (!item._normalizedPath) item._normalizedPath = normP;
            // Also ensure the normalized path key exists
            const normKey = `path-${normP}`;
            if (!tmdbCache[normKey]) {
              tmdbCache[normKey] = item;
              cleanedBadKeys = true;
            }
          }
        }
        // ------------------------------------
        
        const item = tmdbCache[k];
        if (item && item._overridden) {
          item._synced = true;
          if (item._overriddenPath && !item._normalizedPath) {
            item._normalizedPath = normalizeItemPath(item._overriddenPath);
          }
          // Never copy year-specific overrides to generic non-year base keys, to prevent leaking across movies with the same name.
          // Clean up any stale generic baseKey if a year-specific override exists:
          const yearMatch = k.match(/^(.*)-(\d{4})$/);
          if (yearMatch) {
            const baseK = yearMatch[1];
            if (tmdbCache[baseK] && tmdbCache[baseK]._overridden) {
              delete tmdbCache[baseK];
              cleanedBadKeys = true;
            }
          }
        }
      }
      
      if (cleanedBadKeys) {
        await writeSQLiteJSON('db', tmdbCache);
      }
    }
    const loadedLibrary = await readSQLiteJSON('library_index');
    if (loadedLibrary) {
      libraryIndex = loadedLibrary.items || [];
      libraryIndexLastUpdated = loadedLibrary.lastUpdated || 0;
    }
    userExpirations = (await readSQLiteJSON('users_expirations')) || {};
    userLockouts = (await readSQLiteJSON('users_lockout')) || {};
    activityLogs = (await readSQLiteJSON('activity_logs')) || [];
    genreBackdropsCache = (await readSQLiteJSON('genre_backdrops_cache')) || null;
    jfOverrides = (await readSQLiteJSON('jf_override')) || {};
    downloadTracker = (await readSQLiteJSON('download_tracker')) || {};
    tmdbSeasonCache = (await readSQLiteJSON('tmdb_season_cache')) || {};
    activeUserSessions = (await readSQLiteJSON('active_user_sessions')) || {};
    subtitleDownloadsDaily = (await readSQLiteJSON('subtitle_downloads_daily')) || {};
    const savedInvalidated = (await readSQLiteJSON('invalidated_tokens')) || [];
    savedInvalidated.forEach((t: string) => invalidatedTokens.add(t));
  } catch (err) {
    console.error("Error during initSQLiteState:", err);
  }
}

// Attach the routes that were in startServer to the app globally
app.post('/api/jellyfin/override', adminMiddleware, async (req, res) => {
    let token = req.headers.authorization;
    if (isValidGuest(token || '')) return res.status(401).json({ error: 'Unauthorized' });
    
    const { jfName, openlistPath, category, year } = req.body;
    if (!jfName) return res.status(400).json({ error: 'Missing name' });
    
    jfOverrides[jfName] = { openlistPath, category, year };
    await writeSQLiteJSON('jf_override', jfOverrides);
    addLog("Jellyfin Override", "Admin", `Set override for ${jfName} to ${openlistPath}`);
    
    bumpMetaVersion();
    res.json({ success: true, overrides: jfOverrides });
});

app.get('/api/jellyfin/overrides', adminMiddleware, (req, res) => {
    res.json(jfOverrides);
});

async function startServer() {
  console.log(`[Server Startup] Starting initialization in ${process.env.NODE_ENV || 'development'} mode...`);
  const memStart = process.memoryUsage();
  console.log(`[Server Memory] Initial RSS: ${(memStart.rss / 1024 / 1024).toFixed(2)} MB | Heap Used: ${(memStart.heapUsed / 1024 / 1024).toFixed(2)} MB`);

  try {
    const v8 = await import('v8');
    const stats = v8.getHeapStatistics();
    const maxHeapMB = stats.heap_size_limit / 1024 / 1024;
    const usedHeapMB = stats.used_heap_size / 1024 / 1024;
    const availableHeapMB = maxHeapMB - usedHeapMB;

    if (availableHeapMB < 100) {
      console.error(`[FATAL] Insufficient heap memory for safe database initialization. Available: ${availableHeapMB.toFixed(2)} MB, Required: 100 MB. Try increasing --max-old-space-size`);
      process.exit(1);
    }
    console.log(`[Server Memory] Safe to initialize DB. Available Heap: ${availableHeapMB.toFixed(2)} MB`);

    console.log('[Server Startup] Step 1/3: Initializing SQLite database and state...');
    await initSQLiteState();
    const memPostDb = process.memoryUsage();
    console.log(`[Server Startup] Step 1/3 Complete. Heap Used: ${(memPostDb.heapUsed / 1024 / 1024).toFixed(2)} MB`);

    if (getOpenlistApiKey()) {
      loadUserCollections()
        .then((cols) => reconcileUserCollectionsPaths(cols, getOpenlistApiKey(), { timeoutBudgetMs: 20000 }))
        .catch(() => {});
    }

    const isProd = process.env.NODE_ENV === "production" || _filename.endsWith('.cjs');
    if (!isProd) {
      console.log('[Server Startup] Step 2/3: Mounting Vite development server middleware...');
      const viteModule = 'vite';
      const { createServer: createViteServer } = await import(viteModule);
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });

      app.use(async (req, res, next) => {
        const isHtmlRequest = req.method === 'GET' && 
          !req.path.startsWith('/api') && 
          !req.path.startsWith('/@') && 
          !req.path.startsWith('/src') && 
          !req.path.startsWith('/node_modules') &&
          !/\.(js|mjs|cjs|ts|tsx|css|json|png|jpg|jpeg|gif|svg|ico|webp|woff|woff2|ttf|eot|map|mp4|webm|mp3|wav|ogg|mkv|avi|vtt|srt|wasm|xml|txt)$/i.test(req.path);

        if (isHtmlRequest) {
          try {
            let template = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf-8');
            template = await vite.transformIndexHtml(req.originalUrl, template);
            const hostUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
            const ogMeta = await getOgMetadataForUrl(req.originalUrl, hostUrl, tmdbCache);
            const finalHtml = injectOgTags(template, ogMeta);
            return res.status(200).set({ 'Content-Type': 'text/html' }).send(finalHtml);
          } catch (e: any) {
            vite.ssrFixStacktrace(e);
            next(e);
            return;
          }
        }
        next();
      });

      app.use(vite.middlewares);
    } else {
      console.log('[Server Startup] Step 2/3: Configuring static file routes for production...');
      const distPath = path.join(process.cwd(), 'dist');
      app.use(express.static(distPath, { index: false }));
      app.get('*', async (req, res) => {
        try {
          const templatePath = path.join(distPath, 'index.html');
          if (fs.existsSync(templatePath)) {
            let template = fs.readFileSync(templatePath, 'utf-8');
            const hostUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
            const ogMeta = await getOgMetadataForUrl(req.originalUrl, hostUrl, tmdbCache);
            const finalHtml = injectOgTags(template, ogMeta);
            return res.status(200).set({ 'Content-Type': 'text/html' }).send(finalHtml);
          }
        } catch (e) {}
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    const isWorker = typeof (globalThis as any).WebSocketPair !== 'undefined';
    if (!isWorker && process.env.BUILDING_FOR_WORKER !== 'true') {
      console.log(`[Server Startup] Step 3/3: Binding HTTP listener to port ${PORT}...`);
      const serverInstance = app.listen(PORT, "0.0.0.0", () => {
        console.log(`[Server Ready] Express server successfully listening on http://0.0.0.0:${PORT}`);
      });
      serverInstance.on('error', (err) => {
        console.error('[Server Error] HTTP server encountered an error:', err);
      });
    }
  } catch (startupError) {
    console.error('[Server Startup Fatal Error] Failed to start server:', startupError);
    process.exit(1);
  }
}

export { app };

const isWorkerEnv = typeof (globalThis as any).WebSocketPair !== 'undefined';
if (!isWorkerEnv && process.env.BUILDING_FOR_WORKER !== 'true') {
  startServer();
}
