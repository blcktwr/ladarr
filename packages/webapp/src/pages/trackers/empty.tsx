import type { LucideIcon } from 'lucide-react';
import { EmptyState } from 'nebula';

// What stands where there is nothing to list.
export function Empty({ icon: Icon, title, line }: { icon: LucideIcon; title: string; line: string }) {
  return (
    <EmptyState>
      <span className="grid justify-items-center gap-2">
        <Icon aria-hidden />
        <strong>{title}</strong>
        <span>{line}</span>
      </span>
    </EmptyState>
  );
}
