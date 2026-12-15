// node --test worker/test : the Worker with siteverify, GitHub and KV mocked (no network)
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const ORIGIN = 'https://stefapete.github.io';
let calls, verify, gh;
const kv = new Map();
const env = () => ({
  ALLOWED_ORIGINS: ORIGIN, TURNSTILE_HOSTNAMES: 'stefapete.github.io', TURNSTILE_ACTION: 'campusnav_feedback',
  GITHUB_REPO: 'StefaPete/campusnav-feedback', TURNSTILE_SECRET: 'test-secret', GITHUB_TOKEN: 'test-token',
  RATE_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } },
});
beforeEach(() => {
  calls = []; kv.clear();
  verify = () => new Response(JSON.stringify({ success: true, action: 'campusnav_feedback', hostname: 'stefapete.github.io' }));
  gh = () => new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/StefaPete/campusnav-feedback/issues/7' }), { status: 201 });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return String(url).includes('siteverify') ? verify(init) : gh(init);
  };
});
const good = { type: 'bug', description: 'The lift route is wrong', campus: 'Adelaide City Campus West',
  app_state: 'https://stefapete.github.io/campusnav/?campus=CITY_WEST', version: '2026-12-14', 'cf-turnstile-response': 'tok' };
const post = (body, origin = ORIGIN, ip = '1.2.3.4') => worker.fetch(new Request('https://w.example/feedback', {
  method: 'POST', headers: { Origin: origin, 'CF-Connecting-IP': ip, 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body) }), env());

test('valid submission creates one issue (label, title, fenced description)', async () => {
  const r = await post(good);
  assert.equal(r.status, 201);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const g = calls.find((c) => c.url.includes('api.github.com'));
  const issue = JSON.parse(g.init.body);
  assert.deepEqual(issue.labels, ['bug']);
  assert.match(issue.title, /^\[Bug\] The lift route is wrong$/);
  assert.match(issue.body, /```text\nThe lift route is wrong\n```/);
  const v = calls.find((c) => c.url.includes('siteverify'));
  const form = new URLSearchParams(v.init.body);
  assert.equal(form.get('secret'), 'test-secret'); assert.equal(form.get('remoteip'), '1.2.3.4');
  assert.ok(v.init.signal, 'siteverify has a timeout signal');
});
test('suggestion: label and title prefix', async () => {
  await post({ ...good, type: 'suggestion' });
  const issue = JSON.parse(calls.find((c) => c.url.includes('api.github.com')).init.body);
  assert.deepEqual(issue.labels, ['suggestion']); assert.match(issue.title, /^\[Suggestion\] /);
});
test('CORS: preflight only for the allowed origin; other origins rejected before siteverify', async () => {
  const pre = (o) => worker.fetch(new Request('https://w.example/feedback', { method: 'OPTIONS', headers: { Origin: o } }), env());
  assert.equal((await pre(ORIGIN)).status, 204);
  assert.equal((await pre('https://evil.example')).status, 403);
  assert.equal((await post(good, 'https://evil.example')).status, 403);
  assert.equal(calls.length, 0);
});
test('token: missing, non-string, empty, > 2048 chars rejected without siteverify', async () => {
  for (const t of [undefined, 5, '', 'x'.repeat(2049)]) assert.equal((await post({ ...good, 'cf-turnstile-response': t })).status, 403);
  assert.equal(calls.length, 0);
});
test('fail closed: empty hostname allowlist, siteverify error / non-OK / timeout / wrong action / wrong hostname / success false', async () => {
  const e = env(); e.TURNSTILE_HOSTNAMES = '';
  const r0 = await worker.fetch(new Request('https://w.example/feedback', { method: 'POST', headers: { Origin: ORIGIN },
    body: JSON.stringify(good) }), e);
  assert.equal(r0.status, 403);
  const bad = [() => { throw new TypeError('network'); }, () => new Response('x', { status: 500 }),
    () => { throw new DOMException('timeout', 'TimeoutError'); },
    () => new Response(JSON.stringify({ success: true, action: 'other', hostname: 'stefapete.github.io' })),
    () => new Response(JSON.stringify({ success: true, action: 'campusnav_feedback', hostname: 'localhost' })),
    () => new Response(JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }))];
  for (const b of bad) { verify = b; assert.equal((await post(good)).status, 403); }
  assert.equal(calls.filter((c) => c.url.includes('api.github.com')).length, 0);
});
test('rate limit: 5 per hour per IP', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await post(good, ORIGIN, '9.9.9.9')).status, 201);
  assert.equal((await post(good, ORIGIN, '9.9.9.9')).status, 429);
  assert.equal((await post(good, ORIGIN, '8.8.8.8')).status, 201);
});
test('fields: description 5-4000, email format, app link on the campusnav site, type', async () => {
  for (const d of [{ description: 'abc' }, { description: 'x'.repeat(4001) }, { email: 'not-an-email' },
    { app_state: 'https://evil.example/' }, { type: 'other' }].entries()) assert.equal((await post({ ...good, ...d[1] }, ORIGIN, `10.0.0.${d[0]}`)).status, 400);
  assert.equal((await post({ ...good, email: 'a@b.org' })).status, 201);
});
test('GitHub failure: generic 502; wrong path 404; GET 405', async () => {
  gh = () => new Response('{}', { status: 401 });
  const r = await post(good);
  assert.equal(r.status, 502); assert.doesNotMatch(await r.text(), /401|token/i);
  assert.equal((await worker.fetch(new Request('https://w.example/x', { method: 'POST', headers: { Origin: ORIGIN } }), env())).status, 404);
  assert.equal((await worker.fetch(new Request('https://w.example/feedback', { headers: { Origin: ORIGIN } }), env())).status, 405);
});
