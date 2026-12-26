import { db } from 'db/database'
import * as dto from '@/types/dto'
import { hashPassword } from '@/lib/auth/password'
import { nanoid } from 'nanoid'
import * as schema from '@/db/schema'
import { KnownDbErrorCode, interpretDbException } from '@/db/exception'
import { logger } from '@/lib/logging'

export const createUserRaw = async (
  user: Omit<
    schema.User,
    'id' | 'createdAt' | 'enabled' | 'imageId' | 'updatedAt' | 'provisioned'
  >
) => {
  const id = nanoid()
  return createUserRawWithId(id, user, false)
}

export const createUserRawWithId = async (
  id: string,
  user: Omit<
    schema.User,
    'id' | 'createdAt' | 'enabled' | 'imageId' | 'updatedAt' | 'provisioned'
  >,
  provisioned: boolean
) => {
  await db
    .insertInto('User')
    .values({
      ...user,
      email: user.email.toLowerCase(),
      id,
      createdAt: new Date().toISOString(),
      enabled: 1,
      updatedAt: new Date().toISOString(),
      provisioned: provisioned ? 1 : 0,
    })
    .execute()
  const createdUser = await getUserById(id)
  if (!createdUser) {
    throw new Error('User not created correctly')
  }
  return createdUser
}

export const createUser = async (param: {
  name: string
  email: string
  ssoUser: number
  password?: string
  is_admin?: boolean
}) => {
  const { name, email, password, is_admin, ssoUser } = param

  return await createUserRaw({
    name,
    email,
    password: password ? await hashPassword(password) : null,
    ssoUser,
    role: is_admin ?? false ? dto.UserRole.ADMIN : dto.UserRole.USER,
    preferences: '{}',
  })
}

export const getUsers = async (): Promise<schema.User[]> => {
  return await db.selectFrom('User').selectAll().execute()
}

export const getUserById = async (id: string): Promise<schema.User | undefined> => {
  return db.selectFrom('User').selectAll().where('id', '=', id).executeTakeFirst()
}

export const getUserByEmail = async (email: string): Promise<schema.User | undefined> => {
  const normalizedEmail = email.trim().toLowerCase()
  return db
    .selectFrom('User')
    .selectAll()
    .where('email', '=', normalizedEmail)
    .executeTakeFirst()
}

export const getOrCreateUserByEmail = async (
  email: string,
  displayName?: string | null
): Promise<schema.User> => {
  const normalizedEmail = email.trim().toLowerCase()
  const emailLocalPart = normalizedEmail.split('@')[0] || 'user'
  const resolvedDisplayName = displayName?.trim() || null

  const user = await getUserByEmail(normalizedEmail)
  if (user) {
    // Older SSO logins provisioned users with their email local part as the
    // display name because no name claim was read from the IdP. Backfill the
    // real name once it becomes available, but never touch a SCIM-provisioned
    // user or one an admin has since renamed.
    if (
      resolvedDisplayName &&
      !user.provisioned &&
      user.name === emailLocalPart &&
      user.name !== resolvedDisplayName
    ) {
      const rename = async (name: string) => {
        await db
          .updateTable('User')
          .set({ name, updatedAt: new Date().toISOString() })
          .where('id', '=', user.id)
          .execute()
        return { ...user, name }
      }
      try {
        return await rename(resolvedDisplayName)
      } catch (e) {
        if (interpretDbException(e) !== KnownDbErrorCode.DUPLICATE_KEY) throw e
        // Names are unique: a homonym gets a suffix, as when the user is created.
        return await rename(`${resolvedDisplayName}-${nanoid(8)}`)
      }
    }
    return user
  }

  const userName = resolvedDisplayName || emailLocalPart

  try {
    return await createUser({
      name: userName,
      email: normalizedEmail,
      is_admin: false,
      ssoUser: 1,
    })
  } catch (e) {
    const dbErrorCode = interpretDbException(e)
    if (dbErrorCode !== KnownDbErrorCode.DUPLICATE_KEY) {
      logger.error('SSO user provisioning failed during user insert', {
        email: normalizedEmail,
        candidateName: userName,
        dbErrorCode,
        dbCode: (e as { code?: string }).code,
        dbConstraint: (e as { constraint?: string }).constraint,
      })
      throw e
    }

    const existingUser = await getUserByEmail(normalizedEmail)
    if (existingUser) return existingUser

    const fallbackCandidateName = `${userName}-${nanoid(8)}`
    try {
      return await createUser({
        name: fallbackCandidateName,
        email: normalizedEmail,
        is_admin: false,
        ssoUser: 1,
      })
    } catch (fallbackError) {
      const fallbackDbErrorCode = interpretDbException(fallbackError)
      if (fallbackDbErrorCode !== KnownDbErrorCode.DUPLICATE_KEY) {
        logger.error('SSO user provisioning failed during fallback user insert', {
          email: normalizedEmail,
          candidateName: fallbackCandidateName,
          dbErrorCode: fallbackDbErrorCode,
          dbCode: (fallbackError as { code?: string }).code,
          dbConstraint: (fallbackError as { constraint?: string }).constraint,
        })
        throw fallbackError
      }

      const existingUserAfterFallback = await getUserByEmail(normalizedEmail)
      if (existingUserAfterFallback) return existingUserAfterFallback
      throw fallbackError
    }
  }
}

export const getUserCount = async () => {
  const result = (await db
    .selectFrom('User')
    .select((eb) => eb.fn.countAll().as('count'))
    .executeTakeFirstOrThrow()) as { count: number }
  return result.count
}

export const getParameters = async () => {
  const result = await db.selectFrom('Parameter').selectAll().execute()
  return result.map((p) => {
    return {
      ...p,
      provisioned: !!p.provisioned,
    }
  })
}

export const getUserParameterValues = async (userId) => {
  const result = await db
    .selectFrom('UserParameterValue')
    .selectAll()
    .where('userId', '=', userId)
    .execute()
  return result
}

export const getUserParameterValuesAsRecord = async (userId) => {
  return (await getUserParameterValues(userId)).reduce(
    (acc, prop) => {
      acc[prop.parameterId] = prop.value
      return acc
    },
    {} as Record<string, string>
  )
}

export interface ParameterValueAndDescription {
  description: string
  defaultValue: string | null
  value: string | null
}

export const getUserParameterValuesAsNameRecord = async (userId: string) => {
  const result = await db
    .selectFrom('Parameter')
    .leftJoin(
      'UserParameterValue',
      (join) =>
        join
          .onRef('Parameter.id', '=', 'UserParameterValue.parameterId')
          .on('UserParameterValue.userId', '=', userId) // <-- join on user here
    )
    .select([
      'Parameter.name',
      'Parameter.description',
      'Parameter.defaultValue',
      'UserParameterValue.value',
    ])
    .execute()
  return result.reduce(
    (acc, prop) => {
      acc[prop.name] = {
        description: prop.description,
        defaultValue: prop.defaultValue,
        value: prop.value,
      }
      return acc
    },
    {} as Record<string, ParameterValueAndDescription>
  )
}

export const setUserParameterValues = async (userId: string, props: Record<string, string>) => {
  await db
    .deleteFrom('UserParameterValue')
    .where('UserParameterValue.userId', '=', userId)
    .execute()
  const values: dto.UserParameterValue[] = Object.entries(props).map(([parameterId, value]) => ({
    id: nanoid(),
    userId,
    parameterId,
    value,
  }))
  if (values.length) await db.insertInto('UserParameterValue').values(values).execute()
  return 0
}

export const getUserParameterValuesByUser = async () => {
  const parameters = await db.selectFrom('UserParameterValue').selectAll().execute()
  return parameters.reduce<Record<string, Record<string, string>>>((acc, parameter) => {
    const { userId, parameterId, value } = parameter
    if (!acc[userId]) {
      acc[userId] = {}
    }
    acc[userId][parameterId] = value
    return acc
  }, {})
}
export const getUserWorkspaceMemberships = async (
  userId: string
): Promise<dto.WorkspaceMembership[]> => {
  return await db
    .selectFrom('WorkspaceMember')
    .innerJoin('Workspace', (join) =>
      join.onRef('Workspace.id', '=', 'WorkspaceMember.workspaceId')
    )
    .select('Workspace.id')
    .select('Workspace.name')
    .select('WorkspaceMember.role')
    .where('WorkspaceMember.userId', '=', userId)
    .execute()
}

export const deleteUserById = async (id: string) => {
  return db.deleteFrom('User').where('id', '=', id).execute()
}

export const deleteUserByEmail = async (email: string) => {
  return db.deleteFrom('User').where('email', '=', email.toLowerCase()).execute()
}

export const updateUser = async (userId: string, user: Partial<schema.User>) => {
  const userWithFixedDates = {
    ...user,
    provisioned: undefined, // protect against malicious API usage
    createdAt: undefined,
    updatedAt: new Date().toISOString(),
  } as Partial<schema.User>
  await db.updateTable('User').set(userWithFixedDates).where('id', '=', userId).execute()
}
