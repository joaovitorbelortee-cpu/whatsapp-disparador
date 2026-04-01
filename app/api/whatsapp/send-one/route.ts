import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getUser } from "@/lib/supabase-server"
import { ExtractedLead } from "@/lib/whatsapp/types"
import { renderMessageTemplate } from "@/lib/whatsapp/template"
import { rewriteMessageKeepingMeaning } from "@/lib/whatsapp/openrouter"
import {
  getWhatsAppInstanceStatus,
  sendWhatsAppTextMessage,
  WhatsAppApiError,
  WhatsAppInstanceStatus,
} from "@/lib/whatsapp/client"
import { isLeadProofValid } from "@/lib/whatsapp/lead-proof"

const baseHeaders = {
  "Cache-Control": "no-store, private, max-age=0, must-revalidate",
  Pragma: "no-cache",
}

const leadSchema = z.object({
  id: z.string().trim().min(1),
  raw_line: z.string().optional().default(""),
  phone_raw: z.string().optional().default(""),
  phone_e164: z.string().regex(/^\+\d{8,15}$/),
  phone_digits: z.string().regex(/^\d{8,15}$/),
  name: z.string().nullable().optional().default(null),
  company: z.string().nullable().optional().default(null),
  notes: z.string().nullable().optional().default(null),
  proof: z.string().trim().min(1).max(256).optional(),
}).strict().superRefine((lead, ctx) => {
  if (lead.id !== `lead_${lead.phone_digits}`) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["id"],
      message: "Lead id nao confere com o telefone",
    })
  }

  if (lead.phone_e164.replace(/\D/g, "") !== lead.phone_digits) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["phone_e164"],
      message: "Telefone internacional nao confere com os digitos",
    })
  }
})

const modelSchema = z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9_./:-]+$/)
const instanceNameSchema = z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/)

const schema = z.object({
  lead: leadSchema,
  message_template: z.string().min(1).max(2000),
  rewrite_each_lead: z.boolean().optional().default(true),
  model: modelSchema.optional(),
  dry_run: z.boolean().optional().default(true),
  confirm_send: z.boolean().optional().default(false),
  instance_name: instanceNameSchema.optional(),
})

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: baseHeaders })
}

function mapStatusToHttp(status: WhatsAppInstanceStatus) {
  if (status.state === "MISSING_INSTANCE_NAME") return 422
  if (!status.configured || status.state === "UNREACHABLE") return 503
  if (status.provider === "evolution" && status.connected !== true) return 503
  return 200
}

function publicProviderErrorMessage(error: WhatsAppApiError) {
  if (error.status === 422) return "Dados invalidos para envio no WhatsApp"
  if (error.status === 401 || error.status === 403) return "Falha de autenticacao com o provedor WhatsApp"
  if (error.retryable || error.status === 0 || error.status >= 500) {
    return "Falha temporaria no provedor WhatsApp. Tente novamente."
  }

  return "Falha ao enviar mensagem no WhatsApp"
}

export async function POST(req: NextRequest) {
  const user = await getUser()
  if (!user?.email) {
    return json({ error: "Nao autorizado" }, 401)
  }

  try {
    const payload = await req.json().catch(() => null)
    if (!payload) {
      return json({ error: "Dados invalidos" }, 422)
    }

    const { lead, message_template, rewrite_each_lead, model, dry_run, confirm_send, instance_name } = schema.parse(payload)
    const typedLead = lead as ExtractedLead

    const allowedModels = (process.env.OPENROUTER_ALLOWED_MODELS || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)

    if (!dry_run && !confirm_send) {
      return json({ error: "Envio real exige confirmacao explicita (confirm_send=true)" }, 422)
    }

    if (!dry_run && !typedLead.proof) {
      return json({ error: "Lead sem assinatura valida. Extraia novamente antes de enviar." }, 422)
    }

    if (!dry_run && !isLeadProofValid(typedLead, user.email, typedLead.proof!)) {
      return json({ error: "Lead invalido para envio real. Extraia novamente." }, 422)
    }

    if (model && allowedModels.length > 0 && !allowedModels.includes(model)) {
      return json({ error: "Modelo nao permitido para este ambiente" }, 422)
    }

    if (!dry_run) {
      const status = await getWhatsAppInstanceStatus(instance_name, { signal: req.signal })
      const preflightHttp = mapStatusToHttp(status)
      const canSendReal = status.configured && (status.provider === "meta" || status.connected === true)

      if (!canSendReal) {
        return json(
          {
            error: "Instancia WhatsApp indisponivel para envio real",
            retryable: preflightHttp >= 500,
            state: status.state,
          },
          preflightHttp
        )
      }
    }

    const rewrittenTemplate = rewrite_each_lead
      ? await rewriteMessageKeepingMeaning({
          baseMessage: message_template,
          lead: typedLead,
          model,
          signal: req.signal,
        })
      : message_template

    const finalMessage = renderMessageTemplate(rewrittenTemplate, typedLead)

    if (dry_run) {
      return json({
        success: true,
        mode: "dry_run",
        lead_id: typedLead.id,
        rewritten_template: rewrittenTemplate,
        message: finalMessage,
      })
    }

    const sendResult = await sendWhatsAppTextMessage(
      {
        to: typedLead.phone_digits,
        body: finalMessage,
        previewUrl: false,
        instanceName: instance_name,
      },
      { signal: req.signal }
    )

    return json({
      success: true,
      lead_id: typedLead.id,
      phone: typedLead.phone_e164,
      message: finalMessage,
      message_id: sendResult.message_id,
    })
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return json({ error: "Envio cancelado" }, 499)
    }

    if (error instanceof z.ZodError) {
      return json({ error: "Dados invalidos" }, 422)
    }

    if (error instanceof WhatsAppApiError) {
      console.error("WhatsApp provider error", {
        status: error.status,
        code: error.code,
        retryable: error.retryable,
      })

      const status = error.status >= 400 && error.status < 500 ? error.status : 502
      return json(
        {
          error: publicProviderErrorMessage(error),
          retryable: error.retryable || status >= 500,
        },
        status
      )
    }

    console.error("WhatsApp send-one error", {
      message: error instanceof Error ? error.message : "Erro inesperado",
    })
    return json({ error: "Erro ao enviar mensagem no WhatsApp" }, 500)
  }
}

