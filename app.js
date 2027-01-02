'use strict';
/**
 * URL Shortener API — application factory.
 *
 * Stack: Node.js + Express + SQLite (built-in `node:sqlite`, no native
 * modules). The database is a single file (`urls.db` by default) with two
 * tables:
 *
 *   links  — one row per shortened link (code, original URL, created time)
 *   clicks — one row per redirect, storing when it happened and the
 *            visitor's User-Agent string, so stats can be grouped by day.
 *
 * `createApp()` returns a ready-to-use Express app plus the database handle.
 * Tests pass `dbPath: ':memory:'` to get a throwaway in-memory database.
 */

const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CODE_LENGTH = 6;
const MAX_URL_LENGTH = 2048;
// Real User-Agent strings are well under this; cap what is stored per
// click so a crafted header cannot bloat the clicks table.
const MAX_USER_AGENT_LENGTH = 512;
// Only these characters are allowed in a custom alias: letters, digits,
// hyphen and underscore. Anything else is rejected with a 400.
const ALIAS_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// Aliases that would collide with this app's own routes. "health" is the
// health-check endpoint, matched before the /:code redirect route, so a
// link with that alias could be created but would never redirect.
// Express matches routes case-insensitively by default, so the check
// below lowercases the alias: "Health" collides just like "health".
const RESERVED_ALIASES = new Set(['health']);

/** Return a random base62 string, e.g. "aB3xY9". */
function randomCode(length = CODE_LENGTH) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += BASE62[crypto.randomInt(BASE62.length)];
  }
  return code;
}

/** True only for strings that parse as an http:// or https:// URL. */
function isValidUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return false;
  }
  // The URL parser silently strips tabs/newlines and tolerates spaces,
  // but the raw string is what gets stored and later sent as the
  // redirect Location header — an embedded newline there is invalid
  // (and a header-injection risk). Reject any whitespace/control
  // character inside the URL; callers trim stray padding first.
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  // Same reasoning for characters a URL must percent-encode (< > " ` { }
  // | ^) and the backslash: the parser quietly normalises them in its
  // own href, but the raw string is stored and sent as the redirect
  // Location, where they are invalid. Reject instead of storing a
  // redirect target that differs from what the parser understood.
  if (/[<>"`{}|\\^]/.test(value)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false; // Not a parseable URL at all.
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  // Reject URLs with embedded credentials (https://user:pass@host/...):
  // the stored URL is shown in the link list and stats, so a password in
  // it would be exposed to anyone who can view those.
  return parsed.username === '' && parsed.password === '';
}

/**
 * Create the tables if they do not exist yet. `datetime('now')` stores UTC
 * timestamps as "YYYY-MM-DD HH:MM:SS" text, which sorts correctly and makes
 * the per-day grouping in the stats endpoint a simple substring.
 */
function createDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS links (
      code       TEXT PRIMARY KEY,
      url        TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS clicks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      code       TEXT NOT NULL REFERENCES links(code),
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_clicks_code ON clicks(code);
  `);
  return db;
}

/**
 * In-memory rate limiter: at most `max` requests per `windowMs` per IP.
 * Counters live in a Map and are reset when the window rolls over. A
 * periodic sweep evicts entries whose window has passed, so the Map
 * cannot grow forever with one stale entry per IP ever seen. Over the
 * limit -> 429 with a Retry-After header (in seconds) telling the
 * client when it may try again.
 */
function rateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map(); // ip -> { count, windowStart }
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) {
      if (now - entry.windowStart >= windowMs) hits.delete(ip);
    }
  }, windowMs);
  sweep.unref(); // never keep the process alive just for cleanup
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || now - entry.windowStart >= windowMs) {
      entry = { count: 0, windowStart: now };
      hits.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.windowStart + windowMs - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many requests. Please slow down and retry.' });
    }
    next();
  };
}

function createApp({ dbPath = 'urls.db', rateLimit = {} } = {}) {
  const db = createDatabase(dbPath);
  const app = express();

  app.use(express.json());
  app.use(rateLimiter(rateLimit));

  // --- Helpers -----------------------------------------------------------

  /** Build the public short URL for a code from the incoming request. */
  const shortUrlFor = (req, code) => `${req.protocol}://${req.get('host')}/${code}`;

  /** Shape of a link row as returned by the API. */
  const linkView = (req, row, clicks = 0) => ({
    code: row.code,
    url: row.url,
    shortUrl: shortUrlFor(req, row.code),
    clicks,
    createdAt: row.created_at,
  });

  // --- Routes ------------------------------------------------------------

  /** Health check — also handy to confirm the server is up. */
  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  /**
   * POST /api/links — shorten a URL.
   * Body: { "url": "https://example.com/...", "alias": "my-link" }
   * `alias` is optional; without it a random 6-char base62 code is used.
   * 201 on success, 400 for a bad URL/alias, 409 if the alias is taken.
   */
  app.post('/api/links', (req, res) => {
    // A blank alias means "no alias" (forms often send the empty optional
    // field, and JSON clients send null for it), and stray spaces around
    // a pasted alias are trimmed like the URL's, instead of failing the
    // alias pattern.
    const rawAlias = req.body?.alias;
    const alias =
      rawAlias === null || (typeof rawAlias === 'string' && rawAlias.trim() === '') ? undefined
      : typeof rawAlias === 'string' ? rawAlias.trim()
      : rawAlias;
    // Trim stray spaces from a pasted URL before validating/storing:
    // the URL parser tolerates padding, but storing it verbatim would
    // put spaces in the list/stats output and the redirect Location.
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : req.body?.url;

    if (!isValidUrl(url)) {
      return res.status(400).json({
        error: 'Invalid url: must be an http:// or https:// URL, max 2048 characters.',
      });
    }
    if (alias !== undefined && (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias))) {
      return res.status(400).json({
        error: 'Invalid alias: 1-64 characters, letters, digits, hyphen and underscore only.',
      });
    }
    if (alias !== undefined && RESERVED_ALIASES.has(alias.toLowerCase())) {
      return res.status(400).json({
        error: `Alias "${alias}" is reserved by this service and cannot be used.`,
      });
    }

    // Custom alias: one attempt, a clash is the caller's problem (409).
    if (alias) {
      try {
        db.prepare('INSERT INTO links (code, url) VALUES (?, ?)').run(alias, url);
      } catch (err) {
        if (err.code === 'ERR_SQLITE_ERROR' && String(err.message).includes('UNIQUE')) {
          return res.status(409).json({ error: `Alias "${alias}" is already taken.` });
        }
        throw err;
      }
      const row = db.prepare('SELECT code, url, created_at FROM links WHERE code = ?').get(alias);
      return res.status(201).json(linkView(req, row));
    }

    // Random code: retry a few times in the (very unlikely) event of a
    // collision with an existing code, then give up honestly.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomCode();
      try {
        db.prepare('INSERT INTO links (code, url) VALUES (?, ?)').run(code, url);
        const row = db.prepare('SELECT code, url, created_at FROM links WHERE code = ?').get(code);
        return res.status(201).json(linkView(req, row));
      } catch (err) {
        if (err.code === 'ERR_SQLITE_ERROR' && String(err.message).includes('UNIQUE')) continue;
        throw err;
      }
    }
    return res.status(500).json({ error: 'Could not generate a unique code, please try again.' });
  });

  /**
   * GET /api/links — list every link with its click count, newest first.
   * The LEFT JOIN keeps links with zero clicks in the list (count = 0).
   */
  app.get('/api/links', (req, res) => {
    const rows = db
      .prepare(
        `SELECT l.code, l.url, l.created_at, COUNT(c.id) AS clicks
         FROM links l
         LEFT JOIN clicks c ON c.code = l.code
         GROUP BY l.code
         ORDER BY l.rowid DESC`
      )
      .all();
    res.json(rows.map((row) => linkView(req, row, row.clicks)));
  });

  /**
   * GET /api/links/:code/stats — total clicks plus clicks grouped by day.
   * 404 if the code does not exist.
   */
  app.get('/api/links/:code/stats', (req, res) => {
    // Codes are stored trimmed (see alias handling on create), so a code
    // pasted with stray spaces (%20code%20) is trimmed before lookup too.
    const code = req.params.code.trim();
    const link = db.prepare('SELECT code, url, created_at FROM links WHERE code = ?').get(code);
    if (!link) return res.status(404).json({ error: `No link found for code "${req.params.code}".` });

    const total = db
      .prepare('SELECT COUNT(*) AS n FROM clicks WHERE code = ?')
      .get(code).n;
    // created_at is "YYYY-MM-DD HH:MM:SS", so its first 10 chars are the day.
    const byDay = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS clicks
         FROM clicks WHERE code = ?
         GROUP BY day ORDER BY day`
      )
      .all(code);

    res.json({ ...linkView(req, link, total), totalClicks: total, clicksByDay: byDay });
  });

  /**
   * GET /:code — the actual short link. Records the click (timestamp +
   * User-Agent) and then sends a 302 redirect to the original URL.
   * 404 if the code does not exist. Defined last so it cannot shadow the
   * /api/... routes above.
   */
  app.get('/:code', (req, res) => {
    const code = req.params.code.trim(); // see stats route: stored codes are trimmed
    const link = db.prepare('SELECT url FROM links WHERE code = ?').get(code);
    if (!link) return res.status(404).json({ error: `No link found for code "${req.params.code}".` });

    db.prepare('INSERT INTO clicks (code, user_agent) VALUES (?, ?)').run(
      code,
      (req.get('user-agent') || '').slice(0, MAX_USER_AGENT_LENGTH) || null
    );
    return res.redirect(302, link.url);
  });

  // --- Error handling ----------------------------------------------------
  // express.json() rejects malformed JSON; turn that into a clean 400
  // instead of Express's default HTML error page.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON in request body.' });
    }
    // An oversize body is the client's mistake, not a server fault:
    // answer 413 instead of falling through to the generic 500 below.
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body is too large.' });
    }
    console.error(err);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  return { app, db };
}

module.exports = { createApp, randomCode, isValidUrl };
