import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render as renderComponent, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { PrioritizationTab } from './PrioritizationTab.js';
import type { PrioritizationSettings } from '../../../types/index.js';

function render(children: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderComponent(children, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

const mockUpdate = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

let capturedOnDragEnd: ((event: any) => void) | null = null;

vi.mock('../../../api/index.js', () => ({
  api: {
    habitats: {
      updatePrioritizationRules: (...args: unknown[]) => mockUpdate(...args),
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
    <button data-testid={`toggle-${checked}`} onClick={() => onChange(!checked)} data-checked={checked} />
  ),
}));

vi.mock('../../ui/Button.js', () => ({
  Button: ({ children, onClick, disabled, loading, ...props }: any) => (
    <button onClick={onClick} disabled={disabled || loading} data-testid={props['data-testid']}>
      {children}
    </button>
  ),
}));

vi.mock('@dnd-kit/core', () => ({
  DndContext: ({ children, onDragEnd }: any) => {
    capturedOnDragEnd = onDragEnd ?? null;
    return <div data-testid="dnd-context">{children}</div>;
  },
  DragOverlay: ({ children }: any) => <div>{children}</div>,
  closestCorners: {},
  PointerSensor: vi.fn(),
  TouchSensor: vi.fn(),
  useSensor: vi.fn(() => ({})),
  useSensors: vi.fn(() => []),
}));

vi.mock('@dnd-kit/sortable', () => ({
  SortableContext: ({ children }: any) => <div data-testid="sortable-context">{children}</div>,
  verticalListSortingStrategy: {},
  useSortable: vi.fn(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: null,
    isDragging: false,
  })),
}));

vi.mock('@dnd-kit/utilities', () => ({
  CSS: {
    Transform: {
      toString: () => '',
    },
  },
}));

vi.mock('lucide-react', () => ({
  GripVertical: () => <span data-testid="grip-icon" />,
  Trash2: (props: any) => <button data-testid="trash-btn" onClick={props?.onClick} />,
  Plus: () => <span data-testid="plus-icon" />,
  ChevronDown: () => <span data-testid="chevron-down" />,
  ChevronRight: () => <span data-testid="chevron-right" />,
  AlertTriangle: () => <span data-testid="alert-icon" />,
}));

const defaultSettings: PrioritizationSettings = {
  enabled: true,
  evaluateIntervalMinutes: 5,
  rules: [
    {
      id: 'rule-1',
      name: 'Overdue tasks',
      enabled: true,
      condition: { type: 'overdue', byDays: 1 },
      action: { type: 'set_priority', value: 'critical' },
      priority: 1,
    },
  ],
  fallbackToManual: true,
};

const multiRuleSettings: PrioritizationSettings = {
  enabled: true,
  evaluateIntervalMinutes: 5,
  rules: [
    {
      id: 'rule-1',
      name: 'Overdue tasks',
      enabled: true,
      condition: { type: 'overdue', byDays: 1 },
      action: { type: 'set_priority', value: 'critical' },
      priority: 1,
    },
    {
      id: 'rule-2',
      name: 'SLA approaching',
      enabled: true,
      condition: { type: 'sla_approaching', withinHours: 4 },
      action: { type: 'set_priority', value: 'high' },
      priority: 2,
    },
  ],
  fallbackToManual: true,
};

const compositeSettings: PrioritizationSettings = {
  enabled: true,
  evaluateIntervalMinutes: 5,
  rules: [
    {
      id: 'rule-comp',
      name: 'Composite rule',
      enabled: true,
      condition: { type: 'and', conditions: [{ type: 'overdue' }, { type: 'label_match', labels: ['urgent'] }] },
      action: { type: 'set_priority', value: 'critical' },
      priority: 1,
    },
  ],
  fallbackToManual: true,
};

describe('PrioritizationTab', () => {
  const mockOnSaved = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    capturedOnDragEnd = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('renders Enable Prioritization Engine toggle', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={{ ...defaultSettings, enabled: false }}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText('Enable Prioritization Engine')).toBeTruthy();
    expect(screen.getByText('Automatically adjust task priorities based on configurable rules')).toBeTruthy();
  });

  it('shows settings when enabled, hides when disabled', () => {
    const { rerender } = render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText('Rules')).toBeTruthy();
    expect(screen.getByText('Evaluate Interval (min)')).toBeTruthy();

    rerender(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={{ ...defaultSettings, enabled: false }}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.queryByText('Rules')).toBeNull();
  });

  it('initializes from board prioritization settings', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    const intervalInput = screen.getByLabelText('Evaluate Interval (min)') as HTMLInputElement;
    expect(intervalInput.value).toBe('5');
  });

  it('preserves a draft across equivalent persisted settings and applies changed settings', () => {
    const { rerender } = render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    const interval = screen.getByLabelText('Evaluate Interval (min)');
    fireEvent.change(interval, { target: { value: '12' } });
    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor');
    const draft = JSON.stringify([{ ...defaultSettings.rules[0], name: 'Unsubmitted rule' }]);
    fireEvent.change(editor, { target: { value: draft } });

    rerender(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={structuredClone(defaultSettings)}
        onSaved={mockOnSaved}
      />
    );
    expect(interval).toHaveProperty('value', '12');
    expect(editor).toHaveProperty('value', draft);

    const changed = { ...defaultSettings, evaluateIntervalMinutes: 18, rules: [] };
    rerender(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={changed}
        onSaved={mockOnSaved}
      />
    );
    expect(interval).toHaveProperty('value', '18');
    expect(editor).toHaveProperty('value', '[]');
  });

  it('renders rule cards from settings', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={multiRuleSettings}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText('Overdue tasks')).toBeTruthy();
    expect(screen.getByText('SLA approaching')).toBeTruthy();
    expect(screen.getAllByText('Edit').length).toBe(2);
  });

  it('summarizes a dependency_count condition by its effective minimum', () => {
    const dependencySettings = (
      greaterThan: number,
      direction: 'blocking' | 'blocked_by',
    ): PrioritizationSettings => ({
      enabled: true,
      evaluateIntervalMinutes: 5,
      fallbackToManual: true,
      rules: [
        {
          id: 'dep-rule',
          name: 'Many dependencies',
          enabled: true,
          condition: { type: 'dependency_count', greaterThan, direction },
          action: { type: 'set_score_bonus', value: 15 },
          priority: 5,
        },
      ],
    });

    // Integer threshold 3 first matches at four dependencies (shipped default).
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={dependencySettings(3, 'blocking')}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/blocking 4\+ deps/)).toBeTruthy();
    cleanup();

    // Fractional threshold 3.5 still first matches at four whole dependencies.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={dependencySettings(3.5, 'blocking')}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/blocking 4\+ deps/)).toBeTruthy();
    expect(screen.queryByText(/4\.5\+ deps/)).toBeNull();
    cleanup();

    // The blocked_by direction follows the same effective-minimum rule.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={dependencySettings(3.5, 'blocked_by')}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/blocked_by 4\+ deps/)).toBeTruthy();
    expect(screen.queryByText(/4\.5\+ deps/)).toBeNull();
    cleanup();

    // Boundary zero first matches at one dependency.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={dependencySettings(0, 'blocking')}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/blocking 1\+ deps/)).toBeTruthy();
  });

  it('preserves a fractional dependency_count threshold on save', async () => {
    const fractionalSettings: PrioritizationSettings = {
      enabled: true,
      evaluateIntervalMinutes: 5,
      fallbackToManual: true,
      rules: [
        {
          id: 'dep-rule',
          name: 'Many dependencies',
          enabled: true,
          condition: { type: 'dependency_count', greaterThan: 3.5, direction: 'blocking' },
          action: { type: 'set_score_bonus', value: 15 },
          priority: 5,
        },
      ],
    };
    mockUpdate.mockResolvedValue({ rules: fractionalSettings });

    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={fractionalSettings}
        onSaved={mockOnSaved}
      />
    );

    await act(async () => {
      await ref.current!.save();
    });

    expect(mockUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({
        rules: [
          expect.objectContaining({
            condition: { type: 'dependency_count', greaterThan: 3.5, direction: 'blocking' },
          }),
        ],
      }),
    );
  });

  it('summarizes a rejection_count condition by its effective minimum', () => {
    const rejectionSettings = (greaterThan: number): PrioritizationSettings => ({
      enabled: true,
      evaluateIntervalMinutes: 5,
      fallbackToManual: true,
      rules: [
        {
          id: 'rejection-rule',
          name: 'Rejected repeatedly',
          enabled: true,
          condition: { type: 'rejection_count', greaterThan },
          action: { type: 'set_priority', value: 'high' },
          priority: 1,
        },
      ],
    });

    // greaterThan is strict, so 3 first matches at four rejections.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={rejectionSettings(3)}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/rejected 4\+ times/)).toBeTruthy();
    expect(screen.queryByText(/rejected 3\+ times/)).toBeNull();
    cleanup();

    // A fractional threshold still first matches at the next whole count.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={rejectionSettings(3.5)}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/rejected 4\+ times/)).toBeTruthy();
    cleanup();

    // Boundary zero first matches at one rejection.
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={rejectionSettings(0)}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/rejected 1\+ times/)).toBeTruthy();
  });

  it('shows empty state when no rules', () => {
    const emptySettings: PrioritizationSettings = {
      enabled: true,
      evaluateIntervalMinutes: 5,
      rules: [],
      fallbackToManual: true,
    };
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={emptySettings}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText('No rules configured. Add a rule to start auto-prioritizing tasks.')).toBeTruthy();
  });

  it('shows rule preview text in collapsed cards', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText(/overdue by 1d/)).toBeTruthy();
    expect(screen.getByText(/set priority to critical/)).toBeTruthy();
  });

  it('adds a new rule on Add Rule click', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    const addBtn = screen.getByText('Add Rule');
    fireEvent.click(addBtn);
    expect(screen.getByPlaceholderText('Rule name')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
  });

  it('expands rule on Edit click and collapses on Done', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText('Done')).toBeTruthy();
    expect(screen.getByText('Condition')).toBeTruthy();
    expect(screen.getByText('Action')).toBeTruthy();

    fireEvent.click(screen.getByText('Done'));
    expect(screen.queryByText('Condition')).toBeNull();
    expect(screen.getByText('Edit')).toBeTruthy();
  });

  it('deletes a rule', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={multiRuleSettings}
        onSaved={mockOnSaved}
      />
    );
    expect(screen.getByText('Overdue tasks')).toBeTruthy();
    const trashButtons = screen.getAllByTestId('trash-btn');
    fireEvent.click(trashButtons[0]);
    expect(screen.queryByText('Overdue tasks')).toBeNull();
    expect(screen.getByText('SLA approaching')).toBeTruthy();
  });

  it('toggles individual rule enabled state', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    const rule = within(screen.getByTestId('rule-card-rule-1'));
    fireEvent.click(rule.getByTestId('toggle-true'));
    expect(rule.getByTestId('toggle-false')).toBeTruthy();
  });

  it('shows warning for composite conditions when expanded', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={compositeSettings}
        onSaved={mockOnSaved}
      />
    );
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText('Composite conditions can only be edited in Advanced Mode')).toBeTruthy();
    expect(screen.getByText('Replace with leaf condition')).toBeTruthy();
  });

  it('opens advanced mode with current rules as JSON', () => {
    render(
      <PrioritizationTab
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor') as HTMLTextAreaElement;
    const parsed = JSON.parse(editor.value);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe('rule-1');
  });

  it('shows validation error for invalid JSON in advanced mode', async () => {
    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor');
    await act(async () => {
      fireEvent.change(editor, { target: { value: '{invalid json' } });
    });
    expect(screen.getByTestId('prio-validation-error')).toBeTruthy();
    expect(screen.getByTestId('prio-validation-error').textContent).toContain('Invalid JSON');

    await act(async () => {
      await ref.current!.save();
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('shows validation error for non-array JSON in advanced mode on save', async () => {
    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );
    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor');
    await act(async () => {
      fireEvent.change(editor, { target: { value: '{"not": "array"}' } });
    });
    expect(screen.getByTestId('prio-validation-error').textContent).toContain('JSON array');

    await act(async () => {
      await ref.current!.save();
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('save via ref calls API with visual state', async () => {
    mockUpdate.mockResolvedValue({ rules: defaultSettings });

    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );

    await act(async () => {
      await ref.current!.save();
    });

    expect(mockUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({
        enabled: true,
        rules: expect.any(Array),
      })
    );
    expect(mockNotifySuccess).toHaveBeenCalledWith('Prioritization rules saved');
  });

  it('reports a persisted save even if the parent update fails', async () => {
    mockUpdate.mockResolvedValueOnce({ rules: defaultSettings });
    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={() => { throw new Error('Parent update failed'); }}
      />
    );

    await act(async () => {
      await expect(ref.current!.save()).rejects.toThrow('Parent update failed');
    });
    expect(mockNotifySuccess).toHaveBeenCalledWith('Prioritization rules saved');
    expect(mockNotifyError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears validation for a draft replaced by an in-flight save response', async () => {
    let finishSave!: (response: { rules: PrioritizationSettings }) => void;
    mockUpdate.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );

    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor');
    const saving = ref.current!.save();
    fireEvent.change(editor, { target: { value: '{' } });
    expect(screen.getByRole('alert').textContent).toContain('Invalid JSON');

    await act(async () => {
      finishSave({ rules: defaultSettings });
      await saving;
    });

    expect(editor).toHaveProperty('value', JSON.stringify(defaultSettings.rules, null, 2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockNotifySuccess).toHaveBeenCalledWith('Prioritization rules saved');
  });

  it('saves the edited rules from Advanced Mode JSON', async () => {
    const editedSettings: PrioritizationSettings = {
      ...defaultSettings,
      rules: [{
        id: 'r1',
        name: 'test',
        enabled: true,
        condition: { type: 'overdue' },
        action: { type: 'set_priority', value: 'high' },
        priority: 1,
      }],
    };
    mockUpdate.mockResolvedValueOnce({ rules: editedSettings });

    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={defaultSettings}
        onSaved={mockOnSaved}
      />
    );

    fireEvent.click(screen.getByText('Advanced Mode (JSON)'));
    const editor = screen.getByTestId('prio-rules-editor');

    fireEvent.change(editor, { target: { value: JSON.stringify(editedSettings.rules) } });

    await act(async () => {
      await ref.current!.save();
    });

    expect(mockUpdate).toHaveBeenCalledExactlyOnceWith('b1', editedSettings);
  });

  it('reorders rules on drag end', async () => {
    mockUpdate.mockResolvedValue({ rules: defaultSettings });

    const ref = React.createRef<{ save: () => Promise<void> }>();
    render(
      <PrioritizationTab
        ref={ref}
        habitatId="b1"
        boardPrioritizationSettings={multiRuleSettings}
        onSaved={mockOnSaved}
      />
    );

    act(() => {
      capturedOnDragEnd!({ active: { id: 'rule-1' }, over: { id: 'rule-2' } });
    });

    await act(async () => {
      await ref.current!.save();
    });

    expect(mockUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({
        rules: expect.arrayContaining([
          expect.objectContaining({ id: 'rule-2', priority: 0 }),
          expect.objectContaining({ id: 'rule-1', priority: 1 }),
        ]),
      })
    );
  });
});
