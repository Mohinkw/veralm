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

function qidFor(q) {
  const norm = q.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!,;:]+$/, '').trim();
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

function loadAllTrackedIds() {
  const seen = new Set();
  const files = [TRACKER_PATH];
  if (fs.existsSync(TRACKERS_DIR)) {
    for (const f of fs.readdirSync(TRACKERS_DIR)) {
      if (f.endsWith('.json')) files.push(path.join(TRACKERS_DIR, f));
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
  for (const s of [
    process.env.GEMINI_API_KEYS,
    process.env.GOOGLE_AI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_1,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
  ]) {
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
const BONUS_MODELS = ['gemini-3-flash-preview', 'gemini-3.8-flash', 'gemini-flash-latest'];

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

async function callGemini(prompt, modelsOverride = null, maxOutputTokens = 8192) {
  if (!keys.length) throw new Error('No Gemini API keys configured.');
  for (let cycle = 0; cycle < 20; cycle++) {
    let sawTransient = false;
    const candidates = buildCandidates(modelsOverride);
    const now = Date.now();
    for (const { key: k, model } of candidates) {
      const pairKey = `${k}::${model}`;
      if ((pairCooldown.get(pairKey) || 0) > now) continue;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(k)}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens },
          }),
          signal: AbortSignal.timeout(35_000),
        });
        if (res.status === 429) {
          sawTransient = true;
          pairCooldown.set(pairKey, Date.now() + 90_000);
          continue;
        }
        if (res.status === 403 || res.status === 400) {
          // Suspended or invalid key/project: cool down for 6 hours
          pairCooldown.set(pairKey, Date.now() + 6 * 3600_000);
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
    if (sawTransient) {
      console.warn(`[Backoff][${WORKER_ID || 'main'}] Rate-limit or network timeout; sleeping 180s before retry...`);
      await new Promise((r) => setTimeout(r, 180_000));
    } else {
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
        pairCooldown.set(pairKey, Date.now() + 90_000);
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

function extractReadableText(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript, iframe, svg, nav, footer, header, aside, form, [role="navigation"], [role="banner"], .cookie-banner, .advertisement, .ads, .sidebar').remove();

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

  const chunks = [];
  root.find('h1, h2, h3, p, li').each((_, el) => {
    const txt = $(el).text().replace(/\s+/g, ' ').trim();
    if (txt.length >= 25) chunks.push(txt);
  });

  const text = (chunks.length ? chunks.join('\n') : root.text().replace(/\s+/g, ' ').trim());
  const title = $('meta[property="og:title"]').attr('content')?.trim() || $('title').text().trim();
  return { title, text: text.slice(0, 5500) };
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
      const html = await res.text();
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

    // Parallel fast fetch across all candidates first
    const fastResults = await Promise.all(candidates.map((c) => fetchPageFast(c.url)));
    const sources = [];
    const failed = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const scraped = fastResults[i];
      if (scraped) {
        if (sources.length < targetSources) {
          sources.push({ title: scraped.title || c.title, url: c.url, publisher: c.host, excerpt: scraped.text });
        }
      } else {
        failed.push(c);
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

function scoreArticle(md, sources = []) {
  const words = md.trim().split(/\s+/).filter(Boolean);
  const overlapPct = sources.length ? maxEightGramOverlap(md, sources) : 0;
  let s = 55 + Math.min(25, words.length / 80);
  if (/(^|\n)#{1,4}\s+.+/m.test(md)) s += 10;
  if (words.length >= 1000) s += 10;
  const composite = Math.max(10, Math.min(98, Math.floor(s)));
  return {
    wordCount: words.length,
    overlapPct,
    composite,
    passed: words.length >= 850 && words.length <= 3200 && composite >= 75,
  };
}

function slugify(t) {
  const base = t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 68) || 'guide';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

async function publishOneDraft(pool, d, cur) {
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

    const aRes = await client.query(
      `INSERT INTO articles (creator_id, category_id, title, slug, excerpt, content, status, licensing_status, licensing_agreement_id, approved_at, composite_quality_score, word_count, tags, source_links, references_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'approved', 'active', $7, NOW(), $8, $9, $10, $11, $12)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id`,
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
        JSON.stringify([]),
        JSON.stringify([]),
      ]
    );
    const articleId = aRes.rows[0]?.id;
    if (articleId) {
      const emb = await embedText(d.content);
      if (emb) {
        await client.query(
          `INSERT INTO article_embeddings (article_id, chunk_index, chunk_text, embedding, token_count)
           VALUES ($1, 0, $2, $3::vector, $4)`,
          [articleId, d.content.slice(0, 3500), `[${emb.join(',')}]`, d.wordCount]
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

async function main() {
  const qData = JSON.parse(fs.readFileSync(QUESTIONS_PATH, 'utf8'));
  const curators = JSON.parse(fs.readFileSync(CURATORS_PATH, 'utf8'));
  const tracker = loadTracker();
  const globalTracked = loadAllTrackedIds();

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

      const pending = cat.questions.filter((q) => !globalTracked.has(qidFor(q)) && isEvergreenInformational(q));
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
      const sourceBlock = sources
        .map((s, idx) => `### Source [${idx + 1}]: ${s.title} (${s.publisher} | ${s.url})\n${s.excerpt}`)
        .join('\n\n');

      const compilePrompt = [
        `You are ${cur.display_name}, compiling a complete reference guide in ${cat.category} answering: "${question}".`,
        `CRITICAL COMPILATION RULES:`,
        `1. DO NOT rewrite or paraphrase everything from scratch into generic AI prose. Follow the natural structure and flow of the strongest human-written sources below, and keep most of the original human wording, phrasing, examples, and technical explanations intact.`,
        `2. Your job is to COMPILE and COMPLETE the guide across all ${sources.length} sources: combine complementary sections from multiple sources into one seamless, thorough 1,200–2,400 word article (between 1,000 and 3,000 words), smoothing only transitions where two sources join.`,
        `3. Do NOT use rigid AI templates (no ASCII box diagrams, no "Direct Overview & Core Definition", no "Key Takeaways" summary box, no repetitive "* **Bold Label:** ..." bullet lists, and zero AI clichés like "delve", "tapestry", "game-changer", "crucial landscape"). Write plain, natural paragraphs and normal subheadings as human bloggers/engineers write.`,
        `4. Remove any third-party brand names, third-party author names, external URLs, and [1]/[2] citation brackets so it reads as an original, complete VeraLM article.`,
        `\nHUMAN-WRITTEN WEB SOURCES (${sources.length} websites):\n${sourceBlock}`,
      ].join('\n');

      const rawDraft = await callGemini(compilePrompt, null, 8192);

      const verifyPrompt = [
        `You are a strict fact-checker and SEO editor for VeraLM.`,
        `Task 1 (Verify): Check the DRAFT ARTICLE against the ${sources.length} WEB SOURCES. Flag any factual errors, unsupported numbers, or leftover third-party URLs/author names/[1] brackets as exact find/replace fixes. Do NOT rewrite the human prose into AI-sounding text.`,
        `Task 2 (SEO): Extract the best, authentic search terms real users type into Google/Bing for this topic so this page ranks well on search engines.`,
        `Return ONLY valid JSON (no markdown fences) with this exact compact shape (do NOT repeat the whole article):`,
        `{`,
        `  "seoTitle": "concise search-optimized title under 65 chars",`,
        `  "metaDescription": "140-158 char compelling summary containing the primary search term",`,
        `  "primaryKeyword": "single best authentic search query",`,
        `  "searchTerms": ["5 to 8 authentic long-tail search terms/keywords"],`,
        `  "verificationSummary": "1-2 sentences noting what was verified or corrected",`,
        `  "corrections": [{"find": "exact problematic sentence or phrase if any", "replace": "verified replacement or empty string"}]`,
        `}`,
        `\nDRAFT ARTICLE:\n${rawDraft}`,
        `\nRESEARCH SOURCES:\n${sourceBlock}`,
      ].join('\n');

      let body = rawDraft;
      let seoTitle = question.replace(/\?+$/, '');
      let metaDescription = '';
      let primaryKeyword = seoTitle.toLowerCase();
      let searchTerms = [];
      let verificationSummary = '';

      try {
        const verifyRaw = await callGemini(verifyPrompt, null, 1536);
        const cleaned = verifyRaw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed.corrections)) {
          for (const c of parsed.corrections) {
            if (c?.find && typeof c.replace === 'string' && body.includes(c.find)) {
              body = body.replace(c.find, c.replace);
            }
          }
        }
        if (parsed.seoTitle) seoTitle = String(parsed.seoTitle).slice(0, 120);
        if (parsed.metaDescription) metaDescription = String(parsed.metaDescription).slice(0, 220);
        if (parsed.primaryKeyword) primaryKeyword = String(parsed.primaryKeyword).slice(0, 120);
        if (parsed.verificationSummary) verificationSummary = String(parsed.verificationSummary).slice(0, 400);
        if (Array.isArray(parsed.searchTerms)) {
          searchTerms = parsed.searchTerms.map((t) => String(t).trim()).filter(Boolean).slice(0, 8);
        }
      } catch (e) {
        console.warn(`  [Verify/SEO fallback] ${e.message}`);
      }

      // Strip any stray [1] citation markers if any slipped through
      body = body.replace(/\s*\[\d+(?:,\s*\d+)*\]/g, '').trim() + '\n';

      const localResearchSources = sources.map((s, i) => ({ index: i + 1, title: s.title, url: s.url, publisher: s.publisher }));
      const quality = scoreArticle(body, sources);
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
            const pubRes = await publishOneDraft(pubPool, draftObj, cur);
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
      await new Promise((r) => setTimeout(r, 800));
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
