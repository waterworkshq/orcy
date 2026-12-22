import { useId } from 'react';
import { clsx } from 'clsx';

export interface NumberFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min?: number;
  max?: number;
  step?: number;
  id?: string;
  description?: string;
  error?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * Number input field with label and optional description.
 * Used by BoardSettingsDialog for numeric settings (time intervals, thresholds, etc.)
 */
export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step,
  id,
  description,
  error,
  disabled,
  className,
}: NumberFieldProps) {
  const fallbackId = useId();
  const inputId = id ?? fallbackId;
  const errorId = error ? `${inputId}-error` : undefined;

  return (
    <div className={clsx('', className)}>
      <label className="mb-1 block text-xs text-muted-foreground" htmlFor={inputId}>
        {label}
      </label>
      <input
        id={inputId}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        className={clsx(
          'w-full rounded border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 disabled:opacity-50',
          error
            ? 'border-destructive focus:ring-destructive'
            : 'border-input focus:ring-primary',
        )}
      />
      {error && (
        <p id={errorId} className="mt-1 text-xs text-destructive">
          {error}
        </p>
      )}
      {description && (
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      )}
    </div>
  );
}