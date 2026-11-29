import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  esbuild: {
    // 生产构建仅移除 console.log/debug（保留 warn/error 用于线上问题诊断）；
    // KEEP_CONSOLE=1 保留全部输出（截图/诊断工作流需要从浏览器日志定位媒体问题）
    pure: process.env.NODE_ENV === 'production' && !process.env.KEEP_CONSOLE ? ['console.log', 'console.debug'] : [],
  },
  server: {
    port: 3000,
    host: '0.0.0.0',
    // 注意：前端代码直接连接 API/SFU，不经过 Vite proxy
    // 配置 VITE_API_HOST 和 VITE_SFU_HOST 来指定后端地址
  },
})
