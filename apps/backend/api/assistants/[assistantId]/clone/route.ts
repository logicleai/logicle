import { error, errorSpec, forbidden, notFound, ok, operation, responseSpec } from '@/lib/routes'
import * as dto from '@/types/dto'
import {
  assistantSharingData,
  assistantVersionEnabledTools,
  assistantVersionFiles,
  assistantVersionSatellites,
  createAssistantWithId,
  getAssistant,
  getAssistantVersion,
  parseContextCompression,
} from '@/models/assistant'
import { getImageAsDataUri } from '@/models/images'
import { getUserWorkspaceMemberships } from '@/models/user'
import { isSharedWithAllOrAnyWorkspace } from '@/types/dto'
import { cloneFilesForOwner, deleteFilesOfOwner } from '@/models/file'
import { nanoid } from 'nanoid'

export const dynamic = 'force-dynamic'

export const POST = operation({
  name: 'Clone assistant',
  description: 'Clone a published assistant.',
  authentication: 'user',
  responses: [responseSpec(201), errorSpec(400), errorSpec(403), errorSpec(404)] as const,
  implementation: async ({ params, session }) => {
    const assistantId = params.assistantId
    const assistant = await getAssistant(assistantId)
    if (!assistant) {
      return notFound(`There is no assistant with id ${assistantId}`)
    }
    if (assistant.provisioned) {
      return forbidden(`Can't clone provisioned assistant ${assistantId}`)
    }
    if (assistant.owner !== session.userId) {
      const enabledWorkspaces = (await getUserWorkspaceMemberships(session.userId)).map((m) => m.id)
      const sharingData = await assistantSharingData(assistant.id)
      if (!isSharedWithAllOrAnyWorkspace(sharingData, enabledWorkspaces)) {
        return forbidden(`You're not authorized to clone assistant ${assistantId}`)
      }
    }
    if (!assistant.publishedVersionId) {
      return error(400, `Assistant ${assistantId} has never been published`)
    }
    const assistantVersion = await getAssistantVersion(assistant.publishedVersionId)
    if (!assistantVersion) {
      return forbidden(`Assistant is not published`)
    }

    const newAssistantId = nanoid()
    const originalFiles = await assistantVersionFiles(assistantVersion.id)
    const clonedFileIds = await cloneFilesForOwner({
      fileIds: originalFiles.map((file) => file.id),
      owner: { ownerType: 'ASSISTANT', ownerId: newAssistantId },
      userId: session.userId,
    })
    const clonedFiles = originalFiles.map((file) => ({
      ...file,
      id: clonedFileIds.get(file.id) ?? file.id,
    }))

    const assistantDraft: dto.InsertableAssistantDraft = {
      ...assistantVersion,
      name: `Copy of ${assistantVersion.name}`,
      iconUri: assistantVersion.imageId ? await getImageAsDataUri(assistantVersion.imageId) : null,
      tools: await assistantVersionEnabledTools(assistantVersion.id),
      files: clonedFiles,
      prompts: JSON.parse(assistantVersion.prompts),
      tags: JSON.parse(assistantVersion.tags),
      subAssistants: assistantVersion.subAssistants
        ? JSON.parse(assistantVersion.subAssistants)
        : undefined,
      satellites: await assistantVersionSatellites(assistantVersion.id),
      contextCompression: parseContextCompression(assistantVersion.contextCompression),
    }
    try {
      const created = await createAssistantWithId(
        newAssistantId,
        assistantDraft,
        session.userId,
        false
      )
      return ok(created, 201)
    } catch (e) {
      await deleteFilesOfOwner({ ownerType: 'ASSISTANT', ownerId: newAssistantId })
      throw e
    }
  },
})
