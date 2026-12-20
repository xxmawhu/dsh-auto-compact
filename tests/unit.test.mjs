import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, inject, name } from '../index.js'

function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

function createHarness(options = {}) {
  const handlers = new Map()
  const effects = []
  const logs = { info: [], warn: [], debug: [] }
  const calls = []
  const agents = options.agents ?? [{ id: 'agent-1', status: 'idle', session: { id: 'session-1' } }]
  let tokens = options.tokens ?? 0
  let measureError = options.measureError ?? null
  let pressure = options.pressure ?? undefined
  let command = options.command ?? (async () => ({ result: { kind: 'ok', text: 'compacted' } }))
  let listError = options.listError ?? null

  const ctx = {
    agents: {
      list() {
        if (listError !== null) throw listError
        return agents
      },
    },
    tokenMeter: {
      measure() {
        if (measureError !== null) throw measureError
        return { totalTokens: tokens }
      },
      contextPressure() {
        return pressure
      },
    },
    commands: {
      execute(agent, commandName, args, signal) {
        calls.push({ agent, commandName, args, signal })
        return command(agent, commandName, args, signal)
      },
    },
    logger: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
      debug: (message) => logs.debug.push(message),
    },
    get: () => options.rootCompaction,
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(effect) {
      effects.push(effect())
    },
  }

  apply(ctx, options.config)

  return {
    ctx,
    agents,
    calls,
    logs,
    setTokens(value) {
      tokens = value
    },
    setMeasureError(error) {
      measureError = error
    },
    setPressure(value) {
      pressure = value
    },
    setCommand(fn) {
      command = fn
    },
    setListError(error) {
      listError = error
    },
    emit(event, payload) {
      handlers.get(event)?.(payload)
    },
    async dispose() {
      for (const cleanup of effects) {
        await cleanup?.()
      }
    },
  }
}

test('exports plugin metadata expected by DSH', () => {
  assert.equal(name, '@mashinwhu/dsh-auto-compact')
  assert.deepEqual(inject, ['agents', 'tokenMeter', 'commands'])
})

test('rejects invalid config objects and thresholds', () => {
  const cases = [
    null,
    [],
    'config',
    { thresholdTokens: 0 },
    { thresholdTokens: -1 },
    { thresholdTokens: 1.5 },
    { thresholdTokens: '200000' },
  ]
  for (const config of cases) {
    assert.throws(() => apply({}, config), TypeError)
  }
})

test('default threshold waits for idle and triggers once per crossing', async () => {
  const agent = { id: 'agent-1', status: 'running', session: { id: 'session-1' } }
  const h = createHarness({ agents: [agent], tokens: 0 })

  assert.equal(h.calls.length, 0)

  h.setTokens(200001)
  h.emit('session/event', agent.session)
  assert.equal(h.calls.length, 0)
  assert.equal(
    h.logs.info.some((line) => line.includes('200001 tokens exceeds 200000')),
    true,
  )

  agent.status = 'idle'
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].commandName, '/compact')
  assert.deepEqual(h.calls[0].args, [])
  await flush()

  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 1)

  h.setTokens(200000)
  h.emit('session/event', agent.session)
  h.setTokens(200001)
  h.emit('session/event', agent.session)
  assert.equal(h.calls.length, 2)
  await flush()
})

test('custom threshold overrides the 200000 default', async () => {
  const h = createHarness({ config: { thresholdTokens: 500 } })
  h.setTokens(500)
  h.emit('agent/status', { agent: h.agents[0], status: 'idle' })
  assert.equal(h.calls.length, 0)

  h.setTokens(501)
  h.emit('agent/status', { agent: h.agents[0], status: 'idle' })
  assert.equal(h.calls.length, 1)
  await flush()
})

test('does not interrupt busy agents and retries at the next idle edge', async () => {
  const agent = { id: 'agent-1', status: 'running', session: { id: 'session-1' } }
  const h = createHarness({ agents: [agent], tokens: 300000 })

  h.emit('agent/created', { agent })
  assert.equal(h.calls.length, 0)

  agent.status = 'idle'
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 1)
  await flush()
})

test('retries busy command failures on the next idle check', async () => {
  const agent = { id: 'agent-1', status: 'idle', session: { id: 'session-1' } }
  let attempt = 0
  const h = createHarness({
    agents: [agent],
    tokens: 300000,
    command: async () => {
      attempt += 1
      if (attempt === 1) return { result: { kind: 'error', text: 'agent is busy' } }
      return { result: { kind: 'ok', text: 'ok' } }
    },
  })

  assert.equal(h.calls.length, 1)
  await flush()
  assert.equal(h.logs.warn.length, 1)

  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 2)
  await flush()
  assert.equal(
    h.logs.info.some((line) => line.includes('/compact triggered')),
    true,
  )
})

test('non-busy command failures consume the crossing until re-armed', async () => {
  const agent = { id: 'agent-1', status: 'idle', session: { id: 'session-1' } }
  const h = createHarness({
    agents: [agent],
    tokens: 300000,
    command: async () => ({ result: { kind: 'error', text: 'provider failure' } }),
  })

  assert.equal(h.calls.length, 1)
  await flush()

  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 1)

  h.setTokens(100)
  h.emit('session/event', agent.session)
  h.setTokens(300000)
  h.emit('session/event', agent.session)
  assert.equal(h.calls.length, 2)
  await flush()
})

test('thrown busy errors are retried and plugin never throws to the host', async () => {
  const agent = { id: 'agent-1', status: 'idle', session: { id: 'session-1' } }
  let attempt = 0
  const h = createHarness({
    agents: [agent],
    tokens: 300000,
    command: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('active compaction in progress')
      return { result: { kind: 'ok', text: 'ok' } }
    },
  })

  assert.equal(h.calls.length, 1)
  await flush()
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 2)
  await flush()
})

test('falls back to compaction.compactNow when /compact is not mounted', async () => {
  const agent = { id: 'agent-1', status: 'idle', session: { id: 'session-1' } }
  const compactCalls = []
  const compaction = {
    async compactNow(target, signal) {
      compactCalls.push({ target, signal })
      return { ok: true }
    },
  }
  agent.ctx = { get: (key) => (key === 'compaction' ? compaction : undefined) }
  const h = createHarness({
    agents: [agent],
    tokens: 300000,
    command: async () => undefined,
  })

  await flush()
  assert.equal(h.calls.length, 1)
  assert.equal(compactCalls.length, 1)
  assert.equal(compactCalls[0].target, agent)
  assert.equal(compactCalls[0].signal instanceof AbortSignal, true)
  assert.equal(
    h.logs.info.some((line) => line.includes('compactNow completed')),
    true,
  )
})

test('warns without throwing when both command and compaction are unavailable', async () => {
  const h = createHarness({ tokens: 300000, command: async () => undefined })
  await flush()
  assert.equal(
    h.logs.warn.some((line) => line.includes('is unavailable')),
    true,
  )
})

test('falls back to contextPressure when measurement fails', async () => {
  const h = createHarness({ tokens: 0, measureError: new Error('no measure'), pressure: { projectedTokens: 250000 } })
  assert.equal(h.calls.length, 1)
  await flush()
  assert.equal(
    h.logs.debug.some((line) => line.includes('could not measure context')),
    true,
  )
})

test('measurement and agent listing errors are caught and logged', async () => {
  const h = createHarness({ tokens: 0 })
  h.setMeasureError(new Error('meter down'))
  h.emit('session/event', h.agents[0].session)
  assert.equal(
    h.logs.debug.some((line) => line.includes('meter down')),
    true,
  )

  h.setListError(new Error('registry down'))
  h.emit('session/event', h.agents[0].session)
  assert.equal(
    h.logs.warn.some((line) => line.includes('registry down')),
    true,
  )
})

test('dispose aborts in-flight compaction and ignores later events', async () => {
  const agent = { id: 'agent-1', status: 'idle', session: { id: 'session-1' } }
  let capturedSignal
  const h = createHarness({
    agents: [agent],
    tokens: 300000,
    command: (_agent, _command, _args, signal) => {
      capturedSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })

  assert.equal(h.calls.length, 1)
  await h.dispose()
  assert.equal(capturedSignal.aborted, true)
  await flush()

  h.setTokens(400000)
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(h.calls.length, 1)
})
