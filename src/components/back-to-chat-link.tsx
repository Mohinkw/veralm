'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';

export function BackToChatLink() {
  const router = useRouter();

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      typeof window !== 'undefined' &&
      window.history.length > 1 &&
      document.referrer.startsWith(window.location.origin)
    ) {
      e.preventDefault();
      router.back();
    }
  };

  return (
    <Link
      href="/"
      onClick={handleClick}
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors font-medium"
    >
      <ArrowLeft className="h-3.5 w-3.5" />
      Back to VeraLM Model
    </Link>
  );
}
