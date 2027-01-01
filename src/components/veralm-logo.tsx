import { cn } from '@/lib/utils';

interface VeraLMLogoProps {
  className?: string;
  size?: number;
}

export function VeraLMLogo({ className, size = 24 }: VeraLMLogoProps) {
  return (
    <img
      src="/veralm-logo.webp"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className={cn('rounded-md shrink-0 object-contain', className)}
    />
  );
}
