export const MIN_DELAY_MINUTES = 1
export const MAX_DELAY_MINUTES = 30

export interface DelayRange {
  minMinutes: number
  maxMinutes: number
}

export function normalizeDelayRange(minMinutes: number, maxMinutes: number): DelayRange {
  if (!Number.isInteger(minMinutes) || !Number.isInteger(maxMinutes)) {
    throw new Error("Delay deve ser inteiro em minutos")
  }

  if (minMinutes < MIN_DELAY_MINUTES || minMinutes > MAX_DELAY_MINUTES) {
    throw new Error(`Delay minimo deve estar entre ${MIN_DELAY_MINUTES} e ${MAX_DELAY_MINUTES} minutos`)
  }

  if (maxMinutes < MIN_DELAY_MINUTES || maxMinutes > MAX_DELAY_MINUTES) {
    throw new Error(`Delay maximo deve estar entre ${MIN_DELAY_MINUTES} e ${MAX_DELAY_MINUTES} minutos`)
  }

  if (maxMinutes < minMinutes) {
    throw new Error("Delay maximo deve ser maior ou igual ao minimo")
  }

  return {
    minMinutes,
    maxMinutes,
  }
}

export function drawDelayMs(range: DelayRange) {
  const { minMinutes, maxMinutes } = range
  const diff = maxMinutes - minMinutes

  if (diff === 0) {
    return minMinutes * 60_000
  }

  const randomMinutes = minMinutes + Math.floor(Math.random() * (diff + 1))
  return randomMinutes * 60_000
}

function createAbortError() {
  const error = new Error("Delay cancelado")
  error.name = "AbortError"
  return error
}

export function sleep(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError())
  }

  return new Promise<void>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)

    function onAbort() {
      clearTimeout(timeoutId)
      signal?.removeEventListener("abort", onAbort)
      reject(createAbortError())
    }

    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
