import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { GlassToaster } from './Toast.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { toast } from 'sonner';
import { notify } from '../../lib/toast.js';

const cssPath = resolve(__dirname, '../../styles/design-system.css');
const cssContent = readFileSync(cssPath, 'utf-8');

describe('GlassToaster', () => {
  afterEach(() => {
    cleanup();
    toast.dismiss();
  });

  it('renders the toaster container', () => {
    render(<GlassToaster />);
    const section = document.querySelector('section[aria-label]');
    expect(section).toBeTruthy();
    expect(section!.getAttribute('aria-label')).toContain('Notifications');
  });

  it('uses top-right position', async () => {
    render(<GlassToaster />);
    notify.success('Position check');
    const message = await screen.findByText('Position check');
    const list = message.closest('[data-sonner-toaster]');
    expect(list).toHaveAttribute('data-y-position', 'top');
    expect(list).toHaveAttribute('data-x-position', 'right');
  });
});

describe('Toast CSS — glass-card styling', () => {
  it('.glass-toast class exists in design-system.css', () => {
    expect(cssContent).toContain('.glass-toast');
  });

  it('.glass-toast uses glass-card base properties', () => {
    const block = cssContent.match(/\.glass-toast\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('rgba(23, 26, 29, 0.8)');
    expect(block![0]).toContain('backdrop-filter');
    expect(block![0]).toContain('blur(30px)');
  });

  it('.glass-toast has left border', () => {
    const block = cssContent.match(/\.glass-toast\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('border-left');
  });
});

describe('Toast CSS — type-specific border colors', () => {
  it('.glass-toast-success uses emerald border', () => {
    const block = cssContent.match(/\.glass-toast-success\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('#10b981');
  });

  it('.glass-toast-error uses red border', () => {
    const block = cssContent.match(/\.glass-toast-error\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('#ef4444');
  });

  it('.glass-toast-warning uses orange border', () => {
    const block = cssContent.match(/\.glass-toast-warning\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('#f97316');
  });

  it('.glass-toast-info uses cyan border', () => {
    const block = cssContent.match(/\.glass-toast-info\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('#06b6d4');
  });
});

describe('Toast CSS — progress bar', () => {
  it('.glass-toast-progress has linear animation', () => {
    const block = cssContent.match(/\.glass-toast-progress\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('animation');
    expect(block![0]).toContain('toast-progress');
  });

  it('toast-progress keyframes animate width from 100% to 0%', () => {
    const keyframes = cssContent.match(/@keyframes toast-progress\s*\{[^}]+\}[^}]*\}/);
    expect(keyframes).toBeTruthy();
    expect(keyframes![0]).toContain('width: 100%');
    expect(keyframes![0]).toContain('width: 0%');
  });
});

describe('Toast CSS — slide-in animation from right', () => {
  it('toast-slide-in animates from translateX(100%) to translateX(0)', () => {
    const keyframes = cssContent.match(/@keyframes toast-slide-in\s*\{[^}]+\}[^}]*\}/);
    expect(keyframes).toBeTruthy();
    expect(keyframes![0]).toContain('translateX(100%)');
    expect(keyframes![0]).toContain('translateX(0)');
  });

  it('.glass-toast uses toast-slide-in animation', () => {
    const block = cssContent.match(/\.glass-toast\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('toast-slide-in');
  });
});

describe('Toast CSS — action button styling', () => {
  it('.glass-toast-action class exists', () => {
    expect(cssContent).toContain('.glass-toast-action');
  });

  it('.glass-toast-action uses primary container color', () => {
    const block = cssContent.match(/\.glass-toast-action\s*\{[^}]+\}/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain('var(--primary-container)');
  });
});

describe('Toast CSS — reduced motion', () => {
  const reducedMotion = cssContent.match(/^@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)^\}/m)?.[1];

  it('reduced motion disables toast animation', () => {
    const rule = reducedMotion?.match(/^\s*\.glass-toast\s*\{([^}]+)\}/m)?.[1];
    expect(rule).toMatch(/(?:^|;)\s*animation:\s*none\s*;/);
  });

  it('reduced motion disables progress bar animation', () => {
    const rule = reducedMotion?.match(/^\s*\.glass-toast-progress\s*\{([^}]+)\}/m)?.[1];
    expect(rule).toMatch(/(?:^|;)\s*animation:\s*none\s*;/);
  });
});

describe('Toast — action button support via notify', () => {
  afterEach(() => {
    cleanup();
    toast.dismiss();
  });

  it('renders and invokes the action forwarded by notify.success', async () => {
    render(<GlassToaster />);
    const onClick = vi.fn();
    notify.success('Action check', { action: { label: 'Undo', onClick } });

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders the description forwarded by notify.info', async () => {
    render(<GlassToaster />);
    notify.info('Description check', { description: 'Details for the notification' });

    expect(await screen.findByText('Details for the notification')).toBeInTheDocument();
  });
});

describe('Toast — auto-dismiss duration', () => {
  it('default duration is 5000ms', () => {
    const id = notify.success('Test');
    try {
      expect(toast.getToasts()).toContainEqual(expect.objectContaining({ id, duration: 5000 }));
    } finally {
      toast.dismiss(id);
    }
  });

  it('error defaults to 10000ms', () => {
    const id = notify.error('Test');
    try {
      expect(toast.getToasts()).toContainEqual(expect.objectContaining({ id, duration: 10000 }));
    } finally {
      toast.dismiss(id);
    }
  });

  it('warning defaults to 7000ms', () => {
    const id = notify.warning('Test');
    try {
      expect(toast.getToasts()).toContainEqual(expect.objectContaining({ id, duration: 7000 }));
    } finally {
      toast.dismiss(id);
    }
  });
});
