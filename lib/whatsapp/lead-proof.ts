import { createHmac, timingSafeEqual } from "node:crypto"
import { ExtractedLead } from "@/lib/whatsapp/types"

function getLeadProofSecret() {
  const secret =
    process.env.WHATSAPP_LEAD_PROOF_SECRET ||
    process.env.INNGEST_SIGNING_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.EVOLUTION_API_KEY ||
    process.env.OPENROUTER_API_KEY

  if (!secret) {
    throw new Error("Segredo de assinatura de lead nao configurado")
  }

  return secret
}

function canonicalizeLead(lead: ExtractedLead, userEmail: string) {
  return [
    userEmail.trim().toLowerCase(),
    lead.id,
    lead.phone_digits,
    lead.phone_e164,
    lead.name || "",
    lead.company || "",
    lead.notes || "",
    lead.raw_line || "",
  ].join("|")
}

function signWithHmac(payload: string) {
  return createHmac("sha256", getLeadProofSecret())
    .update(payload, "utf8")
    .digest("base64url")
}

export function createLeadProof(lead: ExtractedLead, userEmail: string) {
  return signWithHmac(canonicalizeLead(lead, userEmail))
}

export function isLeadProofValid(lead: ExtractedLead, userEmail: string, proof: string) {
  if (!proof || !proof.trim()) {
    return false
  }

  const expected = signWithHmac(canonicalizeLead(lead, userEmail))
  const providedBuffer = Buffer.from(proof.trim())
  const expectedBuffer = Buffer.from(expected)

  if (providedBuffer.length !== expectedBuffer.length) {
    return false
  }

  return timingSafeEqual(providedBuffer, expectedBuffer)
}
