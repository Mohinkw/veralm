'use client';

import { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowRight, Lock, Mail, AlertCircle, CheckCircle2 } from 'lucide-react';
import { VeraLMLogo } from '@/components/veralm-logo';
import { OAuthButtons } from '@/components/oauth-buttons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { supabase } from '@/lib/supabase';

function LoginFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [mode, setMode] = useState<'login' | 'forgot' | 'recovery'>('login');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    if (searchParams.get('recovery') === '1') {
      setMode('recovery');
      setInfo('Enter a new password for your account.');
    }
  }, [searchParams]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError(null);
    setInfo(null);

    if (mode === 'forgot') {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/auth/callback?type=recovery`,
      });
      setIsLoading(false);
      if (resetError) {
        setError(resetError.message || 'Unable to send recovery email.');
        return;
      }
      setInfo('If an account exists for that email, a password reset link has been sent.');
      return;
    }

    if (mode === 'recovery') {
      if (newPassword.length < 8) {
        setIsLoading(false);
        setError('Password must be at least 8 characters.');
        return;
      }
      const { error: updateErr } = await supabase.auth.updateUser({ password: newPassword });
      setIsLoading(false);
      if (updateErr) {
        setError(updateErr.message || 'Unable to update password.');
        return;
      }
      setInfo('Password updated! Redirecting to chat…');
      setTimeout(() => router.push('/'), 1200);
      return;
    }

    const { error: signInErr } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    setIsLoading(false);
    if (signInErr) {
      setError(signInErr.message || 'Unable to sign in. Check your credentials.');
      return;
    }
    document.cookie = 'veralm_has_session=1; Path=/; Max-Age=2592000; SameSite=Lax';
    const rawRedirect = searchParams.get('redirect');
    const safeRedirect =
      rawRedirect &&
      rawRedirect.startsWith('/') &&
      !rawRedirect.startsWith('//') &&
      !rawRedirect.includes('\\')
        ? rawRedirect
        : '/';
    router.push(safeRedirect);
  };

  return (
    <div className="min-h-screen bg-background flex flex-col justify-between">
      {/* Header */}
      <header className="border-b border-border py-4 px-4 sm:px-6 flex items-center justify-between gap-2">
        <Link href="/" className="flex items-center gap-2 font-bold text-lg sm:text-xl shrink-0">
          <VeraLMLogo className="h-6 w-6" />
          <span>VeraLM</span>
        </Link>
        <Link href="/register" className="text-xs sm:text-sm font-medium text-muted-foreground hover:text-foreground text-right">
          No account? <span className="text-primary font-semibold">Sign Up</span>
        </Link>
      </header>

      {/* Main Container */}
      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-md bg-card border border-border rounded-2xl p-6 sm:p-8 shadow-sm">
          <div className="text-center mb-6">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-primary/10 text-primary mb-3">
              <Lock className="h-6 w-6" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight">
              {mode === 'forgot'
                ? 'Reset Password'
                : mode === 'recovery'
                  ? 'Set New Password'
                  : 'Welcome Back'}
            </h1>
            <p className="text-xs text-muted-foreground mt-1">
              {mode === 'forgot'
                ? 'Enter your account email to receive a reset link'
                : mode === 'recovery'
                  ? 'Choose a new password for your VeraLM account'
                  : 'Sign in to your VeraLM account'}
            </p>
          </div>

          {error && (
            <div className="mb-4 p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {info && (
            <div className="mb-4 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{info}</span>
            </div>
          )}

          {mode === 'login' && (
            <>
              <div className="mb-5">
                <OAuthButtons nextPath="/" disabled={isLoading} onError={setError} />
              </div>

              <div className="relative my-5">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t border-border" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-card px-2 text-muted-foreground">Or with email</span>
                </div>
              </div>
            </>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {mode !== 'recovery' && (
              <div className="space-y-1.5">
                <label htmlFor="login-email" className="text-xs font-semibold text-foreground">
                  Email Address
                </label>
                <div className="relative">
                  <Mail className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                  <Input
                    id="login-email"
                    type="email"
                    required
                    placeholder="you@domain.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="pl-9 h-9 text-sm"
                  />
                </div>
              </div>
            )}

            {mode === 'login' && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="login-password" className="text-xs font-semibold text-foreground">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('forgot');
                      setError(null);
                      setInfo(null);
                    }}
                    className="text-xs text-primary hover:underline"
                  >
                    Forgot password?
                  </button>
                </div>
                <PasswordInput
                  id="login-password"
                  required
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="h-9 text-sm"
                />
              </div>
            )}

            {mode === 'recovery' && (
              <div className="space-y-1.5">
                <label htmlFor="recovery-password" className="text-xs font-semibold text-foreground">
                  New Password
                </label>
                <PasswordInput
                  id="recovery-password"
                  required
                  minLength={8}
                  placeholder="At least 8 characters"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="h-9 text-sm"
                />
              </div>
            )}

            <Button type="submit" disabled={isLoading} className="w-full mt-2">
              {isLoading
                ? 'Please wait...'
                : mode === 'forgot'
                  ? 'Send Reset Link'
                  : mode === 'recovery'
                    ? 'Update Password'
                    : 'Sign In'}
              <ArrowRight className="h-4 w-4 ml-2" />
            </Button>

            {mode !== 'login' && (
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                  setInfo(null);
                }}
                className="w-full text-center text-xs text-muted-foreground hover:text-foreground pt-1"
              >
                ← Back to Sign In
              </button>
            )}
          </form>
        </div>
      </main>

      {/* Footer */}
      <footer className="py-4 px-4 text-center text-xs text-muted-foreground border-t border-border">
        © 2026 VeraLM Inc. Grounded AI Chatbot. All rights reserved.
      </footer>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-background" />}>
      <LoginFormContent />
    </Suspense>
  );
}
