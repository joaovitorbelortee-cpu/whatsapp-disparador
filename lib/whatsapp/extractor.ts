import { LeadExtractionResult, ExtractedLead } from "@/lib/whatsapp/types"

const PHONE_HEADERS = new Set([
  "phone",
  "telefone",
  "celular",
  "whatsapp",
  "wpp",
  "zap",
  "numero",
  "number",
])

const NAME_HEADERS = new Set([
  "name",
  "nome",
  "contato",
  "contact",
  "lead",
  "responsavel",
])

const COMPANY_HEADERS = new Set([
  "company",
  "empresa",
  "organization",
  "org",
  "negocio",
])

const NOTES_HEADERS = new Set([
  "notes",
  "note",
  "obs",
  "observacoes",
  "observacoes_gerais",
  "remarks",
])

function normalizeHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "_")
}

function parseDelimitedLine(line: string, delimiter: string) {
  const cells: string[] = []
  let current = ""
  let inQuotes = false

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    const next = line[index + 1]

    if (char === '"' && inQuotes && next === '"') {
      current += '"'
      index += 1
      continue
    }

    if (char === '"') {
      inQuotes = !inQuotes
      continue
    }

    if (char === delimiter && !inQuotes) {
      cells.push(current.trim())
      current = ""
      continue
    }

    current += char
  }

  cells.push(current.trim())
  return cells
}

function sniffDelimiter(line: string) {
  const delimiters = [",", ";", "\t", "|"]
  let selected: string | null = null
  let maxCount = 0

  for (const delimiter of delimiters) {
    const count = line.split(delimiter).length - 1
    if (count > maxCount) {
      maxCount = count
      selected = delimiter
    }
  }

  if (!selected || maxCount === 0) {
    return null
  }

  return selected
}

function normalizePhone(rawPhone: string) {
  const cleaned = rawPhone.replace(/[^\d+]/g, "")
  if (!cleaned) return null

  let digits = cleaned.replace(/\D/g, "")

  if (digits.startsWith("00")) {
    digits = digits.slice(2)
  }

  if (digits.startsWith("55")) {
    digits = digits.slice(2)
  }

  if (digits.startsWith("0") && digits.length >= 11) {
    digits = digits.slice(1)
  }

  if (digits.length < 10 || digits.length > 11) {
    return null
  }

  const fullDigits = `55${digits}`
  const e164 = `+${fullDigits}`

  return {
    phone_digits: fullDigits,
    phone_e164: e164,
  }
}

function extractPhoneFromText(line: string) {
  const matches = line.match(/(?:\+?55)?\s*(?:\(?\d{2}\)?)\s*\d{4,5}[-\s]?\d{4}/g) || []

  for (const match of matches) {
    const normalized = normalizePhone(match)
    if (normalized) {
      return {
        raw: match,
        ...normalized,
      }
    }
  }

  const onlyDigits = line.replace(/\D/g, "")
  if (onlyDigits.length >= 10 && onlyDigits.length <= 13) {
    const normalized = normalizePhone(onlyDigits)
    if (normalized) {
      return {
        raw: onlyDigits,
        ...normalized,
      }
    }
  }

  return null
}

function compactWhitespace(value: string) {
  return value.trim().replace(/\s+/g, " ")
}

function isKnownHeader(header: string) {
  return (
    PHONE_HEADERS.has(header) ||
    NAME_HEADERS.has(header) ||
    COMPANY_HEADERS.has(header) ||
    NOTES_HEADERS.has(header)
  )
}

function makeLeadId(phoneDigits: string) {
  return `lead_${phoneDigits}`
}

export function extractLeads(rawInput: string): LeadExtractionResult {
  const cleanInput = rawInput.replace(/^\uFEFF/, "").trim()
  const lines = cleanInput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const invalidRows: string[] = []
  const duplicatedRows: string[] = []

  if (lines.length === 0) {
    return {
      leads: [],
      invalid_rows: [],
      duplicated_rows: [],
      summary: {
        total_rows: 0,
        valid_leads: 0,
        invalid_rows: 0,
        duplicated_rows: 0,
      },
    }
  }

  const delimiter = sniffDelimiter(lines[0])
  const parsedRows = delimiter
    ? lines.map((line) => parseDelimitedLine(line, delimiter))
    : lines.map((line) => [line])

  const firstRowHeaders = parsedRows[0].map((cell) => normalizeHeader(cell))
  const hasHeader = firstRowHeaders.some((header) => isKnownHeader(header))

  let phoneIndex = -1
  let nameIndex = -1
  let companyIndex = -1
  let notesIndex = -1

  if (hasHeader) {
    for (let index = 0; index < firstRowHeaders.length; index += 1) {
      const header = firstRowHeaders[index]
      if (phoneIndex < 0 && PHONE_HEADERS.has(header)) phoneIndex = index
      if (nameIndex < 0 && NAME_HEADERS.has(header)) nameIndex = index
      if (companyIndex < 0 && COMPANY_HEADERS.has(header)) companyIndex = index
      if (notesIndex < 0 && NOTES_HEADERS.has(header)) notesIndex = index
    }
  }

  const startIndex = hasHeader ? 1 : 0
  const seenPhones = new Set<string>()
  const leads: ExtractedLead[] = []

  for (let rowIndex = startIndex; rowIndex < parsedRows.length; rowIndex += 1) {
    const row = parsedRows[rowIndex]
    const rawLine = lines[rowIndex]

    let phoneRaw = ""
    let normalizedPhone: { phone_digits: string; phone_e164: string } | null = null

    if (phoneIndex >= 0 && row[phoneIndex]) {
      phoneRaw = row[phoneIndex]
      normalizedPhone = normalizePhone(phoneRaw)
    } else if (!hasHeader && row.length >= 2) {
      phoneRaw = row[1]
      normalizedPhone = normalizePhone(phoneRaw)
    } else {
      const extracted = extractPhoneFromText(rawLine)
      if (extracted) {
        phoneRaw = extracted.raw
        normalizedPhone = {
          phone_digits: extracted.phone_digits,
          phone_e164: extracted.phone_e164,
        }
      }
    }

    if (!normalizedPhone) {
      invalidRows.push(rawLine)
      continue
    }

    if (seenPhones.has(normalizedPhone.phone_digits)) {
      duplicatedRows.push(rawLine)
      continue
    }

    seenPhones.add(normalizedPhone.phone_digits)

    const inferredName = nameIndex >= 0
      ? row[nameIndex]
      : !hasHeader && row.length >= 1
        ? row[0]
        : (row.find((cell) => cell !== phoneRaw) || "").replace(phoneRaw, "").trim()

    const inferredCompany = companyIndex >= 0
      ? row[companyIndex] || null
      : !hasHeader && row.length >= 3
        ? row[2] || null
        : null

    const inferredNotes = notesIndex >= 0
      ? row[notesIndex] || null
      : !hasHeader && row.length >= 4
        ? row.slice(3).join(" ").trim() || null
        : null

    const lead: ExtractedLead = {
      id: makeLeadId(normalizedPhone.phone_digits),
      raw_line: compactWhitespace(rawLine),
      phone_raw: compactWhitespace(phoneRaw),
      phone_e164: normalizedPhone.phone_e164,
      phone_digits: normalizedPhone.phone_digits,
      name: compactWhitespace(inferredName || "") || null,
      company: inferredCompany ? compactWhitespace(inferredCompany) : null,
      notes: inferredNotes ? compactWhitespace(inferredNotes) : null,
    }

    leads.push(lead)
  }

  return {
    leads,
    invalid_rows: invalidRows,
    duplicated_rows: duplicatedRows,
    summary: {
      total_rows: Math.max(parsedRows.length - startIndex, 0),
      valid_leads: leads.length,
      invalid_rows: invalidRows.length,
      duplicated_rows: duplicatedRows.length,
    },
  }
}
