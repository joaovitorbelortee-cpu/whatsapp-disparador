import OpenAI from "openai"
import { z } from "zod"
import { ExtractedLead } from "@/lib/whatsapp/types"
import { extractPlaceholders } from "@/lib/whatsapp/template"

const rewriteResponseSchema = z.object({
  rewritten_message: z.string().min(1),
})

function getOpenRouterClient() {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY nao configurada")
  }

  return new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    defaultHeaders: {
      "HTTP-Referer": process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
      "X-Title": process.env.NEXT_PUBLIC_APP_NAME || "WhatsApp Disparador",
    },
  })
}

function stripFence(rawContent: string) {
  const trimmed = rawContent.trim()
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  }
  return trimmed
}

function extractBalancedJsonObject(rawContent: string) {
  const text = stripFence(rawContent)
  const start = text.indexOf("{")
  if (start < 0) {
    throw new Error("Resposta da IA nao contem JSON")
  }

  let depth = 0
  let inString = false
  let escaped = false

  for (let index = start; index < text.length; index += 1) {
    const char = text[index]

    if (escaped) {
      escaped = false
      continue
    }

    if (char === "\\") {
      escaped = true
      continue
    }

    if (char === '"') {
      inString = !inString
      continue
    }

    if (inString) {
      continue
    }

    if (char === "{") depth += 1
    if (char === "}") depth -= 1

    if (depth === 0) {
      const candidate = text.slice(start, index + 1).trim()
      return candidate
    }
  }

  throw new Error("Nao foi possivel fechar JSON da resposta")
}

function tryParseRewrittenMessage(rawContent: string) {
  const parsed = JSON.parse(extractBalancedJsonObject(rawContent))
  return rewriteResponseSchema.parse(parsed)
}

function hasPlaceholderMismatch(original: string, rewritten: string) {
  const sourceTokens = extractPlaceholders(original).sort()
  const targetTokens = extractPlaceholders(rewritten).sort()

  if (sourceTokens.length !== targetTokens.length) {
    return true
  }

  for (let index = 0; index < sourceTokens.length; index += 1) {
    if (sourceTokens[index] !== targetTokens[index]) {
      return true
    }
  }

  return false
}

interface RewriteMessageParams {
  baseMessage: string
  lead: ExtractedLead
  model?: string
  fallbackToOriginal?: boolean
  signal?: AbortSignal
}

async function createRewriteCompletion({
  openrouter,
  baseMessage,
  lead,
  model,
  fixPreviousOutput,
  signal,
}: {
  openrouter: OpenAI
  baseMessage: string
  lead: ExtractedLead
  model?: string
  fixPreviousOutput?: string
  signal?: AbortSignal
}) {
  const userPrompt = fixPreviousOutput
    ? [
        "Sua ultima resposta veio em formato invalido.",
        "Corrija e retorne APENAS JSON valido com a chave rewritten_message.",
        "Preserve placeholders exatamente iguais.",
        `Mensagem original:\n${baseMessage}`,
        `Resposta invalida anterior:\n${fixPreviousOutput}`,
      ].join("\n")
    : [
        "Reescreva a mensagem mantendo sentido e CTA.",
        "Nao invente novas informacoes.",
        "Preserve placeholders exatamente iguais.",
        `Contexto do lead: nome=${lead.name || "N/A"}, empresa=${lead.company || "N/A"}, telefone=${lead.phone_e164}`,
        `Mensagem:\n${baseMessage}`,
      ].join("\n")

  const request = {
    model: model || process.env.OPENROUTER_WPP_MODEL || "google/gemini-2.0-flash-exp:free",
    temperature: 0.2,
    max_tokens: 600,
    messages: [
      {
        role: "system",
        content:
          'Voce reescreve mensagens para WhatsApp. Preserve o sentido, objetivo e placeholders exatamente iguais. Responda apenas JSON valido no formato {"rewritten_message":"..."} sem markdown.',
      },
      {
        role: "user",
        content: userPrompt,
      },
    ],
  }

  if (signal) {
    return (openrouter.chat.completions.create as any)(request, { signal })
  }

  return (openrouter.chat.completions.create as any)(request)
}

export async function rewriteMessageKeepingMeaning({
  baseMessage,
  lead,
  model,
  fallbackToOriginal = true,
  signal,
}: RewriteMessageParams) {
  const openrouter = getOpenRouterClient()
  let previousOutput = ""

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const completion = await createRewriteCompletion({
        openrouter,
        baseMessage,
        lead,
        model,
        fixPreviousOutput: attempt === 0 ? undefined : previousOutput,
        signal,
      })

      const content = completion.choices[0]?.message?.content || ""
      previousOutput = content
      const parsed = tryParseRewrittenMessage(content)

      if (hasPlaceholderMismatch(baseMessage, parsed.rewritten_message)) {
        throw new Error("A reescrita alterou placeholders da mensagem")
      }

      return parsed.rewritten_message
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error
      }

      if (attempt === 1) {
        if (fallbackToOriginal) {
          return baseMessage
        }
        throw error
      }
    }
  }

  return baseMessage
}

