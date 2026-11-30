// Synchronous, payload-free observability for offline maintenance. Tests may
// subscribe in a disposable child process to simulate abrupt process loss.
// No environment-controlled fault switches or runtime release behavior.
import { channel } from 'node:diagnostics_channel'
const events = channel('noveltea.maintenance.boundary')
export function maintenanceBoundary(name: string) {
  if (events.hasSubscribers) events.publish(name)
}
