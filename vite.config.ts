import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { crx } from "@crxjs/vite-plugin"
import { defineConfig, type Plugin } from "vite"
import manifest from "./manifest.config.ts"

function copyFfmpegCore(): Plugin {
  return {
    name: "copy-ffmpeg-core",
    apply: "build",
    closeBundle() {
      const source = resolve(
        process.cwd(),
        "node_modules/@ffmpeg/core/dist/esm",
      )
      const output = resolve(process.cwd(), "dist/ffmpeg")
      if (!existsSync(source)) {
        throw new Error(`No se encontró ffmpeg core en ${source}`)
      }
      mkdirSync(output, { recursive: true })
      for (const file of ["ffmpeg-core.js", "ffmpeg-core.wasm"]) {
        copyFileSync(resolve(source, file), resolve(output, file))
      }
    },
  }
}

export default defineConfig({
  plugins: [crx({ manifest }), copyFfmpegCore()],
  build: {
    target: "es2022",
    rollupOptions: {
      input: {
        offscreen: "src/offscreen/offscreen.html",
      },
    },
  },
})
