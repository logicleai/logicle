import { beforeAll, describe, expect, it } from 'vitest'
import { expectReply, useWorld } from './harness/world'

/** Messages at fixed instants: the reports of a fixed range never depend on the clock. */
const world = useWorld()

const MESSAGES = [
  ['alice', 'first', '2025-06-15T12:00:00.000Z', 1],
  ['alice', 'first', '2026-01-20T12:00:00.000Z', 10],
  ['bob', 'second', '2026-03-09T23:59:59.999Z', 100],
  ['alice', 'first', '2026-03-10T08:00:00.000Z', 1_000],
  ['alice', 'second', '2026-03-10T10:30:00.000Z', 2_000],
  ['bob', 'second', '2026-03-10T10:59:59.999Z', 4_000],
  ['bob', 'first', '2026-03-11T00:00:00.000Z', 10_000],
] as const

let workspaceId: string

const audit = async (user: string, assistant: string, sentAt: string, tokens: number) => {
  const id = `${user}-${sentAt}`
  for (const type of ['user', 'assistant']) {
    await world.backend.database.change(
      `insert into "MessageAudit"
         ("messageId", "conversationId", "userId", "assistantId", type, model, tokens, "sentAt")
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ...[`${id}-${type}`, `conversation of ${user}`, user === 'alice' ? world.aliceId : world.bobId],
      ...[assistant, type, 'gpt-4o', tokens, sentAt]
    )
  }
}

beforeAll(async () => {
  for (const [user, assistant, sentAt, tokens] of MESSAGES) {
    await audit(user, assistant, sentAt, tokens)
  }
  const workspace = await world.admin.post('/api/workspaces', { name: 'Sales' })
  if (workspace.status !== 201) throw new Error(workspace.text)
  workspaceId = workspace.json().id
  const members = [{ userId: world.bobId, role: 'MEMBER' }]
  const added = await world.admin.post(`/api/workspaces/${workspaceId}/members`, members)
  if (added.status >= 300) throw new Error(added.text)
})

const report = async (name: string, query: Record<string, string>) => {
  const reply = await world.admin.get(`/api/analytics/${name}?${new URLSearchParams(query)}`)
  expect(reply.status, reply.text).toBe(200)
  return reply.json()
}

/** Rows come in no particular order. */
const expectRowsOf = async (name: string, query: Record<string, string>) => {
  const body = world.normalizer.value(await report(name, query)) as any
  const rows: unknown[] | undefined = Array.isArray(body) ? body : body.rows
  rows?.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  expect(body).toMatchSnapshot()
}

describe('usage', () => {
  const ranges = {
    hour: { from: '2026-03-10T07:00:00Z', to: '2026-03-10T12:00:00Z' },
    day: { from: '2026-03-05', to: '2026-03-11' },
    week: { from: '2026-01-01', to: '2026-04-15' },
    month: { from: '2025-06-01', to: '2026-05-31' },
  }

  it.each(Object.entries(ranges))('is counted by %s', async (granularity, range) => {
    const usage = await report('usage', { period: 'custom', ...range })
    expect(usage.granularity).toBe(granularity)
    expect(usage).toMatchSnapshot()
    for (const name of ['usage/byuser', 'usage/byassistant']) {
      await expectRowsOf(name, range)
    }
  })

  it('is limited to some users or to a workspace', async () => {
    const range = ranges.day
    const tokens = async (filter: Record<string, string>) =>
      (await report('usage', { ...range, ...filter })).buckets
        .map((bucket: any) => bucket.tokens)
        .filter(Boolean)
    expect(await tokens({ userIds: world.aliceId })).toEqual([3_000])
    expect(await tokens({ userIds: ` ${world.aliceId} , ${world.bobId},` })).toEqual([
      100, 7_000, 10_000,
    ])
    expect(await tokens({ workspaceId })).toEqual([100, 4_000, 10_000])
    expect(await tokens({ workspaceId, userIds: world.aliceId })).toEqual([])
  })
})

describe('activity', () => {
  const range = { from: '2026-03-10', to: '2026-03-10' }

  it('is counted by user and by assistant', async () => {
    for (const name of ['activity', 'activity/byuser', 'activity/byassistant']) {
      await expectRowsOf(name, range)
      const filters: Record<string, string>[] = [{ workspaceId }, { userIds: world.bobId }, { assistantIds: 'first' }]
      for (const filter of filters) {
        await expectRowsOf(name, { ...range, ...filter })
      }
    }
  })
})

describe('periods', () => {
  it('that end today', async () => {
    const sentAt = new Date(Date.now() - 60_000).toISOString()
    await audit('alice', 'recent', sentAt, 7)
    for (const [query, period, granularity] of [
      [{ period: 'last_week' }, 'last_week', 'day'],
      [{ period: 'last_month' }, 'last_month', 'day'],
      [{ period: 'last_year' }, 'last_year', 'month'],
      [{}, 'last_month', 'day'],
      [{ period: 'whatever' }, 'last_month', 'day'],
    ] as const) {
      const usage = await report('usage', { ...query, userIds: world.aliceId })
      expect([usage.period, usage.granularity]).toEqual([period, granularity])
      expect(usage.buckets.at(-1).tokens % 10).toBe(7)
    }
  })

  it('that make no sense are refused', async () => {
    for (const query of [
      'from=2026-03-10',
      'from=2026-03-10&to=yesterday',
      'from=2026-03-10&to=2026-03-09',
      'period=custom',
    ]) {
      for (const name of ['usage', 'usage/byuser', 'usage/byassistant', 'activity']) {
        const reply = await world.admin.get(`/api/analytics/${name}?${query}`)
        expect(reply.status, `${name} ${query}`).toBe(400)
      }
    }
    expectReply(world, await world.admin.get('/api/analytics/usage?from=2026-03-10'), 400)
  })
})
