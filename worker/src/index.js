// campusnav feedback Worker: POST /feedback from the campusnav app (https://stefapete.github.io) -> Turnstile siteverify ->
// rate limit (5 / hour / IP, KV) -> field checks -> GitHub issue in StefaPete/campusnav-feedback.
// Secrets (wrangler secret put, never in this repo): TURNSTILE_SECRET, GITHUB_TOKEN. Vars: wrangler.toml.

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const GENERIC = 'Feedback could not be sent. Please try again later.';
const TYPES = { bug: { label: 'bug', prefix: '[Bug]' }, suggestion: { label: 'suggestion', prefix: '[Suggestion]' } };
const MAX_BODY = 16 * 1024;
const RATE_LIMIT = 5;
const RATE_WINDOW_S = 3600;

const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function corsHeaders(origin, env) {
  return list(env.ALLOWED_ORIGINS).includes(origin)
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
    : { Vary: 'Origin' };
}

function reply(status, body, cors) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}

// Turnstile: token checks, then siteverify (5 s timeout); fail closed on anything but success + action + hostname
async function verifyTurnstile(token, ip, env) {
  const hosts = list(env.TURNSTILE_HOSTNAMES);
  if (!hosts.length || !env.TURNSTILE_SECRET) return false;
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set('remoteip', ip);
  let out;
  try {
    const r = await fetch(SITEVERIFY, { method: 'POST', body: form, signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!r.ok) return false;
    out = await r.json();
  } catch {
    return false;
  }
  return out?.success === true && out.action === env.TURNSTILE_ACTION && hosts.includes(out.hostname);
}

// 5 submissions per IP per hour (KV, fixed window; eventually consistent, good enough for a feedback form)
async function rateLimited(ip, env) {
  const key = `rl:${ip || 'unknown'}:${Math.floor(Date.now() / 1000 / RATE_WINDOW_S)}`;
  const n = Number(await env.RATE_KV.get(key)) || 0;
  if (n >= RATE_LIMIT) return true;
  await env.RATE_KV.put(key, String(n + 1), { expirationTtl: RATE_WINDOW_S * 2 });
  return false;
}

const str = (v, max) => (typeof v === 'string' && v.length <= max ? v.trim() : null);

function fields(d) {
  const type = TYPES[d.type] ? d.type : null;
  const description = str(d.description, 4000);
  const email = d.email == null || d.email === '' ? '' : str(d.email, 254);
  const campus = d.campus == null ? '' : str(d.campus, 80);
  const app = d.app_state == null ? '' : str(d.app_state, 2000);
  const version = d.version == null ? '' : str(d.version, 40);
  if (!type || description == null || description.length < 5 || email == null || campus == null || app == null || version == null) return null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (app && !app.startsWith('https://stefapete.github.io/campusnav/')) return null;
  return { type, description, email, campus, app, version };
}

// user text inside a fence longer than any backtick run in it (no markdown, no @mentions rendered)
function fenced(text) {
  const run = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(run + 1);
  return `${f}text\n${text}\n${f}`;
}

async function createIssue(f, env) {
  const t = TYPES[f.type];
  const first = f.description.split('\n')[0].replace(/\s+/g, ' ').slice(0, 80);
  const body = [
    `**Campus:** ${f.campus.replace(/[`*_<>@[\]]/g, '') || '-'}`,
    `**App link:** ${f.app || '-'}`,
    `**Version:** ${f.version.replace(/[`*_<>@[\]]/g, '') || '-'}`,
    f.email ? `**Contact (given by the submitter, public):** ${f.email}` : null,
    '',
    '**Description**',
    fenced(f.description),
    '',
    '_Submitted from the campusnav app (no GitHub account)._',
  ].filter((x) => x !== null).join('\n');
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'campusnav-feedback-worker', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: `${t.prefix} ${first}`, body, labels: [t.label] }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return { number: j.number, url: j.html_url };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);
    const allowed = 'Access-Control-Allow-Origin' in cors;
    if (url.pathname !== '/feedback') return reply(404, { ok: false, error: 'Not found' }, cors);
    if (req.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    if (req.method !== 'POST') return reply(405, { ok: false, error: GENERIC }, cors);
    if (!allowed) return reply(403, { ok: false, error: GENERIC }, cors);

    let d;
    try {
      const text = await req.text();
      if (text.length > MAX_BODY) return reply(413, { ok: false, error: GENERIC }, cors);
      d = JSON.parse(text);
    } catch {
      return reply(400, { ok: false, error: GENERIC }, cors);
    }
    if (!d || typeof d !== 'object') return reply(400, { ok: false, error: GENERIC }, cors);

    const ip = req.headers.get('CF-Connecting-IP') || '';
    if (!(await verifyTurnstile(d['cf-turnstile-response'], ip, env))) return reply(403, { ok: false, error: GENERIC }, cors);
    if (await rateLimited(ip, env)) return reply(429, { ok: false, error: 'Too many submissions. Please try again in an hour.' }, cors);
    const f = fields(d);
    if (!f) return reply(400, { ok: false, error: 'Please check the form: a description of 5 to 4000 characters and a valid email (optional).' }, cors);
    const issue = await createIssue(f, env).catch(() => null);
    if (!issue) return reply(502, { ok: false, error: GENERIC }, cors);
    return reply(201, { ok: true, issue: issue.number, url: issue.url }, cors);
  },
};
