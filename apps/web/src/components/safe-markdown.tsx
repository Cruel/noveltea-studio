import Markdown from 'react-markdown'

// Agent and Story text is untrusted. Render links and images as text only.
export function SafeMarkdown({ children, className = '' }: { children: string; className?: string }) {
  return <div className={'markdown-source ' + className}>
    <Markdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{children}</Markdown>
  </div>
}
