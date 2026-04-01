import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getUser } from "@/lib/supabase-server"
import { getWhatsAppInstanceStatus, WhatsAppInstanceStatus } from "@/lib/whatsapp/client"

const querySchema = z.object({
  instance: z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/).optional(),
})

const baseHeaders = {
  "Cache-Control": "no-store, private, max-age=0, must-revalidate",
  Pragma: "no-cache",
  Vary: "Cookie, Authorization",
}

function mapStatusToHttp(status: WhatsAppInstanceStatus) {
  if (status.state === "MISSING_INSTANCE_NAME") return 422
  if (!status.configured || status.state === "UNREACHABLE") return 503
  if (status.provider === "evolution" && status.connected !== true) return 503
  return 200
}

function sanitizeDetails(status: WhatsAppInstanceStatus) {
  if (status.state === "UNREACHABLE") {
    return "Nao foi possivel consultar a instancia no momento."
  }

  if (status.state === "MISSING_CONFIG" || status.state === "MISSING_INSTANCE_NAME") {
    return "Configuracao da instancia incompleta."
  }

  return status.details
}

export async function GET(req: NextRequest) {
  const user = await getUser()
  if (!user?.email) {
    return NextResponse.json({ error: "Nao autorizado" }, { status: 401, headers: baseHeaders })
  }

  try {
    const { instance } = querySchema.parse({
      instance: req.nextUrl.searchParams.get("instance") || undefined,
    })

    const status = await getWhatsAppInstanceStatus(instance, { signal: req.signal })

    return NextResponse.json(
      { ...status, details: sanitizeDetails(status) },
      {
        status: mapStatusToHttp(status),
        headers: baseHeaders,
      }
    )
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Parametro de instancia invalido" }, { status: 422, headers: baseHeaders })
    }

    return NextResponse.json({ error: "Falha ao consultar status da instancia" }, { status: 500, headers: baseHeaders })
  }
}

