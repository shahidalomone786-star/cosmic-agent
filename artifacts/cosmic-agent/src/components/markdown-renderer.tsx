import { Fragment, type ReactNode, useMemo } from 'react';
import { AppIcon } from '../icons';
import { CopyButton } from '@/components/motion-primitives';

interface MarkdownProps {
  content: string;
  className?: string;
}

/**
 * Allow only safe link destinations (http:, https:, mailto:, or single-slash/hash relative URLs).
 * Blocks javascript:, data:, vbscript:, file:, and protocol-relative // redirects.
 */
export function sanitizeMarkdownHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const compact = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    if (compact.startsWith('//') || compact.startsWith('/\\')) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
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
 * - [link text](url) with strict protocol sanitization
 * Raw HTML is never parsed or injected; strings are escaped automatically by React.
 */
export function renderInlineMarkdown(text: string): ReactNode[] {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[[^\]]+\]\([^)]+\))/g;
  const parts = text.split(pattern);

  return parts.map((part, index) => {
    if (!part) return null;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code key={index} className="inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={index} className="font-semibold text-[var(--text)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
      return (
        <em key={index} className="italic text-[var(--text)]">
          {part.slice(1, -1)}
        </em>
      );
    }
    if (part.startsWith('~~') && part.endsWith('~~') && part.length >= 4) {
      return (
        <del key={index} className="line-through text-[var(--muted)]">
          {part.slice(2, -2)}
        </del>
      );
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const [, label, rawUrl] = linkMatch;
      const safeHref = sanitizeMarkdownHref(rawUrl);
      if (!safeHref) {
        return (
          <span key={index} className="inline-link-blocked">
            {label}
          </span>
        );
      }
      const isExternal = safeHref.startsWith('http://') || safeHref.startsWith('https://');
      return (
        <a
          key={index}
          href={safeHref}
          target={isExternal ? '_blank' : undefined}
          rel={isExternal ? 'noopener noreferrer' : undefined}
          className="inline-link"
        >
          {label}
          {isExternal && (
            <AppIcon name="chrome.external" size={11} className="inline ml-0.5 opacity-70" />
          )}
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
    <div
      className="table-container my-3 overflow-x-auto rounded-lg border border-[var(--line)]"
      key={key}
    >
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
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const elements: ReactNode[] = [];
  let tableBuffer: string[] = [];
  let listBuffer: { type: 'ul' | 'ol'; items: string[] } | null = null;
  let quoteBuffer: string[] = [];
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      elements.push(
        <p key={elements.length} className="my-1.5 leading-relaxed text-[var(--text)]">
          {paragraphLines.map((pLine, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInlineMarkdown(pLine)}
            </Fragment>
          ))}
        </p>,
      );
      paragraphLines = [];
    }
  };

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
          <ul
            key={key}
            className="my-2 space-y-1 pl-5 list-disc text-[var(--text)] marker:text-[var(--accent)]"
          >
            {items.map((item, i) => (
              <li key={i} className="leading-relaxed">
                {renderInlineMarkdown(item)}
              </li>
            ))}
          </ul>,
        );
      } else {
        elements.push(
          <ol
            key={key}
            className="my-2 space-y-1 pl-5 list-decimal text-[var(--text)] marker:text-[var(--muted)] font-medium"
          >
            {items.map((item, i) => (
              <li key={i} className="leading-relaxed">
                {renderInlineMarkdown(item)}
              </li>
            ))}
          </ol>,
        );
      }
      listBuffer = null;
    }
  };

  const flushQuote = () => {
    if (quoteBuffer.length > 0) {
      elements.push(
        <blockquote
          key={elements.length}
          className="markdown-blockquote my-2.5 pl-3.5 border-l-2 border-[var(--accent)] text-[var(--muted)] italic"
        >
          {quoteBuffer.map((line, i) => (
            <p key={i} className="leading-relaxed">
              {renderInlineMarkdown(line)}
            </p>
          ))}
        </blockquote>,
      );
      quoteBuffer = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Table row detection
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flushParagraph();
      flushList();
      flushQuote();
      tableBuffer.push(trimmed);
      continue;
    } else {
      flushTable();
    }

    // Blockquote
    if (trimmed.startsWith('> ') || trimmed === '>') {
      flushParagraph();
      flushList();
      quoteBuffer.push(trimmed.replace(/^>\s?/, ''));
      continue;
    } else {
      flushQuote();
    }

    // Horizontal Rule
    if (/^(\*\*\*|---|___)$/.test(trimmed)) {
      flushParagraph();
      flushList();
      elements.push(<hr key={elements.length} className="my-4 border-t border-[var(--line)]" />);
      continue;
    }

    // Unordered list item
    if (/^[-*]\s+/.test(trimmed)) {
      flushParagraph();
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
    if (/^\d+[.)]\s+/.test(trimmed)) {
      flushParagraph();
      const itemText = trimmed.replace(/^\d+[.)]\s+/, '');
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
      flushParagraph();
      elements.push(
        <h4
          key={elements.length}
          className="markdown-h4 mt-4 mb-1.5 font-semibold text-[var(--text)] tracking-tight"
        >
          {renderInlineMarkdown(trimmed.slice(5))}
        </h4>,
      );
      continue;
    }
    if (trimmed.startsWith('### ')) {
      flushParagraph();
      elements.push(
        <h3
          key={elements.length}
          className="markdown-h3 mt-5 mb-2 font-bold text-[var(--text)] tracking-tight"
        >
          {renderInlineMarkdown(trimmed.slice(4))}
        </h3>,
      );
      continue;
    }
    if (trimmed.startsWith('## ')) {
      flushParagraph();
      elements.push(
        <h2
          key={elements.length}
          className="markdown-h2 mt-6 mb-2.5 font-bold text-[var(--text)] tracking-tight"
        >
          {renderInlineMarkdown(trimmed.slice(3))}
        </h2>,
      );
      continue;
    }
    if (trimmed.startsWith('# ')) {
      flushParagraph();
      elements.push(
        <h1
          key={elements.length}
          className="markdown-h1 mt-7 mb-3 font-extrabold text-[var(--text)] tracking-tight"
        >
          {renderInlineMarkdown(trimmed.slice(2))}
        </h1>,
      );
      continue;
    }

    // Blank line ends current paragraph
    if (!trimmed) {
      flushParagraph();
      continue;
    }

    // Standard paragraph line (preserves line breaks inside paragraph via <br />)
    paragraphLines.push(line);
  }

  flushParagraph();
  flushTable();
  flushList();
  flushQuote();

  return <>{elements}</>;
}

type MarkdownSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'code'; lang: string; code: string };

function splitMarkdownSegments(content: string): MarkdownSegment[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const segments: MarkdownSegment[] = [];
  let textBuffer: string[] = [];
  let codeBuffer: string[] | null = null;
  let codeLang = '';

  const flushText = () => {
    if (textBuffer.length > 0) {
      segments.push({ kind: 'markdown', text: textBuffer.join('\n') });
      textBuffer = [];
    }
  };

  for (const line of lines) {
    if (codeBuffer === null) {
      const openMatch = line.match(/^\s*```(.*)$/);
      if (openMatch) {
        flushText();
        const info = openMatch[1].trim();
        codeLang = info && !info.includes(' ') ? info : info.split(/\s+/)[0] ?? '';
        codeBuffer = [];
        continue;
      }
      textBuffer.push(line);
    } else {
      if (/^\s*```\s*$/.test(line)) {
        segments.push({ kind: 'code', lang: codeLang, code: codeBuffer.join('\n') });
        codeBuffer = null;
        codeLang = '';
        continue;
      }
      codeBuffer.push(line);
    }
  }

  if (codeBuffer !== null) {
    segments.push({ kind: 'code', lang: codeLang, code: codeBuffer.join('\n') });
  } else {
    flushText();
  }

  return segments;
}

/**
 * Sanitized Markdown renderer for Cosmic Agent with code block headers,
 * copy buttons, safe URL validation, escaped HTML, and preserved line breaks.
 */
export function MarkdownRenderer({ content, className = '' }: MarkdownProps) {
  const segments = useMemo(() => splitMarkdownSegments(content), [content]);

  return (
    <div className={`markdown-content prose-cosmic ${className}`.trim()}>
      {segments.map((segment, index) => {
        if (segment.kind === 'code') {
          const langDisplay = normalizeLanguage(segment.lang);
          return (
            <div className="code-block" key={index}>
              <div className="code-head">
                <span className="code-head-lang">
                  <AppIcon name="chrome.terminal" size={12} className="text-[var(--accent)]" />
                  <span className="font-mono text-[11px] font-semibold tracking-wide uppercase">
                    {langDisplay}
                  </span>
                </span>
                <CopyButton text={segment.code} />
              </div>
              <pre className="code-pre">
                <code className="font-mono">{segment.code}</code>
              </pre>
            </div>
          );
        }
        return <MarkdownBlock key={index} text={segment.text} />;
      })}
    </div>
  );
}
