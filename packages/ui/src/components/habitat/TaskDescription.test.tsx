import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { TaskDescription } from './TaskDescription.js';

vi.mock('../ui/DetailCard.js', () => ({
  DetailCard: ({ children, title }: any) => (
    <div data-testid="detail-card" data-title={title}>{children}</div>
  ),
}));

vi.mock('../ui/MarkdownContent.js', () => ({
  MarkdownContent: ({ content }: { content: string }) => <div data-testid="markdown-description">{content}</div>,
}));

vi.mock('../ui/RichTextEditor.js', () => ({
  RichTextViewer: ({ content }: { content: string }) => <div data-testid="rich-text-description">{content}</div>,
  isHtmlContent: (s: string) => s.startsWith('<'),
}));

describe('TaskDescription', () => {
  afterEach(cleanup);

  it('renders nothing when description is empty', () => {
    const { container } = render(<TaskDescription description="" />);
    expect(container.children.length).toBe(0);
  });

  it('renders markdown description', () => {
    render(<TaskDescription description="Hello **world**" />);
    expect(screen.getByTestId('markdown-description').textContent).toBe('Hello **world**');
    expect(screen.queryByTestId('rich-text-description')).toBeNull();
  });

  it('renders html description with RichTextViewer', () => {
    render(<TaskDescription description="<p>Hello</p>" />);
    expect(screen.getByTestId('rich-text-description').textContent).toBe('<p>Hello</p>');
    expect(screen.queryByTestId('markdown-description')).toBeNull();
  });
});
