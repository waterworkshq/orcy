import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@testing-library/jest-dom/vitest';
import { HealthScoreWidget } from './HealthScoreWidget.js';

const mockHealthGet = vi.fn();

vi.mock('../../api/index.js', () => ({
  api: {
    health: {
      get: (...args: any[]) => mockHealthGet(...args),
    },
  },
}));

vi.mock('lucide-react', () => ({
  Activity: () => <span data-testid="icon-activity">Activity</span>,
  TrendingUp: () => <span data-testid="icon-trending-up">TrendingUp</span>,
  TrendingDown: () => <span data-testid="icon-trending-down">TrendingDown</span>,
  AlertTriangle: () => <span data-testid="icon-alert">AlertTriangle</span>,
  CheckCircle: () => <span data-testid="icon-check">CheckCircle</span>,
  Clock: () => <span data-testid="icon-clock">Clock</span>,
  Users: () => <span data-testid="icon-users">Users</span>,
  Shield: () => <span data-testid="icon-shield">Shield</span>,
}));

const baseHealth = {
  habitatId: 'board-1',
  score: 85,
  grade: 'A',
  dimensions: {
    flow: { score: 90 },
    quality: { score: 80 },
    delivery: { score: 85 },
    capacity: { score: 75 },
    stability: { score: 95 },
  },
  recommendations: ['Consider reducing WIP limits'],
  snapshotAt: '2024-01-01T00:00:00Z',
};

let qc: QueryClient;
function renderWithQC(ui: React.ReactElement) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>{ui}</QueryClientProvider>,
  );
}

describe('HealthScoreWidget', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mockHealthGet.mockResolvedValue(baseHealth);
  });

  afterEach(() => {
    cleanup();
  });

  it('shows loading skeleton while fetching health data', () => {
    mockHealthGet.mockReturnValue(new Promise(() => {}));

    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders grade badge', async () => {
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('A')).toBeTruthy();
    });
  });

  it('returns null when no health data', async () => {
    mockHealthGet.mockResolvedValue(null as any);

    const { container } = renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(container.innerHTML).toBe('');
    });
  });

  it('expands detail panel on click', async () => {
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('85')).toBeTruthy();
    });

    fireEvent.click(screen.getByTitle('Board Health Score'));

    await waitFor(() => {
      expect(screen.getByText('Board Health')).toBeTruthy();
    });
  });

  it('shows recommendations when expanded', async () => {
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('85')).toBeTruthy();
    });

    fireEvent.click(screen.getByTitle('Board Health Score'));

    await waitFor(() => {
      expect(screen.getByText('Recommendations')).toBeTruthy();
      expect(screen.getByText('Consider reducing WIP limits')).toBeTruthy();
    });
  });

  it('shows dimensions when expanded', async () => {
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('85')).toBeTruthy();
    });

    fireEvent.click(screen.getByTitle('Board Health Score'));

    await waitFor(() => {
      expect(screen.getByText('Flow')).toBeTruthy();
      expect(screen.getByText('Quality')).toBeTruthy();
    });
  });

  it('renders low score with alert icon', async () => {
    mockHealthGet.mockResolvedValue({
      ...baseHealth,
      score: 25,
      grade: 'F',
    });

    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('25')).toBeTruthy();
      expect(screen.getByTestId('icon-alert')).toBeTruthy();
    });
  });

  it('renders medium score with trending down icon', async () => {
    mockHealthGet.mockResolvedValue({
      ...baseHealth,
      score: 55,
      grade: 'C',
    });

    renderWithQC(<HealthScoreWidget habitatId="board-1" />);

    await waitFor(() => {
      expect(screen.getByText('55')).toBeTruthy();
      expect(screen.getByTestId('icon-trending-down')).toBeTruthy();
    });
  });

  it('shows a stale-refresh alert beside the retained score when a later refresh fails, Retry disabled while fetching, expand still works', async () => {
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    expect(await screen.findByText('85')).toBeTruthy();
    mockHealthGet.mockRejectedValueOnce(new Error('refresh failed'));
    await qc.invalidateQueries({ queryKey: qc.getQueryCache().getAll()[0]!.queryKey });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh health score. Showing last loaded score; it may be out of date.');
    expect(screen.getByText('85')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Board Health Score'));
    expect(await screen.findByText('Board Health')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Board Health Score'));
    const retry = screen.getByRole('button', { name: 'Retry health score' });
    let rejectRetry!: (e: unknown) => void;
    mockHealthGet.mockReturnValueOnce(new Promise((_, rej) => { rejectRetry = rej; }));
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    (retry as HTMLButtonElement).click();
    expect(mockHealthGet).toHaveBeenCalledTimes(3);
    rejectRetry(new Error('retry failed'));
    await waitFor(() => expect(retry).not.toBeDisabled());
    expect(screen.getByRole('alert')).toBeInTheDocument();
    mockHealthGet.mockResolvedValueOnce({ ...baseHealth, score: 90 });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(await screen.findByText('90')).toBeTruthy();
  });

  it('does not label a successful null health result as stale after a failed refresh', async () => {
    mockHealthGet.mockResolvedValueOnce(null as any);
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    await waitFor(() => { expect(mockHealthGet).toHaveBeenCalledTimes(1); });
    mockHealthGet.mockRejectedValueOnce(new Error('refresh failed'));
    await qc.invalidateQueries({ queryKey: qc.getQueryCache().getAll()[0]!.queryKey });
    await waitFor(() => expect(qc.getQueryCache().getAll()[0]?.state.status).toBe('error'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry health score' })).not.toBeInTheDocument();
  });

  it('disables the first-read unavailable Retry while its retry fetch is pending (no duplicate request) and re-enables after it fails, without a stale label', async () => {
    mockHealthGet.mockRejectedValueOnce(new Error('network down'));
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    const retry = await screen.findByRole('button', { name: /Health unavailable/ });
    let rejectRetry!: (e: unknown) => void;
    mockHealthGet.mockReturnValueOnce(new Promise((_, rej) => { rejectRetry = rej; }));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: /Health unavailable/ })).toBeDisabled());
    (screen.getByRole('button', { name: /Health unavailable/ }) as HTMLButtonElement).click();
    expect(mockHealthGet).toHaveBeenCalledTimes(2);
    rejectRetry(new Error('retry failed'));
    await waitFor(() => expect(screen.getByRole('button', { name: /Health unavailable/ })).not.toBeDisabled());
    expect(screen.getByRole('button', { name: /Health unavailable/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry health score' })).not.toBeInTheDocument();
  });

  it('clears the latched unavailable state when a retry succeeds with null health', async () => {
    mockHealthGet.mockRejectedValueOnce(new Error('network down'));
    const { rerender } = renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    const retry = await screen.findByRole('button', { name: /Health unavailable/ });
    mockHealthGet.mockResolvedValueOnce(null as any);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Health unavailable/ })).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('resets the latched unavailable state when habitatId changes', async () => {
    mockHealthGet.mockRejectedValueOnce(new Error('network down'));
    const { rerender } = renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    expect(await screen.findByRole('button', { name: /Health unavailable/ })).toBeInTheDocument();
    mockHealthGet.mockReturnValue(new Promise(() => {}));
    rerender(<QueryClientProvider client={qc}><HealthScoreWidget habitatId="board-2" /></QueryClientProvider>);
    expect(screen.queryByRole('button', { name: /Health unavailable/ })).not.toBeInTheDocument();
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('does not leak an in-flight first-read retry into the next habitat after a habitatId change', async () => {
    mockHealthGet.mockRejectedValueOnce(new Error('network down'));
    const { rerender } = renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    const retry = await screen.findByRole('button', { name: /Health unavailable/ });
    mockHealthGet.mockReturnValue(new Promise(() => {}));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: /Health unavailable/ })).toBeDisabled());
    rerender(<QueryClientProvider client={qc}><HealthScoreWidget habitatId="board-2" /></QueryClientProvider>);
    expect(screen.queryByRole('button', { name: /Health unavailable/ })).not.toBeInTheDocument();
    expect(document.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('shows an unavailable control on read failure and retries on click', async () => {
    mockHealthGet.mockRejectedValueOnce(new Error('network down'));
    renderWithQC(<HealthScoreWidget habitatId="board-1" />);
    const retry = await screen.findByRole('button', { name: /Health unavailable/ });
    expect(retry).toHaveAttribute('title', 'Board Health Score unavailable');
    fireEvent.click(retry);
    expect(await screen.findByText('85')).toBeTruthy();
    expect(mockHealthGet).toHaveBeenCalledTimes(2);
  });
});
