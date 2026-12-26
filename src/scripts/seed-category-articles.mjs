#!/usr/bin/env node
/**
 * VeraLM Knowledge Pipeline Runner
 * - Reads data/knowledge-pipeline/questions.json, curators.json, and tracker.json.
 * - Automatically EXCLUDES any question already tracked (drafted | approved | published | rejected).
 * - Saves each new draft to data/knowledge-pipeline/articles/<category>/<qid>-<slug>.json
 *   and updates tracker.json incrementally after every article.
 *
 * Usage:
 *   node --env-file=.env.local src/scripts/seed-category-articles.mjs [--per-category 1] [--category technology]
 *   node --env-file=.env.local src/scripts/seed-category-articles.mjs --publish   # publishes only status==="approved"
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as cheerio from 'cheerio';
import pg from 'pg';

const execFileAsync = promisify(execFile);

const { Pool } = pg;
const EMBED_DIMENSIONS = 1536;
const PIPELINE_DIR = path.resolve(process.cwd(), 'data/knowledge-pipeline');
const QUESTIONS_PATH = path.join(PIPELINE_DIR, 'questions.json');
const CURATORS_PATH = path.join(PIPELINE_DIR, 'curators.json');
const TRACKER_PATH = path.join(PIPELINE_DIR, 'tracker.json');
const TRACKERS_DIR = path.join(PIPELINE_DIR, 'trackers');
const PUBLISHED_LINKS_PATH = path.join(PIPELINE_DIR, 'published-links.jsonl');

function argVal(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const PUBLISH_MODE = process.argv.includes('--publish');
const AUTO_PUBLISH = process.argv.includes('--auto-publish');
const RAW_PER_CAT = argVal('--per-category', '1');
const PER_CATEGORY = RAW_PER_CAT === 'all' ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(RAW_PER_CAT) || 1);
const FILTER_CATEGORY = argVal('--category', null);
const FILTER_CATEGORIES = argVal('--categories', null)
  ? new Set(argVal('--categories').split(',').map((s) => s.trim()).filter(Boolean))
  : (FILTER_CATEGORY ? new Set([FILTER_CATEGORY]) : null);
const WORKER_ID = argVal('--worker-id', null);
const WORKER_TRACKER_PATH = WORKER_ID ? path.join(TRACKERS_DIR, `${WORKER_ID}.json`) : TRACKER_PATH;
const KEY_OFFSET = Math.max(0, Number(argVal('--key-offset', '0')) || 0);
const REGEN_FILE = argVal('--regen-file', null);
const CLI_GEMINI_KEYS = argVal('--gemini-keys', null);

function qidFor(q) {
  const norm = q.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!,;:]+$/, '').trim();
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

function loadAllTrackedIds(onlyPrefix = null) {
  const seen = new Set();
  const files = onlyPrefix ? [] : [TRACKER_PATH];
  if (fs.existsSync(TRACKERS_DIR)) {
    for (const f of fs.readdirSync(TRACKERS_DIR)) {
      if (f.endsWith('.json') && (!onlyPrefix || f.startsWith(onlyPrefix))) {
        files.push(path.join(TRACKERS_DIR, f));
      }
    }
  }
  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
      for (const k of Object.keys(doc.items || {})) seen.add(k);
    } catch {
      // ignore partial file
    }
  }
  return seen;
}

function loadTracker() {
  if (!fs.existsSync(WORKER_TRACKER_PATH)) {
    return { updated_at: new Date().toISOString(), stats: {}, items: {} };
  }
  return JSON.parse(fs.readFileSync(WORKER_TRACKER_PATH, 'utf8'));
}

function saveTracker(tracker) {
  const counts = { drafted: 0, approved: 0, published: 0, rejected: 0 };
  for (const item of Object.values(tracker.items)) {
    counts[item.status] = (counts[item.status] || 0) + 1;
  }
  tracker.stats = counts;
  tracker.updated_at = new Date().toISOString();
  fs.mkdirSync(path.dirname(WORKER_TRACKER_PATH), { recursive: true });
  fs.writeFileSync(WORKER_TRACKER_PATH, JSON.stringify(tracker, null, 2) + '\n');
}

function getGeminiKeys() {
  const out = [];
  const sources = CLI_GEMINI_KEYS
    ? [CLI_GEMINI_KEYS]
    : [
        process.env.GEMINI_API_KEYS,
        process.env.GOOGLE_AI_API_KEY,
        process.env.GEMINI_API_KEY,
        process.env.GEMINI_API_KEY_1,
        process.env.GEMINI_API_KEY_2,
        process.env.GEMINI_API_KEY_3,
        process.env.GEMINI_API_KEY_4,
      ];
  for (const s of sources) {
    if (!s) continue;
    for (const p of s.split(/[,\n\r]+/).map((x) => x.trim()).filter(Boolean)) {
      if (!p.includes('placeholder') && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

const keys = getGeminiKeys();
const pairCooldown = new Map();
let pairCursor = KEY_OFFSET;

const PRIMARY_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const BONUS_MODELS = ['gemini-3.8-flash', 'gemini-flash-latest'];

function buildCandidates(modelsOverride = null) {
  const list = modelsOverride || [...PRIMARY_MODELS, ...BONUS_MODELS];
  const pairs = [];
  const startModel = pairCursor % PRIMARY_MODELS.length;
  const orderedPrimary = [];
  for (let m = 0; m < PRIMARY_MODELS.length; m++) {
    const model = PRIMARY_MODELS[(startModel + m) % PRIMARY_MODELS.length];
    if (list.includes(model)) orderedPrimary.push(model);
  }
  for (const model of orderedPrimary) {
    for (let i = 0; i < keys.length; i++) {
      pairs.push({ key: keys[(pairCursor + i) % keys.length], model });
    }
  }
  for (const model of list) {
    if (PRIMARY_MODELS.includes(model)) continue;
    for (let i = 0; i < keys.length; i++) {
      pairs.push({ key: keys[(pairCursor + i) % keys.length], model });
    }
  }
  pairCursor = (pairCursor + 1) % Math.max(1, keys.length);
  return pairs;
}

async function callGemini(prompt, modelsOverride = null, maxOutputTokens = 8192, jsonMode = false) {
  if (!keys.length) throw new Error('No Gemini API keys configured.');
  const safePrompt = String(prompt).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF]/g, ' ');
  for (let cycle = 0; cycle < 3; cycle++) {
    let sawTransient = false;
    const candidates = buildCandidates(modelsOverride);
    const now = Date.now();
    for (const { key: k, model } of candidates) {
      const pairKey = `${k}::${model}`;
      if ((pairCooldown.get(pairKey) || 0) > now) continue;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(k)}`;
      try {
        const generationConfig = { temperature: 0.3, maxOutputTokens };
        if (jsonMode) generationConfig.responseMimeType = 'application/json';
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: safePrompt }] }],
            generationConfig,
          }),
          signal: AbortSignal.timeout(25_000),
        });
        if (res.status === 429) {
          sawTransient = true;
          pairCooldown.set(pairKey, Date.now() + 30_000);
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          // Suspended or invalid key/project: cool down for 6 hours
          pairCooldown.set(pairKey, Date.now() + 6 * 3600_000);
          continue;
        }
        if (res.status === 400) {
          // Bad request for this prompt/config — NEVER blacklist the key
          continue;
        }
        if (res.status === 404) {
          pairCooldown.set(pairKey, Date.now() + 24 * 3600_000);
          continue;
        }
        if (!res.ok) {
          sawTransient = true;
          continue;
        }
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text;
      } catch {
        sawTransient = true;
      }
    }
    if (sawTransient && cycle < 2) {
      console.warn(`[Backoff][${WORKER_ID || 'main'}] Rate-limit or network timeout; sleeping 15s before retry...`);
      await new Promise((r) => setTimeout(r, 15_000));
    } else if (!sawTransient) {
      break;
    }
  }
  throw new Error('All Gemini keys/models exhausted.');
}

async function embedText(text) {
  const model = process.env.GOOGLE_EMBEDDING_MODEL || 'gemini-embedding-001';
  const now = Date.now();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[(pairCursor + i) % keys.length];
    const pairKey = `${k}::${model}`;
    if ((pairCooldown.get(pairKey) || 0) > now) continue;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${encodeURIComponent(k)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${model}`,
            content: { parts: [{ text: text.slice(0, 8000) }] },
            outputDimensionality: EMBED_DIMENSIONS,
          }),
          signal: AbortSignal.timeout(20_000),
        }
      );
      if (res.status === 429) {
        pairCooldown.set(pairKey, Date.now() + 30_000);
        continue;
      }
      if (res.status === 403 || res.status === 400) {
        pairCooldown.set(pairKey, Date.now() + 6 * 3600_000);
        continue;
      }
      if (!res.ok) continue;
      const vals = (await res.json())?.embedding?.values;
      if (Array.isArray(vals) && vals.length === EMBED_DIMENSIONS) return vals;
    } catch {
      // retry next key
    }
  }
  return null;
}

const BLOCKED_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be',
  'tiktok.com', 'www.tiktok.com', 'instagram.com', 'www.instagram.com',
  'facebook.com', 'www.facebook.com', 'pinterest.com', 'www.pinterest.com',
  'x.com', 'twitter.com', 'www.twitter.com',
]);

function isScrapableArticleUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    if (BLOCKED_HOSTS.has(u.hostname.toLowerCase())) return false;
    if (/\.(pdf|zip|docx?|xlsx?|pptx?|mp4|mp3|png|jpe?g|webp)$/i.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

const BOILERPLATE_RE = /\b(subscribe|sign up|newsletter|cookie policy|privacy policy|terms of service|all rights reserved|read more|share this|advertisement|click here|leave a comment|table of contents|written by|updated on|medically reviewed|affiliate disclosure|copyright ©|created from .* using ai|ai can make mistakes|britannica sources|author information|copyright and license information|materials provided by|content may be edited for style and length|related topics|related terms)\b|^(abstract|introduction|figure \d+\.|table \d+\.|abbreviation:|received \d{4}|doi:\s*10\.)/i;

function extractReadableText(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript, iframe, svg, nav, footer, header, aside, form, [role="navigation"], [role="banner"], .cookie-banner, .advertisement, .ads, .sidebar, .related-posts, .comments, .author-bio').remove();

  const candidates = ['article', 'main', '[role="main"]', '.post-content', '.entry-content', '.article-content', '.article-body', '#content'];
  let root = null;
  for (const sel of candidates) {
    const el = $(sel).first();
    if (el.length && el.text().trim().length >= 400) {
      root = el;
      break;
    }
  }
  if (!root) root = $('body');

  const blocks = [];
  const seen = new Set();
  root.find('h2, h3, p, li').each((_, el) => {
    const tag = el.tagName?.toLowerCase();
    let txt = $(el)
      .text()
      .replace(/\s+/g, ' ')
      .replace(/\s*:\s*\d+[–-]\d+\b/g, '')
      .replace(/\[\d+(?:,\s*\d+)*\]/g, '')
      .trim();
    if (!txt || BOILERPLATE_RE.test(txt)) return;
    if ((tag === 'h2' || tag === 'h3') && (txt.length < 8 || txt.length > 110)) return;
    if (tag === 'p') {
      if (txt.length < 40) return;
      if (!/^[A-Z0-9"'(\[]/.test(txt)) return;
      if (!/[.!?:)"'\]\u201d]$/.test(txt)) return;
    }
    if (tag === 'li' && txt.length < 18) return;
    if (/^https?:\/\//i.test(txt)) return;
    const key = txt.toLowerCase().slice(0, 80);
    if (seen.has(key)) return;
    seen.add(key);

    if (tag === 'h2') blocks.push(`## ${txt}`);
    else if (tag === 'h3') blocks.push(`### ${txt}`);
    else if (tag === 'li') blocks.push(`- ${txt}`);
    else blocks.push(txt);
  });

  // Keep complete paragraphs/blocks up to 9000 chars without mid-sentence truncation
  let text = '';
  for (const b of blocks) {
    if (text.length + b.length + 2 > 9000) break;
    text = text ? `${text}\n\n${b}` : b;
  }
  const title = $('meta[property="og:title"]').attr('content')?.trim() || $('title').text().trim();
  return { title, text };
}

async function readLimitedText(res, maxBytes = 600 * 1024) {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchPageFast(url) {
  const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(5_500),
    });
    if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
      const len = Number(res.headers.get('content-length') || '0');
      if (len > 3_500_000) {
        res.body?.cancel().catch(() => {});
        return null;
      }
      const html = await readLimitedText(res, 600 * 1024);
      const extracted = extractReadableText(html);
      if (extracted.text.length >= 500) return extracted;
    }
  } catch {
    // fallback handled only if needed
  }
  return null;
}

async function fetchPageChrome(url) {
  try {
    const { stdout } = await execFileAsync('python3', ['src/scripts/web_search.py', '--fetch', url], {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    if (parsed?.html) {
      const extracted = extractReadableText(parsed.html);
      if (extracted.text.length >= 500) return extracted;
    }
  } catch {
    // skip unreachable site
  }
  return null;
}

async function searchAndScrapeWeb(query, targetSources = 8) {
  try {
    const cleanQ = query.replace(/[?.,!]+/g, ' ').trim();
    const { stdout } = await execFileAsync('python3', ['src/scripts/web_search.py', '--search', cleanQ, '--limit', '16'], {
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const hits = JSON.parse(stdout)?.results || [];
    const seenHosts = new Set();
    const candidates = [];
    for (const hit of hits) {
      if (!hit?.url || !isScrapableArticleUrl(hit.url)) continue;
      const host = new URL(hit.url).hostname.replace(/^www\./, '');
      if (seenHosts.has(host)) continue;
      seenHosts.add(host);
      candidates.push({ title: hit.title || host, url: hit.url, host });
      if (candidates.length >= 14) break;
    }

    // Fetch top 9 candidates first to save bandwidth; only fetch remaining 5 if needed
    const primaryBatch = candidates.slice(0, 9);
    const reserveBatch = candidates.slice(9);
    const fastResults = await Promise.all(primaryBatch.map((c) => fetchPageFast(c.url)));
    const sources = [];
    const failed = [];
    for (let i = 0; i < primaryBatch.length; i++) {
      const c = primaryBatch[i];
      const scraped = fastResults[i];
      if (scraped) {
        if (sources.length < targetSources) {
          sources.push({ title: scraped.title || c.title, url: c.url, publisher: c.host, excerpt: scraped.text });
        }
      } else {
        failed.push(c);
      }
    }

    if (sources.length < 6 && reserveBatch.length > 0) {
      const reserveResults = await Promise.all(reserveBatch.map((c) => fetchPageFast(c.url)));
      for (let i = 0; i < reserveBatch.length; i++) {
        const c = reserveBatch[i];
        const scraped = reserveResults[i];
        if (scraped) {
          if (sources.length < targetSources) {
            sources.push({ title: scraped.title || c.title, url: c.url, publisher: c.host, excerpt: scraped.text });
          }
        } else {
          failed.push(c);
        }
      }
    }

    // Only use headless Chrome fallback if fewer than 5 sources succeeded
    for (const c of failed) {
      if (sources.length >= 6) break;
      const scraped = await fetchPageChrome(c.url);
      if (scraped) {
        sources.push({ title: scraped.title || c.title, url: c.url, publisher: c.host, excerpt: scraped.text });
      }
    }
    return sources;
  } catch (err) {
    console.warn(`[Search] Failed for "${query}":`, err.message);
    return [];
  }
}

function isEvergreenInformational(q) {
  const s = q.trim();
  const l = s.toLowerCase();
  if (s.length < 22 || s.length > 140) return false;
  if (!s.endsWith('?')) return false;
  if (/\b(today|yesterday|tonight|right now|this week|this month|latest news|breaking news|weather|live score|stock price)\b/i.test(l)) {
    return false;
  }
  return /^(how|what|why|when|where|which|can|does|do|is|are|should)\b/i.test(l);
}

function maxEightGramOverlap(articleText, sources) {
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean);
  const aWords = norm(articleText);
  if (aWords.length < 16) return 0;
  const sourceGrams = new Set();
  for (const src of sources) {
    const sWords = norm(src.excerpt || '');
    for (let i = 0; i <= sWords.length - 8; i++) {
      sourceGrams.add(sWords.slice(i, i + 8).join(' '));
    }
  }
  let matches = 0;
  const total = Math.max(1, aWords.length - 7);
  for (let i = 0; i <= aWords.length - 8; i++) {
    if (sourceGrams.has(aWords.slice(i, i + 8).join(' '))) matches++;
  }
  return Number(((matches / total) * 100).toFixed(2));
}

const AI_CLICHE_PATTERNS = [
  /\bdelve into\b/i,
  /\ba testament to\b/i,
  /\bvibrant tapestry\b/i,
  /\brich tapestry\b/i,
  /\bin today's (fast-paced|rapidly evolving) world\b/i,
  /\bit is worth noting that\b/i,
  /\bfosters a sense of\b/i,
  /\bpaves the way for\b/i,
  /\bgame-changer\b/i,
  /\bin conclusion,?\b/i,
  /\bit remains to be seen\b/i,
  /\bcrucial landscape\b/i,
];

function estimateLocalAiPct(md) {
  const sentences = md
    .replace(/```[\s\S]*?```/g, '')
    .split(/[.!?]+(?:\s+|$)/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean).length)
    .filter((len) => len > 2);

  let stdDev = 5.0;
  if (sentences.length >= 5) {
    const mean = sentences.reduce((a, b) => a + b, 0) / sentences.length;
    const variance = sentences.reduce((s, l) => s + Math.pow(l - mean, 2), 0) / sentences.length;
    stdDev = Math.sqrt(variance);
  }

  let aiScore = 30;
  if (stdDev < 3.2) aiScore += 25;
  else if (stdDev < 5.0) aiScore += 12;
  else if (stdDev > 7.0) aiScore -= 10;

  for (const re of AI_CLICHE_PATTERNS) {
    if (re.test(md)) aiScore += 10;
  }

  const boldBulletCount = (md.match(/^\s*[-*]\s+\*\*[^*]+:\*\*/gm) || []).length;
  if (boldBulletCount > 8) aiScore += 15;
  else if (boldBulletCount > 4) aiScore += 8;

  return Math.max(5, Math.min(98, Math.round(aiScore)));
}

async function scoreNeuralAiPct(text) {
  try {
    const res = await fetch('http://127.0.0.1:8090/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 12000) }),
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.ai_pct === 'number' ? data.ai_pct : null;
  } catch {
    return null;
  }
}

function scoreArticle(md, sources = [], neuralAiPct = null) {
  const words = md.trim().split(/\s+/).filter(Boolean);
  const overlapPct = sources.length ? maxEightGramOverlap(md, sources) : 0;
  const heuristicAiPct = estimateLocalAiPct(md);
  const localAiPct = neuralAiPct !== null
    ? Math.round(heuristicAiPct * 0.4 + neuralAiPct * 0.6)
    : heuristicAiPct;
  let s = 55 + Math.min(25, words.length / 80);
  if (/(^|\n)#{1,4}\s+.+/m.test(md)) s += 10;
  if (words.length >= 1000) s += 10;
  const composite = Math.max(10, Math.min(98, Math.floor(s)));
  return {
    wordCount: words.length,
    overlapPct,
    localAiPct,
    neuralAiPct,
    composite,
    passed: words.length >= 850 && words.length <= 3200 && composite >= 75 && localAiPct <= 70,
  };
}

function slugify(t) {
  const base = t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 68) || 'guide';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

async function publishOneDraft(pool, d, cur, oldArticleId = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uRes = await client.query(
      `INSERT INTO users (email, role, is_active) VALUES ($1, 'creator', true) ON CONFLICT (email) DO UPDATE SET updated_at = NOW() RETURNING id`,
      [cur.email]
    );
    const cRes = await client.query(
      `INSERT INTO creator_profiles (user_id, slug, display_name, bio, primary_categories, qualifications, onboarding_completed, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, true, true)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [uRes.rows[0].id, cur.profile_slug, cur.display_name, cur.bio, [cur.category], cur.qualifications]
    );
    const catRes = await client.query(`SELECT id FROM categories WHERE slug = $1 LIMIT 1`, [d.categorySlug]);
    if (!catRes.rows[0]) throw new Error(`Missing category ${d.categorySlug}`);

    const laRes = await client.query(
      `SELECT id FROM licensing_agreements WHERE creator_id = $1 AND is_current = true AND revoked_at IS NULL ORDER BY agreed_at DESC LIMIT 1`,
      [cRes.rows[0].id]
    );
    const agreementId = laRes.rows[0]?.id || null;

    let articleId = null;
    let articleVersion = 1;
    if (oldArticleId) {
      const updRes = await client.query(
        `UPDATE articles
         SET creator_id = $1, category_id = $2, title = $3, slug = $4, excerpt = $5, content = $6,
             status = 'approved', licensing_status = 'active', licensing_agreement_id = $7,
             approved_at = NOW(), composite_quality_score = $8, word_count = $9, tags = $10,
             source_links = $11, references_json = $12, updated_at = NOW()
         WHERE id = $13
         RETURNING id, version_number`,
        [
          cRes.rows[0].id,
          catRes.rows[0].id,
          d.seoTitle || d.title,
          d.slug,
          d.metaDescription || d.content.slice(0, 220),
          d.content,
          agreementId,
          d.qualityScore || 85,
          d.wordCount,
          Array.isArray(d.searchTerms) ? d.searchTerms : [],
          JSON.stringify((d.localResearchSources || d.references || []).map((r) => r.url).filter(Boolean)),
          JSON.stringify(d.localResearchSources || d.references || []),
          oldArticleId,
        ]
      );
      articleId = updRes.rows[0]?.id || null;
      articleVersion = Number(updRes.rows[0]?.version_number || 1);
      if (articleId) {
        await client.query(`DELETE FROM article_embeddings WHERE article_id = $1`, [articleId]);
        // Keep Supabase free-tier storage lean by pruning automated pre-launch regen snapshots
        await client.query(`DELETE FROM article_versions WHERE article_id = $1`, [articleId]);
      }
    }

    if (!articleId) {
      const aRes = await client.query(
        `INSERT INTO articles (creator_id, category_id, title, slug, excerpt, content, status, licensing_status, licensing_agreement_id, approved_at, composite_quality_score, word_count, tags, source_links, references_json)
         VALUES ($1, $2, $3, $4, $5, $6, 'approved', 'active', $7, NOW(), $8, $9, $10, $11, $12)
         ON CONFLICT (slug) DO NOTHING
         RETURNING id, version_number`,
        [
          cRes.rows[0].id,
          catRes.rows[0].id,
          d.seoTitle || d.title,
          d.slug,
          d.metaDescription || d.content.slice(0, 220),
          d.content,
          agreementId,
          d.qualityScore || 85,
          d.wordCount,
          Array.isArray(d.searchTerms) ? d.searchTerms : [],
          JSON.stringify((d.localResearchSources || d.references || []).map((r) => r.url).filter(Boolean)),
          JSON.stringify(d.localResearchSources || d.references || []),
        ]
      );
      articleId = aRes.rows[0]?.id || null;
      articleVersion = Number(aRes.rows[0]?.version_number || 1);
      if (articleId) {
        await client.query(`DELETE FROM article_versions WHERE article_id = $1`, [articleId]);
      }
    }
    if (articleId) {
      const emb = await embedText(d.content);
      if (emb) {
        await client.query(
          `INSERT INTO article_embeddings (article_id, chunk_index, chunk_text, embedding, token_count, embedding_model, article_version)
           VALUES ($1, 0, $2, $3::vector, $4, 'gemini-embedding-001', $5)`,
          [articleId, d.content.slice(0, 3500), `[${emb.join(',')}]`, d.wordCount, articleVersion]
        );
      }
    }
    await client.query('COMMIT');
    const veralmUrl = `https://veralm.com/articles/${d.slug}`;
    fs.appendFileSync(
      PUBLISHED_LINKS_PATH,
      JSON.stringify({
        qid: d.qid,
        category: d.categorySlug,
        title: d.seoTitle || d.title,
        veralm_url: veralmUrl,
        article_id: articleId || null,
        word_count: d.wordCount,
        published_at: new Date().toISOString(),
      }) + '\n'
    );
    return { articleId: articleId || null, veralmUrl };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function publishApproved(tracker, curators) {
  const approved = Object.entries(tracker.items).filter(([, v]) => v.status === 'approved' && v.article_file);
  if (!approved.length) {
    console.log('[Publish] No items with status === "approved" in tracker.');
    return;
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    for (const [qid, entry] of approved) {
      const fullPath = path.join(PIPELINE_DIR, entry.article_file);
      if (!fs.existsSync(fullPath)) continue;
      const d = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const cur = curators[d.categorySlug];
      if (!cur) continue;
      try {
        const { articleId, veralmUrl } = await publishOneDraft(pool, d, cur);
        d.articleId = articleId;
        d.veralmUrl = veralmUrl;
        fs.writeFileSync(fullPath, JSON.stringify(d, null, 2) + '\n');
        tracker.items[qid].status = 'published';
        tracker.items[qid].article_id = articleId;
        tracker.items[qid].veralm_url = veralmUrl;
        saveTracker(tracker);
        console.log(`[Publish] Published ${qid} (${d.categorySlug}) -> ${veralmUrl}`);
      } catch (err) {
        console.error(`[Publish] Failed ${qid}:`, err.message);
      }
    }
  } finally {
    await pool.end();
  }
}

function assembleHumanArticle(sources, targetWords = 1750) {
  // Sort sources so richest/longest article forms the primary structural backbone
  const ordered = [...sources].sort((a, b) => (b.excerpt?.length || 0) - (a.excerpt?.length || 0));
  const outBlocks = [];
  const seen5Grams = new Set();
  let words = 0;

  const isDuplicateBlock = (txt) => {
    const w = txt.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean);
    if (w.length < 6) return false;
    let hits = 0;
    const total = w.length - 4;
    for (let i = 0; i <= w.length - 5; i++) {
      if (seen5Grams.has(w.slice(i, i + 5).join(' '))) hits++;
    }
    return hits / Math.max(1, total) > 0.35;
  };

  const recordBlock = (txt) => {
    const w = txt.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean);
    for (let i = 0; i <= w.length - 5; i++) {
      seen5Grams.add(w.slice(i, i + 5).join(' '));
    }
  };

  for (const src of ordered) {
    if (words >= targetWords) break;
    const rawBlocks = (src.excerpt || '').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
    let pendingHeading = null;
    for (const blk of rawBlocks) {
      if (words >= 2400) break;
      if (blk.startsWith('## ') || blk.startsWith('### ')) {
        if (words >= targetWords) break;
        pendingHeading = blk;
        continue;
      }
      if (isDuplicateBlock(blk)) continue;
      if (pendingHeading) {
        if (!isDuplicateBlock(pendingHeading)) {
          outBlocks.push(pendingHeading);
          recordBlock(pendingHeading);
          words += pendingHeading.split(/\s+/).length;
        }
        pendingHeading = null;
      }
      outBlocks.push(blk);
      recordBlock(blk);
      words += blk.split(/\s+/).length;
    }
  }

  return outBlocks.join('\n\n');
}

function buildParagraphPool(sources, maxTotalChars = 24000) {
  // Score each scraped source for human-ness BEFORE pooling:
  // prioritize high sentence burstiness (stdDev > 7.0) and low localAiPct, and reject Bold Label: AI-listicle blogs
  const scored = sources.map((src) => {
    const text = src.excerpt || '';
    const aiPct = estimateLocalAiPct(text);
    const listicleLines = (text.match(/^\s*-\s+(?:\*\*[^*]+:\*\*|[A-Z][^:\n]{2,45}:\s)/gm) || []).length;
    const sentences = text.split(/[.!?]+(?:\s+|$)/).map((s) => s.trim().split(/\s+/).filter(Boolean).length).filter((l) => l > 2);
    let stdDev = 5.0;
    if (sentences.length >= 5) {
      const mean = sentences.reduce((a, b) => a + b, 0) / sentences.length;
      stdDev = Math.sqrt(sentences.reduce((s, l) => s + Math.pow(l - mean, 2), 0) / sentences.length);
    }
    const isListicleAi = listicleLines > 4 || aiPct > 55;
    return { src, aiPct, stdDev, listicleLines, isListicleAi };
  });

  const cleanHuman = scored.filter((s) => !s.isListicleAi);
  const active = cleanHuman.length >= 2 ? cleanHuman : scored;
  const ordered = [...active].sort((a, b) => {
    const aBonus = a.stdDev > 7.0 ? -15 : 0;
    const bBonus = b.stdDev > 7.0 ? -15 : 0;
    return (a.aiPct + aBonus) - (b.aiPct + bBonus) || (b.src.excerpt?.length || 0) - (a.src.excerpt?.length || 0);
  });

  const pool = [];
  const seen5Grams = new Set();
  let totalChars = 0;

  const isDup = (txt) => {
    const w = txt.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean);
    if (w.length < 6) return false;
    let hits = 0;
    const total = w.length - 4;
    for (let i = 0; i <= w.length - 5; i++) {
      if (seen5Grams.has(w.slice(i, i + 5).join(' '))) hits++;
    }
    return hits / Math.max(1, total) > 0.35;
  };
  const rec = (txt) => {
    const w = txt.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean);
    for (let i = 0; i <= w.length - 5; i++) seen5Grams.add(w.slice(i, i + 5).join(' '));
  };

  for (const item of ordered) {
    const blocks = (item.src.excerpt || '').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
    for (const blk of blocks) {
      if (blk.startsWith('## ') || blk.startsWith('### ')) continue;
      // Skip AI-listicle "- Label: description" bullets inside the pool
      if (/^-\s+(?:\*\*[^*]+:\*\*|[A-Z][^:\n]{2,45}:\s)/.test(blk)) continue;
      if (blk.length < 45 || isDup(blk)) continue;
      if (totalChars + blk.length > maxTotalChars) return pool;
      rec(blk);
      pool.push({ id: pool.length + 1, text: blk, words: blk.split(/\s+/).length });
      totalChars += blk.length;
    }
  }
  return pool;
}

async function main() {
  const qData = JSON.parse(fs.readFileSync(QUESTIONS_PATH, 'utf8'));
  const curators = JSON.parse(fs.readFileSync(CURATORS_PATH, 'utf8'));
  const tracker = loadTracker();
  const regenMap = REGEN_FILE && fs.existsSync(REGEN_FILE)
    ? JSON.parse(fs.readFileSync(REGEN_FILE, 'utf8'))
    : null;
  const globalTracked = loadAllTrackedIds(regenMap ? (WORKER_ID ? WORKER_ID[0] : 'r') : null);

  if (PUBLISH_MODE) {
    await publishApproved(tracker, curators);
    return;
  }

  const pubPool = AUTO_PUBLISH
    ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
    : null;

  console.log(`[Pipeline][${WORKER_ID || 'main'}] perCategory=${PER_CATEGORY === Number.MAX_SAFE_INTEGER ? 'ALL' : PER_CATEGORY} autoPublish=${AUTO_PUBLISH} | Global tracked: ${globalTracked.size}`);

  try {
    for (const cat of qData.categories) {
      if (FILTER_CATEGORIES && !FILTER_CATEGORIES.has(cat.slug)) continue;
      const cur = curators[cat.slug];
      if (!cur) continue;

      const pending = cat.questions.filter((q) => {
        const id = qidFor(q);
        if (globalTracked.has(id)) return false;
        if (regenMap && !regenMap[id]) return false;
        return isEvergreenInformational(q);
      });
      let generated = 0;
      console.log(`[${WORKER_ID || 'main'}] Category ${cat.slug}: ${pending.length} pending questions`);

      for (const question of pending) {
        if (generated >= PER_CATEGORY) break;
        const qid = qidFor(question);
        globalTracked.add(qid);
        const sources = await searchAndScrapeWeb(question, 8);
        if (sources.length < 5) {
          console.log(`  [${cat.slug}] [Skip] Only ${sources.length} scraped sources for "${question}"`);
          continue;
        }

        console.log(`\n[${WORKER_ID || 'main'}][${cat.category}] (${qid}) "${question}" (${sources.length} scraped websites)`);

      const pool = buildParagraphPool(sources, 24000);
      const poolText = pool.map((p) => `[P${p.id}] (${p.words}w) ${p.text}`).join('\n\n');

      const selectPrompt = [
        `You are an expert editor and SEO specialist for VeraLM.`,
        `Question to answer: "${question}" (Category: ${cat.category}).`,
        `Below are ${pool.length} numbered human-written paragraphs [P1]..[P${pool.length}] scraped from real articles.`,
        `YOUR JOB: Select and organize the best paragraphs to form a complete, coherent 1,200–2,000 word article that directly answers the question.`,
        `STRICT RULES:`,
        `1. NEVER rewrite, rephrase, paraphrase, or summarize the paragraphs. Only pick their integer IDs (e.g. [1, 4, 7]) so the original human-written contents are kept intact and compiled perfectly under clear H2 headings.`,
        `2. EXCLUDE any paragraph that is off-topic, a biography/interview unrelated to the core question, or incomplete.`,
        `3. Write a brief 2-sentence introParagraph directly answering the question, and a brief 1-2 sentence closingParagraph so the article ends cleanly.`,
        `4. List any third-party brand/site/author names found in selected paragraphs in brandReplacements: [{"find": "...", "replace": "..."}].`,
        `5. Extract authentic SEO metadata: seoTitle (<65 chars), metaDescription (140-158 chars), primaryKeyword, and 5-8 searchTerms.`,
        `Return ONLY valid JSON:`,
        `{`,
        `  "seoTitle": "...",`,
        `  "metaDescription": "...",`,
        `  "primaryKeyword": "...",`,
        `  "searchTerms": ["..."],`,
        `  "introParagraph": "...",`,
        `  "sections": [{"heading": "Clear H2 Heading", "paragraphIds": [1, 2, 5]}],`,
        `  "closingParagraph": "...",`,
        `  "brandReplacements": [{"find": "...", "replace": "..."}]`,
        `}`,
        `\nNUMBERED HUMAN PARAGRAPHS:\n${poolText}`,
      ].join('\n');

      let body = '';
      let seoTitle = question.replace(/\?+$/, '');
      let metaDescription = '';
      let primaryKeyword = seoTitle.toLowerCase();
      let searchTerms = [];
      let verificationSummary = 'Curated by Gemini Paragraph-ID selection; body paragraphs rendered verbatim from human-authored sources.';

      try {
        const cleanRaw = await callGemini(selectPrompt, null, 2048, true);
        const cleaned = cleanRaw
          .replace(/^```json\s*/i, '')
          .replace(/```\s*$/i, '')
          .trim()
          .replace(/\[\s*P(\d+)\s*\]/gi, '$1')
          .replace(/(?<=\[|,)\s*P(\d+)\s*(?=,|\])/gi, ' $1 ')
          .replace(/"P(\d+)"/gi, '$1');
        const parsed = JSON.parse(cleaned);
        const byId = new Map(pool.map((p) => [p.id, p.text]));
        const usedIds = new Set();
        const parts = [];
        if (parsed.introParagraph && typeof parsed.introParagraph === 'string' && parsed.introParagraph.trim().length > 35) {
          parts.push(parsed.introParagraph.trim());
        }
        if (Array.isArray(parsed.sections)) {
          for (const sec of parsed.sections) {
            if (!sec?.heading || !Array.isArray(sec.paragraphIds)) continue;
            const secParas = [];
            for (const rawId of sec.paragraphIds) {
              const id = Number(String(rawId).replace(/^P/i, '').trim());
              if (!byId.has(id) || usedIds.has(id)) continue;
              usedIds.add(id);
              secParas.push(byId.get(id));
            }
            if (secParas.length > 0) {
              parts.push(`## ${String(sec.heading).trim()}`);
              parts.push(...secParas);
            }
          }
        }
        if (parsed.closingParagraph && typeof parsed.closingParagraph === 'string' && parsed.closingParagraph.trim().length > 30) {
          parts.push(parsed.closingParagraph.trim());
        }
        body = parts.join('\n\n');

        if (Array.isArray(parsed.brandReplacements)) {
          for (const rep of parsed.brandReplacements) {
            if (rep?.find && typeof rep.replace === 'string' && body.includes(rep.find)) {
              body = body.split(rep.find).join(rep.replace);
            }
          }
        }
        if (parsed.seoTitle) seoTitle = String(parsed.seoTitle).slice(0, 120);
        if (parsed.metaDescription) metaDescription = String(parsed.metaDescription).slice(0, 220);
        if (parsed.primaryKeyword) primaryKeyword = String(parsed.primaryKeyword).slice(0, 120);
        if (Array.isArray(parsed.searchTerms)) {
          searchTerms = parsed.searchTerms.map((t) => String(t).trim()).filter(Boolean).slice(0, 8);
        }
      } catch (e) {
        console.warn(`  [Select/SEO fallback] ${e.message}`);
      }

      if (body.trim().split(/\s+/).filter(Boolean).length < 850) {
        body = assembleHumanArticle(sources, 1750);
        verificationSummary = 'Fallback to direct human-paragraph assembly.';
      }

      // Clean up extra blank lines and any stray [1] citation markers or URLs
      body = body
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s*\[\d+(?:,\s*\d+)*\]/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim() + '\n';

      const localResearchSources = sources.map((s, i) => ({ index: i + 1, title: s.title, url: s.url, publisher: s.publisher }));
      const neuralAiPct = await scoreNeuralAiPct(body);
      const quality = scoreArticle(body, sources, neuralAiPct);
      const slug = slugify(seoTitle || question);
      let status = quality.passed ? (AUTO_PUBLISH ? 'approved' : 'drafted') : 'rejected';
      const relFile = `articles/${cat.slug}/${qid}-${slug}.json`;
      let veralmUrl = quality.passed ? `https://veralm.com/articles/${slug}` : null;
      let articleId = null;

      if (quality.passed) {
        const draftObj = {
          qid,
          category: cat.category,
          categorySlug: cat.slug,
          question,
          curator: cur,
          title: seoTitle,
          seoTitle,
          metaDescription: metaDescription || body.replace(/[#*_`>\[\]]/g, '').slice(0, 155).trim(),
          primaryKeyword,
          searchTerms,
          slug,
          veralmUrl,
          articleId: null,
          wordCount: quality.wordCount,
          overlapPct: quality.overlapPct,
          localAiPct: quality.localAiPct,
          qualityScore: quality.composite,
          passedQualityGate: true,
          sourcesCount: sources.length,
          verificationSummary,
          localResearchSources,
          content: body,
        };
        fs.mkdirSync(path.join(PIPELINE_DIR, 'articles', cat.slug), { recursive: true });
        const draftFullPath = path.join(PIPELINE_DIR, relFile);
        fs.writeFileSync(draftFullPath, JSON.stringify(draftObj, null, 2) + '\n');

        if (AUTO_PUBLISH && pubPool) {
          try {
            const oldArticleId = regenMap?.[qid]?.old_article_id || null;
            const pubRes = await publishOneDraft(pubPool, draftObj, cur, oldArticleId);
            articleId = pubRes.articleId;
            veralmUrl = pubRes.veralmUrl;
            status = 'published';
            draftObj.articleId = articleId;
            draftObj.veralmUrl = veralmUrl;
            fs.writeFileSync(draftFullPath, JSON.stringify(draftObj, null, 2) + '\n');
          } catch (pubErr) {
            console.error(`  [AutoPublish Error] ${qid}: ${pubErr.message}`);
          }
        }
      }

      tracker.items[qid] = {
        category: cat.slug,
        question,
        primary_keyword: primaryKeyword,
        search_terms: searchTerms,
        sources_count: sources.length,
        overlap_pct: quality.overlapPct,
        local_ai_pct: quality.localAiPct,
        status,
        article_id: articleId,
        veralm_url: veralmUrl,
        article_file: quality.passed ? relFile : null,
        word_count: quality.wordCount,
        quality_score: quality.composite,
        updated_at: new Date().toISOString(),
      };
      saveTracker(tracker);
      console.log(`  -> [${WORKER_ID || 'main'}] ${status} (${quality.wordCount} words, score=${quality.composite})${veralmUrl && status === 'published' ? ` | ${veralmUrl}` : ''}`);
      if (quality.passed) generated += 1;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  } finally {
    if (pubPool) await pubPool.end();
  }
  console.log(`\n[Pipeline][${WORKER_ID || 'main'}] Updated tracker stats:`, tracker.stats);
}

main().catch((e) => {
  console.error('[Pipeline] Fatal:', e);
  process.exit(1);
});
