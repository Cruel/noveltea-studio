import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Checkbox } from '@base-ui/react/checkbox'
import { Check, GitPullRequest } from 'lucide-react'
import type { GitProvider } from '../lib/auth-config'
import type { PublicationPreview, PublishRequest } from '../lib/publication'
import { getPublicationPreview, publishRevision } from '../lib/publication-client'
import { Alert, AlertDescription, AlertTitle } from './ui/alert'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { Field, FieldLabel } from './ui/field'
import { Separator } from './ui/separator'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from './ui/sheet'

const reviewLabel = (provider: GitProvider) => provider === 'github' ? 'Pull Request' : 'Merge Request'
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Publication request failed.'

export function PublishSheet({ threadId, provider, disabled, loadPreview = getPublicationPreview, publish = publishRevision }:
  { threadId: string; provider: GitProvider; disabled?: boolean;
    loadPreview?: (threadId: string, signal?: AbortSignal) => Promise<PublicationPreview>;
    publish?: (threadId: string, input: PublishRequest) => Promise<PublicationPreview> }) {
  const [open, setOpen] = useState(false)
  const [confirmed, setConfirmed] = useState<string | null>(null)
  const client = useQueryClient()
  const queryKey = ['publication', threadId]
  const preview = useQuery({ queryKey, queryFn: ({ signal }) => loadPreview(threadId, signal),
    enabled: open, staleTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false })
  const mutation = useMutation({
    mutationFn: (input: PublishRequest) => publish(threadId, input),
    onSuccess: view => { client.setQueryData(queryKey, view); setConfirmed(null) },
  })
  const view = preview.data
  const label = reviewLabel(provider)
  const pending = preview.isFetching || mutation.isPending
  const error = mutation.error ?? preview.error
  const canPublish = view && !disabled && !pending && !error && !view.blockers.length && view.protection === 'checked' &&
    (!view.protectedFindings.length || confirmed === view.commitSha) &&
    (!view.linked || view.linked.open && view.linked.draft)
  function refresh() {
    setConfirmed(null)
    mutation.reset()
    void preview.refetch()
  }
  return <Sheet open={open} onOpenChange={next => {
    if (mutation.isPending) return
    setConfirmed(null); mutation.reset(); setOpen(next)
  }}>
    <SheetTrigger render={<Button variant="ghost" size="sm" aria-label="Publish" disabled={disabled} />}><GitPullRequest /><span className="chat-publish-label">Publish</span></SheetTrigger>
    <SheetContent side="right" closeLabel="Close Publish Sheet" className="w-[min(30rem,95vw)] gap-3">
      <SheetTitle>Publish Sheet</SheetTitle>
      <p className="text-sm text-muted-foreground">Publish a verified Story revision as a Draft {label}. Studio never merges or marks it ready.</p>
      <Separator />
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {preview.isFetching && <p role="status">Checking native validation and remote branch…</p>}
        {error && <Alert variant="destructive"><AlertTitle>Publication conflict or request failure</AlertTitle><AlertDescription>{errorMessage(error)}</AlertDescription></Alert>}
        {view && <>
          <Card size="sm">
            <CardHeader><CardTitle>Revision and destination</CardTitle></CardHeader>
            <CardContent className="space-y-2 break-all">
              <p>Commit: <code>{view.commitSha}</code></p>
              <p>Pinned baseline: <code>{view.baseSha}</code></p>
              <p>Source: <code>{view.remoteBranch}</code></p>
              <p>Target: <code>{view.targetBranch}</code></p>
            </CardContent>
          </Card>
          <Card size="sm">
            <CardHeader><CardTitle>Pre-flight validation</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              <Badge variant={view.blockers.length ? 'destructive' : 'secondary'}>{view.blockers.length ? 'Blocked' : 'Pre-flight passed'}</Badge>
              <p>Protected canon verification: {view.protection === 'checked' ? 'Checked' : 'Unverified'}</p>
              {view.diagnostics.map((d, i) => <p key={i}>{d.path ? d.path + ': ' : ''}{d.code} — {d.message}</p>)}
              {view.blockers.map((blocker, i) => <Alert key={i} variant="destructive"><AlertDescription>{blocker}</AlertDescription></Alert>)}
            </CardContent>
          </Card>
          {view.protectedFindings.length > 0 && <Card size="sm">
            <CardHeader><CardTitle>Protected canon changes</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {view.protectedFindings.map((finding, i) => <div key={i} className="space-y-1 break-words">
                <p className="font-medium">{finding.decisionId} · {finding.category.replaceAll('-', ' ')}</p>
                <p>Before: {finding.before.statement}</p>
                <p className="text-muted-foreground">{finding.before.origin} · {finding.before.authority}</p>
                <p>After: {finding.after?.statement ?? 'Removed'}</p>
                {finding.after && <p className="text-muted-foreground">{finding.after.origin} · {finding.after.authority}</p>}
                <p className="text-muted-foreground">{finding.message}</p>
              </div>)}
              <Field orientation="horizontal">
                <Checkbox.Root id="confirm-protected-canon" checked={confirmed === view.commitSha} disabled={pending || !!error || !!view.blockers.length}
                  onCheckedChange={checked => setConfirmed(checked ? view.commitSha : null)}
                  className="flex size-4 shrink-0 items-center justify-center rounded border border-input data-checked:bg-primary data-checked:text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring">
                  <Checkbox.Indicator><Check className="size-3" /></Checkbox.Indicator>
                </Checkbox.Root>
                <FieldLabel htmlFor="confirm-protected-canon">I explicitly confirm these Protected canon changes for this revision.</FieldLabel>
              </Field>
            </CardContent>
          </Card>}
          {view.linked && <Card size="sm"><CardHeader><CardTitle>Linked {label}</CardTitle></CardHeader>
            <CardContent className="space-y-2 break-all">
              <Badge variant={view.linked.open && view.linked.draft ? 'secondary' : 'destructive'}>
                {!view.linked.open ? 'Closed or merged' : view.linked.draft ? 'Open Draft' : 'Not a Draft'}
              </Badge>
              <p><a className="text-primary underline" href={view.linked.url} target="_blank" rel="noreferrer">{label} #{view.linked.number}</a></p>
              <p>Remote commit: <code>{view.linked.headSha}</code></p>
            </CardContent>
          </Card>}
          {mutation.isSuccess && <p role="status">Draft {label} published.</p>}
        </>}
      </div>
      <Separator />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={pending} onClick={refresh}>Refresh preview</Button>
        <Button disabled={!canPublish || mutation.isSuccess} onClick={() => {
          if (canPublish && view) mutation.mutate({ commitSha: view.commitSha, confirmProtectedCanon: confirmed === view.commitSha })
        }}>{mutation.isPending ? 'Publishing…' : view?.linked ? 'Update Draft ' + label : 'Create Draft ' + label}</Button>
      </div>
    </SheetContent>
  </Sheet>
}
