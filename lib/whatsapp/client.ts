import { z } from "zod"

const sendInputSchema = z.object({
  to: z.string().min(8).max(20),
  body: z.string().min(1).max(4096),
  previewUrl: z.boolean().optional().default(false),
  instanceName: z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/).optional(),
})

const providerSchema = z.enum(["evolution", "meta"])
const evolutionVersionSchema = z.enum(["v1", "v2"])

type WhatsAppProvider = z.infer<typeof providerSchema>
type EvolutionApiVersion = z.infer<typeof evolutionVersionSchema>

export interface WhatsAppInstanceStatus {
  provider: WhatsAppProvider
  configured: boolean
  connected: boolean | null
  state: string
  details?: string
}

export class WhatsAppApiError extends Error {
  status: number
  code?: number
  details?: string
  retryable: boolean

  constructor(
    message: string,
    status: number,
    options?: { code?: number; details?: string; retryable?: boolean }
  ) {
    super(message)
    this.name = "WhatsAppApiError"
    this.status = status
    this.code = options?.code
    this.details = options?.details
    this.retryable = options?.retryable || false
  }
}

function parseProvider(rawProvider?: string): WhatsAppProvider {
  const normalized = (rawProvider || "evolution").toLowerCase()
  const parsed = providerSchema.safeParse(normalized)
  return parsed.success ? parsed.data : "evolution"
}

function parseEvolutionVersion(rawVersion?: string): EvolutionApiVersion {
  const normalized = (rawVersion || "v2").toLowerCase()
  const parsed = evolutionVersionSchema.safeParse(normalized)
  if (!parsed.success) {
    throw new Error("EVOLUTION_API_VERSION invalida. Use v1 ou v2")
  }
  return parsed.data
}

function getWhatsAppConfig() {
  const provider = parseProvider(process.env.WHATSAPP_PROVIDER)
  const token = process.env.WHATSAPP_ACCESS_TOKEN
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID
  const graphVersion = process.env.WHATSAPP_GRAPH_VERSION || "v22.0"

  const evolutionApiUrl = process.env.EVOLUTION_API_URL
  const evolutionApiKey = process.env.EVOLUTION_API_KEY
  const evolutionInstance = process.env.EVOLUTION_INSTANCE_NAME
  const evolutionApiVersion = parseEvolutionVersion(process.env.EVOLUTION_API_VERSION)

  if (provider === "meta") {
    if (!token) {
      throw new Error("WHATSAPP_ACCESS_TOKEN nao configurada")
    }

    if (!phoneNumberId) {
      throw new Error("WHATSAPP_PHONE_NUMBER_ID nao configurada")
    }
  }

  if (provider === "evolution") {
    if (!evolutionApiUrl) {
      throw new Error("EVOLUTION_API_URL nao configurada")
    }
    if (!evolutionApiKey) {
      throw new Error("EVOLUTION_API_KEY nao configurada")
    }
  }

  return {
    provider,
    token,
    phoneNumberId,
    graphVersion,
    evolutionApiUrl,
    evolutionApiKey,
    evolutionInstance,
    evolutionApiVersion,
  }
}

function getProvider() {
  return parseProvider(process.env.WHATSAPP_PROVIDER)
}

function getMissingEnvForProvider(provider: WhatsAppProvider) {
  if (provider === "meta") {
    return ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"].filter((key) => !process.env[key])
  }

  return ["EVOLUTION_API_URL", "EVOLUTION_API_KEY"].filter((key) => !process.env[key])
}

function extractStateValue(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return null
  }

  const data = payload as Record<string, unknown>
  const instanceData = data.instance as Record<string, unknown> | undefined
  const nestedData = data.data as Record<string, unknown> | undefined

  const candidates = [
    data.state,
    data.connectionStatus,
    data.status,
    instanceData?.state,
    instanceData?.connectionStatus,
    instanceData?.status,
    nestedData?.state,
    nestedData?.connectionStatus,
    nestedData?.status,
  ]

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim()
    }
  }

  return null
}

function isConnectedState(state: string) {
  const normalized = state.trim().toUpperCase()
  return [
    "OPEN",
    "CONNECTED",
    "ONLINE",
    "READY",
  ].includes(normalized)
}

function extractProviderError(payload: unknown) {
  if (!payload || typeof payload !== "object") {
    return {
      message: null as string | null,
      code: undefined as number | undefined,
      details: null as string | null,
    }
  }

  const data = payload as Record<string, any>
  const message =
    data?.error?.message ||
    data?.response?.message ||
    data?.message ||
    (typeof data?.error === "string" ? data.error : null) ||
    null

  const code =
    typeof data?.error?.code === "number"
      ? data.error.code
      : typeof data?.status === "number"
        ? data.status
        : undefined

  const details =
    data?.error?.error_data?.details ||
    data?.response?.error ||
    (typeof data?.details === "string" ? data.details : null) ||
    null

  return { message, code, details }
}

async function fetchEvolutionConnectionState(instanceName: string, options?: { signal?: AbortSignal }) {
  const apiUrl = process.env.EVOLUTION_API_URL!
  const apiKey = process.env.EVOLUTION_API_KEY!
  const baseUrl = apiUrl.replace(/\/$/, "")
  const headers = {
    "Content-Type": "application/json",
    apikey: apiKey,
  }

  const endpoints = [
    `${baseUrl}/instance/connectionState/${encodeURIComponent(instanceName)}`,
    `${baseUrl}/instance/find/${encodeURIComponent(instanceName)}`,
    `${baseUrl}/instance/fetchInstances`,
  ]

  let lastError = "Nao foi possivel obter status da instancia"

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: "GET",
        headers,
        signal: options?.signal,
        cache: "no-store",
      })
      const payload = await response.json().catch(() => null)

      if (!response.ok) {
        const parsedError = extractProviderError(payload)
        lastError = parsedError.message || `HTTP ${response.status}`
        continue
      }

      if (endpoint.endsWith("/fetchInstances") && Array.isArray(payload)) {
        const found = payload.find((item: any) => {
          const name = item?.name || item?.instanceName || item?.instance?.instanceName
          return name === instanceName
        })
        if (found) {
          const state = extractStateValue(found) || "UNKNOWN"
          return { state, payload: found }
        }
      }

      const state = extractStateValue(payload) || "UNKNOWN"
      return { state, payload }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error
      }

      lastError = error instanceof Error ? error.message : "Erro desconhecido"
    }
  }

  throw new Error(lastError)
}

function buildEvolutionSendTextPayload(
  version: EvolutionApiVersion,
  number: string,
  text: string,
  previewUrl: boolean
) {
  if (version === "v1") {
    return {
      number,
      textMessage: { text },
      ...(previewUrl ? { options: { linkPreview: true } } : {}),
    }
  }

  return {
    number,
    text,
    ...(previewUrl ? { linkPreview: true } : {}),
  }
}

function resolveEvolutionInstanceName(instanceName?: string) {
  const resolved = (instanceName || process.env.EVOLUTION_INSTANCE_NAME || "").trim()
  if (!resolved) {
    return null
  }

  const parsed = z.string().regex(/^[a-zA-Z0-9._-]+$/).safeParse(resolved)
  if (!parsed.success) {
    throw new Error("Nome da instancia Evolution invalido")
  }

  return parsed.data
}

export async function getWhatsAppInstanceStatus(
  instanceName?: string,
  options?: { signal?: AbortSignal }
): Promise<WhatsAppInstanceStatus> {
  const provider = getProvider()
  const missing = getMissingEnvForProvider(provider)

  if (missing.length > 0) {
    return {
      provider,
      configured: false,
      connected: false,
      state: "MISSING_CONFIG",
      details: `Variaveis ausentes: ${missing.join(", ")}`,
    }
  }

  if (provider === "meta") {
    return {
      provider,
      configured: true,
      connected: null,
      state: "META_PROVIDER_CONFIGURED",
      details: "Provider Meta configurado. Status de instancia local nao se aplica.",
    }
  }

  const resolvedInstance = resolveEvolutionInstanceName(instanceName)
  if (!resolvedInstance) {
    return {
      provider,
      configured: false,
      connected: false,
      state: "MISSING_INSTANCE_NAME",
      details: "Informe EVOLUTION_INSTANCE_NAME no env ou na chamada de status.",
    }
  }

  try {
    const result = await fetchEvolutionConnectionState(resolvedInstance, { signal: options?.signal })
    return {
      provider,
      configured: true,
      connected: isConnectedState(result.state),
      state: result.state,
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error
    }

    return {
      provider,
      configured: true,
      connected: false,
      state: "UNREACHABLE",
      details: error instanceof Error ? error.message : "Falha ao consultar Evolution",
    }
  }
}

function isRetryableStatus(status: number) {
  return status === 429 || status >= 500
}

function normalizeRecipient(value: string) {
  const digits = value.replace(/\D/g, "")
  if (digits.length < 8 || digits.length > 15) {
    throw new WhatsAppApiError("Numero de destino invalido para WhatsApp", 422)
  }
  return digits
}

function extractMessageId(provider: WhatsAppProvider, data: any) {
  if (provider === "meta") {
    return data?.messages?.[0]?.id
  }

  return data?.key?.id || data?.message?.key?.id || data?.message?.id
}

export async function sendWhatsAppTextMessage(
  input: z.input<typeof sendInputSchema>,
  options?: { signal?: AbortSignal }
) {
  const payload = sendInputSchema.parse(input)
  const {
    provider,
    token,
    phoneNumberId,
    graphVersion,
    evolutionApiUrl,
    evolutionApiKey,
    evolutionInstance,
    evolutionApiVersion,
  } = getWhatsAppConfig()

  const resolvedInstance = resolveEvolutionInstanceName(payload.instanceName || evolutionInstance || undefined)
  if (provider === "evolution" && !resolvedInstance) {
    throw new WhatsAppApiError("EVOLUTION_INSTANCE_NAME nao configurada", 422)
  }

  const toDigits = normalizeRecipient(payload.to)
  const url =
    provider === "meta"
      ? `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`
      : `${evolutionApiUrl!.replace(/\/$/, "")}/message/sendText/${encodeURIComponent(resolvedInstance!)}`

  let response: Response
  try {
    if (provider === "meta") {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: toDigits,
          type: "text",
          text: {
            preview_url: payload.previewUrl,
            body: payload.body,
          },
        }),
        signal: options?.signal,
        cache: "no-store",
      })
    } else {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: evolutionApiKey!,
        },
        body: JSON.stringify(
          buildEvolutionSendTextPayload(
            evolutionApiVersion,
            toDigits,
            payload.body,
            payload.previewUrl
          )
        ),
        signal: options?.signal,
        cache: "no-store",
      })
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new WhatsAppApiError("Envio cancelado", 499, { retryable: false })
    }

    throw new WhatsAppApiError("Falha de rede ao enviar mensagem no WhatsApp", 0, {
      details: error instanceof Error ? error.message : "erro desconhecido",
      retryable: true,
    })
  }

  const data = await response.json().catch(() => null)

  if (!response.ok) {
    const parsed = extractProviderError(data)
    const message = parsed.message || `WhatsApp API falhou com status ${response.status}`
    throw new WhatsAppApiError(message, response.status, {
      code: parsed.code,
      details: parsed.details || undefined,
      retryable: isRetryableStatus(response.status),
    })
  }

  const messageId = extractMessageId(provider, data)
  if (!messageId) {
    throw new WhatsAppApiError("Resposta do provedor sem ID de mensagem", response.status, {
      details: "missing_message_id",
    })
  }

  return {
    message_id: messageId as string,
    raw: data,
  }
}
