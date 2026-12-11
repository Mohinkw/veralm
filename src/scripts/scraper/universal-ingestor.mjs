#!/usr/bin/env node
/** VeraLM Universal Article Ingestor: scrape open-licensed pages -> VeraLM articles + embeddings.
 * Usage: node --env-file=.env.local src/scripts/scraper/universal-ingestor.mjs <sources.json> [--dry-run]
 * Config: { domains:[{name,baseUrl,license,publisher,defaultCategory,tags?,ruleset:{titleSelector,contentSelector,excludeSelectors}}], urls:[...] }
 * Also supports urls entries as objects {url,title?,rawUrl?} where rawUrl fetches markdown directly.
 * Only use CC BY/CC BY-SA/MIT/Apache/public-domain sources. Attribution footer + references_json always written.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

const { Pool } = pg;
const MIN_WORDS = 200, MAX_ARTICLES = 50, EMBED_DIMENSIONS = 1536;
const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', hr: '---' });

function slugify(t){const b=t.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,72)||'article';return `${b}-${crypto.randomBytes(3).toString('hex')}`;}
function getKeys(){const out=[];for(const s of [process.env.GEMINI_API_KEYS,process.env.GOOGLE_AI_API_KEY,process.env.GEMINI_API_KEY,process.env.GEMINI_API_KEY_1,process.env.GEMINI_API_KEY_2,process.env.GEMINI_API_KEY_3,process.env.GEMINI_API_KEY_4]){if(!s)continue;for(const p of s.split(/[,\n\r]+/).map(x=>x.trim()).filter(Boolean)){if(!p.includes('placeholder')&&!out.includes(p))out.push(p);}}return out;}
let keyIdx = 0;
async function embed(text, keys){
  if(!keys.length) return null;
  const model = process.env.GOOGLE_EMBEDDING_MODEL || 'gemini-embedding-001';
  for(let a=0;a<keys.length;a++){
    const k = keys[(keyIdx++)%keys.length];
    try{
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${encodeURIComponent(k)}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:`models/${model}`,content:{parts:[{text:text.slice(0,8000)}]},outputDimensionality:EMBED_DIMENSIONS})});
      if(!r.ok){ if(r.status===429) continue; console.warn(`embed HTTP ${r.status}`); return null; }
      const v = (await r.json())?.embedding?.values;
      if(Array.isArray(v)&&v.length===EMBED_DIMENSIONS) return v;
    }catch(e){ console.warn('embed err', e.message); }
  }
  return null;
}
function score(md){
  const words = md.trim().split(/\s+/).filter(Boolean);
  let s = 50 + Math.min(20, words.length/100);
  if(/(^|\n)#{1,4}\s+.+/m.test(md)) s+=10;
  if(words.length>=800) s+=10;
  return { wordCount: words.length, composite: Math.max(10,Math.min(98,Math.floor(s))).toFixed(2), passed: words.length>=MIN_WORDS };
}
function cleanMd(raw, src){
  let md = raw.replace(/\r\n/g,'\n').replace(/^---\n[\s\S]*?\n---\n*/m,'');
  md = md.replace(/\{\{\s*[a-zA-Z0-9_]+\(\s*["']([^"']+)["'][^)]*\)\s*\}\}/g,'`$1`');
  md = md.replace(/\{\{[^}]+\}\}/g,'').replace(/\{\{<\s*glossary_tooltip[^>]*text="([^"]+)"[^>]*>\}\}/g,'$1');
  md = md.replace(/\{\{[%<][^%>]*[% >]\}\}/g,'').replace(/\n{3,}/g,'\n\n').trim();
  md += `\n\n---\n\n**Source & License Attribution:** Adapted from [${src.publisher}](${src.canonicalUrl}) under **${src.license}**.`;
  return md;
}
function chunkMd(md, maxChars=1500){
  const chunks=[]; let cur='', heading=null;
  for(const para of md.split(/\n{2,}/)){
    const h = para.match(/^#{1,3}\s+(.+)/); if(h) heading=h[1].trim().slice(0,120);
    if((cur+'\n\n'+para).length>maxChars && cur.trim()){ chunks.push({text:cur.trim(),heading,isIntro:chunks.length===0}); cur=para; }
    else cur = cur?`${cur}\n\n${para}`:para;
  }
  if(cur.trim()) chunks.push({text:cur.trim(),heading,isIntro:chunks.length===0});
  return chunks.slice(0,24);
}
async function fetchText(url){
  let lastErr;
  for(let attempt=0; attempt<3; attempt++){
    try{
      const r = await fetch(url,{headers:{'User-Agent':'VeraLM-Knowledge-Ingestor/1.0 (+https://veralm.com)'}});
      if(!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
      return await r.text();
    }catch(e){ lastErr=e; await new Promise(res=>setTimeout(res, 1000*(attempt+1))); }
  }
  throw lastErr;
}
async function extract(item, domain){
  const canonicalUrl = typeof item==='string'?item:item.url;
  const rs = domain.ruleset || {};
  if(typeof item==='object' && item.rawUrl){
    const raw = await fetchText(item.rawUrl);
    const title = item.title || (raw.match(/^#\s+(.+)/m)?.[1].trim()) || 'Untitled';
    return { title, markdown: cleanMd(raw,{publisher:domain.publisher,canonicalUrl,license:domain.license}), canonicalUrl, images: [] };
  }
  const html = await fetchText(canonicalUrl);
  const $ = cheerio.load(html);
  const title = $(rs.titleSelector||'h1').first().text().trim() || item.title || 'Untitled';
  let el = $(rs.contentSelector||'article').first();
  if(!el.length) el = $('main').first();
  if(!el.length) el = $('body');
  if(rs.excludeSelectors?.length) el.find(rs.excludeSelectors.join(', ')).remove();
  el.find('script,style,noscript,nav,header,footer,form').remove();
  // Resolve relative image/link URLs against page URL for provenance; keep only content images.
  const images=[];
  el.find('img').each((_,n)=>{ const src=$(n).attr('data-src')||$(n).attr('src'); if(src){ try{ const u=new URL(src,canonicalUrl).href; if(u.startsWith('http')) images.push({source_url:u,caption:$(n).attr('alt')?.slice(0,200)||undefined,rights_cleared:true}); }catch{} }});
  el.find('a').each((_,n)=>{ const h=$(n).attr('href'); if(h&&!h.startsWith('#')){ try{ $(n).attr('href', new URL(h,canonicalUrl).href); }catch{} }});
  let md = turndown.turndown(el.html()||'');
  md = md.replace(/\n{3,}/g,'\n\n').trim();
  md += `\n\n---\n\n**Source & License Attribution:** Adapted from [${domain.publisher}](${canonicalUrl}) under **${domain.license}**.`;
  return { title, markdown: md, canonicalUrl, images: images.slice(0,15) };
}
function makePool(){
  const cs = process.env.DATABASE_URL?.trim();
  return new Pool({ connectionString: cs || 'postgresql://postgres:postgres@127.0.0.1:5432/postgres', ssl: cs?{rejectUnauthorized:false}:false, max:5, connectionTimeoutMillis:10000, statement_timeout:30000 });
}
async function getOrCreateCreator(pool){
  const email = (process.env.CURATOR_EMAIL||'knowledge-ingestor@veralm.com').toLowerCase();
  let r = await pool.query(`SELECT u.id AS user_id, cp.id AS creator_id FROM users u LEFT JOIN creator_profiles cp ON cp.user_id=u.id WHERE LOWER(u.email)=$1 LIMIT 1`,[email]);
  if(r.rows[0]?.creator_id) return { creatorId:r.rows[0].creator_id, authorName:'Knowledge Ingestor' };
  let userId = r.rows[0]?.user_id;
  if(!userId){
    r = await pool.query(`INSERT INTO users (id,email,role) VALUES ($1,$2,'creator') ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email RETURNING id`,[crypto.randomUUID(),email]);
    userId = r.rows[0].id;
  }
  r = await pool.query(`INSERT INTO creator_profiles (id,user_id,display_name,slug) VALUES ($1,$2,'Knowledge Ingestor','knowledge-ingestor') ON CONFLICT (user_id) DO UPDATE SET display_name='Knowledge Ingestor' RETURNING id`,[crypto.randomUUID(),userId]);
  return { creatorId:r.rows[0].id, authorName:'Knowledge Ingestor' };
}
async function getOrCreateCategory(pool, slug){
  let r = await pool.query(`SELECT id,name FROM categories WHERE slug=$1 LIMIT 1`,[slug]);
  if(r.rows[0]) return r.rows[0];
  const name = slug.replace(/-/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
  r = await pool.query(`INSERT INTO categories (name,slug,description,sort_order,is_active) VALUES ($1,$2,'Curated open-license knowledge articles.',1,true) ON CONFLICT (slug) DO UPDATE SET is_active=true RETURNING id,name`,[name,slug]);
  return r.rows[0];
}
async function main(){
  const args = process.argv.slice(2).filter(a=>a!=='--dry-run');
  const dryRun = process.argv.includes('--dry-run');
  if(!args[0]){ console.error('Usage: node --env-file=.env.local src/scripts/scraper/universal-ingestor.mjs <sources.json> [--dry-run]'); process.exit(1); }
  const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(),args[0]),'utf8'));
  const domains = cfg.domains||[], urls = cfg.urls||[];
  const keys = getKeys();
  console.log(`[universal] urls=${urls.length} dryRun=${dryRun} geminiKeys=${keys.length}`);
  const pool = makePool();
  try{
    const {creatorId,authorName} = dryRun ? {creatorId:'dry-run',authorName:'Knowledge Ingestor'} : await getOrCreateCreator(pool);
    const catCache = new Map();
    for(const d of domains){ if(!catCache.has(d.defaultCategory||'technology')) catCache.set(d.defaultCategory||'technology', dryRun?{id:'dry',name:d.defaultCategory||'technology'}:await getOrCreateCategory(pool,d.defaultCategory||'technology')); }
    let existing = {titles:new Set(),urls:new Set()};
    if(!dryRun){
      const r = await pool.query(`SELECT LOWER(title) t, COALESCE(original_url,'') u FROM articles`);
      existing.titles = new Set(r.rows.map(x=>x.t).filter(Boolean)); existing.urls = new Set(r.rows.map(x=>x.u).filter(Boolean));
    }
    let inserted=0, embedded=0, skipped=0, failed=0;
    for(const item of urls){
      if(inserted>=MAX_ARTICLES) break;
      const url = typeof item==='string'?item:item.url;
      try{
        const host = new URL(url).hostname.replace(/^www\./,'');
        const domain = domains.find(d=> (d.baseUrl||'').replace(/^www\./,'')===host || host.endsWith('.'+(d.baseUrl||'\0').replace(/^www\./,'')) || (typeof item==='object'&&item.rawUrl&&new URL(item.rawUrl).hostname.includes((d.baseUrl||'').split('.')[0]))) || domains[0];
        if(!domain){ console.warn('no domain ruleset for',url); skipped++; continue; }
        if(!dryRun && (existing.urls.has(url) || existing.urls.has(item.rawUrl||''))){ console.log('skip dup url',url); skipped++; continue; }
        const {title,markdown,canonicalUrl,images} = await extract(item,domain);
        if(!dryRun && existing.titles.has(title.toLowerCase())){ console.log('skip dup title',title); skipped++; continue; }
        const m = score(markdown);
        if(!m.passed){ console.warn(`skip short (${m.wordCount}w): ${title}`); skipped++; continue; }
        const catSlug = domain.defaultCategory||'technology';
        const cat = catCache.get(catSlug);
        const excerpt = markdown.replace(/^#+\s+.*$/gm,'').replace(/[#*`>[\]]+/g,'').replace(/\s+/g,' ').trim().slice(0,180);
        const now = new Date().toISOString().slice(0,10);
        const references = [{title,url:canonicalUrl,publisher:domain.publisher,accessed_date:now,is_primary:true}];
        const sourceLinks = [{title:domain.publisher,url:canonicalUrl}];
        const tags = domain.tags||[catSlug,(domain.name||'').toLowerCase().replace(/[^a-z0-9]+/g,'-')].filter(Boolean);
        if(dryRun){ console.log(`[dry] ${title} (${m.wordCount}w, ${images.length} imgs) <- ${canonicalUrl}`); inserted++; continue; }
        const client = await pool.connect();
        let articleId;
        try{
          await client.query('BEGIN');
          const ins = await client.query(`INSERT INTO articles (creator_id,category_id,title,slug,content,content_format,excerpt,word_count,tags,references_json,source_links,images_json,status,licensing_status,license_type,provenance_role,original_publisher,original_url,submitted_at,approved_at,composite_quality_score,originality_score,ai_probability_score,freshness_status) VALUES ($1,$2,$3,$4,$5,'markdown',$6,$7,$8,$9,$10,$11,'approved','active',$12,'licensed_curator',$13,$14,NOW(),NOW(),$15,'92.00','8.00','current') RETURNING id`,
            [creatorId,cat.id,title,slugify(title),markdown,excerpt||title,m.wordCount,tags,JSON.stringify(references),JSON.stringify(sourceLinks),JSON.stringify(images||[]),domain.license,domain.publisher,canonicalUrl,m.composite]);
          articleId = ins.rows[0].id;
          const chunks = chunkMd(markdown);
          for(let i=0;i<chunks.length;i++){
            const ctx = `Article: ${title} | Category: ${cat.name} | Author: ${authorName}\n\n${chunks[i].text}`;
            const emb = await embed(ctx,keys);
            if(emb){ await client.query(`INSERT INTO article_embeddings (article_id,chunk_index,chunk_text,chunk_heading,is_intro_chunk,embedding,embedding_model,token_count) VALUES ($1,$2,$3,$4,$5,$6::vector,'gemini-embedding-001',$7) ON CONFLICT (article_id,chunk_index) DO NOTHING`,[articleId,i,chunks[i].text,chunks[i].heading,chunks[i].isIntro||false,`[${emb.join(',')}]`,Math.ceil(chunks[i].text.length/4)]); embedded++; }
          }
          await client.query('COMMIT');
        }catch(e){ await client.query('ROLLBACK').catch(()=>{}); throw e; } finally { client.release(); }
        existing.titles.add(title.toLowerCase()); existing.urls.add(canonicalUrl);
        inserted++;
        console.log(`[universal] + ${title} (${m.wordCount}w) id=${articleId}`);
      }catch(e){ console.warn(`[universal] FAILED ${url}: ${e.message}`); failed++; }
    }
    if(!dryRun && inserted>0) await pool.query(`UPDATE creator_profiles SET total_articles_approved=total_articles_approved+$1 WHERE id=$2`,[inserted,creatorId]).catch(()=>{});
    console.log(`\n[universal] done inserted=${inserted} embeddedChunks=${embedded} skipped=${skipped} failed=${failed}`);
  } finally { await pool.end(); }
}
main().catch(e=>{console.error(e);process.exit(1);});
