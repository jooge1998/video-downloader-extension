import { FFmpeg } from "@ffmpeg/ffmpeg"

type MuxRequest = {
  video: string[]
  audio?: string[]
  tsConcat?: boolean
  removeAudio?: boolean
  outputExt?: "mp4" | "webm"
}

let ffmpegInstance: FFmpeg | null = null
let ffmpegLoading: Promise<FFmpeg> | null = null

async function ensureFfmpeg() {
  if (ffmpegInstance) return ffmpegInstance
  if (!ffmpegLoading) {
    ffmpegLoading = (async () => {
      const ffmpeg = new FFmpeg()
      await ffmpeg.load({
        coreURL: chrome.runtime.getURL("ffmpeg/ffmpeg-core.js"),
        wasmURL: chrome.runtime.getURL("ffmpeg/ffmpeg-core.wasm"),
      })
      ffmpegInstance = ffmpeg
      return ffmpeg
    })().finally(() => {
      ffmpegLoading = null
    })
  }
  return ffmpegLoading
}

async function fetchConcat(urls: string[]) {
  const buffers: ArrayBuffer[] = []
  let total = 0
  for (let index = 0; index < urls.length; index++) {
    const response = await fetch(urls[index], { credentials: "omit" })
    if (!response.ok) {
      throw new Error(
        `Parte ${index + 1}/${urls.length} falló (HTTP ${response.status})`,
      )
    }
    const buffer = await response.arrayBuffer()
    buffers.push(buffer)
    total += buffer.byteLength
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const buffer of buffers) {
    output.set(new Uint8Array(buffer), offset)
    offset += buffer.byteLength
  }
  return output
}

function toBlobUrl(data: Uint8Array, mimeType: string) {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: mimeType }))
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000)
  return url
}

async function fileHasAudio(ffmpeg: FFmpeg, filename: string) {
  const logs: string[] = []
  const onLog = ({ message }: { message: string }) => logs.push(message)
  ffmpeg.on("log", onLog)
  try {
    await ffmpeg.exec(["-hide_banner", "-i", filename]).catch(() => undefined)
  } finally {
    ffmpeg.off("log", onLog)
  }
  return logs.some((line) => /Stream #\d+:\d+.*Audio/i.test(line))
}

async function cleanup(ffmpeg: FFmpeg, filenames: string[]) {
  for (const filename of filenames) {
    await ffmpeg.deleteFile(filename).catch(() => undefined)
  }
}

async function muxDownload(request: MuxRequest) {
  if (!request.video?.length) throw new Error("No hay partes de video")
  if (request.tsConcat && !request.removeAudio) {
    const data = await fetchConcat(request.video)
    return { blobUrl: toBlobUrl(data, "video/mp2t"), ext: "ts" }
  }

  const video = await fetchConcat(request.video)
  const ffmpeg = await ensureFfmpeg()
  const outputExt = request.outputExt === "webm" ? "webm" : "mp4"
  const outputFile = `output.${outputExt}`
  const videoInput = request.tsConcat ? "video.ts" : `video.${outputExt}`
  const outputOptions =
    outputExt === "mp4" ? ["-movflags", "+faststart"] : []
  await ffmpeg.writeFile(videoInput, video)

  if (request.removeAudio) {
    const exitCode = await ffmpeg.exec([
      "-hide_banner",
      "-i",
      videoInput,
      "-map",
      "0:v:0",
      "-c",
      "copy",
      "-an",
      ...outputOptions,
      outputFile,
    ])
    if (exitCode !== 0) {
      await cleanup(ffmpeg, [videoInput, outputFile])
      throw new Error(`ffmpeg terminó con código ${exitCode}`)
    }
    const result = (await ffmpeg.readFile(outputFile)) as Uint8Array
    await cleanup(ffmpeg, [videoInput, outputFile])
    return {
      blobUrl: toBlobUrl(result, `video/${outputExt}`),
      ext: outputExt,
    }
  }

  const integratedAudio = await fileHasAudio(ffmpeg, videoInput)

  if (integratedAudio || !request.audio?.length) {
    await cleanup(ffmpeg, [videoInput])
    return {
      blobUrl: toBlobUrl(video, `video/${outputExt}`),
      ext: outputExt,
      note: integratedAudio
        ? undefined
        : "El archivo no incluye audio y no se encontró una pista separada.",
    }
  }

  const audio = await fetchConcat(request.audio)
  await ffmpeg.writeFile("audio.mp4", audio)
  const exitCode = await ffmpeg.exec([
    "-hide_banner",
    "-i",
    videoInput,
    "-i",
    "audio.mp4",
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c",
    "copy",
    ...outputOptions,
    outputFile,
  ])
  if (exitCode !== 0) {
    await cleanup(ffmpeg, [videoInput, "audio.mp4", outputFile])
    throw new Error(`ffmpeg terminó con código ${exitCode}`)
  }

  const result = (await ffmpeg.readFile(outputFile)) as Uint8Array
  await cleanup(ffmpeg, [videoInput, "audio.mp4", outputFile])
  return {
    blobUrl: toBlobUrl(result, `video/${outputExt}`),
    ext: outputExt,
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen" || message.type !== "mux-download") return
  muxDownload(message.request)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: String((error as Error)?.message || error),
      })
    })
  return true
})
