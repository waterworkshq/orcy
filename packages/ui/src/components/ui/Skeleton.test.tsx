import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { SkeletonCard } from './SkeletonCard.js';
import { SkeletonColumn } from './SkeletonColumn.js';
import { SkeletonHeader } from './SkeletonHeader.js';
import { SkeletonModal } from './SkeletonModal.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HabitatPage } from '../habitat/HabitatPage.js';
import { HabitatListPage } from '../habitat/HabitatListPage.js';

vi.mock('../../hooks/useSSE.js', () => ({ useSSE: vi.fn() }));
vi.mock('../../hooks/useSSENotifications.js', () => ({ useSSENotifications: vi.fn() }));
vi.mock('../../hooks/usePresence.js', () => ({ usePresence: vi.fn() }));
vi.mock('../../hooks/useMediaQuery.js', () => ({ useIsMobile: () => false }));

const cssPath = resolve(__dirname, '../../styles/design-system.css');
const cssContent = readFileSync(cssPath, 'utf-8');

const loadingIndicator = '.animate-spin.border-t-transparent';

function deferHabitatResponse(endpoint: string) {
  let resolveResponse!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolveResponse = resolve; });
  vi.stubGlobal('fetch', vi.fn((path: string) => {
    if (path === endpoint) return pending;
    if (path === '/api/users/me/teams') return Promise.resolve(Response.json({ teams: [] }));
    return Promise.resolve(Response.json({ error: 'Unused by this test' }, { status: 503 }));
  }));
  return (body: unknown) => resolveResponse(Response.json(body));
}

function renderHabitatRoute(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/habitats/:habitatId" element={<HabitatPage />} />
          <Route path="/" element={<HabitatListPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Skeleton Components', () => {
  afterEach(() => {
    cleanup();
  });

  describe('SkeletonCard', () => {
    it('renders with correct shape', () => {
      const { container } = render(<SkeletonCard />);
      const card = container.querySelector('[data-testid="skeleton-card"]');
      expect(card).toBeTruthy();
      expect(card?.classList.contains('glass-card')).toBe(true);
    });

    it('renders skeleton pulse elements', () => {
      const { container } = render(<SkeletonCard />);
      const skeletons = container.querySelectorAll('.skeleton');
      expect(skeletons.length).toBeGreaterThanOrEqual(2);
    });

    it('shows badges by default', () => {
      const { container } = render(<SkeletonCard />);
      const badges = container.querySelectorAll('.rounded-full');
      expect(badges.length).toBeGreaterThanOrEqual(2);
    });

    it('hides badges when hasBadges is false', () => {
      const { container } = render(<SkeletonCard hasBadges={false} />);
      const badgeContainers = container.querySelectorAll('.flex.items-center.gap-1\\.5');
      expect(badgeContainers.length).toBe(0);
    });

    it('shows progress by default', () => {
      const { container } = render(<SkeletonCard />);
      const progressBars = container.querySelectorAll('.skeleton.h-1\\.5');
      expect(progressBars.length).toBe(1);
    });

    it('hides progress when hasProgress is false', () => {
      const { container } = render(<SkeletonCard hasProgress={false} />);
      const progressBars = container.querySelectorAll('.skeleton.h-1\\.5');
      expect(progressBars.length).toBe(0);
    });

    it('applies custom className', () => {
      const { container } = render(<SkeletonCard className="custom-class" />);
      const card = container.querySelector('[data-testid="skeleton-card"]');
      expect(card?.classList.contains('custom-class')).toBe(true);
    });
  });

  describe('SkeletonColumn', () => {
    it('renders with correct shape', () => {
      const { container } = render(<SkeletonColumn />);
      const column = container.querySelector('[data-testid="skeleton-column"]');
      expect(column).toBeTruthy();
    });

    it('renders default 4 cards', () => {
      const { container } = render(<SkeletonColumn />);
      const cards = container.querySelectorAll('[data-testid="skeleton-card"]');
      expect(cards.length).toBe(4);
    });

    it('renders custom card count', () => {
      const { container } = render(<SkeletonColumn cardCount={6} />);
      const cards = container.querySelectorAll('[data-testid="skeleton-card"]');
      expect(cards.length).toBe(6);
    });

    it('renders column header skeleton', () => {
      const { container } = render(<SkeletonColumn />);
      const headerArea = container.querySelector('.flex.items-center.justify-between');
      expect(headerArea).toBeTruthy();
      expect(headerArea!.querySelectorAll('.skeleton').length).toBe(2);
    });
  });

  describe('SkeletonHeader', () => {
    it('renders with correct shape', () => {
      const { container } = render(<SkeletonHeader />);
      const header = container.querySelector('[data-testid="skeleton-header"]');
      expect(header).toBeTruthy();
    });

    it('renders title placeholder', () => {
      const { container } = render(<SkeletonHeader />);
      const titleSkeleton = container.querySelector('.skeleton.h-6');
      expect(titleSkeleton).toBeTruthy();
    });

    it('renders badge placeholders', () => {
      const { container } = render(<SkeletonHeader />);
      const badges = container.querySelectorAll('.rounded-full');
      expect(badges.length).toBeGreaterThanOrEqual(2);
    });

    it('renders action button placeholders', () => {
      const { container } = render(<SkeletonHeader />);
      const actions = container.querySelector('.flex.items-center.gap-3');
      expect(actions).toBeTruthy();
      expect(actions!.querySelectorAll('.skeleton').length).toBeGreaterThanOrEqual(3);
    });

    it('applies custom className', () => {
      const { container } = render(<SkeletonHeader className="extra" />);
      const header = container.querySelector('[data-testid="skeleton-header"]');
      expect(header?.classList.contains('extra')).toBe(true);
    });
  });

  describe('SkeletonModal', () => {
    it('renders with correct shape', () => {
      const { container } = render(<SkeletonModal />);
      const modal = container.querySelector('[data-testid="skeleton-modal"]');
      expect(modal).toBeTruthy();
      expect(modal?.classList.contains('glass-modal')).toBe(true);
    });

    it('renders header with title and close button', () => {
      const { container } = render(<SkeletonModal />);
      const headerArea = container.querySelector('.flex.items-center.justify-between');
      expect(headerArea).toBeTruthy();
      const titleSkeleton = headerArea!.querySelector('.skeleton.h-6');
      expect(titleSkeleton).toBeTruthy();
      const closeSkeleton = headerArea!.querySelector('.skeleton.h-8');
      expect(closeSkeleton).toBeTruthy();
    });

    it('renders metadata row', () => {
      const { container } = render(<SkeletonModal />);
      const metaBadges = container.querySelectorAll('.flex.items-center.gap-4 .skeleton');
      expect(metaBadges.length).toBeGreaterThanOrEqual(3);
    });

    it('renders two-column layout', () => {
      const { container } = render(<SkeletonModal />);
      const grid = container.querySelector('.grid.grid-cols-7');
      expect(grid).toBeTruthy();
      const leftCol = grid!.querySelector('.col-span-4');
      const rightCol = grid!.querySelector('.col-span-3');
      expect(leftCol).toBeTruthy();
      expect(rightCol).toBeTruthy();
    });

    it('renders activity feed section in right column', () => {
      const { container } = render(<SkeletonModal />);
      const rightCol = container.querySelector('.col-span-3');
      const avatars = rightCol!.querySelectorAll('.rounded-full.skeleton');
      expect(avatars.length).toBe(4);
    });

    it('renders footer with action buttons', () => {
      const { container } = render(<SkeletonModal />);
      const footer = container.querySelector('.flex.items-center.justify-end');
      expect(footer).toBeTruthy();
      const buttons = footer!.querySelectorAll('.skeleton');
      expect(buttons.length).toBe(2);
    });

    it('applies custom className', () => {
      const { container } = render(<SkeletonModal className="extra-modal" />);
      const modal = container.querySelector('[data-testid="skeleton-modal"]');
      expect(modal?.classList.contains('extra-modal')).toBe(true);
    });
  });

  describe('Skeleton CSS animation', () => {
    it('.skeleton uses obsidian surface colors', () => {
      const skeletonBlock = cssContent.match(/\.skeleton\s*\{[^}]+\}/);
      expect(skeletonBlock).toBeTruthy();
      expect(skeletonBlock![0]).toContain('var(--surface-container-high)');
    });

    it('skeleton-pulse animates opacity', () => {
      const keyframes = cssContent.match(/@keyframes skeleton-pulse\s*\{[^}]+\}/s);
      expect(keyframes).toBeTruthy();
      expect(keyframes![0]).toContain('opacity');
    });

    it('prefers-reduced-motion disables skeleton animation', () => {
      const reducedMotion = cssContent.match(/^@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)^\}/m)?.[1];
      const rule = reducedMotion?.match(/^\s*\.skeleton\s*\{([^}]+)\}/m)?.[1];
      expect(rule).toMatch(/(?:^|;)\s*animation:\s*none\s*;/);
    });
  });

  describe('Habitat loading indicators', () => {
    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
    });

    it('shows the Habitat detail spinner until the Habitat loads', async () => {
      const respond = deferHabitatResponse('/api/habitats/detail');
      const { container } = renderHabitatRoute('/habitats/detail');

      expect(container.querySelector(loadingIndicator)).toBeInTheDocument();
      expect(screen.queryByText('Detail Habitat')).not.toBeInTheDocument();

      respond({ habitat: { id: 'detail', name: 'Detail Habitat' }, columns: [], missions: [] });

      expect(await screen.findByText('Detail Habitat')).toBeInTheDocument();
      expect(container.querySelector(loadingIndicator)).not.toBeInTheDocument();
    });

    it('shows the Habitat list spinner until the Habitat links load', async () => {
      const respond = deferHabitatResponse('/api/habitats');
      const { container } = renderHabitatRoute('/');

      expect(container.querySelector(loadingIndicator)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Listed Habitat/ })).not.toBeInTheDocument();

      respond({ habitats: [{ id: 'listed', name: 'Listed Habitat', createdAt: '2024-01-01' }] });

      expect(await screen.findByRole('link', { name: /Listed Habitat/ })).toHaveAttribute('href', '/habitats/listed');
      expect(container.querySelector(loadingIndicator)).not.toBeInTheDocument();
    });
  });
});
