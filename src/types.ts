export type StreamKind = "video" | "hls" | "dash"

export type StreamVariant = {
  url: string
  resolution?: string
  bandwidth?: number
  sizeBytes?: number
  container?: string
  hasAudio?: boolean
  audioUrl?: string
}

export type CapturedStream = {
  id: string
  tabId: number
  url: string
  kind: StreamKind
  source: "network" | "youtube"
  seenAt: number
  domain: string
  contentType?: string
  container?: string
  resolution?: string
  bandwidth?: number
  sizeBytes?: number
  hasAudio?: boolean
  audioUrl?: string
  audioBandwidth?: number
  mediaKey?: string
  title?: string
  thumbnailUrl?: string
  durationSeconds?: number
  detectedBy: string
  variants?: StreamVariant[]
  audioPlaylistUrl?: string
  dashInfo?: {
    videoTracks: number
    audioTracks: number
    maxResolution?: string
  }
}

export type YoutubeFormat = {
  url: string
  mimeType?: string
  width?: number
  height?: number
  bitrate?: number
  audioBitrate?: number
  audioQuality?: string
  qualityLabel?: string
}

export type PageVideoMetadata = {
  mediaKey?: string
  title?: string
  thumbnailUrl?: string
  durationSeconds?: number
  width?: number
  height?: number
}
