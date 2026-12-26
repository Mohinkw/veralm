'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import {
  Sparkles,
  FileText,
  DollarSign,
  TrendingUp,
  Plus,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  AlertCircle,
  BarChart3,
  ChevronRight,
  User,
  MessageSquare,
  ShieldCheck,
  LogIn,
} from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { CreatorHeader } from '@/components/creator-header';
import { LicensingAgreementGate } from '@/components/licensing-agreement-gate';
import { formatCurrency, formatRelativeTime } from '@/lib/utils';
import { useAccount } from '@/lib/account-context';
import { supabase } from '@/lib/supabase';

type Article = {
  id: string;
  title: string;
  status: string;
  word_count: number | null;
  submitted_at: string | null;
  created_at: string | null;
  composite_quality_score: number | null;
  total_query_contributions: number | null;
  total_earnings_attributed: number | null;
  categories: { name: string } | null;
};

type BountyItem = {
  topic: string;
  count: number;
  lastAskedAt: string | null;
};

export default function CreatorDashboardPage() {
  const { user, isLoading: authLoading } = useAccount();
  const [articles, setArticles] = useState<Article[]>([]);
  const [bounties, setBounties] = useState<BountyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    async function loadArticles() {
      setLoading(true);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          if (!cancelled) {
            setArticles([]);
            setLoading(false);
          }
          return;
        }

        const [response, bountiesRes] = await Promise.all([
          fetch('/api/creators/articles?page=0&status=all', {
            headers: { Authorization: `Bearer ${session.access_token}` },
            cache: 'no-store',
          }),
          user.isAdmin
            ? fetch('/api/creators/bounties', {
                headers: { Authorization: `Bearer ${session.access_token}` },
                cache: 'no-store',
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!user.isAdmin && !cancelled) {
          setBounties([]);
        }
        if (bountiesRes?.ok) {
          const bData = await bountiesRes.json().catch(() => null);
          if (!cancelled && Array.isArray(bData?.bounties)) {
            setBounties(bData.bounties);
          }
        }
        if (response.ok) {
          const data = await response.json();
          if (!cancelled) {
            setArticles(data.articles || []);
            setError('');
          }
        } else if (!cancelled) {
          const data = await response.json().catch(() => null);
          setError(data?.error || 'Could not load dashboard metrics.');
        }
      } catch {
        if (!cancelled) setError('Network error loading dashboard.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadArticles();
    return () => {
      cancelled = true;
    };
  }, [authLoading, user.id, user.isAdmin]);

  const approvedArticles = articles.filter(a => a.status === 'approved');
  const pendingArticles = articles.filter(a => a.status === 'under_ai_review' || a.status === 'pending_review');
  const citedArticles = articles.filter(a => (a.total_query_contributions || 0) > 0);
  const totalCitations = articles.reduce((sum, a) => sum + (a.total_query_contributions || 0), 0);
  const totalEarnings = articles.reduce((sum, a) => sum + (Number(a.total_earnings_attributed) || 0), 0);

  const displayName = user.name || user.email?.split('@')[0] || 'Creator';

  return (
    <div className="min-h-screen bg-background">
      {/* Top Navbar */}
      <CreatorHeader activeTab="overview" />

      {/* Main Content */}
      <main className="py-8 px-4">
        <div className="container mx-auto max-w-6xl space-y-8">
          {/* Welcome Banner */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
                Welcome back, {displayName}
              </h1>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-500/10 text-emerald-600 text-xs font-semibold">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Universal Account Active
              </span>
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-semibold">
                {approvedArticles.length} Verified {approvedArticles.length === 1 ? 'Article' : 'Articles'}
              </span>
            </div>
          </div>

          <LicensingAgreementGate />

          {!authLoading && !user.isLoggedIn && (
            <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-400 text-sm flex flex-wrap items-center justify-between gap-3">
              <span>Sign in to submit articles, track live citations, and manage creator payouts.</span>
              <Link href="/login" className={buttonVariants({ size: 'sm', variant: 'outline', className: 'gap-1.5' })}>
                <LogIn className="h-3.5 w-3.5" />
                Sign In
              </Link>
            </div>
          )}
          {error && (
            <div role="alert" className="p-4 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm">
              {error}
            </div>
          )}

          {!user.isLoggedIn && (
            <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-400 text-sm flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>You are currently browsing as a guest. Sign in to link articles and earnings to your account.</span>
              </div>
              <Link href="/login" className={buttonVariants({ size: 'sm', variant: 'outline', className: 'gap-1.5 shrink-0' })}>
                <LogIn className="h-3.5 w-3.5" />
                Sign In
              </Link>
            </div>
          )}

          {/* Stats Grid */}
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-5">
            <div className="bg-card border border-border rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between text-muted-foreground mb-3">
                <span className="text-xs font-medium uppercase tracking-wider">Est. Monthly Earnings</span>
                <div className="p-2 rounded-lg bg-emerald-500/10 text-emerald-600">
                  <DollarSign className="h-4 w-4" />
                </div>
              </div>
              <div className="text-2xl font-bold">{formatCurrency(totalEarnings)}</div>
              <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1">
                <span className="text-emerald-600 font-medium">90% pool share</span>
              </p>
            </div>

            <div className="bg-card border border-border rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between text-muted-foreground mb-3">
                <span className="text-xs font-medium uppercase tracking-wider">Citations</span>
                <div className="p-2 rounded-lg bg-blue-500/10 text-blue-600">
                  <TrendingUp className="h-4 w-4" />
                </div>
              </div>
              <div className="text-2xl font-bold">{totalCitations.toLocaleString()}</div>
              <p className="text-xs text-muted-foreground mt-1">
                {approvedArticles.length} active
              </p>
            </div>

            <div className="bg-card border border-border rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between text-muted-foreground mb-3">
                <span className="text-xs font-medium uppercase tracking-wider">Articles</span>
                <div className="p-2 rounded-lg bg-primary/10 text-primary">
                  <FileText className="h-4 w-4" />
                </div>
              </div>
              <div className="text-2xl font-bold">{approvedArticles.length} / {articles.length}</div>
              <p className="text-xs text-muted-foreground mt-1">
                {pendingArticles.length} in review
              </p>
            </div>

            <div className="bg-card border border-border rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between text-muted-foreground mb-3">
                <span className="text-xs font-medium uppercase tracking-wider">Lifetime Royalties</span>
                <div className="p-2 rounded-lg bg-purple-500/10 text-purple-600">
                  <Sparkles className="h-4 w-4" />
                </div>
              </div>
              <div className="text-2xl font-bold">{formatCurrency(totalEarnings)}</div>
              <p className="text-xs text-muted-foreground mt-1">Monthly payouts</p>
            </div>
          </div>

          {user.isAdmin && bounties.length > 0 && (
            <div className="bg-card border border-primary/20 rounded-2xl p-5 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-bold flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-primary" />
                  Open Bounties
                </h2>
              </div>
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {bounties.slice(0, 6).map((b) => (
                  <div
                    key={b.topic}
                    className="p-3.5 rounded-xl border border-border bg-background/70 flex flex-col justify-between gap-2.5"
                  >
                    <div>
                      <div className="text-xs font-semibold text-foreground line-clamp-2">{b.topic}</div>
                      <div className="text-[11px] text-muted-foreground mt-1">
                        {b.count} unanswered (30d)
                      </div>
                    </div>
                    <Link
                      href={`/creators/articles/new?topic=${encodeURIComponent(b.topic)}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                    >
                      Write Answer <ArrowUpRight className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 2-Column Split: Recent Query Contributions & My Articles */}
          <div className="grid lg:grid-cols-5 gap-8">
            {/* Left 3 cols: Real-time query citations */}
            <div className="lg:col-span-3 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-bold">Live Citations</h2>
                <Link href="/creators/analytics" className="text-xs text-primary font-medium hover:underline flex items-center gap-1">
                  Analytics <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              {loading ? (
                <div className="p-8 rounded-xl border border-border text-center bg-card/50 text-xs text-muted-foreground">
                  Loading...
                </div>
              ) : citedArticles.length === 0 ? (
                <div className="p-8 rounded-xl border border-dashed border-border text-center bg-card/50 space-y-2">
                  <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center mx-auto">
                    <TrendingUp className="h-5 w-5" />
                  </div>
                  <h3 className="font-semibold text-sm">No citations yet</h3>
                  <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                    Citations appear here once your approved articles are referenced in AI answers.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {citedArticles.map((art) => (
                    <div key={art.id} className="p-4 rounded-xl border border-border bg-card shadow-sm hover:border-primary/40 transition-all">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="text-sm font-semibold text-foreground leading-snug">
                            {art.title}
                          </div>
                          <div className="text-xs text-muted-foreground flex items-center gap-2">
                            <span>Category: <strong className="text-foreground/80">{art.categories?.name || 'General'}</strong></span>
                            <span>•</span>
                            <span>{art.submitted_at ? formatRelativeTime(art.submitted_at) : 'Active'}</span>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-sm font-bold text-emerald-600">
                            +{formatCurrency(Number(art.total_earnings_attributed) || 0)}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {art.total_query_contributions || 0} citations
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Right 2 cols: Quick Articles Overview */}
            <div className="lg:col-span-2 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-bold">My Articles</h2>
                <Link href="/creators/articles" className="text-xs text-primary font-medium hover:underline flex items-center gap-1">
                  All ({articles.length}) <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              {articles.length === 0 ? (
                <div className="p-8 rounded-xl border border-dashed border-border text-center bg-card/50 space-y-4">
                  <div className="w-10 h-10 rounded-full bg-emerald-500/10 text-emerald-600 flex items-center justify-center mx-auto">
                    <FileText className="h-5 w-5" />
                  </div>
                  <h3 className="font-semibold text-sm">No articles submitted yet</h3>
                  <Link href="/creators/articles/new" className={buttonVariants({ size: 'sm', className: 'w-full gap-2' })}>
                    <Plus className="h-4 w-4" />
                    Submit Article
                  </Link>
                </div>
              ) : (
                <div className="space-y-3">
                  {articles.slice(0, 4).map((art) => (
                    <Link
                      key={art.id}
                      href={`/creators/articles/${art.id}`}
                      className="block p-4 rounded-xl border border-border bg-card shadow-sm hover:border-primary/40 transition-all"
                    >
                      <div className="flex items-center justify-between mb-1.5">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                          art.status === 'approved' ? 'bg-emerald-500/10 text-emerald-600' : 'bg-blue-500/10 text-blue-600'
                        }`}>
                          {art.status === 'approved' ? 'Active' : art.status.replace(/_/g, ' ')}
                        </span>
                        {art.composite_quality_score && (
                          <span className="text-xs font-semibold text-foreground">
                            Score: {art.composite_quality_score}/100
                          </span>
                        )}
                      </div>
                      <h3 className="text-sm font-semibold truncate mb-1">{art.title}</h3>
                      <div className="flex items-center justify-between text-xs text-muted-foreground pt-2 border-t border-border/60">
                        <span>{art.total_query_contributions || 0} citations</span>
                        <span className="font-semibold text-foreground">
                          {formatCurrency(Number(art.total_earnings_attributed) || 0)}
                        </span>
                      </div>
                    </Link>
                  ))}
                  <Link href="/creators/articles/new" className={buttonVariants({ variant: 'outline', className: 'w-full gap-2 border-dashed py-5 mt-4' })}>
                    <Plus className="h-4 w-4" />
                    Submit New Article to Vault
                  </Link>
                </div>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
