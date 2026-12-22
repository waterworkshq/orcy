import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { Button, buttonVariants } from './Button.js';

afterEach(() => {
  cleanup();
});

describe('Button — Tailwind v4 focus parity', () => {
  it('uses outline-hidden (v3 invisible-outline semantics) with the focus-visible ring pair', () => {
    render(<Button>Save</Button>);
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveClass('focus-visible:outline-hidden');
    expect(button.className).not.toContain('focus-visible:outline-none');
    expect(button).toHaveClass('focus-visible:ring-2');
    expect(button).toHaveClass('focus-visible:ring-offset-2');
  });

  it('keeps the accepted v4 color-mix hover backgrounds per variant', () => {
    expect(buttonVariants({ variant: 'default' })).toContain('hover:bg-primary/90');
    expect(buttonVariants({ variant: 'destructive' })).toContain('hover:bg-destructive/90');
    expect(buttonVariants({ variant: 'secondary' })).toContain('hover:bg-secondary/80');
  });

  it('renders disabled state without pointer events', () => {
    render(
      <Button disabled onClick={vi.fn()}>
        Disabled
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Disabled' });
    expect(button).toBeDisabled();
    expect(button).toHaveClass('disabled:pointer-events-none');
    expect(button).toHaveClass('disabled:opacity-50');
  });
});
