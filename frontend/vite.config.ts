import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const wailsPort = process.env.WAILS_VITE_PORT
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    allowedHosts: ['wails.localhost'],
    port: wailsPort ? Number(wailsPort) : undefined,
    strictPort: Boolean(wailsPort),
  },
})
