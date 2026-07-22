import { defineManifest } from "@crxjs/vite-plugin"

export default defineManifest({
  manifest_version: 3,
  name: "SubVid Video Downloader",
  description:
    "Detecta videos y streams HLS/DASH, muestra las calidades disponibles y permite descargarlos.",
  version: "1.1.0",
  minimum_chrome_version: "116",
  permissions: [
    "activeTab",
    "downloads",
    "offscreen",
    "scripting",
    "storage",
    "webRequest",
  ],
  host_permissions: ["<all_urls>"],
  icons: {
    16: "icons/icon16.png",
    32: "icons/icon32.png",
    48: "icons/icon48.png",
    128: "icons/icon128.png",
  },
  background: {
    service_worker: "src/background.ts",
    type: "module",
  },
  action: {
    default_popup: "src/popup/popup.html",
    default_title: "Descargar video",
    default_icon: {
      16: "icons/icon16.png",
      32: "icons/icon32.png",
      48: "icons/icon48.png",
      128: "icons/icon128.png",
    },
  },
  content_security_policy: {
    extension_pages:
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
  },
})
