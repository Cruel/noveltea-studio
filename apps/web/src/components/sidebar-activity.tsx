import { CircleAlert, CircleHelp, CirclePause, LoaderCircle } from 'lucide-react'
import type { ActivityStatus } from '../lib/thread-activity'

export const activityLabels: Record<ActivityStatus, string> = {
  active: 'Running', paused: 'Paused or awaiting author input', interrupted: 'Interrupted', unavailable: 'Status unavailable',
}
export function ActivityIndicator({ status, label = activityLabels[status] }: { status: ActivityStatus; label?: string }) {
  const Icon = status === 'active' ? LoaderCircle : status === 'paused' ? CirclePause : status === 'interrupted' ? CircleAlert : CircleHelp
  return <span className="inline-flex shrink-0 items-center" title={label} aria-hidden="true" data-activity-status={status}>
    <Icon className={'size-3.5 ' + (status === 'active' ? 'text-working animate-[spin_2s_linear_infinite] motion-reduce:animate-none' : status === 'paused' ? 'text-warning' : status === 'interrupted' ? 'text-destructive' : 'text-muted-foreground')} />
  </span>
}
export function storyActivityLabel(activity: { counts: Partial<Record<ActivityStatus, number>> }) {
  return (Object.entries(activity.counts) as [ActivityStatus, number][]).map(([status, count]) => `${count} ${activityLabels[status].toLowerCase()} Thread${count === 1 ? '' : 's'}`).join(', ')
}
export function StoryActivityIndicators({ activity }: { activity: { status: ActivityStatus; counts: Partial<Record<ActivityStatus, number>> } }) {
  return <>
    {activity.counts.active && <ActivityIndicator status="active" label={`${activity.counts.active} running Thread${activity.counts.active === 1 ? '' : 's'}`} />}
    {activity.status !== 'active' && <ActivityIndicator status={activity.status} label={storyActivityLabel(activity)} />}
  </>
}
