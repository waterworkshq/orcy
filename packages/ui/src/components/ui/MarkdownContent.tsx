import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "span"],
  attributes: {
    ...defaultSchema.attributes,
    span: ["className", "style"],
    code: ["className", "inline"],
  },
};

interface MarkdownContentProps {
  content: string;
  className?: string;
}

export function MarkdownContent({ content, className = "" }: MarkdownContentProps) {
  if (!content) return null;
  return (
    <div className={`prose prose-sm max-w-none ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, sanitizeSchema]]}
        components={{
          a: ({ href, children, ...props }: any) => {
            if (typeof href === "string" && href.startsWith("mention://")) {
              return (
                <span
                  className="rounded px-1 py-0.5 font-medium text-[var(--badge-active-text)]"
                  {...props}
                >
                  {children}
                </span>
              );
            }
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline dark:text-[rgb(96,165,250)]"
                {...props}
              >
                {children}
              </a>
            );
          },
          code: ({ inline, children, ...props }: any) =>
            inline ? (
              <code className="rounded px-1 py-0.5 font-mono text-[0.875em] leading-4" {...props}>
                {children}
              </code>
            ) : (
              <code
                className="block rounded font-mono text-[0.875em] leading-4 overflow-x-auto"
                {...props}
              >
                {children}
              </code>
            ),
          pre: ({ children }) => (
            <pre className="overflow-x-auto">{children}</pre>
          ),
          ul: ({ children }) => (
            <ul className="ml-4 list-disc space-y-1 [&>li:first-child]:mt-1 [&>li:last-child]:mb-0">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="ml-4 list-decimal space-y-1 [&>li:first-child]:mt-1 [&>li:last-child]:mb-0">{children}</ol>
          ),
          blockquote: ({ children }) => (
            <blockquote className="pl-3 italic">{children}</blockquote>
          ),
          h1: ({ children }) => <h1 className="text-base font-semibold">{children}</h1>,
          h2: ({ children }) => <h2 className="text-sm font-semibold">{children}</h2>,
          h3: ({ children }) => <h3 className="text-sm font-semibold">{children}</h3>,
          table: ({ children }) => (
            <table className="w-full text-xs border-collapse">{children}</table>
          ),
          th: ({ children }) => (
            <th className="border border-border px-2 py-1 text-left font-semibold bg-secondary">
              {children}
            </th>
          ),
          td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
