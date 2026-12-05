import type { TurnUsage } from '@noveltea/engine'

const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

/** Only display a partition if it accounts for the entire reported token total. */
export function UsageSummary({ usage, elapsed = false, compact = false }: { usage: Pick<TurnUsage, 'calls' | 'tokens' | 'costUsd' | 'tokenBreakdown'> & Partial<Pick<TurnUsage, 'elapsedMs'>>; elapsed?: boolean; compact?: boolean }) {
  const parts = usage.tokenBreakdown
  const known = parts && [parts.input, parts.cacheRead, parts.cacheWrite, parts.output].every(n => Number.isSafeInteger(n) && n >= 0)
    && parts.input + parts.cacheRead + parts.cacheWrite + parts.output === usage.tokens
  const uncached = known ? parts.input + parts.cacheWrite : 0
  const totalInput = known ? uncached + parts.cacheRead : 0
  return <span className="inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 tabular-nums">
    <span>{integer.format(usage.calls)} calls · {integer.format(usage.tokens)} tokens · ${usage.costUsd.toFixed(4)}{elapsed && typeof usage.elapsedMs === 'number' ? ' · ' + integer.format(usage.elapsedMs) + ' ms' : ''}</span>
    {known ? <>
      <span className="text-foreground font-medium" title="Input not served from the provider cache, including cache writes; excludes generated output">· {integer.format(uncached)} uncached input</span>
      {!compact && <>
        <span title="Cached input tokens read from the provider's prompt cache">· {integer.format(parts.cacheRead)} cached input{totalInput > 0 ? ' (' + (parts.cacheRead / totalInput * 100).toFixed(1) + '% hit)' : ''}</span>
        <span>· {integer.format(parts.output)} output</span>
        {parts.cacheWrite > 0 && <span title="Included in uncached input">· {integer.format(parts.cacheWrite)} cache writes</span>}
      </>}
    </> : usage.tokens > 0 ? <span title="This Turn predates cache breakdown tracking or the provider did not report a complete partition">· Cache breakdown unavailable</span> : null}
  </span>
}
