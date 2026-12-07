import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  buildServer,
  resolveServerLogConfig,
} from '../../apps/server/src/app.js'
import type { PostgresStore } from '../../packages/storage-postgres/src/index.js'

const TOKEN = 'test-token-with-at-least-24-characters'

function captureLogs() {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8')
      for (const line of text.split('\n')) {
        if (line.trim()) lines.push(line)
      }
      callback()
    },
  })
  return { lines, stream }
}

function fakeStore(overrides: Partial<PostgresStore> = {}): PostgresStore {
  return {
    pool: {
      query: async () => ({ rows: [], rowCount: 0 }),
    },
    maintenance: async () => ({
      enabled: false,
      writers: 0,
      unresolved: 0,
      takeovers: 0,
      schema: 11,
    }),
    authenticateDevice: async () => null,
    ...overrides,
  } as unknown as PostgresStore
}

describe('server logging configuration', () => {
  it('disables per-request logging by default and supports env overrides', () => {
    expect(resolveServerLogConfig({})).toEqual({
      logger: { level: 'info' },
      disableRequestLogging: true,
    })
    expect(
      resolveServerLogConfig({
        CONTEXTMESH_LOG_LEVEL: 'WARN',
        CONTEXTMESH_REQUEST_LOGGING: 'true',
      }),
    ).toEqual({
      logger: { level: 'warn' },
      disableRequestLogging: false,
    })
    expect(
      resolveServerLogConfig({
        CONTEXTMESH_REQUEST_LOGGING: '1',
      }),
    ).toEqual({
      logger: { level: 'info' },
      disableRequestLogging: false,
    })
    expect(() =>
      resolveServerLogConfig({ CONTEXTMESH_LOG_LEVEL: 'verbose' }),
    ).toThrow('Unsupported CONTEXTMESH_LOG_LEVEL: verbose')
  })

  it('suppresses routine request logs by default while keeping error logs', async () => {
    const { lines, stream } = captureLogs()
    const app = buildServer({
      store: fakeStore({
        pool: {
          query: async () => {
            throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' })
          },
        } as unknown as PostgresStore['pool'],
      }),
      token: TOKEN,
      logger: { level: 'info', stream },
    })

    const live = await app.inject({ method: 'GET', url: '/health/live' })
    expect(live.statusCode).toBe(200)
    const identity = await app.inject({
      method: 'GET',
      url: '/v1/identity',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(identity.statusCode).toBe(200)
    expect(lines).toEqual([])

    const ready = await app.inject({
      method: 'GET',
      url: '/health/ready',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(ready.statusCode).toBe(503)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: 50,
      code: 'ECONNREFUSED',
      msg: 'storage request failed',
    })
    await app.close()
  })

  it('allows opting back into per-request logging when explicitly requested', async () => {
    const { lines, stream } = captureLogs()
    const app = buildServer({
      store: fakeStore(),
      token: TOKEN,
      logger: { level: 'info', stream },
      disableRequestLogging: false,
    })

    const live = await app.inject({ method: 'GET', url: '/health/live' })
    expect(live.statusCode).toBe(200)
    const messages = lines.map(
      (line) => (JSON.parse(line) as { msg: string }).msg,
    )
    expect(messages).toContain('incoming request')
    expect(messages).toContain('request completed')
    await app.close()
  })
})
