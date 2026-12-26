'use client';

import Link from 'next/link';
import { ShieldCheck, Database, Search, DollarSign, CheckCircle2, Lock, Award, FileText, HelpCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Navbar } from '@/components/navbar';

export default function AboutPage() {
  return (
    <div className="min-h-screen bg-background">
      {/* Shared Navbar — shows logged-in user state across all pages */}
      <Navbar activePage="about" />

      {/* Hero Header */}
      <section className="py-20 bg-muted/20 border-b border-border">
        <div className="container mx-auto px-4 max-w-4xl text-center">
          <div className="inline-flex items-center px-3 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-semibold mb-6">
            <span>Next-Generation Human-Powered AI</span>
          </div>
          <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight mb-6">
            The Next-Generation Human-Powered AI Model
          </h1>
          <p className="text-lg text-muted-foreground max-w-2xl mx-auto leading-relaxed">
            Traditional AI models scrape the open web, hallucinate answers, and pay human experts nothing.
            VeraLM delivers verified, human-written AI answers with clickable citations—and distributes up to 90% of net revenue directly to the authors who wrote the knowledge.
          </p>
        </div>
      </section>

      {/* 3 Pillars Section */}
      <section className="py-20">
        <div className="container mx-auto px-4 max-w-6xl">
          <div className="text-center mb-16">
            <h2 className="text-3xl font-bold tracking-tight mb-3">Three Products in One Ecosystem</h2>
            <p className="text-muted-foreground">A closed-loop system connecting expert human data providers to direct AI chat intelligence.</p>
          </div>

          <div className="grid md:grid-cols-3 gap-8">
            <div className="bg-card border border-border rounded-2xl p-8 relative shadow-sm hover:border-primary/50 transition-all">
              <div className="w-12 h-12 rounded-xl bg-blue-500/10 text-blue-600 flex items-center justify-center mb-6">
                <FileText className="h-6 w-6" />
              </div>
              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">Pillar 1</span>
              <h3 className="text-xl font-bold mt-1 mb-3">Publisher Network</h3>
              <p className="text-sm text-muted-foreground leading-relaxed mb-6">
                Expert creators and niche bloggers submit original, high-value articles. Every submission undergoes automated AI-authorship screening and editorial quality review.
              </p>
              <ul className="text-xs space-y-2 text-foreground/80">
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Non-exclusive AI model licensing</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Multi-factor originality verification</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Transparent reputation scoring</li>
              </ul>
            </div>

            <div className="bg-card border border-border rounded-2xl p-8 relative shadow-sm hover:border-primary/50 transition-all">
              <div className="w-12 h-12 rounded-xl bg-emerald-500/10 text-emerald-600 flex items-center justify-center mb-6">
                <Lock className="h-6 w-6" />
              </div>
              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">Pillar 2</span>
              <h3 className="text-xl font-bold mt-1 mb-3">Private Human Brain</h3>
              <p className="text-sm text-muted-foreground leading-relaxed mb-6">
                Approved articles are stored in our access-controlled Human Brain with database encryption at rest and Row-Level Security. High-dimensional vector embeddings allow our RAG engine to semantically retrieve verified knowledge chunks while protecting full articles from bulk scraping.
              </p>
              <ul className="text-xs space-y-2 text-foreground/80">
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Zero unauthorized web-scraping</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Chunk-level semantic indexing</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Automated freshness monitoring</li>
              </ul>
            </div>

            <div className="bg-card border border-border rounded-2xl p-8 relative shadow-sm hover:border-primary/50 transition-all">
              <div className="w-12 h-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center mb-6">
                <Search className="h-6 w-6" />
              </div>
              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">Pillar 3</span>
              <h3 className="text-xl font-bold mt-1 mb-3">Human-Powered AI Answers</h3>
              <p className="text-sm text-muted-foreground leading-relaxed mb-6">
                Users prompt the VeraLM AI model and receive accurate, human-written intelligence with inline citations synthesized exclusively from verified expert articles—eliminating unverified web-scraping hallucinations.
              </p>
              <ul className="text-xs space-y-2 text-foreground/80">
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Source-cited grounded answers</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Automated attribution logging</li>
                <li className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-green-500" /> Up to 90% net royalty pool share</li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* Revenue Attribution Model */}
      <section className="py-20 bg-muted/30 border-y border-border">
        <div className="container mx-auto px-4 max-w-5xl">
          <div className="max-w-2xl mb-12">
            <h2 className="text-3xl font-bold tracking-tight mb-4">How Bloggers &amp; Creators Power the Model</h2>
            <p className="text-muted-foreground leading-relaxed">
              VeraLM is powered by a sustainable knowledge ecosystem. Users receive verified, latest human intelligence in their VeraLM AI model responses for free by viewing sponsored ads. 
              The revenue generated from these impressions goes directly into the Creator Pool, distributing royalties to the authors whose knowledge directly powered the model's answer.
            </p>
          </div>

          <div className="grid md:grid-cols-2 gap-8 items-center">
            <div className="space-y-4">
              <div className="p-5 rounded-xl bg-card border border-border flex gap-4">
                <div className="p-3 rounded-lg bg-primary/10 text-primary h-fit">
                  <DollarSign className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-base mb-1">Up to 90% Net Royalty Pool</h4>
                  <p className="text-sm text-muted-foreground">After direct AI engine inference tokens and server hosting expenses, up to 90% of remaining earnings flows directly to the human data providers.</p>
                </div>
              </div>

              <div className="p-5 rounded-xl bg-card border border-border flex gap-4">
                <div className="p-3 rounded-lg bg-primary/10 text-primary h-fit">
                  <Award className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-base mb-1">Citation Contribution Weighting</h4>
                  <p className="text-sm text-muted-foreground">Each query records citation events. Primary answers provide high contribution scores, ensuring deep, technical articles earn proportionate rewards.</p>
                </div>
              </div>

              <div className="p-5 rounded-xl bg-card border border-border flex gap-4">
                <div className="p-3 rounded-lg bg-primary/10 text-primary h-fit">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-base mb-1">Global Stripe Connect Payouts</h4>
                  <p className="text-sm text-muted-foreground">Automated monthly disbursements directly to creator bank accounts in 130+ currencies with transparent audit reports.</p>
                </div>
              </div>
            </div>

            <div className="bg-card border border-border rounded-2xl p-6 shadow-sm">
              <h3 className="font-bold text-lg mb-4 flex items-center gap-2">
                <Database className="h-5 w-5 text-primary" />
                Monthly Platform Split
              </h3>
              <div className="space-y-4 text-sm">
                <div>
                  <div className="flex justify-between font-medium mb-1.5">
                    <span>Creator Royalties Pool (After Infrastructure)</span>
                    <span className="text-primary font-bold">Up to 90%</span>
                  </div>
                  <div className="w-full h-3 bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-primary rounded-full" style={{ width: '90%' }}></div>
                  </div>
                </div>

                <div>
                  <div className="flex justify-between font-medium mb-1.5">
                    <span>Platform Fee</span>
                    <span className="text-muted-foreground font-semibold">10%</span>
                  </div>
                  <div className="w-full h-3 bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-muted-foreground/50 rounded-full" style={{ width: '10%' }}></div>
                  </div>
                </div>

                <p className="text-xs text-muted-foreground pt-1">
                  Server, LLM inference, and vector storage infrastructure costs are deducted first; creators receive 90% of all remaining net revenue.
                </p>
              </div>

              <div className="mt-8 pt-6 border-t border-border flex justify-between items-center text-xs text-muted-foreground">
                <span>Minimum payout threshold: $50.00</span>
                <span className="text-emerald-600 font-semibold flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Direct Deposit
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className="py-20">
        <div className="container mx-auto px-4 max-w-4xl">
          <div className="text-center mb-12">
            <h2 className="text-3xl font-bold tracking-tight mb-3">Frequently Asked Questions</h2>
            <p className="text-muted-foreground">Everything you need to know about publishing and asking on VeraLM.</p>
          </div>

          <div className="space-y-4">
            {[
              {
                q: "How does VeraLM protect my article from unauthorized copying?",
                a: "Public visitors see only metadata and a bounded preview (up to ~45% / 700 words) for discovery and attribution. Full article bodies are protected behind short-lived session-bound Citation Passes for cited answers or active VeraLM Pro memberships, and AI training crawlers are blocked via robots.txt."
              },
              {
                q: "What types of articles qualify for the Human Brain?",
                a: "We accept in-depth, authoritative guides, technical tutorials, expert analyses, and original research. Submissions must pass originality, AI-probability, and informational-depth checks (at least 70% composite quality score)."
              },
              {
                q: "Can I publish articles that are already on my personal blog?",
                a: "Yes. VeraLM operates under a non-exclusive AI model and grounding license — you retain 100% copyright ownership and remain free to publish the same or updated work on your personal blog, Substack, or elsewhere."
              },
              {
                q: "How are citations determined in AI answers?",
                a: "When a user asks a query, our vector similarity engine retrieves top matching article passages. The LLM synthesizes an answer citing source IDs [1], [2], etc. Each cited passage logs an attribution event that counts toward the author's monthly earnings share."
              }
            ].map((faq, i) => (
              <div key={i} className="p-6 rounded-xl border border-border bg-card">
                <h4 className="font-semibold text-base mb-2 flex items-center gap-2">
                  <HelpCircle className="h-4 w-4 text-primary shrink-0" />
                  {faq.q}
                </h4>
                <p className="text-sm text-muted-foreground leading-relaxed pl-6">{faq.a}</p>
              </div>
            ))}
          </div>

          {/* CTA Banner */}
          <div className="mt-16 p-8 rounded-2xl bg-primary text-primary-foreground text-center flex flex-col sm:flex-row items-center justify-between gap-6">
            <div className="text-left">
              <h3 className="text-2xl font-bold mb-1">Ready to monetize your knowledge?</h3>
              <p className="text-primary-foreground/80 text-sm">Join the private creator beta and submit your first verified article.</p>
            </div>
            <Link href="/creators/apply" className="bg-background text-foreground px-6 py-3 rounded-lg font-semibold text-sm hover:bg-background/90 shrink-0">
              Apply as Creator →
            </Link>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="py-8 text-center text-xs text-muted-foreground border-t border-border">
        © 2026 VeraLM Inc. Next-Generation Human-Powered AI Model &amp; Creator-Licensed Knowledge Platform.
      </footer>
    </div>
  );
}
