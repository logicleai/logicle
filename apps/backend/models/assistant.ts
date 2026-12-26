import * as dto from '@/types/dto'
import { db } from 'db/database'
import * as schema from '@/db/schema'
import { nanoid } from 'nanoid'
import { BuildableTool, dbToolToBuildableTool, filterVisibleToolIds } from './tool'
import { filterVisibleSatelliteIds } from './satellite'
import { Expression, type Kysely, SqlBool, SqliteAdapter, sql } from 'kysely'
import { getOrCreateImageFromDataUri } from './images'
import { getBackendsWithModels } from './backend'
import { listUsableMcpOAuthContexts, listUserSecretStatuses } from './userSecrets'
import { isUserProvidedApiKey, USER_SECRET_TYPE } from '@/lib/userSecrets/constants'
import { getMcpToolAvailability } from '@/lib/tools/schemas'

export function parseContextCompression(raw: string | null | undefined): dto.ContextCompressionConfig {
  if (!raw) return null
  try {
    return JSON.parse(raw) as dto.ContextCompressionConfig
  } catch {
    return null
  }
}

function serializeContextCompression(config: dto.ContextCompressionConfig): string | null {
  return config ? JSON.stringify(config) : null
}

function toAssistantFileAssociation(
  assistantVersionId: string,
  files: dto.AssistantFile[]
): schema.AssistantVersionFile[] {
  return files.map((f, index) => {
    return {
      assistantVersionId,
      fileId: f.id,
      order: index,
    }
  })
}

function toAssistantToolAssociation(
  assistantVersionId: string,
  toolIds: string[]
): schema.AssistantVersionToolAssociation[] {
  return toolIds.map((t) => {
    return {
      assistantVersionId,
      toolId: t,
    }
  })
}

function toAssistantSatelliteAssociation(
  assistantVersionId: string,
  satelliteIds: string[]
): schema.AssistantVersionSatelliteAssociation[] {
  return satelliteIds.map((satelliteId) => {
    return {
      assistantVersionId,
      satelliteId,
    }
  })
}

/** Only a file the acting user currently owns, or one already belonging to this
 * same assistant (kept across an edit), may be attached to an assistant's
 * knowledge set — assistant knowledge files are trusted server-side and sent
 * to the LLM for any user of the assistant without a further per-viewer
 * access check, so anything else must be rejected before it is associated. */
const assertFilesAttachableToAssistant = async (
  assistantId: string,
  fileIds: string[],
  userId: string
): Promise<void> => {
  const uniqueIds = [...new Set(fileIds)]
  if (uniqueIds.length === 0) return
  const rows = await db
    .selectFrom('File')
    .select(['id', 'ownerType', 'ownerId'])
    .where('id', 'in', uniqueIds)
    .execute()
  const rowById = new Map(rows.map((r) => [r.id, r]))
  for (const id of uniqueIds) {
    const row = rowById.get(id)
    const allowed =
      row !== undefined &&
      ((row.ownerType === 'USER' && row.ownerId === userId) ||
        (row.ownerType === 'ASSISTANT' && row.ownerId === assistantId))
    if (!allowed) {
      throw new Error(`File ${id} cannot be attached to assistant ${assistantId}`)
    }
  }
}

/** A tool not visible to the acting editor (private tool they're not an admin
 * for, or a workspace tool outside their workspaces) must never be attached
 * to an assistant — the tool's own visibility rules are the only thing that
 * decides who can ever invoke it, so an assistant referencing an invisible
 * tool would otherwise let it slip into a run undetected. */
const assertToolsAttachableToAssistant = async (
  toolIds: string[],
  editorId: string
): Promise<void> => {
  const uniqueIds = [...new Set(toolIds)]
  if (uniqueIds.length === 0) return
  const visible = await filterVisibleToolIds({ userId: editorId }, uniqueIds)
  for (const id of uniqueIds) {
    if (!visible.has(id)) {
      throw new Error(`Tool ${id} is not accessible and cannot be attached to an assistant`)
    }
  }
}

/** Same rule as assertToolsAttachableToAssistant, for satellites: a satellite
 * not visible to the acting editor must never be attached to an assistant,
 * since that would let its owner's connection be invoked by any user of the
 * assistant. */
const assertSatellitesAttachableToAssistant = async (
  satelliteIds: string[],
  editorId: string
): Promise<void> => {
  const uniqueIds = [...new Set(satelliteIds)]
  if (uniqueIds.length === 0) return
  const visible = await filterVisibleSatelliteIds({ userId: editorId }, uniqueIds)
  for (const id of uniqueIds) {
    if (!visible.has(id)) {
      throw new Error(`Satellite ${id} is not accessible and cannot be attached to an assistant`)
    }
  }
}

const transferFilesToAssistantOwner = async (
  assistantId: string,
  fileIds: string[],
  userId: string,
  executor: Kysely<schema.DB> = db
): Promise<void> => {
  if (fileIds.length === 0) return
  await executor
    .updateTable('File')
    .set({ ownerType: 'ASSISTANT', ownerId: assistantId })
    .where('id', 'in', fileIds)
    .where('ownerType', '=', 'USER')
    .where('ownerId', '=', userId)
    .execute()
}

export const getAssistantVersion = async (
  assistantVersionId: string
): Promise<schema.AssistantVersion | undefined> => {
  return db
    .selectFrom('AssistantVersion')
    .selectAll()
    .where('id', '=', assistantVersionId)
    .executeTakeFirst()
}

export const getAssistantVersions = async (
  assistantId: string
): Promise<dto.AssistantVersion[]> => {
  const result = await db
    .selectFrom('AssistantVersion')
    .innerJoin('Assistant', (join) =>
      join.onRef('Assistant.id', '=', 'AssistantVersion.assistantId')
    )
    .selectAll('AssistantVersion')
    .select('Assistant.draftVersionId')
    .select('Assistant.publishedVersionId')
    .where('assistantId', '=', assistantId)
    .execute()
  return result.map((r) => {
    const { draftVersionId, publishedVersionId, ...props } = r
    return {
      ...props,
      contextCompression: parseContextCompression(props.contextCompression),
      published: publishedVersionId === props.id,
      current: draftVersionId === props.id,
    }
  })
}

export const getAssistantDraft = async (
  assistant: schema.Assistant,
  assistantVersion: schema.AssistantVersion,
  sharingData: dto.Sharing[]
): Promise<dto.AssistantDraft> => {
  const { imageId, ...assistantWithoutImage } = assistantVersion
  return {
    ...assistantWithoutImage,
    owner: assistant.owner,
    provisioned: !!assistant.provisioned,
    hidden: !!assistant.hidden,
    contextCompression: parseContextCompression(assistantWithoutImage.contextCompression),
    iconUri: assistantVersion.imageId ? `/api/images/${assistantVersion.imageId}` : null,
    tools: await assistantVersionEnabledTools(assistantVersion.id),
    files: await assistantVersionFiles(assistantVersion.id),
    sharing: sharingData,
    tags: JSON.parse(assistantVersion.tags),
    prompts: JSON.parse(assistantVersion.prompts),
    subAssistants: assistantVersion.subAssistants
      ? JSON.parse(assistantVersion.subAssistants)
      : [],
    satellites: await assistantVersionSatellites(assistantVersion.id),
    pendingChanges: assistant.draftVersionId !== assistant.publishedVersionId,
  }
}

export const canUserAccessAssistant = async (
  userId: string,
  assistantId: string
): Promise<boolean> => {
  const result = await db
    .selectFrom('Assistant')
    .select('Assistant.id')
    .where('Assistant.id', '=', assistantId)
    .where('Assistant.deleted', '=', 0)
    .where((eb) =>
      eb.or([
        eb('Assistant.owner', '=', userId),
        eb.exists(
          eb
            .selectFrom('AssistantSharing')
            .selectAll('AssistantSharing')
            .whereRef('AssistantSharing.assistantId', '=', 'Assistant.id')
            .where('AssistantSharing.workspaceId', 'is', null)
        ),
        eb.exists(
          eb
            .selectFrom('AssistantSharing')
            .select('AssistantSharing.id')
            .whereRef('AssistantSharing.assistantId', '=', 'Assistant.id')
            .where(
              'AssistantSharing.workspaceId',
              'in',
              eb
                .selectFrom('WorkspaceMember')
                .select('WorkspaceMember.workspaceId')
                .where('WorkspaceMember.userId', '=', userId)
            )
        ),
      ])
    )
    .executeTakeFirst()
  return !!result
}

export const getPublishedAssistantVersion = async (
  assistantId: string
): Promise<schema.AssistantVersion | undefined> => {
  return db
    .selectFrom('Assistant')
    .innerJoin('AssistantVersion', (join) =>
      join.onRef('Assistant.publishedVersionId', '=', 'AssistantVersion.id')
    )
    .selectAll('AssistantVersion')
    .where('Assistant.id', '=', assistantId)
    .executeTakeFirst()
}

export const getUserAssistants = async (
  {
    userId,
    assistantId,
    pinned,
  }: {
    userId: string
    assistantId?: string
    pinned?: boolean
  },
  type: 'draft' | 'published'
): Promise<dto.UserAssistant[]> => {
  const assistants = await db
    .selectFrom('Assistant')
    .innerJoin('AssistantVersion', (join) =>
      type === 'draft'
        ? join.onRef('Assistant.draftVersionId', '=', 'AssistantVersion.id')
        : join.onRef('Assistant.publishedVersionId', '=', 'AssistantVersion.id')
    )
    .innerJoin('Backend', (join) => join.onRef('Backend.id', '=', 'AssistantVersion.backendId'))
    .leftJoin('AssistantUserData', (join) =>
      join.onRef('AssistantUserData.assistantId', '=', 'Assistant.id').on('userId', '=', userId)
    )
    .leftJoin('User', (join) => join.onRef('User.id', '=', 'Assistant.owner'))
    .selectAll('AssistantVersion')
    .select([
      'Assistant.deleted',
      'Assistant.provisioned',
      'Assistant.hidden',
      'Assistant.owner',
      'Assistant.id as assistantId',
      'Assistant.draftVersionId',
      'Assistant.publishedVersionId',
    ])
    .select(['AssistantUserData.pinned', 'AssistantUserData.lastUsed', 'User.name as ownerName'])
    .select([
      'Backend.id as backendId',
      'Backend.name as backendName',
      'Backend.configuration as backendConfiguration',
    ])
    .where((eb) => {
      const conditions: Expression<SqlBool>[] = []
      {
        // Authorization must apply equally to list and single-assistant lookups.
        // Draft versions are private to their owner; published versions may be shared.
        if (type === 'draft') {
          conditions.push(eb('Assistant.owner', '=', userId))
        } else {
        const oredAccessibilityConditions: Expression<SqlBool>[] = [
          eb('Assistant.owner', '=', userId),
        ]
        oredAccessibilityConditions.push(
          eb.exists(
            eb
              .selectFrom('AssistantSharing')
              .selectAll('AssistantSharing')
              .whereRef('AssistantSharing.assistantId', '=', 'Assistant.id')
              .where('AssistantSharing.workspaceId', 'is', null)
          )
        )
        oredAccessibilityConditions.push(
          eb.exists(
            eb
              .selectFrom('AssistantSharing')
              .select('AssistantSharing.id')
              .whereRef('AssistantSharing.assistantId', '=', 'Assistant.id')
              .where(
                'AssistantSharing.workspaceId',
                'in',
                eb
                  .selectFrom('WorkspaceMember')
                  .select('WorkspaceMember.workspaceId')
                  .where('WorkspaceMember.userId', '=', userId)
              )
          )
        )
        conditions.push(eb.or(oredAccessibilityConditions))
        }
        conditions.push(eb('Assistant.deleted', '=', 0))
      }
      if (pinned) {
        conditions.push(eb('AssistantUserData.pinned', '=', 1))
      }
      if (assistantId) {
        conditions.push(eb('Assistant.id', '=', assistantId))
      }
      return eb.and(conditions)
    })
    .execute()
  if (assistants.length === 0) {
    return []
  }
  const secretStatuses = await listUserSecretStatuses(userId)
  const readableSecretContexts = new Set(
    secretStatuses
      .filter((status) => status.readable && status.type === USER_SECRET_TYPE)
      .map((status) => status.context)
  )
  const readableMcpContexts = await listUsableMcpOAuthContexts(userId)
  const sharingPerAssistant = await assistantsSharingData(assistants.map((a) => a.assistantId))
  const tools = await db
    .selectFrom('AssistantVersionToolAssociation')
    .innerJoin('Tool', (join) =>
      join.onRef('Tool.id', '=', 'AssistantVersionToolAssociation.toolId')
    )
    .select('Tool.id as toolId')
    .select('Tool.name as toolName')
    .select('Tool.type as toolType')
    .select('Tool.configuration as toolConfiguration')
    .select('AssistantVersionToolAssociation.assistantVersionId')
    .where(
      'AssistantVersionToolAssociation.assistantVersionId',
      'in',
      assistants.map((a) => a.id)
    )
    .execute()

  // Collect all sub-assistant IDs across all assistants and resolve their names
  const allSubAssistantIds = new Set<string>()
  for (const a of assistants) {
    if (a.subAssistants) {
      for (const id of JSON.parse(a.subAssistants) as string[]) {
        allSubAssistantIds.add(id)
      }
    }
  }
  const subAssistantNames = new Map<string, string>()
  if (allSubAssistantIds.size > 0) {
    const rows = await db
      .selectFrom('Assistant')
      .innerJoin('AssistantVersion', (join) =>
        join.onRef('AssistantVersion.id', '=', 'Assistant.publishedVersionId')
      )
      .select(['Assistant.id', 'AssistantVersion.name'])
      .where('Assistant.id', 'in', [...allSubAssistantIds])
      .execute()
    for (const row of rows) {
      subAssistantNames.set(row.id, row.name)
    }
  }

  return assistants.map((assistant) => {
    let requiresUserKey = false
    try {
      const config = JSON.parse(assistant.backendConfiguration ?? '{}') as Record<string, unknown>
      requiresUserKey = isUserProvidedApiKey(config.apiKey as string | undefined)
    } catch {
      requiresUserKey = false
    }
    const hasReadableKey = readableSecretContexts.has(assistant.backendId)
    const usability =
      requiresUserKey && !hasReadableKey
        ? {
            state: 'need-api-key' as const,
            backendId: assistant.backendId,
            backendName: assistant.backendName,
          }
        : { state: 'usable' as const }
    const assistantTools = tools
      .filter((t) => t.assistantVersionId === assistant.id)
      .map((t) => {
        let availability: 'ok' | 'require-auth' = 'ok'
        if (t.toolType === 'mcp') {
          availability = getMcpToolAvailability(
            t.toolConfiguration ?? '{}',
            readableMcpContexts.has(t.toolId)
          )
        }
        return {
          id: t.toolId,
          name: t.toolName,
          type: t.toolType,
          availability,
        }
      })
    return {
      id: assistant.assistantId,
      versionId: assistant.id,
      backendId: assistant.backendId,
      name: assistant.name,
      description: assistant.description,
      iconUri: assistant.imageId ? `/api/images/${assistant.imageId}` : null,
      createdAt: assistant.createdAt,
      updatedAt: assistant.updatedAt,
      pinned: assistant.pinned === 1,
      model: assistant.model,
      usability,
      lastUsed: assistant.lastUsed,
      sharing: sharingPerAssistant.get(assistant.assistantId) ?? [],
      tags: JSON.parse(assistant.tags),
      prompts: JSON.parse(assistant.prompts),
      owner: assistant.owner,
      ownerName: assistant.ownerName ?? '',
      cloneable: !assistant.provisioned,
      hidden: !!assistant.hidden,
      tokenLimit: assistant.tokenLimit,
      tools: assistantTools,
      subAssistants: assistant.subAssistants
        ? (JSON.parse(assistant.subAssistants) as string[]).map((id) => ({
            id,
            name: subAssistantNames.get(id) ?? id,
          }))
        : undefined,
      pendingChanges: assistant.draftVersionId !== assistant.publishedVersionId,
    }
  })
}

export const getAssistantsWithOwner = async ({
  userId,
}: {
  userId?: string
}): Promise<dto.AssistantWithOwner[]> => {
  const result = await db
    .selectFrom('Assistant')
    .innerJoin('AssistantVersion', (join) =>
      join.onRef('AssistantVersion.id', '=', 'Assistant.publishedVersionId')
    )
    .leftJoin('User', (join) => join.onRef('User.id', '=', 'Assistant.owner'))
    .selectAll('AssistantVersion')
    .select(['Assistant.owner', 'Assistant.provisioned', 'Assistant.hidden'])
    .select('User.name as ownerName')
    .where('deleted', '=', 0)
    .where((eb) => {
      const conditions: Expression<SqlBool>[] = []
      if (userId) {
        conditions.push(eb('owner', '=', userId))
      }
      return eb.and(conditions)
    })
    .execute()
  const sharingData = await assistantsSharingData(result.map((a) => a.assistantId))
  const backendModels = (await getBackendsWithModels()).flatMap((b) => {
    return b.models
  })
  return result.map((a) => {
    return {
      ...a,
      provisioned: !!a.provisioned,
      hidden: !!a.hidden,
      ownerName: a.ownerName ?? '',
      sharing: sharingData.get(a.assistantId) ?? [],
      iconUri: a.imageId ? `/api/images/${a.imageId}` : a.imageId,
      imageId: undefined,
      modelName: backendModels.find((m) => m.id === a.model)?.name ?? a.model,
      tags: JSON.parse(a.tags),
      prompts: JSON.parse(a.prompts),
    }
  })
}

export const createAssistantWithId = async (
  id: string,
  assistant: dto.InsertableAssistantDraft,
  owner: string,
  provisioned: boolean
) => {
  const now = new Date().toISOString()
  const imageId =
    assistant.iconUri != null ? await getOrCreateImageFromDataUri(assistant.iconUri) : null
  const {
    tools: dtoTools,
    files: dtoFiles,
    iconUri: dtoIconUri,
    subAssistants: dtoSubAssistants,
    satellites: dtoSatellites,
    ...assistantWithoutExcluded
  } = assistant
  const withoutTools: schema.AssistantVersion = {
    ...assistantWithoutExcluded,
    versionName: assistantWithoutExcluded.versionName ?? null,
    id: id,
    assistantId: id,
    createdAt: now,
    updatedAt: now,
    tags: JSON.stringify(assistant.tags),
    prompts: JSON.stringify(assistant.prompts),
    subAssistants: dtoSubAssistants ? JSON.stringify(dtoSubAssistants) : null,
    imageId: imageId,
    contextCompression: serializeContextCompression(assistant.contextCompression),
  }

  // Everything is checked before the transaction, and written in it: an
  // assistant that cannot be created leaves nothing behind.
  const tools = toAssistantToolAssociation(id, dtoTools)
  await assertToolsAttachableToAssistant(dtoTools, owner)
  const satellites = toAssistantSatelliteAssociation(id, dtoSatellites ?? [])
  await assertSatellitesAttachableToAssistant(dtoSatellites ?? [], owner)
  const files = toAssistantFileAssociation(id, dtoFiles)
  const fileIds = files.map((f) => f.fileId)
  await assertFilesAttachableToAssistant(id, fileIds, owner)

  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('Assistant')
      .values({
        id,
        draftVersionId: null,
        publishedVersionId: null,
        provisioned: provisioned ? 1 : 0,
        deleted: 0,
        owner: owner,
        hidden: 0,
      })
      .execute()
    await trx.insertInto('AssistantVersion').values(withoutTools).executeTakeFirstOrThrow()
    await trx
      .updateTable('Assistant')
      .set({
        draftVersionId: id,
        publishedVersionId: id,
      })
      .where('id', '=', id)
      .execute()
    if (tools.length !== 0) {
      await trx.insertInto('AssistantVersionToolAssociation').values(tools).execute()
    }
    if (satellites.length !== 0) {
      await trx.insertInto('AssistantVersionSatelliteAssociation').values(satellites).execute()
    }
    if (files.length !== 0) {
      await trx.insertInto('AssistantVersionFile').values(files).execute()
      await transferFilesToAssistantOwner(id, fileIds, owner, trx)
    }
  })

  const created = await getAssistantVersion(id)
  if (!created) {
    throw new Error('Creation failed')
  }
  return {
    ...created,
    tools,
    satellites,
  }
}

export const createAssistant = async (assistant: dto.InsertableAssistantDraft, owner: string) => {
  const id = nanoid()
  return createAssistantWithId(id, assistant, owner, false)
}

export const getAssistant = async (assistantId: string): Promise<schema.Assistant | undefined> => {
  return await db
    .selectFrom('Assistant')
    .selectAll()
    .where('id', '=', assistantId)
    .executeTakeFirst()
}

export const cloneAssistantVersion = async (assistantVersionId: string) => {
  const id = nanoid()
  const assistantVersion = await getAssistantVersion(assistantVersionId)
  if (!assistantVersion) {
    throw new Error('Trying to clone a non existing assistant')
  }
  await db
    .insertInto('AssistantVersion')
    .values({ ...assistantVersion, id })
    .execute()

  const files = await db
    .selectFrom('AssistantVersionFile')
    .where('assistantVersionId', '=', assistantVersion.id)
    .select(['fileId', 'order'])
    .execute()
  if (files.length) {
    await db
      .insertInto('AssistantVersionFile')
      .values(
        files.map((f) => {
          return { fileId: f.fileId, assistantVersionId: id, order: f.order }
        })
      )
      .execute()
  }

  const tools = await db
    .selectFrom('AssistantVersionToolAssociation')
    .where('assistantVersionId', '=', assistantVersion.id)
    .select('toolId')
    .execute()
  if (tools.length) {
    await db
      .insertInto('AssistantVersionToolAssociation')
      .values(
        tools.map((t) => {
          return { toolId: t.toolId, assistantVersionId: id }
        })
      )
      .execute()
  }

  const satellites = await db
    .selectFrom('AssistantVersionSatelliteAssociation')
    .where('assistantVersionId', '=', assistantVersion.id)
    .select('satelliteId')
    .execute()
  if (satellites.length) {
    await db
      .insertInto('AssistantVersionSatelliteAssociation')
      .values(
        satellites.map((s) => {
          return { satelliteId: s.satelliteId, assistantVersionId: id }
        })
      )
      .execute()
  }
  return id
}

export const updateAssistantDraft = async (
  assistantId: string,
  changeSet: dto.UpdateableAssistantDraft,
  userId: string
) => {
  const assistant = await getAssistant(assistantId)
  if (!assistant) {
    throw new Error(`Can't find assistant ${assistantId}`)
  }
  if (!assistant.draftVersionId) {
    throw new Error(`Assistant ${assistantId} has no draft to update`)
  }
  if (Object.values(changeSet).every((value) => value === undefined)) {
    return
  }
  let assistantVersionId = assistant.draftVersionId
  if (assistant.draftVersionId === assistant.publishedVersionId) {
    // We use same versions for draft and published, to notify "no edits".
    // But we are going to edit, so we have to create a new version
    assistantVersionId = await cloneAssistantVersion(assistant.draftVersionId)
    await db
      .updateTable('Assistant')
      .set('draftVersionId', assistantVersionId)
      .where('Assistant.id', '=', assistantId)
      .execute()
  }
  return updateAssistantVersion(assistantVersionId, changeSet, userId)
}

export const updateAssistantHidden = async (assistantId: string, hidden: boolean) => {
  await db
    .updateTable('Assistant')
    .set({
      hidden: hidden ? 1 : 0,
    })
    .where('id', '=', assistantId)
    .execute()
}

export const updateAssistantVersion = async (
  assistantVersionId: string,
  assistant: dto.UpdateableAssistantDraft,
  userId: string
) => {
  const {
    files: dtoFiles,
    tools: dtoTools,
    iconUri: dtoIconUri,
    subAssistants: dtoSubAssistants,
    satellites: dtoSatellites,
    ...assistantCleaned
  } = assistant
  if (assistant.files) {
    const assistantVersion = await db
      .selectFrom('AssistantVersion')
      .select('assistantId')
      .where('id', '=', assistantVersionId)
      .executeTakeFirstOrThrow()

    const fileAssociations = toAssistantFileAssociation(assistantVersionId, assistant.files)
    if (fileAssociations.length !== 0) {
      await assertFilesAttachableToAssistant(
        assistantVersion.assistantId,
        fileAssociations.map((f) => f.fileId),
        userId
      )
    }
    await db
      .deleteFrom('AssistantVersionFile')
      .where('assistantVersionId', '=', assistantVersionId)
      .execute()
    if (fileAssociations.length !== 0) {
      await db.insertInto('AssistantVersionFile').values(fileAssociations).execute()
      await transferFilesToAssistantOwner(
        assistantVersion.assistantId,
        fileAssociations.map((f) => f.fileId),
        userId
      )
    }
  }
  if (assistant.tools) {
    const tools = toAssistantToolAssociation(assistantVersionId, assistant.tools)
    if (tools.length !== 0) {
      await assertToolsAttachableToAssistant(assistant.tools, userId)
    }
    // TODO: delete all and insert all might be replaced by differential logic
    await deleteAssistantVersionToolAssociations(assistantVersionId)
    if (tools.length !== 0) {
      await db.insertInto('AssistantVersionToolAssociation').values(tools).execute()
    }
  }
  if (dtoSatellites) {
    const satellites = toAssistantSatelliteAssociation(assistantVersionId, dtoSatellites)
    if (satellites.length !== 0) {
      await assertSatellitesAttachableToAssistant(dtoSatellites, userId)
    }
    await deleteAssistantVersionSatelliteAssociations(assistantVersionId)
    if (satellites.length !== 0) {
      await db.insertInto('AssistantVersionSatelliteAssociation').values(satellites).execute()
    }
  }
  const imageId =
    assistant.iconUri == null
      ? assistant.iconUri
      : await getOrCreateImageFromDataUri(assistant.iconUri)
  const assistantObj: Partial<schema.AssistantVersion> = {
    ...assistantCleaned,
    id: undefined,
    imageId,
    createdAt: undefined,
    updatedAt: new Date().toISOString(),
    tags: JSON.stringify(assistant.tags),
    prompts: JSON.stringify(assistant.prompts),
    subAssistants:
      dtoSubAssistants !== undefined ? JSON.stringify(dtoSubAssistants) : undefined,
    contextCompression:
      assistant.contextCompression !== undefined
        ? serializeContextCompression(assistant.contextCompression)
        : undefined,
  }
  return db
    .updateTable('AssistantVersion')
    .set(assistantObj)
    .where('id', '=', assistantVersionId)
    .execute()
}

export const updateAssistantUserData = async (
  assistantId: string,
  userId: string,
  data: Partial<dto.AssistantUserData>
) => {
  return db
    .insertInto('AssistantUserData')
    .values({
      assistantId,
      userId,
      ...data,
      pinned: data.pinned ? 1 : 0,
    })
    .onConflict((oc) =>
      oc.columns(['userId', 'assistantId']).doUpdateSet({
        ...data,
        pinned: data.pinned !== undefined ? (data.pinned ? 1 : 0) : undefined,
      })
    )
    .executeTakeFirst()
}

export const assistantsSharingData = async (
  assistantIds: string[]
): Promise<Map<string, dto.Sharing[]>> => {
  const result = new Map<string, dto.Sharing[]>()
  if (assistantIds.length === 0) {
    return result
  }
  const sharingList = await db
    .selectFrom('AssistantSharing')
    .leftJoin('Workspace', (join) =>
      join.onRef('Workspace.id', '=', 'AssistantSharing.workspaceId')
    )
    .selectAll()
    .select('Workspace.name as workspaceName')
    .where('AssistantSharing.assistantId', 'in', assistantIds)
    .execute()
  sharingList.forEach((s) => {
    let group = result.get(s.assistantId)
    if (!group) {
      group = []
      result.set(s.assistantId, group)
    }
    if (s.workspaceId) {
      group.push({
        type: 'workspace',
        workspaceId: s.workspaceId,
        workspaceName: s.workspaceName || '',
      })
    } else {
      group.push({ type: 'all' })
    }
  })
  return result
}

// list all associated tools
export const assistantVersionTools = async (assistantId: string): Promise<BuildableTool[]> => {
  const tools = await db
    .selectFrom('AssistantVersionToolAssociation')
    .innerJoin('Tool', (join) =>
      join.onRef('Tool.id', '=', 'AssistantVersionToolAssociation.toolId')
    )
    .selectAll('Tool')
    .where('AssistantVersionToolAssociation.assistantVersionId', '=', assistantId)
    .execute()
  return tools.map(dbToolToBuildableTool)
}

export const assistantSharingData = async (assistantId: string): Promise<dto.Sharing[]> => {
  const sharingDataMapPerAssistantId = await assistantsSharingData([assistantId])
  const sharingData = sharingDataMapPerAssistantId.get(assistantId)
  return sharingData ?? []
}

export const deleteAssistant = async (assistantId: string) => {
  return db.deleteFrom('Assistant').where('id', '=', assistantId).executeTakeFirstOrThrow()
}

const deleteAssistantVersionToolAssociations = async (assistantId: string) => {
  await db
    .deleteFrom('AssistantVersionToolAssociation')
    .where('assistantVersionId', '=', assistantId)
    .execute()
}

const deleteAssistantVersionSatelliteAssociations = async (assistantVersionId: string) => {
  await db
    .deleteFrom('AssistantVersionSatelliteAssociation')
    .where('assistantVersionId', '=', assistantVersionId)
    .execute()
}

export const setAssistantDeleted = async (assistantId: string) => {
  return await db
    .updateTable('Assistant')
    .set('deleted', 1)
    .where('id', '=', assistantId)
    .executeTakeFirstOrThrow()
}

// list all tools with enable flag for a given assistant
export const assistantVersionEnabledTools = async (assistantVersionId: string) => {
  const tools = await db
    .selectFrom('AssistantVersionToolAssociation')
    .select('AssistantVersionToolAssociation.toolId')
    .where('AssistantVersionToolAssociation.assistantVersionId', '=', assistantVersionId)
    .execute()
  return tools.map((t) => t.toolId)
}

// list all satellites directly attached to a given assistant version
export const assistantVersionSatellites = async (assistantVersionId: string): Promise<string[]> => {
  const rows = await db
    .selectFrom('AssistantVersionSatelliteAssociation')
    .select('satelliteId')
    .where('assistantVersionId', '=', assistantVersionId)
    .execute()
  return rows.map((r) => r.satelliteId)
}

// list all associated files
export const assistantVersionFiles = async (
  assistantVersionId: string
): Promise<dto.AssistantFile[]> => {
  const files = await db
    .selectFrom('AssistantVersionFile')
    .innerJoin('File', (join) => join.onRef('AssistantVersionFile.fileId', '=', 'File.id'))
    .leftJoin('FileBlob', 'FileBlob.id', 'File.fileBlobId')
    .select([
      'File.id',
      'File.name',
      'File.type',
      'FileBlob.size as size',
      'File.createdAt',
      'AssistantVersionFile.order',
    ])
    .where('AssistantVersionFile.assistantVersionId', '=', assistantVersionId)
    .orderBy(sql`case when "AssistantVersionFile"."order" is null then 1 else 0 end`)
    .orderBy('AssistantVersionFile.order', 'asc')
    .orderBy('File.createdAt', 'asc')
    .orderBy('File.id', 'asc')
    .execute()
  return files.map((file) => ({
    id: file.id,
    name: file.name,
    type: file.type,
    size: file.size ?? 0,
    createdAt: file.createdAt,
  }))
}

export const assistantUserData = async (assistantId: string, userId: string) => {
  return db
    .selectFrom('AssistantUserData')
    .select(['AssistantUserData.pinned', 'AssistantUserData.lastUsed'])
    .where((eb) => eb.and([eb('assistantId', '=', assistantId), eb('userId', '=', userId)]))
    .executeTakeFirst()
}

export const getAssistantParentAssistants = async (
  assistantId: string
): Promise<{ id: string; name: string }[]> => {
  const isSqlite = db.getExecutor().adapter instanceof SqliteAdapter
  const subAssistantsFilter = isSqlite
    ? sql<SqlBool>`"AssistantVersion"."subAssistants" LIKE ${`%"${assistantId}"%`}`
    : sql<SqlBool>`"AssistantVersion"."subAssistants" @> ${JSON.stringify([assistantId])}::jsonb`
  return db
    .selectFrom('Assistant')
    .innerJoin('AssistantVersion', (join) =>
      join.onRef('AssistantVersion.id', '=', 'Assistant.publishedVersionId')
    )
    .select(['Assistant.id', 'AssistantVersion.name'])
    .where(subAssistantsFilter)
    .where('Assistant.deleted', '=', 0)
    .execute()
}
