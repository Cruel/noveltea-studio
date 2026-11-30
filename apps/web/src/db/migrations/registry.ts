import { initial } from './0001_initial'
import { steeringDelivery } from './0002_steering_delivery'
import { multiUser } from './0003_multi_user'

// Keep names and order stable until an explicitly certified baseline adoption.
export const migrations = { '0001_initial': initial, '0002_steering_delivery': steeringDelivery, '0003_multi_user': multiUser }
