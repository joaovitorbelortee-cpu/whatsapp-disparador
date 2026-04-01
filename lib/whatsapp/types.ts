export interface ExtractedLead {
  id: string
  raw_line: string
  phone_raw: string
  phone_e164: string
  phone_digits: string
  name: string | null
  company: string | null
  notes: string | null
  proof?: string
}

export interface LeadExtractionSummary {
  total_rows: number
  valid_leads: number
  invalid_rows: number
  duplicated_rows: number
}

export interface LeadExtractionResult {
  leads: ExtractedLead[]
  invalid_rows: string[]
  duplicated_rows: string[]
  summary: LeadExtractionSummary
}
