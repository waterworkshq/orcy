import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DependencyGraphModal } from './DependencyGraphModal.js';

const { useGraph, highlight } = vi.hoisted(() => {
  const highlight = vi.fn();
  return {
    highlight,
    useGraph: vi.fn(() => ({
      nodes: [{ id: 'feat-1' }],
      edges: [],
      isLoading: false,
      error: null,
      setHighlightedNode: highlight,
      clearHighlight: vi.fn(),
    })),
  };
});

vi.mock('../../hooks/useDependencyGraph.js', () => ({ useDependencyGraph: useGraph }));
vi.mock('../../hooks/useMediaQuery.js', () => ({ useIsMobile: () => false }));

// jsdom has no graph layout. Drive the real graph's node-click handler
// through the same node that its data hook supplies.
vi.mock('@xyflow/react', () => ({
  ReactFlowProvider: ({ children }: React.PropsWithChildren) => children,
  ReactFlow: ({
    nodes,
    onNodeClick,
  }: {
    nodes: Array<{ id: string }>;
    onNodeClick: (event: React.MouseEvent, node: { id: string }) => void;
  }) => (
    <div data-testid="dependency-graph-mock">
      {nodes.map((node) => (
        <button key={node.id} onClick={(event) => onNodeClick(event, node)}>Select Feature</button>
      ))}
    </div>
  ),
  Controls: () => null,
  MiniMap: () => null,
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
}));

afterEach(cleanup);

const defaultProps = {
  habitatId: 'board-1',
  onClose: vi.fn(),
  onSelectMission: vi.fn(),
};

describe('DependencyGraphModal', () => {
  it('renders with glass-modal styling', () => {
    render(<DependencyGraphModal {...defaultProps} />);
    const modal = screen.getByTestId('dependency-graph-modal');
    expect(modal.className).toContain('glass-modal');
  });

  it('renders the GitBranch icon', () => {
    render(<DependencyGraphModal {...defaultProps} />);
    expect(document.querySelector('svg.lucide-git-branch')).toBeTruthy();
  });

  it('calls onClose when close button clicked', () => {
    const onClose = vi.fn();
    render(<DependencyGraphModal {...defaultProps} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('close-button'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('passes habitatId and onSelectMission to DependencyGraph', () => {
    const onSelectMission = vi.fn();
    render(
      <DependencyGraphModal
        {...defaultProps}
        habitatId="dependency-habitat-42"
        onSelectMission={onSelectMission}
      />,
    );
    expect(useGraph).toHaveBeenLastCalledWith('dependency-habitat-42');
    fireEvent.click(screen.getByRole('button', { name: 'Select Feature' }));
    expect(highlight).toHaveBeenCalledWith('feat-1');
    expect(onSelectMission).toHaveBeenCalledExactlyOnceWith('feat-1');
  });

  it('renders status legend items', () => {
    render(<DependencyGraphModal {...defaultProps} />);
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('In Progress')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Unmet dep.')).toBeTruthy();
  });

  it('renders header with ghost-border-b separator', () => {
    render(<DependencyGraphModal {...defaultProps} />);
    const header = document.querySelector('.cool-glow');
    expect(header?.className).toContain('ghost-border-b');
  });

  it('uses obsidian text colors in header', () => {
    render(<DependencyGraphModal {...defaultProps} />);
    const title = screen.getByText('Dependency Graph');
    expect(title.className).toContain('text-on-surface');
  });

  it('exposes dialog semantics and closes on Escape', () => {
    const onClose = vi.fn();
    render(<DependencyGraphModal {...defaultProps} onClose={onClose} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy ?? '')?.textContent).toBe('Dependency Graph');
    expect(screen.getByRole('dialog', { name: 'Dependency Graph' })).toBe(dialog);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
