import type {
  CapturedStream,
  PageVideoMetadata,
  StreamKind,
  StreamVariant,
  YoutubeFormat,
} from "./types.ts"

type AudioCandidate = {
  url: string
  domain: string
  bitrate?: number
  seenAt: number
}

const STREAMS_KEY = "videoDownloaderStreams"
const AUDIO_KEY = "videoDownloaderAudio"
const OFFSCREEN_URL = "src/offscreen/offscreen.html"
const MAX_STREAMS = 80
const MAX_AUDIO = 20
const MIN_DIRECT_BYTES = 400 * 1024
const SEGMENT_EXT = /\.(m4s|ts|cmfv|cmfa|cmfm|init)$/
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|opus|weba)$/

const streamsByTab = new Map<number, CapturedStream[]>()
const audioByTab = new Map<number, AudioCandidate[]>()
let creatingOffscreen: Promise<void> | null = null

const restored = chrome.storage.session
  .get([STREAMS_KEY, AUDIO_KEY])
  .then((stored) => {
    const streams = stored[STREAMS_KEY] as
      | Record<string, CapturedStream[]>
      | undefined
    const audio = stored[AUDIO_KEY] as
      | Record<string, AudioCandidate[]>
      | undefined
    for (const [tabId, entries] of Object.entries(streams || {})) {
      streamsByTab.set(Number(tabId), entries)
    }
    for (const [tabId, entries] of Object.entries(audio || {})) {
      audioByTab.set(Number(tabId), entries)
    }
  })
  .catch(() => undefined)

function persist() {
  const streams = Object.fromEntries(streamsByTab)
  const audio = Object.fromEntries(audioByTab)
  void chrome.storage.session
    .set({ [STREAMS_KEY]: streams, [AUDIO_KEY]: audio })
    .catch(() => undefined)
}

function headerValue(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  name: string,
) {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value
}

function totalSize(headers: chrome.webRequest.HttpHeader[] | undefined) {
  const contentRange = headerValue(headers, "content-range")
  const rangeTotal = Number(/\/(\d+)\s*$/.exec(contentRange || "")?.[1])
  if (Number.isFinite(rangeTotal) && rangeTotal > 0) return rangeTotal
  const length = Number(headerValue(headers, "content-length"))
  return Number.isFinite(length) && length > 0 ? length : undefined
}

function normalizeUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl)
    for (const key of ["bytestart", "byteend"]) url.searchParams.delete(key)
    return url.toString()
  } catch {
    return rawUrl
  }
}

function domainOf(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

function baseDomain(host: string) {
  return host.split(".").slice(-2).join(".")
}

function resolutionFromUrl(url: string) {
  return /(?:\/|[_-])(\d{2,4}x\d{2,4})(?:\/|[_?.-])/.exec(url)?.[1]
}

function mediaKeyFromUrl(url: string) {
  try {
    const decoded = decodeURIComponent(url)
    return /\/(?:ext_tw_video(?:_thumb)?|amplify_video(?:_thumb)?|tweet_video)\/(\d+)/i.exec(
      decoded,
    )?.[1]
  } catch {
    return undefined
  }
}

function containerFrom(contentType = "", url = "") {
  if (/webm/i.test(contentType) || /\.webm(?:\?|$)/i.test(url)) return "WEBM"
  if (/mpegurl|m3u8/i.test(contentType) || /\.m3u8(?:\?|$)/i.test(url)) {
    return "HLS"
  }
  if (/dash|mpd/i.test(contentType) || /\.mpd(?:\?|$)/i.test(url)) return "DASH"
  return "MP4"
}

function classify(
  url: string,
  contentType: string,
  path: string,
): { kind: StreamKind; audio?: boolean; detectedBy: string } | null {
  if (path.endsWith(".m3u8") || contentType.includes("mpegurl")) {
    return { kind: "hls", detectedBy: "manifiesto HLS" }
  }
  if (path.endsWith(".mpd") || contentType.includes("dash+xml")) {
    return { kind: "dash", detectedBy: "manifiesto DASH" }
  }
  if (SEGMENT_EXT.test(path)) return null
  if (
    AUDIO_EXT.test(path) ||
    contentType.startsWith("audio/") ||
    url.includes("/mp4a/")
  ) {
    return { kind: "video", audio: true, detectedBy: "pista de audio" }
  }
  if (VIDEO_EXT.test(path) || contentType.startsWith("video/")) {
    return {
      kind: "video",
      detectedBy: VIDEO_EXT.test(path)
        ? `archivo ${path.slice(path.lastIndexOf("."))}`
        : `Content-Type ${contentType}`,
    }
  }
  return null
}

function rememberAudio(tabId: number, rawUrl: string, bitrate?: number) {
  const url = normalizeUrl(rawUrl)
  const domain = domainOf(url)
  if (!domain) return
  const entries = audioByTab.get(tabId) || []
  const current = entries.find((entry) => entry.url === url)
  if (current) {
    current.seenAt = Date.now()
    current.bitrate = Math.max(current.bitrate || 0, bitrate || 0)
  } else {
    entries.unshift({ url, domain, bitrate, seenAt: Date.now() })
  }
  audioByTab.set(
    tabId,
    entries
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))
      .slice(0, MAX_AUDIO),
  )
  persist()
}

function companionAudio(stream: CapturedStream) {
  if (stream.audioUrl) return stream.audioUrl
  return (audioByTab.get(stream.tabId) || []).find(
    (audio) =>
      baseDomain(audio.domain) === baseDomain(stream.domain) &&
      Math.abs(audio.seenAt - stream.seenAt) < 5 * 60 * 1000,
  )?.url
}

function streamId(stream: Omit<CapturedStream, "id" | "seenAt">) {
  return [
    stream.source,
    stream.kind,
    stream.resolution || "",
    stream.container || "",
    stream.url,
  ].join("|")
}

async function rememberStream(
  stream: Omit<CapturedStream, "id" | "seenAt">,
) {
  await restored
  const entries = streamsByTab.get(stream.tabId) || []
  if (
    stream.kind === "hls" &&
    entries.some((entry) =>
      entry.variants?.some((variant) => variant.url === stream.url),
    )
  ) {
    return
  }
  stream.mediaKey ||= mediaKeyFromUrl(stream.url)
  const id = streamId(stream)
  const current = entries.find((entry) => entry.id === id)
  if (current) {
    Object.assign(current, stream, { seenAt: Date.now() })
  } else {
    entries.unshift({ ...stream, id, seenAt: Date.now() })
  }
  streamsByTab.set(stream.tabId, entries.slice(0, MAX_STREAMS))
  persist()
  void chrome.runtime
    .sendMessage({ target: "popup", type: "streams-updated", tabId: stream.tabId })
    .catch(() => undefined)

  const saved = current || entries[0]
  if (saved.kind === "hls") void analyzeHls(saved)
  if (saved.kind === "dash") void analyzeDash(saved)
}

function parseHlsVariants(text: string, baseUrl: string): StreamVariant[] {
  const lines = text.split(/\r?\n/)
  const variants: StreamVariant[] = []
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith("#EXT-X-STREAM-INF")) continue
    const resolution = /RESOLUTION=(\d+x\d+)/i.exec(lines[index])?.[1]
    const bandwidth =
      Number(/BANDWIDTH=(\d+)/i.exec(lines[index])?.[1]) || undefined
    for (let next = index + 1; next < lines.length; next++) {
      const candidate = lines[next].trim()
      if (!candidate || candidate.startsWith("#")) continue
      variants.push({
        url: new URL(candidate, baseUrl).toString(),
        resolution,
        bandwidth,
        container: "HLS",
        hasAudio: true,
      })
      break
    }
  }
  return variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))
}

function parseHlsAudio(text: string, baseUrl: string) {
  const line = text
    .split(/\r?\n/)
    .find((item) => item.startsWith("#EXT-X-MEDIA") && item.includes("TYPE=AUDIO"))
  const uri = line ? /URI="([^"]+)"/.exec(line)?.[1] : undefined
  return uri ? new URL(uri, baseUrl).toString() : undefined
}

async function analyzeHls(stream: CapturedStream) {
  try {
    const response = await fetch(stream.url, { credentials: "omit" })
    const text = await response.text()
    if (!text.includes("#EXTM3U")) return
    const variants = parseHlsVariants(text, stream.url)
    stream.variants = variants.length ? variants : undefined
    stream.resolution = variants[0]?.resolution || stream.resolution
    stream.audioPlaylistUrl = parseHlsAudio(text, stream.url)
    if (variants.length) {
      const childUrls = new Set(variants.map((variant) => variant.url))
      const entries = streamsByTab.get(stream.tabId) || []
      streamsByTab.set(
        stream.tabId,
        entries.filter(
          (entry) => entry.id === stream.id || !childUrls.has(entry.url),
        ),
      )
    }
    persist()
    void chrome.runtime
      .sendMessage({
        target: "popup",
        type: "streams-updated",
        tabId: stream.tabId,
      })
      .catch(() => undefined)
  } catch (error) {
    console.warn("[downloader] No se pudo analizar HLS", error)
  }
}

async function analyzeDash(stream: CapturedStream) {
  try {
    const text = await (
      await fetch(stream.url, { credentials: "omit" })
    ).text()
    let videoTracks = 0
    let audioTracks = 0
    let maxWidth = 0
    let maxHeight = 0
    for (const match of text.matchAll(/<Representation\b[^>]*>/g)) {
      const representation = match[0]
      const width = Number(/\bwidth="(\d+)"/.exec(representation)?.[1])
      const height = Number(/\bheight="(\d+)"/.exec(representation)?.[1])
      if (width && height) {
        videoTracks++
        if (width * height > maxWidth * maxHeight) {
          maxWidth = width
          maxHeight = height
        }
      } else if (/audioSamplingRate=|mimeType="audio\//.test(representation)) {
        audioTracks++
      }
    }
    stream.dashInfo = {
      videoTracks,
      audioTracks,
      maxResolution: maxWidth ? `${maxWidth}x${maxHeight}` : undefined,
    }
    stream.resolution = stream.dashInfo.maxResolution || stream.resolution
    persist()
  } catch (error) {
    console.warn("[downloader] No se pudo analizar DASH", error)
  }
}

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) {
      return
    }
    let path = ""
    try {
      path = new URL(details.url).pathname.toLowerCase()
    } catch {
      return
    }
    const contentType = (
      headerValue(details.responseHeaders, "content-type") || ""
    )
      .split(";")[0]
      .toLowerCase()
    const classification = classify(details.url, contentType, path)
    if (!classification) return

    if (classification.audio) {
      rememberAudio(details.tabId, details.url)
      return
    }

    const sizeBytes = totalSize(details.responseHeaders)
    if (
      classification.kind === "video" &&
      sizeBytes !== undefined &&
      sizeBytes < MIN_DIRECT_BYTES
    ) {
      return
    }
    const url = normalizeUrl(details.url)
    void rememberStream({
      tabId: details.tabId,
      url,
      kind: classification.kind,
      source: "network",
      domain: domainOf(url),
      contentType,
      container: containerFrom(contentType, url),
      resolution: resolutionFromUrl(url),
      sizeBytes,
      detectedBy: classification.detectedBy,
    })
  },
  {
    urls: ["<all_urls>"],
    types: ["media", "xmlhttprequest", "object", "other"],
  },
  ["responseHeaders"],
)

async function enrichWithPageMetadata(tabId: number) {
  const [{ result } = { result: [] }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const keyFromUrl = (value: string) => {
        try {
          return /\/(?:ext_tw_video(?:_thumb)?|amplify_video(?:_thumb)?|tweet_video)\/(\d+)/i.exec(
            decodeURIComponent(value),
          )?.[1]
        } catch {
          return undefined
        }
      }
      return [...document.querySelectorAll("video")].map((video) => {
        const article = video.closest("article")
        const tweetText = article?.querySelector('[data-testid="tweetText"]')
        const poster = video.poster || video.getAttribute("poster") || ""
        const duration = Number(video.duration)
        return {
          mediaKey:
            keyFromUrl(poster) ||
            keyFromUrl(video.currentSrc) ||
            keyFromUrl(video.src),
          title:
            tweetText?.textContent?.trim().slice(0, 180) ||
            document.title.replace(/\s*\/\s*X$/, "").trim(),
          thumbnailUrl: poster || undefined,
          durationSeconds:
            Number.isFinite(duration) && duration > 0 ? duration : undefined,
          width: video.videoWidth || undefined,
          height: video.videoHeight || undefined,
        }
      })
    },
  })

  const metadata = (Array.isArray(result) ? result : []) as PageVideoMetadata[]
  const unique = new Map<string, PageVideoMetadata>()
  for (const item of metadata) {
    const key =
      item.mediaKey ||
      `${item.thumbnailUrl || ""}|${item.durationSeconds || ""}|${item.width || ""}x${item.height || ""}`
    if (!unique.has(key)) unique.set(key, item)
  }
  const candidates = [...unique.values()]
  const streams = streamsByTab.get(tabId) || []
  for (const stream of streams) {
    stream.mediaKey ||= mediaKeyFromUrl(stream.url)
    const match =
      candidates.find((item) => item.mediaKey === stream.mediaKey) ||
      (candidates.length === 1 ? candidates[0] : undefined)
    if (!match) continue
    stream.mediaKey ||= match.mediaKey
    stream.title = match.title || stream.title
    stream.thumbnailUrl = match.thumbnailUrl || stream.thumbnailUrl
    stream.durationSeconds = match.durationSeconds || stream.durationSeconds
  }
  persist()
  return candidates.length
}

async function extractYoutubeFormats(tabId: number) {
  const [{ result } = { result: [] }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const player = document.querySelector("#movie_player") as
        | (HTMLElement & { getPlayerResponse?: () => unknown })
        | null
      const globalResponse = (window as typeof window & {
        ytInitialPlayerResponse?: unknown
      }).ytInitialPlayerResponse
      const response =
        (typeof player?.getPlayerResponse === "function"
          ? player.getPlayerResponse()
          : globalResponse) as {
          streamingData?: {
            formats?: unknown[]
            adaptiveFormats?: unknown[]
          }
        } | null
      return [
        ...(response?.streamingData?.formats || []),
        ...(response?.streamingData?.adaptiveFormats || []),
      ]
    },
  })

  const formats = (Array.isArray(result) ? result : []) as YoutubeFormat[]
  const audioFormats = formats
    .filter(
      (format) =>
        !!format.url &&
        !format.width &&
        (/audio\//i.test(format.mimeType || "") || !!format.audioQuality),
    )
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))
  const bestAudio = audioFormats[0]
  if (bestAudio?.url) rememberAudio(tabId, bestAudio.url, bestAudio.bitrate)

  for (const format of formats) {
    if (!format.url || !format.width || !format.height) continue
    const hasAudio = !!format.audioQuality || !!format.audioBitrate
    const contentType = format.mimeType?.split(";")[0]
    const container = containerFrom(contentType, format.url)
    const preferredAudio =
      audioFormats.find(
        (audio) =>
          containerFrom(audio.mimeType, audio.url) === container,
      ) || bestAudio
    await rememberStream({
      tabId,
      url: format.url,
      kind: "video",
      source: "youtube",
      domain: domainOf(format.url),
      contentType,
      container,
      resolution: `${format.width}x${format.height}`,
      bandwidth: format.bitrate,
      hasAudio,
      audioUrl: hasAudio ? undefined : preferredAudio?.url,
      audioBandwidth: hasAudio ? undefined : preferredAudio?.bitrate,
      detectedBy: "YouTube player response",
    })
  }
  return formats.length
}

type HlsSource = { urls: string[]; tsConcat: boolean }

async function resolveHls(url: string): Promise<HlsSource> {
  const text = await (await fetch(url, { credentials: "omit" })).text()
  if (text.includes("#EXT-X-STREAM-INF")) {
    const variant = parseHlsVariants(text, url)[0]
    if (!variant) throw new Error("El manifiesto HLS no contiene calidades")
    return resolveHls(variant.url)
  }

  const urls: string[] = []
  let initUrl: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim()
    if (value.startsWith("#EXT-X-MAP")) {
      const uri = /URI="([^"]+)"/.exec(value)?.[1]
      if (uri) initUrl = new URL(uri, url).toString()
    } else if (value && !value.startsWith("#")) {
      urls.push(new URL(value, url).toString())
    }
  }
  if (!urls.length) throw new Error("El stream HLS no contiene segmentos")
  return {
    urls: initUrl ? [initUrl, ...urls] : urls,
    tsConcat: /\.ts(?:\?|$)/i.test(urls[0]),
  }
}

async function hasOffscreenDocument() {
  return (
    await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    })
  ).length > 0
}

async function ensureOffscreen() {
  if (await hasOffscreenDocument()) return
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["BLOBS" as chrome.offscreen.Reason],
        justification:
          "Descarga segmentos de video y une pistas de audio/video con ffmpeg.wasm.",
      })
      .finally(() => {
        creatingOffscreen = null
      })
  }
  await creatingOffscreen
}

function filenameFor(
  stream: CapturedStream,
  extension: string,
  includeAudio = true,
) {
  const resolution = stream.resolution ? `_${stream.resolution}` : ""
  const audio = includeAudio ? "" : "_sin-audio"
  const host = (stream.domain || "video").replace(/[^a-z0-9.-]/gi, "")
  return `SubVid Downloads/${host}${resolution}${audio}.${extension}`
}

async function muxAndDownload(
  stream: CapturedStream,
  video: HlsSource,
  audioUrls?: string[],
  includeAudio = true,
) {
  await ensureOffscreen()
  const response = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "mux-download",
    request: {
      video: video.urls,
      audio: video.tsConcat ? undefined : audioUrls,
      tsConcat: video.tsConcat,
      removeAudio: !includeAudio,
      outputExt: stream.container === "WEBM" ? "webm" : "mp4",
    },
  })
  if (!response?.ok || !response.blobUrl) {
    throw new Error(response?.error || "No se pudo preparar el archivo")
  }
  await chrome.downloads.download({
    url: response.blobUrl,
    filename: filenameFor(stream, response.ext || "mp4", includeAudio),
    conflictAction: "uniquify",
  })
  return { ok: true, note: response.note }
}

async function downloadStream(
  stream: CapturedStream,
  variantUrl?: string,
  includeAudio = true,
) {
  if (stream.kind === "dash") {
    return {
      ok: false,
      copyUrl: stream.url,
      error:
        "DASH segmentado todavía no se descarga directamente. Se copió el manifiesto.",
    }
  }
  if (stream.kind === "hls") {
    const selectedVariant = stream.variants?.find(
      (variant) => variant.url === variantUrl,
    )
    const playlistUrl =
      variantUrl || stream.variants?.[0]?.url || stream.url
    const video = await resolveHls(playlistUrl)
    let audioUrls: string[] | undefined
    if (includeAudio && !video.tsConcat && stream.audioPlaylistUrl) {
      audioUrls = (await resolveHls(stream.audioPlaylistUrl)).urls
    }
    return muxAndDownload(
      {
        ...stream,
        resolution: selectedVariant?.resolution || stream.resolution,
      },
      video,
      audioUrls,
      includeAudio,
    )
  }

  const audioUrl = stream.hasAudio ? undefined : companionAudio(stream)
  if (!includeAudio || audioUrl) {
    return muxAndDownload(
      stream,
      { urls: [stream.url], tsConcat: false },
      includeAudio && audioUrl ? [audioUrl] : undefined,
      includeAudio,
    )
  }
  await chrome.downloads.download({
    url: stream.url,
    filename: filenameFor(
      stream,
      stream.container === "WEBM" ? "webm" : "mp4",
      includeAudio,
    ),
    conflictAction: "uniquify",
  })
  return {
    ok: true,
    note:
      stream.hasAudio === false
        ? "No se detectó una pista de audio compatible."
        : undefined,
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "background") return
  void (async () => {
    await restored
    if (message.type === "get-streams") {
      return { ok: true, streams: streamsByTab.get(message.tabId) || [] }
    }
    if (message.type === "refresh") {
      const found = await extractYoutubeFormats(message.tabId).catch(() => 0)
      await enrichWithPageMetadata(message.tabId).catch(() => 0)
      return {
        ok: true,
        found,
        streams: streamsByTab.get(message.tabId) || [],
      }
    }
    if (message.type === "clear") {
      streamsByTab.delete(message.tabId)
      audioByTab.delete(message.tabId)
      persist()
      return { ok: true }
    }
    if (message.type === "download") {
      const stream = (streamsByTab.get(message.tabId) || []).find(
        (entry) => entry.id === message.streamId,
      )
      if (!stream) throw new Error("El stream ya no está disponible")
      return downloadStream(
        stream,
        message.variantUrl,
        message.includeAudio !== false,
      )
    }
    return { ok: false, error: "Mensaje desconocido" }
  })()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: String((error as Error)?.message || error),
      })
    })
  return true
})

chrome.tabs.onRemoved.addListener((tabId) => {
  streamsByTab.delete(tabId)
  audioByTab.delete(tabId)
  persist()
})
