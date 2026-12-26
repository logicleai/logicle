import { KnownDbErrorCode, interpretDbException } from '@/db/exception'
import * as schema from '@/db/schema'
import { Updateable } from 'kysely'
import { getOrCreateImageFromNullableDataUri } from '@/models/images'
import * as dto from '@/types/dto'
import { hashPassword } from '@/lib/auth/password'
import { deleteUserSessionsByAuthMethod } from '@/models/session'
import {
  deleteUserById,
  getUserById,
  getUserParameterValuesAsRecord,
  setUserParameterValues,
  updateUser,
} from '@/models/user'
import {
  conflict,
  forbidden,
  noBody,
  notFound,
  ok,
  operation,
  responseSpec,
  errorSpec,
} from '@/lib/routes'

export const dynamic = 'force-dynamic'

export const GET = operation({
  name: 'Get user',
  description: 'Fetch a specific user.',
  authentication: 'admin',
  responses: [responseSpec(200, dto.adminUserSchema), errorSpec(404)] as const,
  implementation: async ({ params }) => {
    const user = await getUserById(params.userId)
    if (!user) {
      return notFound(`There is no user with id ${params.userId}`)
    }
    return ok({
      ...user,
      enabled: !!user.enabled,
      ssoUser: !!user.ssoUser,
      provisioned: !!user.provisioned,
      image: user.imageId ? `/api/images/${user.imageId}` : null,
      properties: await getUserParameterValuesAsRecord(params.userId),
    })
  },
})

export const PATCH = operation({
  name: 'Update user',
  description: 'Update an existing user.',
  authentication: 'admin',
  requestBodySchema: dto.adminUpdateableUserSchema,
  responses: [responseSpec(204), errorSpec(403), errorSpec(404)] as const,
  implementation: async ({ params, session, body }) => {
    const user = body
    const currentUser = await getUserById(params.userId)
    if (!currentUser) {
      return notFound(`There is no user with id ${params.userId}`)
    }
    if (currentUser.provisioned) {
      return forbidden("Can't modify a provisioned user")
    }
    if (session.userId === params.userId && user.enabled === false) {
      return forbidden("Can't disable own account")
    }
    if (session.userId === params.userId && user.role) {
      return forbidden("Can't update self role")
    }
    const imageId =
      user.image !== undefined ? await getOrCreateImageFromNullableDataUri(user.image) : undefined

    const password = user.password ? await hashPassword(user.password) : user.password

    const dbUser = {
      ...user,
      password,
      enabled: user.enabled === undefined ? undefined : (user.enabled ? 1 : 0),
      ssoUser: user.ssoUser === undefined ? undefined : (user.ssoUser ? 1 : 0),
      image: undefined,
      imageId,
      properties: undefined,
    } as Updateable<schema.User>

    await updateUser(params.userId, dbUser)
    if (password !== undefined) {
      // As when the password alone is changed.
      await deleteUserSessionsByAuthMethod(params.userId, 'password')
    }
    if (user.properties) {
      const stringProperties = Object.fromEntries(
        Object.entries(user.properties).map(([k, v]) => [k, String(v)])
      ) as Record<string, string>
      await setUserParameterValues(params.userId, stringProperties)
    }
    return noBody()
  },
})

export const DELETE = operation({
  name: 'Delete user',
  description: 'Delete a specific user.',
  authentication: 'admin',
  responses: [responseSpec(204), errorSpec(403), errorSpec(404), errorSpec(409)] as const,
  implementation: async ({ params, session }) => {
    if (session.userId === params.userId) {
      return forbidden('You cannot delete your own account')
    }
    const currentUser = await getUserById(params.userId)
    if (!currentUser) {
      return notFound(`There is no user with id ${params.userId}`)
    }
    if (currentUser.provisioned) {
      return forbidden("Can't modify a provisioned user")
    }

    try {
      await deleteUserById(params.userId)
    } catch (e) {
      if (interpretDbException(e) === KnownDbErrorCode.CONSTRAINT_FOREIGN_KEY) {
        return conflict('User has some activitity which is not deletable')
      }
      throw e
    }
    return noBody()
  },
})
