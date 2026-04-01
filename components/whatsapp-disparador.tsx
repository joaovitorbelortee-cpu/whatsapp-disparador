"use client"

import { useMemo, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { createClient } from "@/lib/supabase-browser"
import { ExtractedLead } from "@/lib/whatsapp/types"
import { MAX_DELAY_MINUTES, MIN_DELAY_MINUTES, drawDelayMs, normalizeDelayRange, sleep } from "@/lib/whatsapp/delay"

interface LeadExtractionResponse {
  leads: ExtractedLead[]
  invalid_rows: string[]
  duplicated_rows: string[]
  summary: {
    total_rows: number
    valid_leads: number
    invalid_rows: number
    duplicated_rows: number
  }
}

interface SendResultLog {
  logId: string
  sequence: number
  leadId: string
  name: string
  phone: string
  status: "SENT" | "FAILED" | "SKIPPED"
  message: string
  error?: string
}

interface InstanceStatusResponse {
  provider: "evolution" | "meta"
  configured: boolean
  connected: boolean | null
  state: string
  details?: string
}

function toInteger(value: string, fallback: number) {
  const parsed = Number.parseInt(value, 10)
  return Number.isInteger(parsed) ? parsed : fallback
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError"
}

function cx(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ")
}

export function WhatsAppDisparador({ email }: { email: string }) {
  const router = useRouter()
  const stopRef = useRef(false)
  const runRef = useRef(0)
  const stopControllerRef = useRef<AbortController | null>(null)
  const supabaseRef = useRef(createClient())

  const [rawLeads, setRawLeads] = useState("")
  const [instanceName, setInstanceName] = useState("")
  const [messageTemplate, setMessageTemplate] = useState(
    "Oi {{name}}, tudo bem? Quero te apresentar uma proposta que pode te ajudar a gerar mais resultado. Posso te explicar rapidinho?"
  )
  const [delayMin, setDelayMin] = useState("1")
  const [delayMax, setDelayMax] = useState("1")
  const [rewriteEachLead, setRewriteEachLead] = useState(true)
  const [dryRun, setDryRun] = useState(true)
  const [model, setModel] = useState("")
  const [extracting, setExtracting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [running, setRunning] = useState(false)
  const [checkingInstance, setCheckingInstance] = useState(false)
  const [instanceStatus, setInstanceStatus] = useState<InstanceStatusResponse | null>(null)
  const [leads, setLeads] = useState<ExtractedLead[]>([])
  const [summary, setSummary] = useState<LeadExtractionResponse["summary"] | null>(null)
  const [logs, setLogs] = useState<SendResultLog[]>([])
  const [currentLeadIndex, setCurrentLeadIndex] = useState(0)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  const counters = useMemo(() => {
    return logs.reduce(
      (acc, item) => {
        if (item.status === "SENT") acc.sent += 1
        if (item.status === "FAILED") acc.failed += 1
        if (item.status === "SKIPPED") acc.skipped += 1
        return acc
      },
      { sent: 0, failed: 0, skipped: 0 }
    )
  }, [logs])

  const canStart = useMemo(() => {
    const hasBasics = rawLeads.trim() && messageTemplate.trim() && !running && !starting
    if (!hasBasics) return false
    if (dryRun) return true
    if (!instanceStatus) return false
    if (!instanceStatus.configured) return false
    if (instanceStatus.provider === "meta") return true
    return instanceStatus.connected === true
  }, [dryRun, instanceStatus, messageTemplate, rawLeads, running, starting])

  async function handleLogout() {
    await supabaseRef.current.auth.signOut()
    router.replace("/login")
    router.refresh()
  }

  async function handleCheckInstanceStatus(showMessage = true, signal?: AbortSignal) {
    setCheckingInstance(true)
    setError("")

    try {
      const query = instanceName.trim() ? `?instance=${encodeURIComponent(instanceName.trim())}` : ""
      const response = await fetch(`/api/whatsapp/instance-status${query}`, {
        signal,
        cache: "no-store",
      })
      const data = await response.json().catch(() => null)

      if (!response.ok && (!data || typeof data !== "object" || !('provider' in data))) {
        throw new Error((data as { error?: string } | null)?.error || "Falha ao consultar instancia")
      }

      const status = data as InstanceStatusResponse
      setInstanceStatus(status)

      if (showMessage) {
        setNotice(
          status.provider === "meta"
            ? "Provider Meta configurado."
            : status.connected
              ? `Instancia conectada (${status.state}).`
              : `Instancia nao conectada (${status.state}).`
        )
      }

      return status
    } catch (caughtError) {
      if (!isAbortError(caughtError)) {
        setError(caughtError instanceof Error ? caughtError.message : "Erro inesperado")
      }
      return null
    } finally {
      setCheckingInstance(false)
    }
  }

  async function handleExtractLeads(signal?: AbortSignal) {
    if (!rawLeads.trim()) {
      setError("Cole os leads primeiro.")
      return null
    }

    setExtracting(true)
    setError("")

    try {
      const response = await fetch("/api/whatsapp/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_leads: rawLeads }),
        signal,
      })

      const data = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error((data as { error?: string } | null)?.error || "Erro ao extrair leads")
      }

      const parsed = data as LeadExtractionResponse
      setLeads(parsed.leads)
      setSummary(parsed.summary)
      setLogs([])
      setCurrentLeadIndex(0)
      setNotice(`${parsed.summary.valid_leads} leads validos encontrados.`)
      return parsed
    } catch (caughtError) {
      if (!isAbortError(caughtError)) {
        setError(caughtError instanceof Error ? caughtError.message : "Erro ao extrair leads")
      }
      return null
    } finally {
      setExtracting(false)
    }
  }

  async function handleStartCampaign() {
    const runId = runRef.current + 1
    runRef.current = runId
    stopRef.current = false

    const controller = new AbortController()
    stopControllerRef.current = controller
    setStarting(true)
    setError("")
    setNotice("")

    try {
      if (!dryRun) {
        const status = await handleCheckInstanceStatus(false, controller.signal)
        const canSendReal = status && status.configured && (status.provider === "meta" || status.connected === true)
        if (!canSendReal) {
          throw new Error("Instancia WhatsApp nao conectada/configurada para envio real")
        }
      }

      const min = toInteger(delayMin, MIN_DELAY_MINUTES)
      const max = toInteger(delayMax, min)
      const range = normalizeDelayRange(min, max)

      let targetLeads = leads
      if (targetLeads.length === 0) {
        const extraction = await handleExtractLeads(controller.signal)
        targetLeads = extraction?.leads || []
      }

      if (targetLeads.length === 0) {
        throw new Error("Nenhum lead valido para envio")
      }

      if (!dryRun) {
        const confirmed = window.confirm(
          `Confirma envio REAL para ${targetLeads.length} leads com delay ${delayMin}-${delayMax} min?`
        )
        if (!confirmed) {
          setNotice("Envio cancelado antes do inicio.")
          return
        }
      }

      setLogs([])
      setRunning(true)
      setStarting(false)
      setCurrentLeadIndex(0)

      for (let index = 0; index < targetLeads.length; index += 1) {
        if (runRef.current !== runId || stopRef.current || controller.signal.aborted) {
          break
        }

        const lead = targetLeads[index]
        setCurrentLeadIndex(index + 1)

        try {
          const response = await fetch("/api/whatsapp/send-one", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              lead,
              message_template: messageTemplate,
              rewrite_each_lead: rewriteEachLead,
              model: model.trim() || undefined,
              dry_run: dryRun,
              confirm_send: !dryRun,
              instance_name: instanceName.trim() || undefined,
            }),
          })

          const data = await response.json().catch(() => null)
          if (!response.ok) {
            throw new Error((data as { error?: string } | null)?.error || "Falha no envio")
          }

          setLogs((current) => [
            ...current,
            {
              logId: `${runId}:${index}:${lead.id}`,
              sequence: index + 1,
              leadId: lead.id,
              name: lead.name || "Sem nome",
              phone: lead.phone_e164,
              status: dryRun ? "SKIPPED" : "SENT",
              message: dryRun ? "Simulacao executada. Nenhuma mensagem enviada." : ((data as { message?: string }).message || ""),
            },
          ])
        } catch (caughtError) {
          if (isAbortError(caughtError) || controller.signal.aborted || stopRef.current) {
            setLogs((current) => [
              ...current,
              {
                logId: `${runId}:${index}:${lead.id}:stop`,
                sequence: index + 1,
                leadId: lead.id,
                name: lead.name || "Sem nome",
                phone: lead.phone_e164,
                status: "SKIPPED",
                message: "Execucao interrompida.",
              },
            ])
            break
          }

          setLogs((current) => [
            ...current,
            {
              logId: `${runId}:${index}:${lead.id}:error`,
              sequence: index + 1,
              leadId: lead.id,
              name: lead.name || "Sem nome",
              phone: lead.phone_e164,
              status: "FAILED",
              message: "",
              error: caughtError instanceof Error ? caughtError.message : "Erro inesperado",
            },
          ])
        }

        if (index < targetLeads.length - 1 && !stopRef.current && !controller.signal.aborted && runRef.current === runId) {
          await sleep(drawDelayMs(range), controller.signal)
        }
      }

      setNotice(stopRef.current || controller.signal.aborted ? "Campanha pausada." : "Campanha finalizada.")
    } catch (caughtError) {
      if (!isAbortError(caughtError) && !stopRef.current) {
        setError(caughtError instanceof Error ? caughtError.message : "Falha ao iniciar campanha")
      }
    } finally {
      if (stopControllerRef.current === controller) {
        stopControllerRef.current = null
      }
      setStarting(false)
      setRunning(false)
    }
  }

  function handleStopCampaign() {
    stopRef.current = true
    stopControllerRef.current?.abort()
  }

  return (
    <main className="min-h-screen p-5 md:p-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <section className="overflow-hidden rounded-[32px] border border-white/60 bg-white/90 shadow-float backdrop-blur">
          <div className="grid gap-6 px-6 py-7 md:grid-cols-[1.4fr_0.8fr] md:px-8">
            <div className="space-y-4">
              <p className="text-sm font-semibold uppercase tracking-[0.28em] text-teal-700">App Separado</p>
              <div className="space-y-2">
                <h1 className="text-3xl font-semibold tracking-tight text-ink md:text-5xl">
                  Disparador de WhatsApp com delay e rewrite por lead
                </h1>
                <p className="max-w-3xl text-sm leading-6 text-slate-600 md:text-base">
                  Extrai leads de CSV ou TXT, valida a instancia Evolution, reescreve a mensagem via OpenRouter e
                  dispara com intervalo configuravel de 1 a 30 minutos.
                </p>
              </div>
            </div>

            <div className="rounded-[28px] border border-slate-200 bg-soft p-5">
              <p className="text-sm text-slate-500">Sessao ativa</p>
              <p className="mt-2 break-all text-sm font-medium text-slate-800">{email || "Sem e-mail"}</p>
              <div className="mt-5 grid gap-3 sm:grid-cols-3 md:grid-cols-1">
                <Metric label="Enviados" value={String(counters.sent)} />
                <Metric label="Falhas" value={String(counters.failed)} />
                <Metric label="Pulados" value={String(counters.skipped)} />
              </div>
              <button
                className="mt-5 w-full rounded-2xl border border-slate-300 px-4 py-3 text-sm font-medium text-slate-700 transition hover:bg-white"
                onClick={handleLogout}
                type="button"
              >
                Sair
              </button>
            </div>
          </div>
        </section>

        {notice ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            {notice}
          </div>
        ) : null}

        {error ? (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>
        ) : null}

        <section className="grid gap-6 xl:grid-cols-[0.95fr_1.05fr]">
          <Panel title="Instancia Evolution" description="Cheque a conexao antes do envio real.">
            <Field label="Nome da instancia (opcional)">
              <input
                className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 outline-none transition focus:border-teal-500 focus:bg-white"
                value={instanceName}
                onChange={(event) => setInstanceName(event.target.value)}
                placeholder="Ex: wpp-principal"
                disabled={running || starting || checkingInstance}
              />
            </Field>

            <div className="rounded-3xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
              <p>Provider: {instanceStatus?.provider || "evolution"}</p>
              <p>Configurado: {instanceStatus ? (instanceStatus.configured ? "Sim" : "Nao") : "Ainda nao verificado"}</p>
              <p>
                Conexao:{" "}
                {instanceStatus
                  ? instanceStatus.connected === true
                    ? "Conectada"
                    : instanceStatus.connected === false
                      ? "Desconectada"
                      : "N/A"
                  : "Ainda nao verificado"}
              </p>
              <p>Estado: {instanceStatus?.state || "UNKNOWN"}</p>
              {instanceStatus?.details ? <p>Detalhes: {instanceStatus.details}</p> : null}
            </div>

            <button
              className="rounded-2xl bg-slate-900 px-4 py-3 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-70"
              onClick={() => void handleCheckInstanceStatus(true)}
              type="button"
              disabled={checkingInstance || running || starting}
            >
              {checkingInstance ? "Verificando..." : "Verificar instancia"}
            </button>
          </Panel>

          <Panel title="Extrator de leads" description="Cole CSV ou TXT com telefone, nome, empresa e observacoes.">
            <Field label="Leads brutos">
              <textarea
                className="min-h-[230px] w-full rounded-3xl border border-slate-200 bg-slate-50 px-4 py-4 outline-none transition focus:border-teal-500 focus:bg-white"
                value={rawLeads}
                onChange={(event) => {
                  setRawLeads(event.target.value)
                  setLeads([])
                  setSummary(null)
                  setLogs([])
                  setCurrentLeadIndex(0)
                }}
                disabled={running || starting}
                placeholder={"name,phone,company\nJoao,+55 11 98888-7777,Acme"}
              />
            </Field>

            <div className="flex flex-wrap gap-3">
              <button
                className="rounded-2xl bg-teal-600 px-4 py-3 text-sm font-medium text-white transition hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-70"
                onClick={() => void handleExtractLeads()}
                type="button"
                disabled={extracting || running || starting}
              >
                {extracting ? "Extraindo..." : "Extrair leads"}
              </button>
            </div>

            {summary ? (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <Metric label="Total" value={String(summary.total_rows)} />
                <Metric label="Validos" value={String(summary.valid_leads)} />
                <Metric label="Invalidos" value={String(summary.invalid_rows)} />
                <Metric label="Duplicados" value={String(summary.duplicated_rows)} />
              </div>
            ) : null}
          </Panel>
        </section>

        <section className="grid gap-6 xl:grid-cols-[0.95fr_1.05fr]">
          <Panel title="Mensagem e ritmo" description="Defina base, delay e rewrite individual por lead.">
            <Field label="Mensagem base">
              <textarea
                className="min-h-[180px] w-full rounded-3xl border border-slate-200 bg-slate-50 px-4 py-4 outline-none transition focus:border-teal-500 focus:bg-white"
                value={messageTemplate}
                onChange={(event) => setMessageTemplate(event.target.value)}
                placeholder="Use placeholders como {{name}} e {{company}}"
              />
            </Field>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label={`Delay minimo (${MIN_DELAY_MINUTES}-${MAX_DELAY_MINUTES} min)`}>
                <input
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 outline-none transition focus:border-teal-500 focus:bg-white"
                  type="number"
                  min={MIN_DELAY_MINUTES}
                  max={MAX_DELAY_MINUTES}
                  value={delayMin}
                  onChange={(event) => setDelayMin(event.target.value)}
                />
              </Field>
              <Field label={`Delay maximo (${MIN_DELAY_MINUTES}-${MAX_DELAY_MINUTES} min)`}>
                <input
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 outline-none transition focus:border-teal-500 focus:bg-white"
                  type="number"
                  min={MIN_DELAY_MINUTES}
                  max={MAX_DELAY_MINUTES}
                  value={delayMax}
                  onChange={(event) => setDelayMax(event.target.value)}
                />
              </Field>
            </div>

            <Field label="Modelo OpenRouter (opcional)">
              <input
                className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 outline-none transition focus:border-teal-500 focus:bg-white"
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="google/gemini-2.0-flash-exp:free"
              />
            </Field>

            <Toggle
              checked={rewriteEachLead}
              description="Mantem o sentido da mensagem, mas altera a redacao para cada lead."
              label="Reescrever mensagem por lead"
              onChange={setRewriteEachLead}
            />
            <Toggle
              checked={dryRun}
              description="Executa parsing e rewrite sem disparar no WhatsApp."
              label="Dry run"
              onChange={setDryRun}
            />
          </Panel>

          <Panel title="Execucao" description="Inicie, pare e acompanhe o processamento lead a lead.">
            <div className="grid gap-3 sm:grid-cols-2">
              <button
                className="rounded-2xl bg-slate-900 px-4 py-3 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-70"
                onClick={handleStartCampaign}
                type="button"
                disabled={!canStart || extracting}
              >
                {starting ? "Preparando..." : running ? "Rodando..." : "Iniciar campanha"}
              </button>
              <button
                className="rounded-2xl border border-slate-300 px-4 py-3 text-sm font-medium text-slate-700 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-70"
                onClick={handleStopCampaign}
                type="button"
                disabled={!running && !starting}
              >
                Interromper
              </button>
            </div>

            <div className="rounded-3xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
              <p>Leads carregados: {leads.length}</p>
              <p>Progresso atual: {currentLeadIndex}/{leads.length || 0}</p>
              <p>Modo: {dryRun ? "Simulacao" : "Envio real"}</p>
            </div>

            <div className="space-y-3">
              {logs.length === 0 ? (
                <div className="rounded-3xl border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500">
                  Nenhum lead processado ainda.
                </div>
              ) : (
                logs.map((entry) => (
                  <div
                    key={entry.logId}
                    className={cx(
                      "rounded-3xl border px-4 py-4 text-sm",
                      entry.status === "FAILED" && "border-rose-200 bg-rose-50",
                      entry.status === "SENT" && "border-emerald-200 bg-emerald-50",
                      entry.status === "SKIPPED" && "border-amber-200 bg-amber-50"
                    )}
                  >
                    <p className="font-semibold text-slate-900">
                      {entry.sequence}. {entry.name} - {entry.phone}
                    </p>
                    <p className="mt-1 text-slate-700">Status: {entry.status}</p>
                    {entry.message ? <p className="mt-1 text-slate-700">{entry.message}</p> : null}
                    {entry.error ? <p className="mt-1 text-rose-700">Erro: {entry.error}</p> : null}
                  </div>
                ))
              )}
            </div>
          </Panel>
        </section>
      </div>
    </main>
  )
}

function Panel({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section className="rounded-[32px] border border-white/60 bg-white/90 p-6 shadow-float backdrop-blur">
      <div className="mb-5 space-y-1">
        <h2 className="text-xl font-semibold text-ink">{title}</h2>
        <p className="text-sm text-slate-600">{description}</p>
      </div>
      <div className="space-y-5">{children}</div>
    </section>
  )
}

function Field({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  return (
    <label className="block space-y-2">
      <span className="text-sm font-medium text-slate-700">{label}</span>
      {children}
    </label>
  )
}

function Toggle({
  checked,
  onChange,
  label,
  description,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  description: string
}) {
  return (
    <button
      className="flex w-full items-start justify-between gap-4 rounded-3xl border border-slate-200 bg-slate-50 px-4 py-4 text-left"
      type="button"
      onClick={() => onChange(!checked)}
    >
      <div>
        <p className="text-sm font-semibold text-slate-900">{label}</p>
        <p className="mt-1 text-sm text-slate-600">{description}</p>
      </div>
      <span
        className={cx(
          "mt-1 inline-flex h-7 w-12 rounded-full p-1 transition",
          checked ? "bg-teal-600" : "bg-slate-300"
        )}
      >
        <span
          className={cx(
            "h-5 w-5 rounded-full bg-white transition",
            checked ? "translate-x-5" : "translate-x-0"
          )}
        />
      </span>
    </button>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white px-4 py-3">
      <p className="text-xs uppercase tracking-[0.18em] text-slate-500">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-slate-900">{value}</p>
    </div>
  )
}


