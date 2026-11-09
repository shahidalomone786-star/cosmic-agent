import { type ReactNode, useMemo } from 'react';
import { Code2, Terminal, ExternalLink } from 'lucide-react';
import { CopyButton } from '@/components/motion-primitives';

interface MarkdownProps {
  content: string;
  className?: string;
}

/**
 * Format language label cleanly (e.g. 'ts' -> 'TypeScript', 'py' -> 'Python')
 */
function normalizeLanguage(lang: string): string {
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TypeScript (React)',
    js: 'JavaScript',
    jsx: 'JavaScript (React)',
    json: 'JSON',
    html: 'HTML',
    css: 'CSS',
    scss: 'SCSS',
    py: 'Python',
    python: 'Python',
    sh: 'Bash',
    bash: 'Bash',
    zsh: 'Zsh',
    sql: 'SQL',
    yaml: 'YAML',
    yml: 'YAML',
    md: 'Markdown',
    markdown: 'Markdown',
    rust: 'Rust',
    rs: 'Rust',
    go: 'Go',
    dockerfile: 'Dockerfile',
  };
  return map[lang.toLowerCase()] ?? (lang ? lang.toUpperCase() : 'Code');
}

/**
 * Safe inline parser supporting:
 * - `code`
 * - **bold**
 * - *italic*
 * - ~~strikethrough~~
 * - [link text](url)
 */
export function renderInlineMarkdown(text: string): ReactNode[] {
  // Regex pattern matching:
  // 1. `code`
  // 2. **bold**
  // 3. *italic*
  // 4. ~~strikethrough~~
  // 5. [link](url)
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[[^\]]+\]\([^)]+\))/g;
  const parts = text.split(pattern);

  return parts.map((part, index) => {
    if (!part) return null;
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code key={index} className="inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={index} className="font-semibold text-[var(--text)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('*') && part.endsWith('*')) {
      return (
        <em key={index} className="italic text-[var(--text)]">
          {part.slice(1, -1)}
        </em>
      );
    }
    if (part.startsWith('~~') && part.endsWith('~~')) {
      return (
        <del key={index} className="line-through text-[var(--muted)]">
          {part.slice(2, -2)}
        </del>
      );
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const [, label, url] = linkMatch;
      const isExternal = url.startsWith('http://') || url.startsWith('https://');
      return (
        <a
          key={index}
          href={url}
          target={isExternal ? '_blank' : undefined}
          rel={isExternal ? 'noopener noreferrer' : undefined}
          className="inline-link"
        >
          {label}
          {isExternal && <ExternalLink size={11} className="inline ml-0.5 opacity-70" />}
        </a>
      );
    }
    return part;
  });
}

/**
 * Parser for table blocks
 */
function renderTable(lines: string[], key: number): ReactNode {
  if (lines.length < 2) return null;
  const parseRow = (line: string) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());

  const headers = parseRow(lines[0]);
  const isSeparator = (line: string) => /^[:\-\s|]+$/.test(line);
  const dataLines = lines.slice(1).filter((l) => !isSeparator(l));

  return (
    <div className="table-container my-3 overflow-x-auto rounded-lg border border-[var(--line)]" key={key}>
      <table className="w-full text-left text-xs border-collapse">
        <thead className="bg-[var(--surface-3)]/60 text-[var(--muted)] uppercase tracking-wider font-mono">
          <tr>
            {headers.map((h, i) => (
              <th key={i} className="py-2 px-3 border-b border-[var(--line)] font-semibold">
                {renderInlineMarkdown(h)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--line)]">
          {dataLines.map((rowLine, rowIndex) => {
            const cells = parseRow(rowLine);
            return (
              <tr key={rowIndex} className="hover:bg-[var(--surface-2)]/50 transition-colors">
                {cells.map((cell, cellIndex) => (
                  <td key={cellIndex} className="py-2 px-3 text-[var(--text)] tabular-nums">
                    {renderInlineMarkdown(cell)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Block parser for Markdown text (excluding fenced code blocks)
 */
function MarkdownBlock({ text }: { text: string }) {
  const lines = text.split('\n');
  const elements: ReactNode[] = [];
  let tableBuffer: string[] = [];
  let listBuffer: { type: 'ul' | 'ol'; items: string[] } | null = null;
  let quoteBuffer: string[] = [];

  const flushTable = () => {
    if (tableBuffer.length > 0) {
      elements.push(renderTable(tableBuffer, elements.length));
      tableBuffer = [];
    }
  };

  const flushList = () => {
    if (listBuffer) {
      const { type, items } = listBuffer;
      const key = elements.length;
      if (type === 'ul') {
        elements.push(
          <ul key={key} className="my-2 space-y-1 pl-5 list-disc text-[var(--text)] marker:text-[var(--accent)]">
            {items.map((item, i) => (
              <li key={i} className="leading-relaxed">
                {renderInlineMarkdown(item)}
              </li>
            ))}
          </ul>
        );
      } else {
        elements.push(
          <ol key={key} className="my-2 space-y-1 pl-5 list-decimal text-[var(--text)] marker:text-[var(--muted)] font-medium">
            {items.map((item, i) => (
              <li key={i} className="leading-relaxed">
                {renderInlineMarkdown(item)}
              </li>
            ))}
          </ol>
        );
      }
      listBuffer = null;
    }
  };

  const flushQuote = () => {
    if (quoteBuffer.length > 0) {
      elements.push(
        <blockquote key={elements.length} className="markdown-blockquote my-2.5 pl-3.5 border-l-2 border-[var(--accent)] text-[var(--muted)] italic">
          {quoteBuffer.map((line, i) => (
            <p key={i} className="leading-relaxed">
              {renderInlineMarkdown(line)}
            </p>
          ))}
        </blockquote>
      );
      quoteBuffer = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Table row detection
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flushList();
      flushQuote();
      tableBuffer.push(trimmed);
      continue;
    } else {
      flushTable();
    }

    // Blockquote
    if (trimmed.startsWith('> ') || trimmed === '>') {
      flushList();
      quoteBuffer.push(trimmed.replace(/^>\s?/, ''));
      continue;
    } else {
      flushQuote();
    }

    // Horizontal Rule
    if (/^(\*\*\*|---|___)$/.test(trimmed)) {
      flushList();
      elements.push(<hr key={elements.length} className="my-4 border-t border-[var(--line)]" />);
      continue;
    }

    // Unordered list item
    if (/^[-*]\s+/.test(trimmed)) {
      const itemText = trimmed.replace(/^[-*]\s+/, '');
      if (listBuffer && listBuffer.type === 'ul') {
        listBuffer.items.push(itemText);
      } else {
        flushList();
        listBuffer = { type: 'ul', items: [itemText] };
      }
      continue;
    }

    // Ordered list item
    if (/^\d+\.\s+/.test(trimmed)) {
      const itemText = trimmed.replace(/^\d+\.\s+/, '');
      if (listBuffer && listBuffer.type === 'ol') {
        listBuffer.items.push(itemText);
      } else {
        flushList();
        listBuffer = { type: 'ol', items: [itemText] };
      }
      continue;
    }

    flushList();

    // Headings
    if (trimmed.startsWith('#### ')) {
      elements.push(
        <h4 key={elements.length} className="markdown-h4 mt-4 mb-1.5 font-semibold text-[var(--text)] tracking-tight">
          {renderInlineMarkdown(trimmed.slice(5))}
        </h4>
      );
      continue;
    }
    if (trimmed.startsWith('### ')) {
      elements.push(
        <h3 key={elements.length} className="markdown-h3 mt-5 mb-2 font-bold text-[var(--text)] tracking-tight">
          {renderInlineMarkdown(trimmed.slice(4))}
        </h3>
      );
      continue;
    }
    if (trimmed.startsWith('## ')) {
      elements.push(
        <h2 key={elements.length} className="markdown-h2 mt-6 mb-2.5 font-bold text-[var(--text)] tracking-tight">
          {renderInlineMarkdown(trimmed.slice(3))}
        </h2>
      );
      continue;
    }
    if (trimmed.startsWith('# ')) {
      elements.push(
        <h1 key={elements.length} className="markdown-h1 mt-7 mb-3 font-extrabold text-[var(--text)] tracking-tight">
          {renderInlineMarkdown(trimmed.slice(2))}
        </h1>
      );
      continue;
    }

    // Empty space / break
    if (!trimmed) {
      elements.push(<div key={elements.length} className="h-2" />);
      continue;
    }

    // Standard paragraph
    elements.push(
      <p key={elements.length} className="my-1.5 leading-relaxed text-[var(--text)]">
        {renderInlineMarkdown(line)}
      </p>
    );
  }

  flushTable();
  flushList();
  flushQuote();

  return <>{elements}</>;
}

/**
 * World-class Markdown renderer for Cosmic Agent with code block headers,
 * language syntax chips, copy buttons, responsive tables, and typography hierarchy.
 */
export function MarkdownRenderer({ content, className = '' }: MarkdownProps) {
  const blocks = useMemo(() => {
    return content.split(/(```[\s\S]*?```)/g).filter(Boolean);
  }, [content]);

  return (
    <div className={`markdown-content prose-cosmic ${className}`}>
      {blocks.map((block, index) => {
        if (block.startsWith('```')) {
          const lines = block
            .replace(/^```/, '')
            .replace(/```$/, '')
            .replace(/^\n/, '')
            .split('\n');
          const rawLang = lines[0] && !lines[0].includes(' ') ? lines.shift() ?? '' : '';
          const code = lines.join('\n');
          const langDisplay = normalizeLanguage(rawLang);

          return (
            <div className="code-block" key={index}>
              <div className="code-head">
                <span className="code-head-lang">
                  <Terminal size={12} className="text-[var(--accent)]" />
                  <span className="font-mono text-[11px] font-semibold tracking-wide uppercase">{langDisplay}</span>
                </span>
                <CopyButton text={code} />
              </div>
              <pre className="code-pre">
                <code className="font-mono">{code}</code>
              </pre>
            </div>
          );
        }
        return <MarkdownBlock key={index} text={block} />;
      })}
    </div>
  );
}
