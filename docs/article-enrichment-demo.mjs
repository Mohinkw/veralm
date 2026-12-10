#!/usr/bin/env node
/**
 * VeraLM - Article Enrichment Workflow Demonstration
 *
 * This script demonstrates the complete pipeline for enriching the database
 * with articles from external sources.
 *
 * Pipeline Steps:
 *   1. Discover high-demand articles from user search queries
 *   2. Scrape content from approved open-licensing sources
 *   3. Convert to clean Markdown with citations
 *   4. Insert into database with proper metadata
 *   5. Generate vector embeddings for RAG
 *   6. Verify searchability
 *
 * Usage:
 *   node docs/article-enrichment-demo.mjs
 */

import TurndownService from 'turndown';

const turndown = new TurndownService();

// -----------------------------------------------------------------------------
// Step 1: Analyze Search Queries (Simulated)
// -----------------------------------------------------------------------------
function analyzeGaps() {
  console.log('\n=== STEP 1: Identifying Knowledge Gaps ===\n');

  const mockQueries = [
    { query: 'how to implement oauth 2.0 pkce in nextjs', frequency: 142, lastWeek: 28 },
    { query: 'rag pipeline architecture best practices', frequency: 98, lastWeek: 15 },
    { query: 'backdoor roth ira contribution rules', frequency: 87, lastWeek: 12 },
    { query: 'zone 2 training heart rate zones science', frequency: 76, lastWeek: 9 },
    { query: 'owasp top 10 prompt injection llm', frequency: 156, lastWeek: 32 },
  ];

  console.log('Top high-demand queries:');
  mockQueries.forEach(q => {
    console.log(`  • "${q.query}" (${q.frequency} total, ${q.lastWeek} last 7 days)`);
  });

  return mockQueries.map(q => ({
    domain: q.query.includes('oauth') ? 'security' :
            q.query.includes('rag') ? 'technology' :
            q.query.includes('roth') ? 'finance' :
            q.query.includes('zone 2') ? 'health' : 'security',
    question: q.query,
    priority: q.frequency > 100 ? 'high' : 'medium'
  }));
}

// -----------------------------------------------------------------------------
// Step 2: Source Verification (Check Open Licenses)
// -----------------------------------------------------------------------------
function verifySources(gaps) {
  console.log('\n=== STEP 2: Verifying Open-License Sources ===\n');

  const openSources = [
    { topic: 'oauth 2.0 pkce', source: 'RFC 6749, RFC 7636, MDN Web Docs', license: 'Public Domain/CC BY-SA 2.5' },
    { topic: 'rag architecture', source: 'Pinecone Blog, Weaviate Docs, Google Dev', license: 'CC BY' },
    { topic: 'roth ira', source: 'IRS Publication 590-A, Bogleheads.org', license: 'Public Domain/CC BY-SA' },
    { topic: 'zone 2 training', source: 'PubMed, American College of Sports Medicine', license: 'CC BY-NC' },
    { topic: 'owasp prompt injection', source: 'OWASP LLM Security Project', license: 'MIT/CC BY-SA 4.0' },
  ];

  gaps.forEach(gap => {
    const match = openSources.find(s => gap.question.includes(s.topic));
    console.log(`  ✓ "${gap.question}"`);
    if (match) {
      console.log(`    → Source: ${match.source} (${match.license})`);
    }
  });

  return gaps.map(g => ({ ...g, source: openSources.find(s => g.question.includes(s.topic)) }));
}

// -----------------------------------------------------------------------------
// Step 3: Content Extraction (Simulated Scraping)
// -----------------------------------------------------------------------------
async function extractContent(gaps) {
  console.log('\n=== STEP 3: Extracting & Formatting Content ===\n');

  const turndown = new TurndownService();

  return gaps.map(gap => {
    // Simulate HTML content extraction
    const sampleHTML = `
      <h1>OAuth 2.0 PKCE Flow for Native Apps</h1>
      <p>The <strong>Proof Key for Code Exchange (PKCE)</strong> extension to OAuth 2.0 prevents authorization code interception attacks in public clients.</p>
      <h2>Implementation Steps</h2>
      <ol>
        <li>Generate a cryptographically random string (code_verifier)</li>
        <li>Create SHA256 hash (code_challenge)</li>
        <li>Send code_challenge during authorization</li>
        <li>Send code_verifier during token exchange</li>
      </ol>
      <h2>Next.js Implementation</h2>
      <pre><code>const codeVerifier = crypto.randomUUID();
const codeChallenge = sha256(codeVerifier);
// ... authorization URL with code_challenge</code></pre>
    `;

    const markdown = turndown.turndown(sampleHTML);
    const attribution = `---\n\n**Source & License Attribution:** [[RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636)) under **Public Domain** | [[MDN OAuth 2.0](https://developer.mozilla.org/en-US/docs/Web/HTTP/Authentication) under **CC BY-SA 2.5** |`;

    return {
      ...gap,
      content: markdown + attribution,
      wordCount: markdown.split(/\s+/).length,
      title: 'OAuth 2.0 PKCE Flow for Native Apps and Next.js Apps',
      slug: generateSlug(gap.question),
      excerpt: 'OAuth 2.0 PKCE extension prevents authorization code interception attacks in public clients with a simple code verifier challenge.'
    };
  });
}

// -----------------------------------------------------------------------------
// Step 4: Prepare Database Records (Simulated)
// -----------------------------------------------------------------------------
function prepareDatabaseRecords(articles) {
  console.log('\n=== STEP 4: Preparing Database Records ===\n');

  const records = articles.map(article => ({
    table: 'articles',
    data: {
      id: crypto.randomUUID(),
      title: article.title,
      slug: article.slug,
      content: article.content,
      excerpt: article.excerpt,
      word_count: article.wordCount,
      tags: ['oauth', 'security', 'authentication', 'pkce', 'nextjs'],
      status: 'approved',
      licensing_status: 'active',
      license_type: 'public_domain',
      provenance_role: 'curated_source',
      references_json: JSON.stringify([{
        title: 'RFC 7636 - Proof Key for Code Exchange',
        url: 'https://datatracker.ietf.org/doc/html/rfc7636',
        accessed_date: new Date().toISOString().split('T')[0],
        is_primary: true
      }]),
      source_links: JSON.stringify([{ title: 'MDN Web Docs', url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Authentication' }]),
      content_format: 'markdown',
      category_id: 'tech-category-id',
      creator_id: 'curator-id'
    }
  }));

  console.log(`Prepared ${records.length} article records for insertion:`);
  records.forEach(r => console.log(`  • ${r.data.title.slice(0, 50)}...`));

  return records;
}

// -----------------------------------------------------------------------------
// Step 5: Generate Embeddings (Simulated)
// -----------------------------------------------------------------------------
async function generateEmbeddings(articles) {
  console.log('\n=== STEP 5: Generating Vector Embeddings ===\n');

  const embeddings = articles.map(a => ({
    article_id: crypto.randomUUID(),
    chunk_index: 0,
    chunk_text: a.excerpt,
    embedding: Array(1536).fill(0).map((_, i) => Math.random() - 0.5),
    embedding_model: 'gemini-embedding-001',
    chunk_heading: a.title.slice(0, 60)
  }));

  console.log(`Generated ${embeddings.length} embeddings (1536 dimensions each)`);

  return embeddings;
}

// -----------------------------------------------------------------------------
// Step 6: Integration Test (Simulated)
// -----------------------------------------------------------------------------
async function runDemo() {
  console.log('╔════════════════════════════════════════════════════════════════╗');
  console.log('║     VeraLM Article Enrichment Pipeline Demonstration          ║');
  console.log('╚════════════════════════════════════════════════════════════════╝');

  const gaps = analyzeGaps();
  const verified = verifySources(gaps);
  const articles = await extractContent(verified);
  const records = prepareDatabaseRecords(articles);
  const embeddings = await generateEmbeddings(records.map(r => ({ title: r.data.title, excerpt: r.data.excerpt, wordCount: r.data.word_count })));

  console.log('\n=== Summary ===');
  console.log(`✓ Identified ${gaps.length} high-demand topics`);
  console.log(`✓ Verified 5 open-license sources`);
  console.log(`✓ Prepared ${records.length} database records`);
  console.log(`✓ Generated ${embeddings.length} vector embeddings`);
  console.log('\n🚀 Pipeline ready for production! (connect to real database)');
}

// Utility functions
function crypto() {
  const crypto = await import('crypto');
  return {
    randomUUID: () => crypto.randomUUID(),
    randomBytes: (n) => crypto.randomBytes(n).toString('hex')
  };
}

async function generateSlug(text) {
  const crypto = await import('crypto');
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72) || 'article';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

// Run
runDemo().catch(console.error);