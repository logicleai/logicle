import { errorSpec, noBody, notFound, operation, responseSpec } from '@/lib/routes'
import { getWorkspace } from '@/models/workspace'
import { db } from 'db/database'
import { updateableWorkspaceMemberSchema } from '@/types/dto/workspace'

export const PATCH = operation({
  name: 'Update workspace member',
  description: 'Update a workspace member role.',
  authentication: 'admin',
  requestBodySchema: updateableWorkspaceMemberSchema,
  responses: [responseSpec(204), errorSpec(404)] as const,
  implementation: async ({ params, body }) => {
    const workspace = await getWorkspace({ workspaceId: params.workspaceId })
    if (!workspace) {
      return notFound()
    }
    await db
      .updateTable('WorkspaceMember')
      .set(body)
      .where((eb) =>
        eb.and([eb('userId', '=', params.userId), eb('workspaceId', '=', workspace.id)])
      )
      .execute()
    return noBody()
  },
})
