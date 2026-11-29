import Link from 'next/link';
import {
  Code,
  LineChart,
  Stethoscope,
  Plane,
  Utensils,
  Briefcase,
  Atom,
  GraduationCap,
  Scale,
  Landmark,
  Palette,
  Wrench,
  Home,
  Search,
  ArrowRight,
  BookOpen,
} from 'lucide-react';
import { asc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, categories } from '@/db/schema';
import { Navbar } from '@/components/navbar';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Browse Vault Knowledge Categories',
  description:
    'Explore 13 verified human knowledge domains licensed in the VeraLM private vault across technology, science, finance, law, engineering, and humanities.',
};

const ICON_BY_SLUG: Record<string, typeof BookOpen> = {
  technology: Code,
  business: Briefcase,
  education: GraduationCap,
  'personal-finance': LineChart,
  'health-wellness': Stethoscope,
  science: Atom,
  'engineering-math': Wrench,
  'law-policy': Scale,
  'history-society': Landmark,
  'arts-design': Palette,
  'food-cooking': Utensils,
  travel: Plane,
  'home-lifestyle': Home,
};

const SAMPLE_QUERIES_BY_SLUG: Record<string, string[]> = {
  technology: [
    'How to optimize PostgreSQL for vector search at scale with HNSW?',
    'Explain the latest architectures in enterprise RAG and vector retrieval',
  ],
  business: [
    'How do subscription cohorts correlate with net revenue retention?',
    'Transitioning from sales-led to product-led growth in B2B',
  ],
  education: [
    'How effective is active recall vs passive rereading in STEM courses?',
    'Designing practical project-based technical curricula',
  ],
  'personal-finance': [
    'How do index expense ratios compound over 30 years?',
    'Tax-advantaged retirement account strategies for freelancers',
  ],
  'health-wellness': [
    'What does peer-reviewed evidence show about zone 2 aerobic training?',
    'Clinical nutrition principles for metabolic health',
  ],
  science: [
    'Solid-state battery electrolyte degradation mechanisms',
    'How CRISPR prime editing improves genomic precision',
  ],
  'engineering-math': [
    'PID vs MPC control loops in industrial robotics',
    'Numerical stability trade-offs in sparse linear solvers',
  ],
  'law-policy': [
    'Key compliance obligations under the EU AI Act for foundation model deployers',
    'GDPR lawful basis and data retention best practices',
  ],
  'history-society': [
    'Institutional drivers behind rapid post-war industrial growth',
    'How monetary regimes shape long-term inflation expectations',
  ],
  'arts-design': [
    'Designing high-contrast accessible typography systems for web apps',
    'Passive solar principles in contemporary residential architecture',
  ],
  'food-cooking': [
    'Science behind Maillard browning and pan temperature control',
    'Traditional fermentation temperature and salinity ratios',
  ],
  travel: [
    'Essential transit pass tips for two weeks across Japan',
    'Digital nomad visa requirements in EU countries',
  ],
  'home-lifestyle': [
    'Evidence-based weekly planning workflows for deep focus',
    'Heat pump sizing and home insulation ROI fundamentals',
  ],
};

export default async function CategoriesPage() {
  const rows = await db
    .select({
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
      description: categories.description,
      articleCount: sql<number>`COUNT(${articles.id}) FILTER (WHERE ${articles.status} = 'approved')::int`,
    })
    .from(categories)
    .leftJoin(articles, eq(articles.categoryId, categories.id))
    .where(eq(categories.isActive, true))
    .groupBy(categories.id, categories.name, categories.slug, categories.description, categories.sortOrder)
    .orderBy(asc(categories.sortOrder), asc(categories.name));

  return (
    <div className="min-h-screen bg-background">
      {/* Shared Navbar — preserves logged-in user session */}
      <Navbar />

      {/* Hero */}
      <section className="py-12 sm:py-16 bg-muted/20 border-b border-border">
        <div className="container mx-auto px-4 max-w-4xl text-center">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-semibold mb-4">
            <BookOpen className="h-3.5 w-3.5" />
            <span>{rows.length} Vault Categories</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-bold tracking-tight mb-4">
            Browse Verified Knowledge
          </h1>
          <p className="text-muted-foreground max-w-2xl mx-auto text-base sm:text-lg">
            Discover peer-reviewed articles submitted by industry experts, licensed exclusively for AI answer synthesis.
          </p>
        </div>
      </section>

      {/* Category Grid */}
      <section className="py-12 sm:py-16">
        <div className="container mx-auto px-4 max-w-6xl">
          <div className="grid sm:grid-cols-2 gap-6">
            {rows.map((category) => {
              const Icon = ICON_BY_SLUG[category.slug] || BookOpen;
              const sampleQuestions = SAMPLE_QUERIES_BY_SLUG[category.slug] || [
                `Latest verified research and best practices in ${category.name}`,
              ];
              const count = Number(category.articleCount || 0);
              return (
                <div
                  key={category.slug}
                  className="min-w-0 bg-card border border-border rounded-2xl p-5 sm:p-6 shadow-sm hover:border-primary/50 transition-all flex flex-col justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2 mb-4">
                      <div className="p-3 rounded-xl bg-primary/10 text-primary shrink-0">
                        <Icon className="h-6 w-6" />
                      </div>
                      <span
                        className={`text-xs font-medium px-2.5 py-1 rounded-full whitespace-nowrap ${
                          count > 0
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {count > 0
                          ? `${count} Verified ${count === 1 ? 'Article' : 'Articles'}`
                          : 'Seeking Founding Contributors'}
                      </span>
                    </div>

                    <h2 className="text-xl font-bold mb-2">
                      <Link
                        href={`/categories/${category.slug}`}
                        className="hover:text-primary transition-colors"
                      >
                        {category.name}
                      </Link>
                    </h2>
                    <p className="text-sm text-muted-foreground mb-5 leading-relaxed">
                      {category.description ||
                        `Expert-contributed, verified articles covering ${category.name.toLowerCase()}.`}
                    </p>

                    <div className="mb-5 min-w-0">
                      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">
                        Common Vault Queries:
                      </div>
                      <div className="space-y-2">
                        {sampleQuestions.map((q, i) => (
                          <Link
                            key={i}
                            href={`/?category=${encodeURIComponent(category.slug)}&q=${encodeURIComponent(q)}`}
                            className="flex items-center gap-2 py-1 text-xs text-foreground/80 hover:text-primary transition-colors min-w-0"
                          >
                            <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            <span className="truncate">{q}</span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="pt-4 border-t border-border flex flex-wrap items-center justify-between gap-2">
                    <Link
                      href={`/categories/${category.slug}`}
                      className="text-xs font-semibold text-primary hover:underline inline-flex items-center gap-1 py-1"
                    >
                      Browse {category.name} articles
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                    <Link
                      href="/creators/articles/new"
                      className="text-xs text-muted-foreground hover:text-foreground py-1"
                    >
                      Write in this niche →
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="py-8 px-4 text-center text-xs text-muted-foreground border-t border-border">
        © 2026 VeraLM Inc. AI-Powered Exclusive Content Publishing & Knowledge Search Platform.
      </footer>
    </div>
  );
}
