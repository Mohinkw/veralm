'use client';

import { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { Button } from '@/components/ui/button';
import { ShieldCheck, FileText, Loader2 } from 'lucide-react';

export function LicensingAgreementGate({
  onAccepted,
}: {
  onAccepted?: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [accepted, setAccepted] = useState(true);
  const [version, setVersion] = useState('');
  const [agreementText, setAgreementText] = useState('');
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) {
          if (active) setLoading(false);
          return;
        }
        const res = await fetch('/api/creators/licensing/accept', {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (!res.ok) {
          if (active) setLoading(false);
          return;
        }
        const data = await res.json();
        if (active) {
          setAccepted(Boolean(data.accepted));
          setVersion(String(data.version || ''));
          setAgreementText(String(data.agreementText || ''));
        }
      } catch {
        // Non-blocking
      } finally {
        if (active) setLoading(false);
      }
    };
    check();
    return () => {
      active = false;
    };
  }, []);

  if (loading || accepted) return null;

  const handleAccept = async () => {
    if (!checked) return;
    setSubmitting(true);
    setError(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('Please sign in again to accept the agreement.');
      }
      const res = await fetch('/api/creators/licensing/accept', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ agreedToLicensing: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save agreement.');
      }
      setAccepted(true);
      onAccepted?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record agreement.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mb-6 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-5">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-xl bg-amber-500/20 p-2 text-amber-600 dark:text-amber-400">
          <FileText className="h-5 w-5" />
        </div>
        <div className="flex-1 space-y-3">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Creator Licensing Agreement Required ({version})
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Before publishing articles to the VeraLM Knowledge Vault, please review and accept the current non-exclusive Creator Licensing Agreement.
            </p>
          </div>

          <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-xl border border-border bg-background/80 p-3 text-xs text-muted-foreground font-sans leading-relaxed">
            {agreementText}
          </pre>

          <label className="flex items-start gap-2.5 text-xs text-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 rounded border-border"
            />
            <span>
              I have read and agree to the VeraLM Non-Exclusive Creator Licensing Agreement ({version}) and Terms of Service.
            </span>
          </label>

          {error && <p className="text-xs text-destructive">{error}</p>}

          <div>
            <Button
              type="button"
              size="sm"
              disabled={!checked || submitting}
              onClick={handleAccept}
              className="gap-1.5"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              Accept Licensing Agreement
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
