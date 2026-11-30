import { queryOptions } from '@tanstack/react-query'
import { getWorkspace } from './studio.functions'

export const workspaceQuery = queryOptions({ queryKey: ['workspace'], queryFn: () => getWorkspace() })
