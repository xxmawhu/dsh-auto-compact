/**
 * DSH auto-compact plugin.
 *
 * Reacts to session and agent lifecycle events, reads each affected agent's
 * context length from the token meter, and when the context exceeds the
 * configured threshold triggers the built-in compaction slash command exactly
 * once for that threshold crossing. Compaction is only ever started while the
 * agent is idle, so a running user session is never interrupted.
 */

export const name = '@mashinwhu/dsh-auto-compact'
export const inject = ['agents', 'tokenMeter', 'commands']

// DSH ships `/compact` as its built-in manual compaction command, registered
// by @deepseek-ai/dsh-command-compact. The command name is fixed by the host,
// so the plugin invokes it directly instead of exposing it as configuration.
const COMPACT_COMMAND = '/compact'

const DEFAULTS = Object.freeze({
  thresholdTokens: 200000,
})

function readConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('dsh-auto-compact: config must be an object')
  }

  const thresholdTokens = config.thresholdTokens ?? DEFAULTS.thresholdTokens
  if (!Number.isInteger(thresholdTokens) || thresholdTokens <= 0) {
    throw new TypeError('dsh-auto-compact: thresholdTokens must be a positive integer')
  }

  return { thresholdTokens }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Apply the plugin to a DSH/Cordis context.
 * @param {object} ctx DSH plugin context.
 * @param {object} [rawConfig] Optional plugin config from the profile patch.
 */
export function apply(ctx, rawConfig = {}) {
  const config = readConfig(rawConfig)
  const states = new WeakMap()
  const activeControllers = new Set()
  let disposed = false

  const stateOf = (agent) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = {
        lastTokens: 0,
        latch: false,
        pending: false,
        compacting: false,
      }
      states.set(agent, state)
    }
    return state
  }

  const measureContext = (agent) => {
    try {
      const measurement = ctx.tokenMeter.measure(agent.session)
      if (measurement !== undefined && Number.isFinite(measurement.totalTokens)) {
        return measurement.totalTokens
      }
    } catch (error) {
      ctx.logger?.debug?.(`dsh-auto-compact: could not measure context: ${errorMessage(error)}`)
    }

    try {
      const pressure = ctx.tokenMeter.contextPressure?.(agent.session)
      const projected = pressure?.projectedTokens ?? pressure?.pressureTokens
      if (Number.isFinite(projected)) return projected
    } catch (error) {
      ctx.logger?.debug?.(`dsh-auto-compact: could not read context pressure: ${errorMessage(error)}`)
    }

    return 0
  }

  const executeCompaction = async (agent, state) => {
    // Never interrupt a running session. The status is re-checked right before
    // invoking the command because the agent may have woken up since the last check.
    if (disposed || state.compacting) return
    if (agent.status !== 'idle') {
      state.pending = true
      return
    }

    state.compacting = true
    state.pending = false

    const controller = new AbortController()
    activeControllers.add(controller)

    try {
      const execution = await ctx.commands.execute(agent, COMPACT_COMMAND, [], controller.signal)

      if (execution === undefined) {
        // Fallback for a composition that mounted the compaction service but
        // not the human-facing /compact command.
        const compaction = agent.ctx?.get?.('compaction') ?? ctx.get?.('compaction')
        if (compaction !== undefined && typeof compaction.compactNow === 'function') {
          const result = await compaction.compactNow(agent, controller.signal)
          ctx.logger?.info?.(
            `dsh-auto-compact: compactNow completed for agent ${agent.id} (${result === null ? 'no compactable history' : 'compacted'})`,
          )
        } else {
          ctx.logger?.warn?.(`dsh-auto-compact: command ${COMPACT_COMMAND} is unavailable for agent ${agent.id}`)
        }
        return
      }

      const result = execution.result
      if (result.kind === 'error') {
        const text = result.text ?? ''
        // A race with user input or another compaction is safe to retry at the
        // next idle check; other errors consume this threshold crossing.
        if (/not idle|active compaction|busy/i.test(text)) state.pending = true
        ctx.logger?.warn?.(`dsh-auto-compact: ${COMPACT_COMMAND} failed for agent ${agent.id}: ${text}`)
        return
      }

      ctx.logger?.info?.(`dsh-auto-compact: ${COMPACT_COMMAND} triggered for agent ${agent.id}: ${result.text ?? 'ok'}`)
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = errorMessage(error)
        if (/not idle|active compaction|busy/i.test(message)) state.pending = true
        ctx.logger?.warn?.(`dsh-auto-compact: compaction failed for agent ${agent.id}: ${message}`)
      }
    } finally {
      activeControllers.delete(controller)
      state.compacting = false
    }
  }

  const evaluate = (agent) => {
    if (disposed) return
    const state = stateOf(agent)
    const tokens = measureContext(agent)
    state.lastTokens = tokens

    if (tokens <= config.thresholdTokens) {
      // Dropping back below the threshold re-arms the one-shot trigger.
      state.latch = false
      state.pending = false
      return
    }

    if (!state.latch) {
      state.latch = true
      state.pending = true
      ctx.logger?.info?.(
        `dsh-auto-compact: context length ${tokens} tokens exceeds ${config.thresholdTokens}; waiting for agent ${agent.id} to be idle`,
      )
    }

    if (state.pending && !state.compacting && agent.status === 'idle') {
      void executeCompaction(agent, state)
    }
  }

  const agentForSession = (session) => {
    let agents = []
    try {
      agents = ctx.agents.list()
    } catch (error) {
      ctx.logger?.warn?.(`dsh-auto-compact: could not list agents: ${errorMessage(error)}`)
      return undefined
    }
    return agents.find((agent) => agent.session === session || agent.session?.id === session?.id)
  }

  const evaluateAll = () => {
    let agents = []
    try {
      agents = ctx.agents.list()
    } catch (error) {
      ctx.logger?.warn?.(`dsh-auto-compact: could not list agents: ${errorMessage(error)}`)
      return
    }
    for (const agent of agents) evaluate(agent)
  }

  // Session history growth or compaction updates the context length, so every
  // committed session event is the authoritative trigger to re-measure.
  ctx.on('session/event', (session) => {
    if (disposed) return
    const agent = agentForSession(session)
    if (agent !== undefined) evaluate(agent)
  })

  // Context that grows while an agent is running is only compacted once the
  // agent transitions to idle; check immediately on that edge.
  ctx.on('agent/status', ({ agent, status }) => {
    if (!disposed && status === 'idle') evaluate(agent)
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!disposed) evaluate(agent)
  })

  ctx.effect(() => {
    evaluateAll()
    return async () => {
      disposed = true
      for (const controller of activeControllers) {
        controller.abort(new Error('dsh-auto-compact plugin disposed'))
      }
      activeControllers.clear()
    }
  }, 'dsh-auto-compact lifecycle')
}
