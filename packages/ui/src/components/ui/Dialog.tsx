import * as React from "react";
import { clsx } from "clsx";
import { useModalOverlay } from "./useModalOverlay.js";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  contentClassName?: string;
  /** Optional override; auto-generated via React.useId() when omitted. */
  "aria-labelledby"?: string;
}

interface DialogContextValue {
  titleId: string;
}

const DialogContext = React.createContext<DialogContextValue | null>(null);

function Dialog({ open, onClose, children, contentClassName, "aria-labelledby": ariaLabelledBy }: DialogProps) {
  const generatedTitleId = React.useId();
  const titleId = ariaLabelledBy ?? generatedTitleId;
  const panelRef = React.useRef<HTMLDivElement>(null);

  useModalOverlay({ open, onClose, panelRef });

  if (!open) return null;

  return (
    <DialogContext.Provider value={{ titleId }}>
      <div className="fixed inset-0 z-50 flex items-center justify-center">
        <div className="fixed inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={clsx(
            "relative z-50 w-full max-w-lg rounded-lg bg-background p-6 shadow-lg mobile-dialog-full outline-hidden",
            contentClassName,
          )}
        >
          {children}
        </div>
      </div>
    </DialogContext.Provider>
  );
}

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={clsx("flex flex-col space-y-1.5 text-center sm:text-left", className)}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={clsx("flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", className)} {...props} />
  );
}

interface DialogTitleProps extends React.HTMLAttributes<HTMLHeadingElement> {
  /** Optional override; auto-wired to the parent Dialog's generated ID when omitted. */
  id?: string;
}

function DialogTitle({ className, id, ...props }: DialogTitleProps) {
  const ctx = React.useContext(DialogContext);
  const fallbackId = React.useId();
  const titleId = id ?? ctx?.titleId ?? fallbackId;
  return (
    <h2
      id={titleId}
      className={clsx("text-lg font-semibold leading-none tracking-tight", className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={clsx("text-sm text-muted-foreground", className)} {...props} />;
}

function DialogContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={clsx("mt-4", className)} {...props} />;
}

export { Dialog, DialogHeader, DialogFooter, DialogTitle, DialogDescription, DialogContent };