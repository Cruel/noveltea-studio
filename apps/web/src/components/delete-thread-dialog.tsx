import type { RefObject } from 'react'
import { Button } from './ui/button'
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel } from './ui/alert-dialog'

export function DeleteThreadDialog({ kind = 'thread', title, busy, error, onClose, onConfirm, trigger }: {
  kind?: 'repository' | 'story' | 'thread'; title: string | undefined; busy: boolean; error: string; onClose: () => void; onConfirm: () => void; trigger?: RefObject<HTMLButtonElement | null>
}) {
  const label = kind === 'repository' ? 'Repository' : kind === 'story' ? 'Story' : 'Thread'
  const scope = kind === 'repository' ? 'This removes the Repository registration, all dependent Stories and Threads, and its Studio-owned Git storage, including private refs and worktrees.' :
    kind === 'story' ? 'This removes the Story registration, all its Threads, and their Studio-owned worktrees and private refs.' :
    'This removes the Thread and its Studio-owned worktree and private refs.'
  return <AlertDialog open={title !== undefined} onOpenChange={open => { if (!open && !busy) onClose() }}>
    <AlertDialogContent finalFocus={trigger}>
      <AlertDialogTitle>Delete {title}?</AlertDialogTitle>
      <AlertDialogDescription>{scope} Execution checkpoints, conversation and session history are permanently removed. External repositories, local source checkouts, remote branches and PRs/MRs are not deleted. Uncommitted changes must be resolved first.</AlertDialogDescription>
      {error && <p className="text-destructive p-3 wrap-anywhere" role="alert">{error}</p>}
      <div className="flex items-center gap-1 flex-wrap justify-end"><AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
        <Button variant="destructive" disabled={busy || title === undefined} onClick={onConfirm}>Delete {label}</Button></div>
    </AlertDialogContent>
  </AlertDialog>
}
