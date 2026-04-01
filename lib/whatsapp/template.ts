import { ExtractedLead } from "@/lib/whatsapp/types"

const PLACEHOLDERS: Record<string, (lead: ExtractedLead) => string> = {
  name: (lead) => lead.name || "",
  company: (lead) => lead.company || "",
  phone: (lead) => lead.phone_e164,
  first_name: (lead) => (lead.name ? lead.name.split(" ")[0] : ""),
}

export function renderMessageTemplate(template: string, lead: ExtractedLead) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const resolver = PLACEHOLDERS[key]
    return resolver ? resolver(lead) : ""
  })
}

export function extractPlaceholders(message: string) {
  return message.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []
}
