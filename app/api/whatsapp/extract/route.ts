import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getUser } from "@/lib/supabase-server"
import { extractLeads } from "@/lib/whatsapp/extractor"
import { createLeadProof } from "@/lib/whatsapp/lead-proof"

const MAX_RAW_LEADS_CHARS = 250_000

const schema = z.object({
  raw_leads: z.string().trim().min(1).max(MAX_RAW_LEADS_CHARS),
})

export async function POST(req: NextRequest) {
  const user = await getUser()
  if (!user?.email) {
    return NextResponse.json({ error: "Nao autorizado" }, { status: 401 })
  }

  try {
    const payload = await req.json().catch(() => null)
    if (!payload) {
      return NextResponse.json({ error: "Dados invalidos" }, { status: 422 })
    }

    const { raw_leads } = schema.parse(payload)
    const extraction = extractLeads(raw_leads)
    const leads = extraction.leads.map((lead) => ({
      ...lead,
      proof: createLeadProof(lead, user.email!),
    }))

    return NextResponse.json(
      { ...extraction, leads },
      {
        headers: {
          "Cache-Control": "no-store, private, max-age=0, must-revalidate",
          Pragma: "no-cache",
        },
      }
    )
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Dados invalidos" }, { status: 422 })
    }

    console.error("Lead extraction error:", error)
    return NextResponse.json({ error: "Erro ao extrair leads" }, { status: 500 })
  }
}

