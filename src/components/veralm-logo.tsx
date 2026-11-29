import { cn } from '@/lib/utils';

interface VeraLMLogoProps {
  className?: string;
  size?: number;
}

export function VeraLMLogo({ className, size = 24 }: VeraLMLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cn('rounded-md shrink-0', className)}
    >
      <defs>
        <linearGradient id="veralm-grad" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4F46E5" />
          <stop offset="100%" stopColor="#7C3AED" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="url(#veralm-grad)" />
      <path
        d="M9.5 10L16 22.5L22.5 10"
        stroke="#FFFFFF"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="16" cy="9.5" r="2" fill="#34D399" />
    </svg>
  );
}
