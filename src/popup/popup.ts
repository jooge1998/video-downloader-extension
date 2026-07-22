import type { CapturedStream, StreamVariant } from "../types.ts"

type QualityChoice = {
  stream: CapturedStream
  variant?: StreamVariant
  label: string
  resolution?: string
  bandwidth?: number
  sizeBytes?: number
}

type VideoGroup = {
  key: string
  title: string
  thumbnailUrl?: string
  durationSeconds?: number
  domain: string
  choices: QualityChoice[]
}

const status = document.getElementById("status") as HTMLElement
const list = document.getElementById("streamList") as HTMLElement
const empty = document.getElementById("empty") as HTMLElement
const refreshButton = document.getElementById("refresh") as HTMLButtonElement
const clearButton = document.getElementById("clear") as HTMLButtonElement

let tabId: number | undefined
let busy = false

function send(message: Record<string, unknown>) {
  return chrome.runtime.sendMessage({ target: "background", ...message })
}

function setStatus(
  text: string,
  kind: "neutral" | "success" | "error" = "neutral",
) {
  status.textContent = text
  status.dataset.kind = kind
}

function formatBytes(bytes?: number) {
  if (!bytes || bytes < 1024) return "—"
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function formatDuration(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return "Duración desconocida"
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const remainder = total % 60
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`
}

function resolutionArea(resolution?: string) {
  const dimensions = /^(\d+)x(\d+)$/.exec(resolution || "")
  return dimensions ? Number(dimensions[1]) * Number(dimensions[2]) : 0
}

function choiceLabel(
  stream: CapturedStream,
  variant?: StreamVariant,
) {
  const container = variant?.container || stream.container || stream.kind.toUpperCase()
  const resolution =
    variant?.resolution ||
    stream.resolution ||
    stream.dashInfo?.maxResolution ||
    "Automática"
  return `${container} · ${resolution}`
}

function groupStreams(streams: CapturedStream[]): VideoGroup[] {
  const childPlaylists = new Set(
    streams.flatMap((stream) =>
      (stream.variants || []).map((variant) => variant.url),
    ),
  )
  const visible = streams.filter(
    (stream) => !childPlaylists.has(stream.url) || !!stream.variants?.length,
  )
  const groups = new Map<string, CapturedStream[]>()

  for (const stream of visible) {
    const key = stream.mediaKey
      ? `media:${stream.mediaKey}`
      : stream.source === "youtube"
        ? "youtube:current"
        : stream.variants?.length
          ? `hls:${stream.url}`
          : `stream:${stream.id}`
    const entries = groups.get(key) || []
    entries.push(stream)
    groups.set(key, entries)
  }

  return [...groups.entries()]
    .map(([key, entries]) => {
      const metadata =
        entries.find((entry) => entry.thumbnailUrl || entry.durationSeconds) ||
        entries[0]
      const choices: QualityChoice[] = []
      for (const stream of entries) {
        if (stream.variants?.length) {
          for (const variant of stream.variants) {
            choices.push({
              stream,
              variant,
              label: choiceLabel(stream, variant),
              resolution: variant.resolution,
              bandwidth: variant.bandwidth,
              sizeBytes: variant.sizeBytes,
            })
          }
        } else {
          choices.push({
            stream,
            label: choiceLabel(stream),
            resolution: stream.resolution || stream.dashInfo?.maxResolution,
            bandwidth: stream.bandwidth,
            sizeBytes: stream.kind === "video" ? stream.sizeBytes : undefined,
          })
        }
      }

      const uniqueChoices = new Map<string, QualityChoice>()
      for (const choice of choices) {
        const choiceKey = [
          choice.stream.kind,
          choice.stream.container,
          choice.resolution,
          choice.stream.hasAudio === false ? "video" : "av",
        ].join("|")
        const current = uniqueChoices.get(choiceKey)
        if (
          !current ||
          (choice.bandwidth || choice.sizeBytes || 0) >
            (current.bandwidth || current.sizeBytes || 0)
        ) {
          uniqueChoices.set(choiceKey, choice)
        }
      }

      return {
        key,
        title:
          metadata.title ||
          `Video de ${metadata.domain || "la página actual"}`,
        thumbnailUrl: metadata.thumbnailUrl,
        durationSeconds: metadata.durationSeconds,
        domain: metadata.domain,
        choices: [...uniqueChoices.values()].sort(
          (a, b) =>
            resolutionArea(b.resolution) - resolutionArea(a.resolution) ||
            (b.bandwidth || b.sizeBytes || 0) -
              (a.bandwidth || a.sizeBytes || 0),
        ),
      }
    })
    .filter((group) => group.choices.length > 0)
}

function estimatedSize(
  choice: QualityChoice,
  durationSeconds: number | undefined,
  includeAudio: boolean,
) {
  if (choice.sizeBytes && includeAudio) {
    return { bytes: choice.sizeBytes, estimated: false }
  }
  if (!choice.bandwidth || !durationSeconds) return null
  const separateAudio =
    includeAudio && choice.stream.hasAudio === false
      ? choice.stream.audioBandwidth || 0
      : 0
  const bytes = ((choice.bandwidth + separateAudio) * durationSeconds) / 8
  return {
    bytes:
      !includeAudio && choice.stream.hasAudio !== false ? bytes * 0.94 : bytes,
    estimated: true,
  }
}

async function download(choice: QualityChoice, includeAudio: boolean) {
  if (!tabId || busy) return
  busy = true
  setStatus(`Preparando ${choice.resolution || "video"}…`)
  try {
    const response = await send({
      type: "download",
      tabId,
      streamId: choice.stream.id,
      variantUrl: choice.variant?.url,
      includeAudio,
    })
    if (response?.copyUrl) {
      await navigator.clipboard.writeText(response.copyUrl).catch(() => undefined)
    }
    if (!response?.ok) {
      setStatus(response?.error || "No se pudo descargar", "error")
      return
    }
    setStatus(response.note || "Descarga iniciada.", "success")
  } catch (error) {
    setStatus(String((error as Error)?.message || error), "error")
  } finally {
    busy = false
  }
}

function renderCard(group: VideoGroup) {
  const card = document.createElement("article")
  card.className = "video-card"

  const preview = document.createElement("div")
  preview.className = "video-preview"
  if (group.thumbnailUrl) {
    const image = document.createElement("img")
    image.src = group.thumbnailUrl
    image.alt = ""
    image.referrerPolicy = "no-referrer"
    preview.appendChild(image)
  } else {
    preview.textContent = "▶"
  }

  const duration = document.createElement("span")
  duration.className = "duration"
  duration.textContent = formatDuration(group.durationSeconds)
  preview.appendChild(duration)

  const info = document.createElement("div")
  info.className = "video-info"
  const title = document.createElement("div")
  title.className = "video-title"
  title.textContent = group.title
  title.title = group.title
  const source = document.createElement("div")
  source.className = "video-source"
  source.textContent = `${group.choices.length} calidad(es) · ${group.domain}`
  info.append(title, source)

  const controls = document.createElement("div")
  controls.className = "video-controls"

  const qualityField = document.createElement("label")
  qualityField.innerHTML = "<span>Calidad</span>"
  const qualitySelect = document.createElement("select")
  for (const [index, choice] of group.choices.entries()) {
    qualitySelect.add(new Option(choice.label, String(index)))
  }
  qualityField.appendChild(qualitySelect)

  const audioField = document.createElement("label")
  audioField.innerHTML = "<span>Audio</span>"
  const audioSelect = document.createElement("select")
  audioSelect.add(new Option("Con audio", "yes"))
  audioSelect.add(new Option("Sin audio", "no"))
  audioField.appendChild(audioSelect)
  controls.append(qualityField, audioField)

  const footer = document.createElement("div")
  footer.className = "video-footer"
  const size = document.createElement("div")
  size.className = "estimated-size"
  const downloadButton = document.createElement("button")
  downloadButton.className = "download"

  const updateSelection = () => {
    const choice = group.choices[Number(qualitySelect.value)] || group.choices[0]
    const includeAudio = audioSelect.value === "yes"
    const estimate = estimatedSize(
      choice,
      group.durationSeconds,
      includeAudio,
    )
    size.textContent = estimate
      ? `${estimate.estimated ? "Peso estimado ≈ " : "Peso: "}${formatBytes(estimate.bytes)}`
      : "Peso no disponible"
    downloadButton.textContent =
      choice.stream.kind === "dash" ? "Copiar manifiesto" : "Descargar"
  }

  qualitySelect.addEventListener("change", updateSelection)
  audioSelect.addEventListener("change", updateSelection)
  downloadButton.addEventListener("click", () => {
    const choice = group.choices[Number(qualitySelect.value)] || group.choices[0]
    void download(choice, audioSelect.value === "yes")
  })
  updateSelection()
  footer.append(size, downloadButton)

  card.append(preview, info, controls, footer)
  return card
}

function render(streams: CapturedStream[]) {
  list.textContent = ""
  const groups = groupStreams(streams)
  empty.hidden = groups.length > 0
  for (const group of groups) list.appendChild(renderCard(group))
  return groups.length
}

async function refresh() {
  if (!tabId || busy) return
  busy = true
  refreshButton.disabled = true
  setStatus("Buscando videos, miniaturas y calidades…")
  try {
    const response = await send({ type: "refresh", tabId })
    if (!response?.ok) throw new Error(response?.error || "No se pudo detectar")
    const count = render((response.streams || []) as CapturedStream[])
    setStatus(
      count
        ? `${count} video(s) detectado(s).`
        : "Reproduce el video unos segundos y vuelve a actualizar.",
      count ? "success" : "neutral",
    )
  } catch (error) {
    setStatus(String((error as Error)?.message || error), "error")
  } finally {
    busy = false
    refreshButton.disabled = false
  }
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  tabId = tab?.id
  if (!tabId || !/^https?:/.test(tab.url || "")) {
    setStatus("Abre una página que contenga un video.", "error")
    empty.hidden = false
    return
  }
  await refresh()
}

refreshButton.addEventListener("click", () => void refresh())
clearButton.addEventListener("click", async () => {
  if (!tabId) return
  await send({ type: "clear", tabId })
  render([])
  setStatus("Lista limpiada. Reproduce el video para volver a detectar.")
})

chrome.runtime.onMessage.addListener((message) => {
  if (
    message?.target === "popup" &&
    message.type === "streams-updated" &&
    message.tabId === tabId
  ) {
    void send({ type: "get-streams", tabId }).then((response) => {
      render(response?.streams || [])
    })
  }
})

void init()
