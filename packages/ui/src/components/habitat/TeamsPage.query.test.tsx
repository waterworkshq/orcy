import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { onlineManager, timeoutManager } from '@tanstack/react-query';
import App from '../../App.js';

/** Matches TanStack Query's default first retry delay (`Math.min(1000 * 2 ** 0, 30000)`). */
const QUERY_RETRY_DELAY_MS = 1000;

/**
 * Capture at most one armed TanStack Query 1 s retry sleep on `timeoutManager`
 * while keeping global timers, `QueryCache`, and `notifyManager` untouched.
 * Call `arm()` only when the intended failure is returned/rejected; the first
 * captured 1 s timer immediately disarms so unrelated or concurrent delays
 * always delegate straight through.
 */
function captureQueryRetryTimers() {
  let armed = false;
  let nextId = -1;
  let pending: { callback: (_: void) => void; id: number; cancelled: boolean } | null = null;
  const originalSetTimeout = timeoutManager.setTimeout.bind(timeoutManager);
  const originalClearTimeout = timeoutManager.clearTimeout.bind(timeoutManager);
  const setSpy = vi.spyOn(timeoutManager, 'setTimeout').mockImplementation((callback, delay) => {
    if (!armed || delay !== QUERY_RETRY_DELAY_MS) return originalSetTimeout(callback, delay);
    armed = false;
    pending = { callback, id: nextId--, cancelled: false };
    return pending.id;
  });
  const clearSpy = vi.spyOn(timeoutManager, 'clearTimeout').mockImplementation((timeoutId) => {
    if (pending && pending.id === timeoutId) { pending.cancelled = true; return; }
    originalClearTimeout(timeoutId);
  });
  return {
    arm: () => { armed = true; },
    releaseNext: async (beforeRelease: () => void) => {
      await waitFor(() => expect(pending).not.toBeNull());
      const entry = pending!;
      pending = null;
      expect(armed).toBe(false);
      expect(entry.cancelled).toBe(false);
      beforeRelease();
      entry.callback(undefined);
    },
    restore: (assertDrained = false) => {
      const leftover = pending;
      const stillArmed = armed;
      pending = null;
      armed = false;
      clearSpy.mockRestore();
      setSpy.mockRestore();
      if (assertDrained) {
        expect(stillArmed).toBe(false);
        expect(leftover).toBeNull();
      } else if (leftover) {
        leftover.cancelled = true;
      }
    },
  };
}

function makeToken(username: string): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ sub: `user-${username}`, username }));
  return `${header}.${payload}.sig`;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountTeamsRoute(token = makeToken('alice')) {
  localStorage.setItem('orcy_token', token);
  window.history.pushState({}, '', '/teams');
  return render(<App />);
}

describe('TeamsPage mounted route query feedback', () => {
  beforeEach(() => {
    localStorage.clear();
    onlineManager.setOnline(true);
    window.history.pushState({}, '', '/teams');
  });

  afterEach(() => {
    cleanup();
    onlineManager.setOnline(true);
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('distinguishes organization 500 failure from empty state, preserves New Organization, and recovers on retry', async () => {
    let failOrgs = true;
    let orgAttempts = 0;
    const retries = captureQueryRetryTimers();
    let completed = false;
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input);
          if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
          if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
          if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
          if (url === '/api/organizations') {
            orgAttempts++;
            if (failOrgs) {
              if (orgAttempts === 1) retries.arm();
              return Promise.resolve(json({ error: 'Orgs service down' }, 500));
            }
            return Promise.resolve(
              json({
                organizations: [
                  { id: 'org-1', name: 'Acme Corp', slug: 'acme-corp', createdAt: '2024-01-01T00:00:00Z' },
                ],
              }),
            );
          }
          return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
        }),
      );

      mountTeamsRoute();
      await retries.releaseNext(() => {
        expect(orgAttempts).toBe(1);
        expect(screen.queryByRole('button', { name: /retry organizations/i })).toBeNull();
        expect(screen.queryByRole('alert')).toBeNull();
      });

      const retryBtn = await screen.findByRole('button', { name: /retry organizations/i }, { timeout: 4000 });
      expect(orgAttempts).toBe(2);
      expect(screen.getByRole('alert')).toHaveTextContent(/organizations/i);
      expect(screen.getByRole('alert')).toHaveTextContent(/Orgs service down/);
      expect(screen.queryByText('No organizations yet.')).toBeNull();
      expect(screen.getByRole('button', { name: /New Organization/i })).toBeInTheDocument();

      failOrgs = false;
      fireEvent.click(retryBtn);

      expect(await screen.findByText('Acme Corp')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      completed = true;
    } finally {
      retries.restore(completed);
    }
  });

  it('distinguishes initial paused offline state from empty organizations and loads when back online', async () => {
    onlineManager.setOnline(false);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
        if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations') {
          return Promise.resolve(
            json({
              organizations: [
                { id: 'org-1', name: 'Online Corp', slug: 'online-corp', createdAt: '2024-01-01T00:00:00Z' },
              ],
            }),
          );
        }
        return Promise.resolve(json({}, 200));
      }),
    );

    mountTeamsRoute();

    expect(await screen.findByText(/waiting for connectivity to load organizations/i)).toBeInTheDocument();
    expect(screen.queryByText('No organizations yet.')).toBeNull();

    act(() => {
      onlineManager.setOnline(true);
    });

    expect(await screen.findByText('Online Corp')).toBeInTheDocument();
  });

  it('distinguishes paused refresh of a cached empty organization list from a current empty result', async () => {
    localStorage.setItem('orcy_onboarding_completed', 'true');
    let orgsResponse: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
        if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations') return Promise.resolve(json({ organizations: orgsResponse }));
        return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
      }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mountTeamsRoute();
      expect(await screen.findByText('No organizations yet.')).toBeInTheDocument();

      // Leave /teams, let cache go stale, go offline, then return to /teams
      fireEvent.click(screen.getByTestId('top-nav-echo-base'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
      });
      onlineManager.setOnline(false);
      orgsResponse = [
        { id: 'org-1', name: 'Refreshed Org', slug: 'refreshed-org', createdAt: '2024-01-01T00:00:00Z' },
      ];
      fireEvent.click(await screen.findByRole('link', { name: /teams/i }));

      expect(await screen.findByText(/waiting for connectivity to load organizations/i)).toBeInTheDocument();
      expect(screen.queryByText('No organizations yet.')).toBeNull();

      act(() => {
        onlineManager.setOnline(true);
      });
      expect(await screen.findByText('Refreshed Org')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains true-empty organizations, teams, and members views on 200 empty responses', async () => {
    let orgsResponse: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/organizations') return Promise.resolve(json({ organizations: orgsResponse }));
        if (url === '/api/organizations/org-1/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations/org-2/teams') {
          return Promise.resolve(
            json({
              teams: [
                {
                  id: 'team-2',
                  organizationId: 'org-2',
                  name: 'Empty Team',
                  slug: 'empty-team',
                  createdAt: '2024-01-01T00:00:00Z',
                },
              ],
            }),
          );
        }
        if (url === '/api/teams/team-2/members') return Promise.resolve(json({ members: [] }));
        return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
      }),
    );

    mountTeamsRoute();

    expect(await screen.findByText('No organizations yet.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();

    orgsResponse = [
      { id: 'org-1', name: 'Empty Org', slug: 'empty-org', createdAt: '2024-01-01T00:00:00Z' },
      { id: 'org-2', name: 'Org With Empty Team', slug: 'org-two', createdAt: '2024-01-01T00:00:00Z' },
    ];
    mountTeamsRoute();

    fireEvent.click(await screen.findByText('Empty Org'));
    expect(await screen.findByText('No teams yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add Team/i })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByText('Org With Empty Team'));
    fireEvent.click(await screen.findByText('Empty Team'));
    expect(await screen.findByText('No members yet.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('distinguishes teams loading and transport failure from empty, keeps siblings working, and recovers on retry', async () => {
    const team1Pending = deferred<Response>();
    let failOrg1Teams = true;
    let useDeferredForOrg1 = true;
    let org1TeamAttempts = 0;
    const retries = captureQueryRetryTimers();
    let completed = false;
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input);
          if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
          if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
          if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
          if (url === '/api/organizations') {
            return Promise.resolve(
              json({
                organizations: [
                  { id: 'org-1', name: 'Alpha Org', slug: 'alpha', createdAt: '2024-01-01T00:00:00Z' },
                  { id: 'org-2', name: 'Beta Org', slug: 'beta', createdAt: '2024-01-01T00:00:00Z' },
                ],
              }),
            );
          }
          if (url === '/api/organizations/org-1/teams') {
            org1TeamAttempts++;
            if (useDeferredForOrg1) return team1Pending.promise;
            if (failOrg1Teams) {
              if (org1TeamAttempts === 3) retries.arm();
              return Promise.reject(new TypeError('Failed to fetch'));
            }
            return Promise.resolve(
              json({
                teams: [
                  {
                    id: 'team-1',
                    organizationId: 'org-1',
                    name: 'Core Platform',
                    slug: 'core-platform',
                    createdAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          if (url === '/api/organizations/org-2/teams') {
            return Promise.resolve(
              json({
                teams: [
                  {
                    id: 'team-2',
                    organizationId: 'org-2',
                    name: 'Beta Squad',
                    slug: 'beta-squad',
                    createdAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
        }),
      );

      mountTeamsRoute();
      fireEvent.click(await screen.findByText('Alpha Org'));

      expect(screen.getByText(/loading teams/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Add Team/i })).toBeNull();

      useDeferredForOrg1 = false;
      await act(async () => {
        retries.arm();
        team1Pending.reject(new TypeError('Failed to fetch'));
      });
      await retries.releaseNext(() => {
        expect(org1TeamAttempts).toBe(1);
        expect(screen.queryByRole('button', { name: /retry teams/i })).toBeNull();
      });

      const retryTeams = await screen.findByRole('button', { name: /retry teams/i }, { timeout: 4000 });
      expect(org1TeamAttempts).toBe(2);
      expect(screen.getByRole('alert')).toHaveTextContent(/teams/i);
      expect(screen.getByRole('alert')).toHaveTextContent(/Failed to fetch/);
      expect(screen.queryByText('No teams yet.')).toBeNull();
      expect(screen.queryByRole('button', { name: /Add Team/i })).toBeNull();

      // Sibling org remains clickable and loads its teams cleanly
      fireEvent.click(screen.getByText('Beta Org'));
      expect(await screen.findByText('Beta Squad')).toBeInTheDocument();

      // Switching back to Alpha Org still shows distinct error and can retry to recover
      fireEvent.click(screen.getByText('Alpha Org'));
      await retries.releaseNext(() => {
        expect(org1TeamAttempts).toBe(3);
        expect(screen.queryByRole('button', { name: /retry teams/i })).toBeNull();
      });
      const retryBack = await screen.findByRole('button', { name: /retry teams/i }, { timeout: 4000 });
      expect(org1TeamAttempts).toBe(4);
      failOrg1Teams = false;
      fireEvent.click(retryBack);

      expect(await screen.findByText('Core Platform')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(retryTeams).not.toBeInTheDocument();
      completed = true;
    } finally {
      retries.restore(completed);
    }
  });

  it('distinguishes members loading and 500 failure from empty, keeps siblings working, and recovers on retry', async () => {
    const membersPending = deferred<Response>();
    let useDeferredMembers = true;
    let failTeam1Members = true;
    let team1MemberAttempts = 0;
    const retries = captureQueryRetryTimers();
    let completed = false;
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input);
          if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
          if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
          if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
          if (url === '/api/organizations') {
            return Promise.resolve(
              json({
                organizations: [
                  { id: 'org-1', name: 'Acme Corp', slug: 'acme', createdAt: '2024-01-01T00:00:00Z' },
                ],
              }),
            );
          }
          if (url === '/api/organizations/org-1/teams') {
            return Promise.resolve(
              json({
                teams: [
                  {
                    id: 'team-1',
                    organizationId: 'org-1',
                    name: 'Engineering',
                    slug: 'engineering',
                    createdAt: '2024-01-01T00:00:00Z',
                  },
                  {
                    id: 'team-2',
                    organizationId: 'org-1',
                    name: 'Design',
                    slug: 'design',
                    createdAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          if (url === '/api/teams/team-1/members') {
            team1MemberAttempts++;
            if (useDeferredMembers) return membersPending.promise;
            if (failTeam1Members) {
              if (team1MemberAttempts === 3) retries.arm();
              return Promise.resolve(json({ error: 'Members backend unavailable' }, 500));
            }
            return Promise.resolve(
              json({
                members: [
                  {
                    id: 'mem-1',
                    teamId: 'team-1',
                    userId: 'alice-uuid',
                    role: 'owner',
                    joinedAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          if (url === '/api/teams/team-2/members') {
            return Promise.resolve(
              json({
                members: [
                  {
                    id: 'mem-2',
                    teamId: 'team-2',
                    userId: 'bob-uuid',
                    role: 'admin',
                    joinedAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
        }),
      );

      mountTeamsRoute();
      fireEvent.click(await screen.findByText('Acme Corp'));
      fireEvent.click(await screen.findByText('Engineering'));

      expect(screen.getByText(/loading members/i)).toBeInTheDocument();
      expect(screen.queryByText('No members yet.')).toBeNull();

      useDeferredMembers = false;
      await act(async () => {
        retries.arm();
        membersPending.resolve(json({ error: 'Members backend unavailable' }, 500));
      });
      await retries.releaseNext(() => {
        expect(team1MemberAttempts).toBe(1);
        expect(screen.queryByRole('button', { name: /retry members/i })).toBeNull();
      });

      await screen.findByRole('button', { name: /retry members/i }, { timeout: 4000 });
      expect(team1MemberAttempts).toBe(2);
      expect(screen.getByRole('alert')).toHaveTextContent(/members/i);
      expect(screen.getByRole('alert')).toHaveTextContent(/Members backend unavailable/);
      expect(screen.queryByText('No members yet.')).toBeNull();

      // Working sibling team loads its members cleanly
      fireEvent.click(screen.getByText('Design'));
      expect(await screen.findByText('bob-uuid')).toBeInTheDocument();

      // Switch back to Engineering and retry
      fireEvent.click(screen.getByText('Engineering'));
      await retries.releaseNext(() => {
        expect(team1MemberAttempts).toBe(3);
        expect(screen.queryByRole('button', { name: /retry members/i })).toBeNull();
      });
      const retryMembers = await screen.findByRole('button', { name: /retry members/i }, { timeout: 4000 });
      expect(team1MemberAttempts).toBe(4);
      failTeam1Members = false;
      fireEvent.click(retryMembers);

      expect(await screen.findByText('alice-uuid')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      completed = true;
    } finally {
      retries.restore(completed);
    }
  });

  it('honestly reports background refresh failures while preserving retained data and hierarchical selection', async () => {
    let failOrgs = false;
    let failTeams = false;
    let failMembers = false;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
        if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations') {
          if (failOrgs) return Promise.resolve(json({ error: 'Orgs refresh failed' }, 500));
          return Promise.resolve(
            json({
              organizations: [
                { id: 'org-1', name: 'Acme Corp', slug: 'acme', createdAt: '2024-01-01T00:00:00Z' },
              ],
            }),
          );
        }
        if (url === '/api/organizations/org-1/teams') {
          if (failTeams) return Promise.resolve(json({ error: 'Teams refresh failed' }, 500));
          return Promise.resolve(
            json({
              teams: [
                {
                  id: 'team-1',
                  organizationId: 'org-1',
                  name: 'Engineering',
                  slug: 'engineering',
                  createdAt: '2024-01-01T00:00:00Z',
                },
              ],
            }),
          );
        }
        if (url === '/api/teams/team-1/members') {
          if (failMembers) return Promise.resolve(json({ error: 'Members refresh failed' }, 500));
          return Promise.resolve(
            json({
              members: [
                {
                  id: 'mem-1',
                  teamId: 'team-1',
                  userId: 'retained-user',
                  role: 'owner',
                  joinedAt: '2024-01-01T00:00:00Z',
                },
              ],
            }),
          );
        }
        return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
      }),
    );

    localStorage.setItem('orcy_onboarding_completed', 'true');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mountTeamsRoute();

      fireEvent.click(await screen.findByText('Acme Corp'));
      fireEvent.click(await screen.findByText('Engineering'));
      expect(await screen.findByText('retained-user')).toBeInTheDocument();

      // Advance past 5m staleTime and trigger background failures via navigation back to /teams
      failOrgs = true;
      failTeams = true;
      failMembers = true;

      fireEvent.click(screen.getByTestId('top-nav-echo-base'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
      });
      const teamsLink = await screen.findByRole('link', { name: /teams/i });
      fireEvent.click(teamsLink);

      // Retained org list is visible alongside honest background-refresh failure
      expect(await screen.findByText('Acme Corp')).toBeInTheDocument();
      const orgAlert = await screen.findByRole('alert', {}, { timeout: 4000 });
      expect(orgAlert).toHaveTextContent(/showing cached organizations/i);
      expect(orgAlert).toHaveTextContent(/Orgs refresh failed/);

      failOrgs = false;
      fireEvent.click(screen.getByRole('button', { name: /retry organizations/i }));
      await waitFor(() => expect(screen.queryByText(/showing cached organizations/i)).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows error and retry instead of empty text if a refresh of an empty cache fails', async () => {
    localStorage.setItem('orcy_onboarding_completed', 'true');
    let failOrgs = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
        if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations') {
          if (failOrgs) return Promise.resolve(json({ error: 'Orgs refresh unavailable' }, 500));
          return Promise.resolve(json({ organizations: [] }));
        }
        return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
      }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mountTeamsRoute();
      expect(await screen.findByText('No organizations yet.')).toBeInTheDocument();

      failOrgs = true;
      fireEvent.click(screen.getByTestId('top-nav-echo-base'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
      });
      fireEvent.click(await screen.findByRole('link', { name: /teams/i }));

      await screen.findByRole('button', { name: /retry organizations/i }, { timeout: 4000 });
      expect(screen.getByRole('alert')).toHaveTextContent(/could not refresh organizations/i);
      expect(screen.queryByText('No organizations yet.')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows retained teams and members honestly with selection preserved when their background refreshes fail', async () => {
    let failOrgs = false;
    let failTeams = false;
    let failMembers = false;
    let failedMemberAttempts = 0;
    let failedTeamAttempts = 0;
    const retries = captureQueryRetryTimers();
    let completed = false;
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
          if (url === '/api/organizations') {
            if (failOrgs) return Promise.resolve(json({ error: 'Orgs refresh failed' }, 500));
            return Promise.resolve(
              json({
                organizations: [
                  { id: 'org-1', name: 'Acme Corp', slug: 'acme', createdAt: '2024-01-01T00:00:00Z' },
                ],
              }),
            );
          }
          if (url === '/api/organizations/org-1/teams' && method === 'GET') {
            if (failTeams) {
              failedTeamAttempts++;
              if (failedTeamAttempts === 1) retries.arm();
              return Promise.resolve(json({ error: 'Teams refresh failed' }, 500));
            }
            return Promise.resolve(
              json({
                teams: [
                  {
                    id: 'team-1',
                    organizationId: 'org-1',
                    name: 'Engineering',
                    slug: 'engineering',
                    createdAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          if (url === '/api/teams/team-1/members' && method === 'GET') {
            if (failMembers) {
              failedMemberAttempts++;
              if (failedMemberAttempts === 1) retries.arm();
              return Promise.resolve(json({ error: 'Members refresh failed' }, 500));
            }
            return Promise.resolve(
              json({
                members: [
                  {
                    id: 'mem-1',
                    teamId: 'team-1',
                    userId: 'retained-user',
                    role: 'owner',
                    joinedAt: '2024-01-01T00:00:00Z',
                  },
                ],
              }),
            );
          }
          if (url === '/api/teams/team-1/members' && method === 'POST') {
            return Promise.resolve(
              json({
                member: {
                  id: 'mem-2',
                  teamId: 'team-1',
                  userId: 'new-user',
                  role: 'member',
                  joinedAt: '2024-01-02T00:00:00Z',
                },
              }),
            );
          }
          if (url === '/api/organizations/org-1/teams' && method === 'POST') {
            return Promise.resolve(
              json({
                team: {
                  id: 'team-2',
                  organizationId: 'org-1',
                  name: 'QA',
                  slug: 'qa',
                  createdAt: '2024-01-02T00:00:00Z',
                },
              }),
            );
          }
          return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
        }),
      );

      mountTeamsRoute();

      const orgButton = await screen.findByRole('button', { name: 'Acme Corp' });
      fireEvent.click(orgButton);
      const teamButton = await screen.findByRole('button', { name: 'Engineering' });
      fireEvent.click(teamButton);
      expect(await screen.findByText('retained-user')).toBeInTheDocument();

      // Trigger background member refetch via Add Member invalidation while GET /members fails
      failMembers = true;
      fireEvent.click(screen.getByRole('button', { name: /Add Member/i }));
      fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'new-user' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).pop()!);
      await retries.releaseNext(() => {
        expect(failedMemberAttempts).toBe(1);
        expect(screen.queryByRole('button', { name: /retry members/i })).toBeNull();
      });

      const memberRetry = await screen.findByRole('button', { name: /retry members/i }, { timeout: 4000 });
      expect(failedMemberAttempts).toBe(2);
      expect(screen.getByText('retained-user')).toBeInTheDocument();
      expect(screen.getByText(/showing cached members/i)).toBeInTheDocument();
      expect(screen.getByText(/Members refresh failed/)).toBeInTheDocument();
      // Hierarchical selection remains preserved
      expect(screen.getByRole('button', { name: 'Acme Corp' })).toHaveClass('bg-primary');
      expect(screen.getByRole('button', { name: 'Engineering' })).toHaveClass('bg-primary');

      // Also trigger background team refetch via Add Team invalidation while GET /teams fails
      failTeams = true;
      fireEvent.click(screen.getByRole('button', { name: /Add Team/i }));
      fireEvent.change(screen.getByPlaceholderText('Engineering'), { target: { value: 'QA' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Create' }).pop()!);
      await retries.releaseNext(() => {
        expect(failedTeamAttempts).toBe(1);
        expect(screen.queryByRole('button', { name: /retry teams/i })).toBeNull();
      });

      const teamRetry = await screen.findByRole('button', { name: /retry teams/i }, { timeout: 4000 });
      expect(failedTeamAttempts).toBe(2);
      expect(screen.getByRole('button', { name: 'Engineering' })).toHaveClass('bg-primary');
      expect(screen.getByText(/showing cached teams/i)).toBeInTheDocument();
      expect(screen.getByText(/Teams refresh failed/)).toBeInTheDocument();
      // Both distinct retries are visible simultaneously
      expect(memberRetry).toBeInTheDocument();

      // Recover teams only -> members alert stays until members retried
      failTeams = false;
      fireEvent.click(teamRetry);
      await waitFor(() => expect(screen.queryByText(/showing cached teams/i)).toBeNull());
      expect(screen.getByText(/showing cached members/i)).toBeInTheDocument();

      failMembers = false;
      fireEvent.click(screen.getByRole('button', { name: /retry members/i }));
      await waitFor(() => expect(screen.queryByText(/showing cached members/i)).toBeNull());
      completed = true;
    } finally {
      retries.restore(completed);
    }
  });

  it('scopes organizations, teams, members, and errors to the active account on logout/login', async () => {
    const aliceDelayed = deferred<Response>();
    let aliceSignal: AbortSignal | undefined;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
        if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
        if (url === '/api/auth/logout') return Promise.resolve(json({ success: true }));
        if (url === '/api/auth/setup-status') return Promise.resolve(json({ needsSetup: false }));
        if (url === '/api/auth/login') return Promise.resolve(json({ token: makeToken('bob') }));
        if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
        if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
        if (url === '/api/organizations') {
          if (auth.includes(makeToken('alice'))) {
            aliceSignal = init?.signal ?? undefined;
            return aliceDelayed.promise;
          }
          return Promise.resolve(
            json({
              organizations: [
                { id: 'bob-org', name: 'Bob Org', slug: 'bob-org', createdAt: '2024-01-01T00:00:00Z' },
              ],
            }),
          );
        }
        return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
      }),
    );

    mountTeamsRoute(makeToken('alice'));
    await waitFor(() => expect(aliceSignal).toBeDefined());

    // Logout Alice -> old request aborted; sign in Bob -> navigate to /teams
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }));
    fireEvent.click(screen.getByTestId('user-menu-logout'));

    expect(aliceSignal?.aborted).toBe(true);

    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'bob' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    const teamsLink = await screen.findByRole('link', { name: /teams/i });
    fireEvent.click(teamsLink);

    expect(await screen.findByText('Bob Org')).toBeInTheDocument();

    // Late resolution for Alice never leaks into Bob's Teams view
    await act(async () => {
      aliceDelayed.resolve(
        json({
          organizations: [
            { id: 'alice-org', name: 'Alice Secret Org', slug: 'alice-org', createdAt: '2024-01-01T00:00:00Z' },
          ],
        }),
      );
    });

    expect(screen.queryByText('Alice Secret Org')).toBeNull();
    expect(screen.getByText('Bob Org')).toBeInTheDocument();
  });
});

describe('TeamsPage organization creation selection', () => {
  beforeEach(() => {
    localStorage.clear();
    onlineManager.setOnline(true);
  });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(true);
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves the selected team after a failed create and clears it on explicit organization switch', async () => {
    const orgs = [
      { id: 'old-org', name: 'Old Org', slug: 'old-org' },
      { id: 'other-org', name: 'Other Org', slug: 'other-org' },
    ];
    const team = { id: 'old-team', organizationId: 'old-org', name: 'Old Team', slug: 'old-team' };
    const memberPosts: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations' && init?.method === 'POST') return Promise.resolve(json({ error: 'Create failed' }, 400));
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: orgs }));
      if (url === '/api/organizations/old-org/teams') return Promise.resolve(json({ teams: [team] }));
      if (url === '/api/organizations/other-org/teams') return Promise.resolve(json({ teams: [] }));
      if (url === '/api/teams/old-team/members') {
        if (init?.method === 'POST') {
          memberPosts.push(url);
          return Promise.resolve(json({ member: {} }));
        }
        return Promise.resolve(json({ members: [] }));
      }
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));

    mountTeamsRoute();
    fireEvent.click(await screen.findByText('Old Org'));
    fireEvent.click(await screen.findByText('Old Team'));
    await screen.findByText('No members yet.');
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'Failed Org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Create failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('heading', { name: 'Old Team' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'existing-user' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(memberPosts).toEqual(['/api/teams/old-team/members']));
    fireEvent.click(screen.getByText('Other Org'));
    expect(await screen.findByText('Select a team to manage members')).toBeInTheDocument();
    expect(await screen.findByText('No teams yet.')).toBeInTheDocument();
  });

  it('clears the previous team and member form on successful create, then uses the new team', async () => {
    const oldOrg = { id: 'old-org', name: 'Old Org', slug: 'old-org' };
    const newOrg = { id: 'new-org', name: 'New Org', slug: 'new-org' };
    const oldTeam = { id: 'old-team', organizationId: oldOrg.id, name: 'Old Team', slug: 'old-team' };
    const newTeam = { id: 'new-team', organizationId: newOrg.id, name: 'New Team', slug: 'new-team' };
    let created = false;
    const memberPosts: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations' && init?.method === 'POST') {
        created = true;
        return Promise.resolve(json({ organization: newOrg }));
      }
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: created ? [oldOrg, newOrg] : [oldOrg] }));
      if (url === '/api/organizations/old-org/teams') return Promise.resolve(json({ teams: [oldTeam] }));
      if (url === '/api/organizations/new-org/teams') return Promise.resolve(json({ teams: [newTeam] }));
      if (url.startsWith('/api/teams/') && url.endsWith('/members')) {
        if (init?.method === 'POST') {
          memberPosts.push(url);
          return Promise.resolve(json({ member: {} }));
        }
        return Promise.resolve(json({ members: [] }));
      }
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));

    mountTeamsRoute();
    fireEvent.click(await screen.findByText('Old Org'));
    fireEvent.click(await screen.findByText('Old Team'));
    await screen.findByText('No members yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'old-draft' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'admin' } });
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'New Org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('Select a team to manage members')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('User UUID')).toBeNull();
    expect(screen.queryByText('Old Team')).toBeNull();
    expect(memberPosts).toEqual([]);
    fireEvent.click(await screen.findByText('New Team'));
    expect(screen.queryByPlaceholderText('User UUID')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    expect(screen.getByPlaceholderText('User UUID')).toHaveValue('');
    expect(screen.getByRole('combobox')).toHaveValue('member');
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'new-user' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(memberPosts).toEqual(['/api/teams/new-team/members']));
  });

  it('closes the member form and clears its draft on explicit organization switch', async () => {
    const orgA = { id: 'org-a', name: 'Org A', slug: 'org-a' };
    const orgB = { id: 'org-b', name: 'Org B', slug: 'org-b' };
    const teamA = { id: 'team-a', organizationId: orgA.id, name: 'Team A', slug: 'team-a' };
    const teamB = { id: 'team-b', organizationId: orgB.id, name: 'Team B', slug: 'team-b' };
    const memberPosts: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: [orgA, orgB] }));
      if (url === '/api/organizations/org-a/teams') return Promise.resolve(json({ teams: [teamA] }));
      if (url === '/api/organizations/org-b/teams') return Promise.resolve(json({ teams: [teamB] }));
      if (url.startsWith('/api/teams/') && url.endsWith('/members')) {
        if (init?.method === 'POST') {
          memberPosts.push(url);
          return Promise.resolve(json({ member: {} }));
        }
        return Promise.resolve(json({ members: [] }));
      }
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));

    mountTeamsRoute();
    fireEvent.click(await screen.findByText('Org A'));
    fireEvent.click(await screen.findByText('Team A'));
    await screen.findByText('No members yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'stale-user' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'admin' } });

    fireEvent.click(screen.getByText('Org B'));
    fireEvent.click(await screen.findByText('Team B'));
    await screen.findByText('No members yet.');
    expect(screen.queryByPlaceholderText('User UUID')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(memberPosts).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    expect(screen.getByPlaceholderText('User UUID')).toHaveValue('');
    expect(screen.getByRole('combobox')).toHaveValue('member');
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'new-user' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(memberPosts).toEqual(['/api/teams/team-b/members']));
  });

  it.each([false, true])('preserves newer context when a cancelled create finishes late (reopened: %s)', async (reopened) => {
    const pending = deferred<Response>();
    const orgs = [
      { id: 'old-org', name: 'Old Org', slug: 'old-org' },
      { id: 'other-org', name: 'Other Org', slug: 'other-org' },
    ];
    const created = { id: 'new-org', name: 'New Org', slug: 'new-org' };
    const team = { id: 'other-team', organizationId: 'other-org', name: 'Other Team', slug: 'other-team' };
    let done = false;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations' && init?.method === 'POST') return pending.promise;
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: done ? [...orgs, created] : orgs }));
      if (url === '/api/organizations/old-org/teams') return Promise.resolve(json({ teams: [] }));
      if (url === '/api/organizations/other-org/teams') return Promise.resolve(json({ teams: [team] }));
      if (url === '/api/teams/other-team/members') return Promise.resolve(json({ members: [] }));
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));

    mountTeamsRoute();
    fireEvent.click(await screen.findByText('Old Org'));
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'New Org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByText('Other Org'));
    fireEvent.click(await screen.findByText('Other Team'));
    fireEvent.click(screen.getByRole('button', { name: 'Add Member' }));
    fireEvent.change(screen.getByPlaceholderText('User UUID'), { target: { value: 'current-draft' } });
    if (reopened) {
      fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
      fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'Another Org' } });
    }
    done = true;
    await act(async () => pending.resolve(json({ organization: created })));
    expect(await screen.findByText('New Org')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Other Team' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('User UUID')).toHaveValue('current-draft');
    if (!reopened) fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    expect(screen.getByPlaceholderText('Acme Corp')).toHaveValue(reopened ? 'Another Org' : '');
    expect(screen.getByPlaceholderText('acme-corp')).toHaveValue(reopened ? 'another-org' : '');
  });

  it('accepts only one submission while the create dialog is pending', async () => {
    const pending = deferred<Response>();
    const org = { id: 'new-org', name: 'New Org', slug: 'new-org' };
    let posts = 0;
    let created = false;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations' && init?.method === 'POST') { posts++; return pending.promise; }
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: created ? [org] : [] }));
      if (url === '/api/organizations/new-org/teams') return Promise.resolve(json({ teams: [] }));
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));
    mountTeamsRoute();
    await screen.findByText('No organizations yet.');
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'New Org' } });
    const form = screen.getByPlaceholderText('Acme Corp').closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(posts).toBe(1);
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    created = true;
    await act(async () => pending.resolve(json({ organization: org })));
    expect(await screen.findByText('New Org')).toBeInTheDocument();
    expect(await screen.findByText('No teams yet.')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Acme Corp')).toBeNull();
  });

  it('keeps a reopened dialog pending when an older cancelled request finishes', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const firstOrg = { id: 'first', name: 'First Org', slug: 'first-org' };
    let posts = 0;
    let created = false;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/organizations' && init?.method === 'POST') return ++posts === 1 ? first.promise : second.promise;
      if (url === '/api/organizations') return Promise.resolve(json({ organizations: created ? [firstOrg] : [] }));
      if (url === '/api/agents') return Promise.resolve(json({ agents: [] }));
      if (url === '/api/habitats') return Promise.resolve(json({ habitats: [] }));
      if (url === '/api/users/me/teams') return Promise.resolve(json({ teams: [] }));
      return Promise.resolve(json({ error: `Unexpected URL ${url}` }, 404));
    }));
    mountTeamsRoute();
    await screen.findByText('No organizations yet.');
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'First Org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'New Organization' }));
    fireEvent.change(screen.getByPlaceholderText('Acme Corp'), { target: { value: 'Second Org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(posts).toBe(2);
    created = true;
    await act(async () => first.resolve(json({ organization: firstOrg })));
    expect(await screen.findByText('First Org')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Acme Corp')).toHaveValue('Second Org');
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    await act(async () => second.resolve(json({ error: 'Second create failed' }, 400)));
    expect(await screen.findByText('Second create failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(screen.getByPlaceholderText('Acme Corp')).toHaveValue('Second Org');
  });

});
