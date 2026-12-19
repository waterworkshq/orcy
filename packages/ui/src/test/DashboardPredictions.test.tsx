import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../App.js';
import type { BurndownResponse, DashboardStats, PredictionResponse } from '../types/index.js';

const habitatId = '11111111-1111-4111-8111-111111111111';
const predictionsPath = `/api/habitats/${habitatId}/predictions`;
const burndownPath = `/api/habitats/${habitatId}/burndown`;
const predictions: PredictionResponse = {
  velocity: { days7: 7, days14: 28, days30: 30, perAgent: {} },
  estimates: [], forecasts: [], atRiskTasks: [],
};
const burndown: BurndownResponse = {
  data: [], startDate: '2026-11-20', endDate: '2026-11-26', totalTasks: 10,
  completedTasks: 7, remainingTasks: 3, averageDailyVelocity: 2, estimatedCompletionDate: null,
};
const stats: DashboardStats = {
  throughput: [{ date: '2026-11-20', count: 7 }],
  cycleTime: [], rejectionRate: [], agentLeaderboard: [],
  unresolvedReviewDecisions: 0,
  taskByPriority: { critical: 0, high: 0, medium: 0, low: 3 },
  taskByStatus: { pending: 0, claimed: 0, in_progress: 3, submitted: 0, done: 7 },
  wipHealth: [],
  webhookStats: { total: 0, success: 0, failed: 0, pending: 0, successRate: 0 },
  summary: { totalTasksCompleted: 7, totalTasksInProgress: 3, averageCycleTimeMinutes: 0, overallRejectionRate: 0, activeAgents: 0 },
};

function mountDashboard(path: string, respond?: (url: URL) => Response | Promise<Response> | undefined) {
  const requests: string[] = [];
  window.history.replaceState(null, '', path);
  localStorage.setItem('orcy_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, window.location.origin);
    requests.push(url.pathname + url.search);
    const response = respond?.(url);
    if (response) return response;
    if (url.pathname === '/api/dashboard') return Response.json(stats);
    if (url.pathname === predictionsPath) return Response.json(predictions);
    if (url.pathname === burndownPath) return Response.json(burndown);
    if (url.pathname.endsWith('/cumulative-flow')) return Response.json({ columns: [], data: [], warnings: [] });
    if (url.pathname.endsWith('/bottlenecks')) return Response.json({ bottlenecks: [], warnings: [] });
    if (url.pathname === '/api/agents') return Response.json({ agents: [] });
    return Response.json({ error: 'Not found' }, { status: 404 });
  }));
  render(<App />);
  return requests;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('offers retry when a previously loaded period fails to refresh', async () => {
  const now = vi.spyOn(Date, 'now');
  let attempts = 0;
  let finishRetry!: (response: Response) => void;
  const retryResponse = new Promise<Response>((resolve) => { finishRetry = resolve; });
  const requests = mountDashboard(`/dashboard?habitatId=${habitatId}&period=7d`, (url) => {
    if (url.pathname !== burndownPath || url.searchParams.get('days') !== '7') return;
    if (++attempts === 2) return Response.json({ error: 'Rate limited' }, { status: 429 });
    if (attempts > 2) return retryResponse;
  });

  expect(await screen.findByText('2.0/day')).toBeVisible();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '90d' } });
  expect(await screen.findByText('In last 90d · matches throughput')).toBeVisible();
  expect(await screen.findByText('Remaining Tasks')).toBeVisible();

  now.mockReturnValue(Date.now() + 6 * 60 * 1000);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '7d' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load predictive analytics.');
  expect(screen.getByText('In last 7d · matches throughput')).toBeVisible();
  expect(screen.queryByText('Remaining Tasks')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Retry predictive analytics' }));
  expect(await screen.findByText('Loading predictive analytics...')).toBeVisible();
  finishRetry(Response.json({ ...burndown, remainingTasks: 4 }));
  const remaining = await screen.findByText('Remaining Tasks');
  expect(within(remaining.parentElement!).getByText('4')).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(requests.filter((request) => request === `${burndownPath}?days=7`)).toHaveLength(3);
  expect(requests.filter((request) => request === predictionsPath)).toHaveLength(1);
});

it.each([
  ['predictions', predictionsPath],
  ['burndown', burndownPath],
])('recovers from a failed %s request while keeping primary stats usable', async (failedRead, failedPath) => {
  let attempts = 0;
  let finishRetry!: (response: Response) => void;
  const retryResponse = new Promise<Response>((resolve) => { finishRetry = resolve; });
  const requests = mountDashboard(`/dashboard?habitatId=${habitatId}&period=7d`, (url) => {
    if (url.pathname !== failedPath) return;
    if (++attempts === 1) return Response.json({ error: 'Rate limited' }, { status: 429 });
    return retryResponse;
  });

  const cardTitle = await screen.findByText('Completion Events');
  expect(within(cardTitle.parentElement!).getByText('7')).toBeVisible();
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not load predictive analytics/i);
  expect(screen.queryByText('Daily Velocity')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Retry predictive analytics' }));
  expect(await screen.findByText('Loading predictive analytics...')).toBeVisible();
  expect(cardTitle).toBeVisible();
  finishRetry(Response.json(failedRead === 'predictions' ? predictions : burndown));

  expect(await screen.findByText('2.0/day')).toBeVisible();
  expect(screen.getByText('Remaining Tasks')).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(requests.filter((request) => request.startsWith('/api/dashboard'))).toEqual([
    `/api/dashboard?habitatId=${habitatId}&period=7d`,
  ]);
  expect(requests.filter((request) => request === predictionsPath)).toHaveLength(failedRead === 'predictions' ? 2 : 1);
  expect(requests.filter((request) => request === `${burndownPath}?days=7`)).toHaveLength(failedRead === 'burndown' ? 2 : 1);
});

it('shows scoped loading after primary stats and uses the selected period for burndown', async () => {
  let finishBurndown!: (response: Response) => void;
  const delayedBurndown = new Promise<Response>((resolve) => { finishBurndown = resolve; });
  const requests = mountDashboard(`/dashboard?habitatId=${habitatId}`, (url) => {
    if (url.pathname === burndownPath && url.searchParams.get('days') === '30') return delayedBurndown;
  });

  expect(await screen.findByText('In last 30d · matches throughput')).toBeVisible();
  expect(screen.getByText('Loading predictive analytics...')).toBeVisible();
  expect(screen.queryByText('Daily Velocity')).not.toBeInTheDocument();
  finishBurndown(Response.json(burndown));
  expect(await screen.findByText('2.0/day')).toBeVisible();

  fireEvent.change(screen.getByRole('combobox'), { target: { value: '90d' } });
  expect(await screen.findByText('In last 90d · matches throughput')).toBeVisible();
  expect(await screen.findByText('Remaining Tasks')).toBeVisible();
  expect(requests.filter((request) => request.startsWith(burndownPath))).toEqual([
    `${burndownPath}?days=30`, `${burndownPath}?days=90`,
  ]);
  expect(requests.filter((request) => request === predictionsPath)).toHaveLength(1);
});

it.each([
  ['/dashboard', '30d'],
  ['/dashboard?habitatId=bad&period=7d', '7d'],
])('shows unscoped stats without predictive requests or feedback from %s', async (path, period) => {
  const requests = mountDashboard(path);
  if (path.includes('habitatId')) {
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid Habitat ID');
    expect(requests.some((request) => request.startsWith('/api/dashboard'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'View all Habitats' }));
  }
  expect(await screen.findByText(`In last ${period} · matches throughput`)).toBeVisible();
  expect(requests.filter((request) => request.startsWith('/api/dashboard'))).toEqual([`/api/dashboard?period=${period}`]);
  expect(requests.some((request) => /\/(predictions|burndown)(\?|$)/.test(request))).toBe(false);
  expect(screen.queryByText('Predictive Analytics')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

async function etaCard(override: Partial<BurndownResponse>) {
  mountDashboard(`/dashboard?habitatId=${habitatId}&period=7d`, (url) =>
    url.pathname === burndownPath ? Response.json({ ...burndown, ...override }) : undefined);
  return within((await screen.findByText('Est. Completion')).parentElement!);
}

it('est. completion says an estimate needs a completion in the period when work remains and there is no date', async () => {
  const card = await etaCard({ averageDailyVelocity: 0 });
  expect(card.getByText('No estimate yet')).toBeVisible();
  expect(card.getByText(/needs a completion in this period/i)).toBeVisible();
  expect(card.queryByText('N/A')).not.toBeInTheDocument();
});

it('est. completion says the work is complete when no work remains', async () => {
  const card = await etaCard({ remainingTasks: 0, estimatedCompletionDate: '2026-11-26T00:00:00.000Z' });
  expect(card.getByText('Work complete')).toBeVisible();
});

it('est. completion shows the date and velocity subtitle when a date is given', async () => {
  const card = await etaCard({ estimatedCompletionDate: '2026-12-01T00:00:00.000Z' });
  const expected = new Date('2026-12-01T00:00:00.000Z')
    .toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    .replace(/\s+/g, ' ')
    .trim();
  expect(card.getByText(expected)).toBeVisible();
  expect(card.getByText('at 2/day velocity')).toBeVisible();
});
