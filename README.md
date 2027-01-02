# URL Shortener API

A small URL shortener with click analytics — turn any long link into a short one, redirect visitors, and see how much traffic each link gets.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) ![Node 22+](https://img.shields.io/badge/Node-22%2B-339933) ![Express](https://img.shields.io/badge/Express-4-000000) ![Tests: 16 passing](https://img.shields.io/badge/tests-16%20passing-brightgreen)

```text
$ curl -X POST http://localhost:3000/api/links \
    -H 'Content-Type: application/json' \
    -d '{"url": "https://example.com/some/very/long/page?x=1"}'
{"code":"onrm3m","url":"https://example.com/some/very/long/page?x=1",
 "shortUrl":"http://localhost:3000/onrm3m","clicks":0,"createdAt":"2026-12-03 04:19:42"}

$ curl -s -o /dev/null -w 'HTTP %{http_code}  Location: %{redirect_url}\n' \
    http://localhost:3000/demo
HTTP 302  Location: https://example.com/docs

$ curl -s http://localhost:3000/api/links/demo/stats
{"code":"demo","url":"https://example.com/docs","shortUrl":"http://localhost:3000/demo",
 "clicks":1,"createdAt":"2026-12-03 04:19:42","totalClicks":1,
 "clicksByDay":[{"day":"2026-12-03","clicks":1}]}
```

## What it is

Long links are ugly and unmeasurable. This API turns any URL into a short `http://localhost:3000/abc123` link, redirects visitors to the original URL, and records every click — when it happened and which browser made it — so you can see how much traffic each link gets, broken down by day. It is the same core idea behind bit.ly and TinyURL, minus the hosted service. Built with Node.js, Express, and SQLite (the built-in `node:sqlite` module — no native add-ons, no separate database server).

## Quick start

Requires **Node.js 22.5+** (for the built-in `node:sqlite`).

```bash
npm install
npm start          # listens on http://localhost:3000 (or $PORT)
npm test           # runs the test suite
```

The SQLite file `urls.db` is created next to `server.js` on first run.

## Features

| Feature | What it does |
| ------- | ------------ |
| `POST /api/links` | Shorten a URL; optional custom `alias` (409 if taken) |
| `GET /:code` | 302 redirect to the original URL, and records the click |
| `GET /api/links` | All links with click counts, newest first |
| `GET /api/links/:code/stats` | Total clicks + clicks grouped by day |
| `GET /health` | Health check |
| Validation | Only `http://` / `https://` URLs, max 2048 chars; aliases are letters, digits, `-` and `_` only (1–64 chars) |
| Rate limiting | 30 requests/minute per IP → `429` with a `Retry-After` header |

## Example session

Real commands and output from a live run on 3 Dec 2026 (the random code differs on every run):

```bash
$ curl -s -X POST http://localhost:3000/api/links \
    -H 'Content-Type: application/json' \
    -d '{"url":"https://example.com/docs","alias":"demo"}'
{"code":"demo","url":"https://example.com/docs","shortUrl":"http://localhost:3000/demo","clicks":0,"createdAt":"2026-12-03 04:19:42"}

$ curl -s -X POST http://localhost:3000/api/links \
    -H 'Content-Type: application/json' \
    -d '{"url":"https://example.com/other","alias":"demo"}'
{"error":"Alias \"demo\" is already taken."}        # HTTP 409

$ curl -s -X POST http://localhost:3000/api/links \
    -H 'Content-Type: application/json' \
    -d '{"url":"ftp://example.com/file"}'
{"error":"Invalid url: must be an http:// or https:// URL, max 2048 characters."}   # HTTP 400

$ curl -s http://localhost:3000/zzzzzz
{"error":"No link found for code \"zzzzzz\"."}      # HTTP 404
```

The rate limit was verified live too: on a fresh server, requests 1–30 in a minute return `200` and the **31st request returns `429`**.

## Tech stack

| Layer | Technology | Why |
| ----- | ---------- | --- |
| HTTP | Express 4 | Routing, JSON parsing, error handling |
| Storage | SQLite via `node:sqlite` | Zero native dependencies, single file |
| Codes | `crypto.randomInt` | Unbiased random 6-char base62 codes |
| Tests | `node:test` + built-in `fetch` | No test framework to install |

## Project structure

```text
url-shortener-api/
├── app.js            # routes, validation, rate limiter, SQLite schema
├── server.js         # entry point: listen on $PORT, graceful shutdown
├── tests/
│   └── api.test.js   # 16 end-to-end tests (in-memory DB, random port)
├── package.json
└── package-lock.json
```

## Testing

```bash
npm test
```

16 tests, all passing (verified 2 Jan 2027): create → redirect → stats flow; custom alias; invalid URL rejected with 400; the reserved alias `health` (any casing) is rejected so it cannot shadow the health-check route; duplicate alias returns 409; unknown code returns 404; rate limit trips after 30 requests per minute; URLs with embedded credentials (`https://user:pass@host/`) are rejected so passwords are never stored or shown in stats; a pasted URL with stray spaces is stored trimmed, so the redirect Location carries no padding; a blank or null alias means no alias (random code) and a padded alias is stored trimmed; a code pasted with stray spaces still redirects and reports stats; an over-long User-Agent header is capped at 512 characters before it is stored with the click; URLs with embedded whitespace or control characters are rejected so they can never reach the redirect Location header, as are URLs with characters that must be percent-encoded (or a backslash) that the parser would silently normalise; an oversize request body returns 413 instead of a generic 500. Tests use an in-memory database and a server on a random port.

## Limits

- The rate limiter is in-memory, so it resets on restart and does not share state across multiple server processes. For production, use Redis.
- Clicks are grouped by UTC day; there is no geolocation or referrer tracking — only timestamp + User-Agent.
- Short codes are 6 random base62 characters (~56 billion combinations); collisions are retried up to 5 times, then the request fails with a 500 rather than looping forever.
- Runs locally only — it is not deployed anywhere.

## Contributing

A personal project by Vinod Guruswamy. Issues and suggestions are welcome.

## License

MIT — see [LICENSE](LICENSE).
