import * as React from 'react';
import { clsx } from 'clsx';
import { useModalOverlay } from './useModalOverlay.js';

interface DrawerProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  /** Optional override; auto-generated via React.useId() when omitted. */
  'aria-labelledby'?: string;
}

function Drawer({ open, onClose, children, className, 'aria-labelledby': ariaLabelledBy }: DrawerProps) {
  const generatedTitleId = React.useId();
  const titleId = ariaLabelledBy ?? generatedTitleId;
  const panelRef = React.useRef<HTMLDivElement>(null);

  useModalOverlay({ open, onClose, panelRef });

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/50"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={clsx('relative z-50 h-full bg-surface-container/85 backdrop-blur-2xl shadow-xl border-l border-outline-variant/15 mobile-full-screen outline-hidden', className)}
      >
        {children}
      </div>
    </div>
  );
}

export { Drawer };