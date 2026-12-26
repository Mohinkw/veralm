'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, Trash2, ShieldAlert, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAccount } from '@/lib/account-context';
import { supabase } from '@/lib/supabase';

export function AccountPrivacyControls() {
  const router = useRouter();
  const { user, logout } = useAccount();
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  if (!user.isLoggedIn) return null;

  const getToken = async (): Promise<string | null> => {
    let { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
      const refreshed = await supabase.auth.refreshSession().catch(() => null);
      session = refreshed?.data?.session ?? null;
    }
    return session?.access_token ?? null;
  };

  const handleExport = async () => {
    setErrorMessage('');
    setStatusMessage('');
    setExporting(true);
    try {
      const token = await getToken();
      if (!token) {
        setErrorMessage('Please sign in again to export your data.');
        return;
      }
      const res = await fetch('/api/account/export?limit=2000', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setErrorMessage(body?.error || `Export failed (HTTP ${res.status}).`);
        return;
      }
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `veralm-account-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage('Your personal data export has been downloaded.');
    } catch {
      setErrorMessage('Network error while exporting account data.');
    } finally {
      setExporting(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (confirmText.trim().toUpperCase() !== 'DELETE') {
      setErrorMessage('Type DELETE to confirm permanent account deletion.');
      return;
    }
    setErrorMessage('');
    setStatusMessage('');
    setDeleting(true);
    try {
      const token = await getToken();
      if (!token) {
        setErrorMessage('Please sign in again to delete your account.');
        return;
      }
      const res = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setErrorMessage(body?.error || `Account deletion failed (HTTP ${res.status}).`);
        return;
      }
      await logout();
      router.push('/?deleted=1');
    } catch {
      setErrorMessage('Network error while deleting account.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section
      id="privacy-controls"
      className="bg-card border border-border rounded-2xl p-6 shadow-sm space-y-5"
    >
      <div>
        <h2 className="text-lg font-bold flex items-center gap-2">
          <ShieldAlert className="h-5 w-5 text-primary" />
          Privacy &amp; Data Controls (GDPR / CCPA)
        </h2>
        <p className="text-xs text-muted-foreground mt-1">
          Export a machine-readable copy of your VeraLM data or permanently delete your account,
          cancel any active subscription, and withdraw your published articles.
        </p>
      </div>

      {statusMessage && (
        <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div role="alert" className="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" onClick={handleExport} disabled={exporting} className="gap-2">
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          {exporting ? 'Preparing Export...' : 'Download My Data (JSON)'}
        </Button>

        {!showDeleteConfirm && (
          <Button
            type="button"
            variant="destructive"
            onClick={() => setShowDeleteConfirm(true)}
            className="gap-2"
          >
            <Trash2 className="h-4 w-4" />
            Delete My Account
          </Button>
        )}
      </div>

      {showDeleteConfirm && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 space-y-3">
          <p className="text-xs text-foreground font-medium">
            This permanently deletes your login, cancels any active Pro subscription, revokes API keys,
            removes saved payout methods, and withdraws your articles from RAG retrieval. Type{' '}
            <span className="font-mono font-bold">DELETE</span> to confirm:
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="Type DELETE"
              className="max-w-[200px]"
            />
            <Button
              type="button"
              variant="destructive"
              onClick={handleDeleteAccount}
              disabled={deleting}
              className="gap-2"
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              {deleting ? 'Deleting...' : 'Confirm Permanent Deletion'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setShowDeleteConfirm(false);
                setConfirmText('');
                setErrorMessage('');
              }}
              disabled={deleting}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
