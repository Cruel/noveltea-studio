import type { RefObject } from 'react'
import { Button } from './ui/button'
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel } from './ui/alert-dialog'

export function DeleteThreadDialog({ title, busy, error, onClose, onConfirm, trigger }: {
  title: string | undefined; busy: boolean; error: string; onClose: () => void; onConfirm: () => void; trigger?: RefObject<HTMLButtonElement | null>
}) {
  return <AlertDialog open={title !== undefined} onOpenChange={open => { if (!open && !busy) onClose() }}>
    <AlertDialogContent finalFocus={trigger}>
      <AlertDialogTitle>Delete {title}?</AlertDialogTitle>
      <AlertDialogDescription>Remove this Thread, its linked worktree, and execution checkpoints. Committed Git history is preserved. Uncommitted changes must be resolved first.</AlertDialogDescription>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions justify-end"><AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
        <Button variant="destructive" disabled={busy || title === undefined} onClick={onConfirm}>Delete Thread</Button></div>
    </AlertDialogContent>
  </AlertDialog>
}
