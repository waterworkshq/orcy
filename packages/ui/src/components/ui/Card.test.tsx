import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { Card } from './Card.js';

afterEach(() => {
  cleanup();
});

describe('Card — Tailwind v4 shadow parity', () => {
  it('uses shadow-xs so the rendered shadow matches the v3 shadow-sm value', () => {
    render(<Card>Body</Card>);
    const card = screen.getByText('Body');
    expect(card).toHaveClass('shadow-xs');
    expect(card.className).not.toContain('shadow-sm');
    expect(card).toHaveClass('rounded-lg');
    expect(card).toHaveClass('border');
    expect(card).toHaveClass('bg-card');
  });
});
