import { Skeleton } from './skeleton'

export function PanelSkeleton({ label }: { label: string }) {
  return <div role="status" className="grid gap-2 p-2">
    <span className="sr-only">{label}</span>
    <Skeleton aria-hidden="true" className="h-4 w-2/3" />
    <Skeleton aria-hidden="true" className="h-12" />
  </div>
}
