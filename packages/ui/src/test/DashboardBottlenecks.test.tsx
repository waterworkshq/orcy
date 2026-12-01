/**
 * Mounted Dashboard regression for #388.
 *
 * The real `DashboardPage` drives `useBottlenecks`, which receives the exact
 * `GET /habitats/:habitatId/bottlenecks` wrapper and item shape pinned by
 * `packages/api/src/test/boardBottlenecksWire.test.ts`. This test feeds that
 * same committed fixture through the mounted UI boundary (fetch JSON is not
 * re-wrapped) for a populated and an empty Habitat, and keeps the surrounding
 * Dashboard usable.
 */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DashboardPage } from '../pages/DashboardPage.js';
import type { BottleneckResponse } from '../types/index.js';

const habitatId = '33333333-3333-4333-8333-333333333333';
const doingColumnId = '44444444-4444-4444-8444-444444444444';
const generatedAt = '2026-06-05T12:00:00.000Z';

interface BottleneckFixtureFile {
  populated: BottleneckResponse;
  empty: BottleneckResponse;
}

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../api/src/test/fixtures/bottleneckResponses.json'), 'utf8'),
) as BottleneckFixtureFile;

/** Put concrete identifiers into the same fixture the API contract test validates against the served route. */
function materialize(response: BottleneckResponse): BottleneckResponse {
  return JSON.parse(
    JSON.stringify(response)
      .replaceAll('__HABITAT_ID__', habitatId)
      .replaceAll('__COLUMN_ID__', doingColumnId)
      .replaceAll('__GENERATED_AT__', generatedAt),
  ) as BottleneckResponse;
}

const dashboard = {
  throughput: [{ date: '2026-06-03', count: 2 }],
  cycleTime: [],
  rejectionRate: [],
  agentLeaderboard: [],
  taskByPriority: [],
  taskByStatus: [],
  wipHealth: [],
  webhookStats: { total: 0, success: 0, failed: 0, pending: 0, successRate: 0 },
  summary: {
    totalTasksCompleted: 2,
    totalTasksInProgress: 2,
    averageCycleTimeMinutes: 0,
    overallRejectionRate: 0,
    activeAgents: 0,
  },
};

const cumulativeFlow = {
  habitatId,
  days: 30,
  generatedAt,
  columns: [{ columnId: doingColumnId, name: 'Doing', order: 1 }],
  data: [{ date: '2026-06-05', countsByColumn: { [doingColumnId]: 2 }, countsByStatus: { in_progress: 2 } }],
  warnings: [],
};

const predictions = {
  velocity: { days7: 0, days14: 0, days30: 0, perAgent: {} },
  estimates: [],
  forecasts: [],
  atRiskTasks: [],
};

const burndown = {
  data: [],
  remainingTasks: 0,
  totalTasks: 0,
  averageDailyVelocity: 0,
  estimatedCompletionDate: null,
};

function mountWithServedBottlenecks(bottlenecks: BottleneckResponse) {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://local.test');
      requested.push(url.pathname + url.search);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-token');
      if (url.pathname === '/api/dashboard') return Response.json(dashboard);
      if (url.pathname === `/api/habitats/${habitatId}/bottlenecks`) return Response.json(bottlenecks);
      if (url.pathname === `/api/habitats/${habitatId}/cumulative-flow`) return Response.json(cumulativeFlow);
      if (url.pathname === `/api/habitats/${habitatId}/predictions`) return Response.json(predictions);
      if (url.pathname === `/api/habitats/${habitatId}/burndown`) return Response.json(burndown);
      return new Response('{}', { status: 404 });
    }),
  );
  localStorage.setItem('orcy_token', 'synthetic-token');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/dashboard?habitatId=${habitatId}&period=30d`]}>
        <DashboardPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return requested;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('renders the served bottleneck wrapper on the mounted Habitat Dashboard', async () => {
  const requested = mountWithServedBottlenecks(materialize(fixture.populated));

  expect(await screen.findByText('Cumulative Flow')).toBeInTheDocument();
  expect(await screen.findByText('Doing has 2 missions against a WIP limit of 1.')).toBeInTheDocument();
  expect(
    screen.getByText('Finish or unblock existing work before pulling more missions into this column.'),
  ).toBeInTheDocument();
  expect(screen.getByText('high')).toBeInTheDocument();
  expect(screen.getByText(/Column Todo has fewer than 3 completed dwell samples/)).toBeInTheDocument();
  expect(screen.getByText('Completion Events')).toBeInTheDocument();
  expect(requested).toEqual(
    expect.arrayContaining([`/api/habitats/${habitatId}/bottlenecks?days=30`, `/api/habitats/${habitatId}/cumulative-flow?days=30`]),
  );
});

it('keeps the mounted Dashboard usable when the served bottleneck array is empty', async () => {
  mountWithServedBottlenecks(materialize(fixture.empty));

  expect(await screen.findByText('No bottleneck findings in this window.')).toBeInTheDocument();
  expect(screen.queryByText('Doing has 2 missions against a WIP limit of 1.')).not.toBeInTheDocument();
  expect(screen.getByText('Completion Events')).toBeInTheDocument();
});
