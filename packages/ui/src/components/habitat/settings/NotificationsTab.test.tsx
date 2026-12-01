import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NotificationsTab, NotificationsTabHandle } from './NotificationsTab.js';

const mockGetGlobalPrefs = vi.fn();
const mockGetHabitatPrefs = vi.fn();
const mockUpdateGlobalPrefs = vi.fn();
const mockUpdateHabitatPrefs = vi.fn();
const mockUpdateEmail = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

vi.mock('../../../api/index.js', () => ({
  api: {
    notifications: {
      getGlobalPrefs: (...args: unknown[]) => mockGetGlobalPrefs(...args),
      getHabitatPrefs: (...args: unknown[]) => mockGetHabitatPrefs(...args),
      updateGlobalPrefs: (...args: unknown[]) => mockUpdateGlobalPrefs(...args),
      updateHabitatPrefs: (...args: unknown[]) => mockUpdateHabitatPrefs(...args),
      updateEmail: (...args: unknown[]) => mockUpdateEmail(...args),
    },
  },
}));

vi.mock('../../../lib/toast.js', () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock('../../ui/ToggleSwitch.js', () => ({
  ToggleSwitch: ({ checked, onChange }: any) => (
    <button data-testid="toggle" onClick={() => onChange(!checked)} />
  ),
}));

function renderWithQC(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
  );
}

const mockPrefs = {
  id: 'p1',
  userId: 'u1',
  habitatId: null,
  taskAssigned: true,
  taskSubmitted: true,
  taskApproved: true,
  taskRejected: false,
  taskOverdue: true,
  taskMentioned: false,
  taskWatching: true,
  taskReviewAssigned: true,
  taskPriorityChanged: false,
  createdAt: '2024-01-01',
  updatedAt: '2024-01-01',
};

describe('NotificationsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetGlobalPrefs.mockResolvedValue({
      email: 'test@test.com',
      preferences: mockPrefs,
    });
    mockGetHabitatPrefs.mockResolvedValue({
      preferences: { ...mockPrefs, habitatId: 'b1' },
    });
    mockUpdateGlobalPrefs.mockResolvedValue({ preferences: mockPrefs });
    mockUpdateHabitatPrefs.mockResolvedValue({ preferences: { ...mockPrefs, habitatId: 'b1' } });
    mockUpdateEmail.mockResolvedValue({ success: true, email: 'new@example.test' });
  });

  afterEach(() => {
    cleanup();
  });

  it('loads and renders email input', async () => {
    renderWithQC(<NotificationsTab habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('test@test.com')).toBeTruthy();
    });
  });

  it('renders email label and hint', async () => {
    renderWithQC(<NotificationsTab habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByText('Email Address')).toBeTruthy();
      expect(screen.getByText('Required for receiving email notifications')).toBeTruthy();
    });
  });

  it('renders Per-Habitat Settings toggle', async () => {
    renderWithQC(<NotificationsTab habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByText('Per-Habitat Settings')).toBeTruthy();
    });
  });

  it('renders preference checkboxes after loading', async () => {
    renderWithQC(<NotificationsTab habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByText('Task Assigned')).toBeTruthy();
      expect(screen.getByText('Task Submitted')).toBeTruthy();
      expect(screen.getByText('Task Approved')).toBeTruthy();
      expect(screen.getByText('Task Rejected')).toBeTruthy();
      expect(screen.getByText('Task Overdue')).toBeTruthy();
      expect(screen.getByText('Mentioned')).toBeTruthy();
      expect(screen.getByText('Watched Tasks')).toBeTruthy();
      expect(screen.getByText('Review Assigned')).toBeTruthy();
      expect(screen.getByText('Priority Changed')).toBeTruthy();
    });
  });

  it('shows loading state initially', () => {
    mockGetGlobalPrefs.mockReturnValue(new Promise(() => {}));
    renderWithQC(<NotificationsTab habitatId="b1" />);
    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('shows error when loading fails', async () => {
    mockGetGlobalPrefs.mockRejectedValue(new Error('fail'));
    mockGetHabitatPrefs.mockRejectedValue(new Error('fail'));

    renderWithQC(<NotificationsTab habitatId="b1" />);

    expect(await screen.findByRole('button', { name: 'Retry account settings' })).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('renders prefs from useNotificationPrefs', async () => {
    renderWithQC(<NotificationsTab habitatId="b1" />);

    await waitFor(() => {
      const checkboxes = screen.getAllByRole('checkbox');
      expect(checkboxes.length).toBe(9);
    });
  });

  it('exposes save via imperative handle', async () => {
    const ref = React.createRef<NotificationsTabHandle>();
    renderWithQC(<NotificationsTab ref={ref} habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('test@test.com')).toBeTruthy();
    });

    expect(ref.current).not.toBeNull();
    expect(typeof ref.current!.save).toBe('function');
  });

  it('save() writes only the edited global preference', async () => {
    const ref = React.createRef<NotificationsTabHandle>();
    renderWithQC(<NotificationsTab ref={ref} habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('test@test.com')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('checkbox', { name: /Task Assigned/ }));
    await act(async () => { await ref.current!.save(); });

    expect(mockUpdateEmail).not.toHaveBeenCalled();
    expect(mockUpdateGlobalPrefs).toHaveBeenCalledWith({ taskAssigned: false });
    expect(mockNotifySuccess).toHaveBeenCalledWith('Global notification preferences saved');
  });

  it('save() writes the edited Habitat preference in Habitat mode', async () => {
    const ref = React.createRef<NotificationsTabHandle>();
    renderWithQC(<NotificationsTab ref={ref} habitatId="b1" />);
    fireEvent.click(screen.getByTestId('toggle'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Task Assigned/ }));
    await act(async () => { await ref.current!.save(); });

    expect(mockUpdateEmail).not.toHaveBeenCalled();
    expect(mockUpdateHabitatPrefs).toHaveBeenCalledWith('b1', { taskAssigned: false });
    expect(mockUpdateGlobalPrefs).not.toHaveBeenCalled();
  });

  it('save() shows error toast on failure', async () => {
    mockUpdateEmail.mockRejectedValue(new Error('Network error'));

    const ref = React.createRef<NotificationsTabHandle>();
    renderWithQC(<NotificationsTab ref={ref} habitatId="b1" />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('test@test.com')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'new@example.test' } });
    await act(async () => { await ref.current!.save(); });

    expect(mockNotifyError).toHaveBeenCalledWith('Could not save email address. Network error');
    expect(mockNotifySuccess).not.toHaveBeenCalled();
  });
});
