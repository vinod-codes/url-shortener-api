'use strict';
/**
 * Tests for the URL Shortener API — run with `npm test` (node --test).
 *
 * Each test file gets a fresh app backed by an in-memory SQLite database,
 * listening on a random port. `fetch` is Node's built-in HTTP client.
 * The rate-limit test uses its own app instance so its 31 requests do not
 * eat into the shared test server's 30-requests-per-minute budget.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');

let server;
let baseUrl;

before(async () => {
  const { app, db } = createApp({ dbPath: ':memory:' });
  // Keep the handle so the database can be closed after the run.
  globalThis.__db = db;
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  globalThis.__db.close();
});

/** Small wrapper: JSON POST returning { status, body }. */
async function postJson(path, payload, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test('create -> redirect -> stats flow', async () => {
  // 1. Create a short link.
  const { status, body } = await postJson('/api/links', { url: 'https://example.com/some/long/page' });
  assert.equal(status, 201);
  assert.match(body.code, /^[A-Za-z0-9]{6}$/); // random base62, 6 chars
  assert.equal(body.url, 'https://example.com/some/long/page');
  assert.equal(body.shortUrl, `${baseUrl}/${body.code}`);
  assert.equal(body.clicks, 0);

  // 2. Follow it: expect a 302 to the original URL (fetch with manual
  //    redirect so we can inspect the response instead of following it).
  const redirect = await fetch(`${baseUrl}/${body.code}`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://example.com/some/long/page');

  // 3. Stats now show the one recorded click, grouped under today's date.
  const statsRes = await fetch(`${baseUrl}/api/links/${body.code}/stats`);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.totalClicks, 1);
  assert.equal(stats.clicksByDay.length, 1);
  assert.equal(stats.clicksByDay[0].clicks, 1);
  assert.match(stats.clicksByDay[0].day, /^\d{4}-\d{2}-\d{2}$/);

  // 4. The list endpoint includes the link with its click count.
  const list = await (await fetch(`${baseUrl}/api/links`)).json();
  const found = list.find((l) => l.code === body.code);
  assert.ok(found, 'created link appears in GET /api/links');
  assert.equal(found.clicks, 1);
});

test('custom alias works and is returned in the response', async () => {
  const { status, body } = await postJson('/api/links', {
    url: 'https://example.com/docs',
    alias: 'my-docs',
  });
  assert.equal(status, 201);
  assert.equal(body.code, 'my-docs');
  assert.equal(body.shortUrl, `${baseUrl}/my-docs`);
});

test('invalid URL is rejected with 400', async () => {
  const badUrls = [
    'not-a-url',
    'ftp://example.com/file', // wrong scheme
    'javascript:alert(1)', // dangerous scheme
    '', // empty
    `https://example.com/${'a'.repeat(2048)}`, // over the 2048-char limit
  ];
  for (const url of badUrls) {
    const { status, body } = await postJson('/api/links', { url });
    assert.equal(status, 400, `expected 400 for ${JSON.stringify(url).slice(0, 60)}`);
    assert.ok(body.error, 'error message present');
  }

  // A bad alias format is a 400 too.
  const badAlias = await postJson('/api/links', { url: 'https://example.com', alias: 'has spaces!' });
  assert.equal(badAlias.status, 400);
});

test('reserved alias "health" is rejected and the health route still works', async () => {
  // "health" matches GET /health before the /:code redirect route, so a
  // link with that alias would never redirect. Creating one must fail.
  const { status, body } = await postJson('/api/links', {
    url: 'https://example.com/health-page',
    alias: 'health',
  });
  assert.equal(status, 400);
  assert.match(body.error, /reserved/);

  // The health endpoint itself is unaffected.
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  // Express routing is case-insensitive by default, so "Health" would
  // also land on the health route instead of redirecting. It is
  // reserved too.
  const caps = await postJson('/api/links', { url: 'https://example.com/caps', alias: 'Health' });
  assert.equal(caps.status, 400);
  assert.match(caps.body.error, /reserved/);

  // An unrelated alias still works end to end.
  const ok = await postJson('/api/links', { url: 'https://example.com/caps', alias: 'caps-page' });
  assert.equal(ok.status, 201);
  const redirect = await fetch(`${baseUrl}/caps-page`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://example.com/caps');
});

test('duplicate alias returns 409', async () => {
  const first = await postJson('/api/links', { url: 'https://example.com/one', alias: 'dup-alias' });
  assert.equal(first.status, 201);

  const second = await postJson('/api/links', { url: 'https://example.com/two', alias: 'dup-alias' });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already taken/);
});

test('unknown code returns 404', async () => {
  const redirect = await fetch(`${baseUrl}/nope99`, { redirect: 'manual' });
  assert.equal(redirect.status, 404);

  const stats = await fetch(`${baseUrl}/api/links/nope99/stats`);
  assert.equal(stats.status, 404);
});

test('rate limit trips after 30 requests per minute', async () => {
  // Fresh app, so the counter starts at zero for this test.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const url = `http://127.0.0.1:${srv.address().port}/api/links`;
  try {
    let saw429 = false;
    for (let i = 0; i < 31; i++) {
      const res = await fetch(url);
      if (res.status === 429) {
        saw429 = true;
        assert.ok(res.headers.get('retry-after'), '429 carries a Retry-After header');
        assert.match(res.headers.get('retry-after'), /^\d+$/);
        const body = await res.json();
        assert.ok(body.error);
      } else {
        assert.equal(res.status, 200);
      }
    }
    assert.ok(saw429, 'the 31st request within a minute should be rate limited');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('a pasted URL with stray spaces is stored trimmed', async () => {
  const created = await postJson('/api/links', { url: '  https://example.com/padded  ' });
  assert.equal(created.status, 201);
  assert.equal(created.body.url, 'https://example.com/padded');
  const redirect = await fetch(`${baseUrl}/${created.body.code}`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://example.com/padded');
});

test('URLs with embedded credentials are rejected', async () => {
  for (const url of [
    'https://user:secret@example.com/page',
    'https://user@example.com/page',
  ]) {
    const res = await postJson('/api/links', { url });
    assert.equal(res.status, 400, `${url} should be rejected`);
  }
  const ok = await postJson('/api/links', { url: 'https://example.com/page?next=/home' });
  assert.equal(ok.status, 201);
});

test('a blank alias means no alias, and a padded alias is stored trimmed', async () => {
  // Forms often send the empty optional alias field; that must create a
  // random code, not fail the alias pattern with a 400.
  for (const alias of ['', '   ']) {
    const created = await postJson('/api/links', { url: 'https://example.com/blank-alias', alias });
    assert.equal(created.status, 201, `blank alias ${JSON.stringify(alias)} should be accepted`);
    assert.match(created.body.code, /^[A-Za-z0-9]{6}$/);
  }
  // Stray spaces around a pasted alias are trimmed, like the URL's.
  const padded = await postJson('/api/links', { url: 'https://example.com/padded-alias', alias: '  padded-alias  ' });
  assert.equal(padded.status, 201);
  assert.equal(padded.body.code, 'padded-alias');
  const redirect = await fetch(`${baseUrl}/padded-alias`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://example.com/padded-alias');
});

test('a null alias means no alias, other non-string aliases still fail', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    // JSON clients send null for an empty optional field; like a blank
    // string, that must create a random code instead of a 400.
    const created = await post({ url: 'https://example.com/null-alias', alias: null });
    assert.equal(created.status, 201);
    assert.match(created.body.code, /^[A-Za-z0-9]{6}$/);
    // Genuinely wrong types are still rejected.
    for (const alias of [123, false]) {
      const res = await post({ url: 'https://example.com/bad-alias', alias });
      assert.equal(res.status, 400, `alias ${JSON.stringify(alias)} should be rejected`);
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('a code pasted with stray spaces still redirects and reports stats', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    const created = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/padded-code', alias: 'padded-code' }),
    });
    assert.equal(created.status, 201);
    const redirect = await fetch(`${origin}/%20padded-code%20`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), 'https://example.com/padded-code');
    const stats = await fetch(`${origin}/api/links/%20padded-code%20/stats`);
    assert.equal(stats.status, 200);
    const body = await stats.json();
    assert.equal(body.code, 'padded-code');
    assert.equal(body.totalClicks, 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('an over-long User-Agent is capped before it is stored with the click', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    const created = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/ua-cap', alias: 'ua-cap' }),
    });
    assert.equal(created.status, 201);
    const redirect = await fetch(`${origin}/ua-cap`, {
      redirect: 'manual',
      headers: { 'User-Agent': 'x'.repeat(2000) },
    });
    assert.equal(redirect.status, 302);
    const row = db.prepare('SELECT user_agent FROM clicks WHERE code = ?').get('ua-cap');
    assert.equal(row.user_agent.length, 512);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('URLs with embedded whitespace or control characters are rejected', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const post = (url) => fetch(`${origin}/api/links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  try {
    // The parser would strip/tolerate these, but the raw string is what
    // would be stored and sent back as the redirect Location header.
    for (const bad of [
      'https://example.com/a b',
      'https://example.com/a\tb',
      'https://example.com/a\nb',
      'https://exam ple.com/',
    ]) {
      const res = await post(bad);
      assert.equal(res.status, 400, `should reject ${JSON.stringify(bad)}`);
    }
    // A normal URL (and one with stray outer padding, which is trimmed
    // before validation) still works.
    assert.equal((await post('https://example.com/clean')).status, 201);
    assert.equal((await post('  https://example.com/padded-ok  ')).status, 201);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('URLs with characters that must be percent-encoded are rejected', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const post = (url) => fetch(`${origin}/api/links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  try {
    // The parser normalises these in its own href, but the raw string
    // would be stored and sent as the redirect Location header.
    for (const bad of [
      'https://example.com/a<b',
      'https://example.com/a>b',
      'https://example.com/a"b',
      'https://example.com/a`b',
      'https://example.com/a{b}',
      'https://example.com/a|b',
      'https://example.com/a^b',
      'https:\\\\example.com\\page',
    ]) {
      const res = await post(bad);
      assert.equal(res.status, 400, `should reject ${JSON.stringify(bad)}`);
    }
    // Ordinary punctuation that is valid unencoded still works.
    assert.equal((await post('https://example.com/a-b_c.d~e?x=1&y=2#frag')).status, 201);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});

test('an oversize request body returns 413, not 500', async () => {
  // Fresh app, so this test does not spend the shared app's rate limit.
  const { app, db } = createApp({ dbPath: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    // Well past express.json()'s default 100 KB limit.
    const big = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `https://example.com/${'a'.repeat(200_000)}` }),
    });
    assert.equal(big.status, 413);
    // A normal request still works afterwards.
    const ok = await fetch(`${origin}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/after-big' }),
    });
    assert.equal(ok.status, 201);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    db.close();
  }
});
