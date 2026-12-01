import dotenv from 'dotenv'
const modes = [
    '.env.local',
    '.env',
]
const result = dotenv.config({
    path: modes,
})
const envObj = result.parsed

function parseIntEnv(value: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(value ?? '', 10)
    return Number.isNaN(parsed) ? fallback : parsed
}

if (process.env.NODE_ENV === 'development') {
    // 只打印键名，避免把密钥写入日志
    console.log('envKeys', Object.keys(envObj ?? {}))
}

export const __PROD__ = process.env.NODE_ENV === 'production'

export const __DEV__ = process.env.NODE_ENV === 'development'

export const PORT = Number.parseInt(process.env.PORT ?? '', 10) || 3000

// 是否写入日志到文件
export const LOGFILES = process.env.LOGFILES === 'true'

export const TIMEOUT = Number.parseInt(process.env.TIMEOUT ?? '', 10) || 20000

export const AUTH_PUSH_KEY = process.env.AUTH_PUSH_KEY

export const AUTH_FORWARD_KEY = process.env.AUTH_FORWARD_KEY

// 兼容匿名 /forward。生产环境未设置 AUTH_FORWARD_KEY 时，默认拒绝匿名请求；设为 true 才放行。
export const ALLOW_PUBLIC_FORWARD = process.env.ALLOW_PUBLIC_FORWARD === 'true'

// 兼容匿名 /push。生产环境未设置 AUTH_PUSH_KEY 时，默认拒绝匿名请求；设为 true 才放行。
export const ALLOW_PUBLIC_PUSH = process.env.ALLOW_PUBLIC_PUSH === 'true'

// 默认禁止 /forward 访问私网、回环、链路本地与云元数据地址；自托管内网推送目标需显式开启。
export const ALLOW_PRIVATE_FORWARD = process.env.ALLOW_PRIVATE_FORWARD === 'true'

// 固定窗口限流：max 为窗口内允许的请求数，0 表示关闭。
export const RATE_LIMIT_MAX = parseIntEnv(process.env.RATE_LIMIT_MAX, 60)

export const RATE_LIMIT_WINDOW_MS = parseIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60000)

// 位于反向代理之后时使用 X-Forwarded-For / X-Real-IP 作为限流 key。
// 未显式配置时，仅在 Vercel 上默认开启；直连部署默认关闭，避免伪造请求头绕过限流。
export const TRUST_PROXY = process.env.TRUST_PROXY === undefined
    ? Boolean(process.env.VERCEL)
    : process.env.TRUST_PROXY === 'true'

// 允许跨域访问的来源，逗号分隔；为空时不启用 CORS（仅同源）。
export const CORS_ORIGIN = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
