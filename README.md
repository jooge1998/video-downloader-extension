# SubVid Video Downloader

Extensión Chrome MV3 independiente para detectar y descargar videos sin cargar
Whisper ni los modelos de traducción de SubVid Live.

## Formatos y calidades

- Archivos directos MP4 y WEBM.
- Playlists HLS (`.m3u8`) con botones por resolución/bitrate.
- Manifiestos DASH (`.mpd`): detección y copia de URL.
- YouTube: lee las calidades que el reproductor ya expone. Cuando video y audio
  vienen separados, los une localmente con `ffmpeg.wasm`.
- Facebook, Instagram, X y otros sitios: observa las respuestas de red y
  normaliza los streams detectados.
- Agrupa las calidades en una tarjeta por video con miniatura, duración y peso
  estimado.
- Permite elegir la resolución y descargar con audio o sin audio.

La disponibilidad depende de lo que cada sitio entregue al navegador. Los
streams con DRM no se descifran y algunas URLs temporales pueden caducar.

## Desarrollo

```bash
cd video-downloader-extension
npm install
npm run typecheck
npm run build
```

## Instalar en Chrome

1. Abre `chrome://extensions`.
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida**.
4. Selecciona `video-downloader-extension/dist`.
5. Abre y reproduce un video; después abre el popup de la extensión.

## Arquitectura

- `src/background.ts`: detección de red, extracción de calidades de YouTube,
  análisis HLS/DASH y orquestación de descargas.
- `src/popup/`: lista de formatos, resoluciones y acciones.
- `src/offscreen/`: descarga segmentos y une pistas con `ffmpeg.wasm`.
- `manifest.config.ts`: permisos exclusivos de descarga; no incluye
  `tabCapture`, modelos de IA ni content script de subtítulos.
