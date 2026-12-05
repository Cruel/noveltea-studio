import Markdown from 'react-markdown'

// Agent and Story text is untrusted. Render links and images as text only.
export function SafeMarkdown({ children, className = '' }: { children: string; className?: string }) {
  return <div className={'markdown-source ' + className}>
    <Markdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{children}</Markdown>
  </div>
}

/** Separate metadata from prose, without interpreting authored headings. */
export function splitMarkdownFrontmatter(markdown: string): { frontmatter?: string; body: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  return match ? { frontmatter: match[1], body: markdown.slice(match[0].length) } : { body: markdown }
}
