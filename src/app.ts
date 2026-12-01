import { Hono, type Context } from 'hono'
import { logger } from 'hono/logger'
import { timeout } from 'hono/timeout'
import { bearerAuth } from 'hono/bearer-auth'
import { HTTPException } from 'hono/http-exception'
import { StatusCode } from 'hono/utils/http-status'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { bodyLimit } from 'hono/body-limit'
import { env } from 'hono/adapter'
import { MetaPushConfig, PushAllInOne, PushType } from 'push-all-in-one'
import { batchPushAllInOne, runPushAllInOne } from './utils/push'
import { ALLOW_PRIVATE_FORWARD, ALLOW_PUBLIC_FORWARD, ALLOW_PUBLIC_PUSH, AUTH_FORWARD_KEY, AUTH_PUSH_KEY, CORS_ORIGIN, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS, TIMEOUT, TRUST_PROXY, __DEV__, __PROD__ } from './env'
import { winstonLogger } from './utils/logger'
import { pushAllInOneSchema } from './client'
import { rateLimit } from './utils/rate-limit'
import { assertSafeForwardConfig, runWithForwardSsrfGuard } from './utils/ssrf-guard'

const app = new Hono()

const MAX_REQUEST_BODY_SIZE = 1024 * 1024

const CONTENT_SECURITY_POLICY = {
    defaultSrc: ['\'self\''],
    baseUri: ['\'self\''],
    scriptSrc: ['\'self\'', '\'unsafe-eval\'', 'https://unpkg.com'],
    scriptSrcAttr: ['\'none\''],
    styleSrc: ['\'self\'', '\'unsafe-inline\'', 'https://unpkg.com'],
    styleSrcAttr: ['\'unsafe-inline\''],
    imgSrc: ['\'self\'', 'data:', 'https://unpkg.com'],
    fontSrc: ['\'self\'', 'data:', 'https://unpkg.com'],
    connectSrc: ['\'self\''],
    objectSrc: ['\'none\''],
    frameAncestors: ['\'none\''],
    formAction: ['\'self\''],
    upgradeInsecureRequests: [],
}

app.use(logger())
app.use(timeout(TIMEOUT))
if (CORS_ORIGIN.length > 0) {
    app.use(cors({ origin: CORS_ORIGIN.includes('*') ? '*' : CORS_ORIGIN }))
}
app.use(secureHeaders({
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    xFrameOptions: 'DENY',
}))
app.use('/push', rateLimit({
    keyPrefix: 'push',
    max: RATE_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    trustProxy: TRUST_PROXY,
}))
app.use('/forward', rateLimit({
    keyPrefix: 'forward',
    max: RATE_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    trustProxy: TRUST_PROXY,
}))
app.use('/push', bodyLimit({ maxSize: MAX_REQUEST_BODY_SIZE }))
app.use('/forward', bodyLimit({ maxSize: MAX_REQUEST_BODY_SIZE }))

if (__PROD__ && !AUTH_FORWARD_KEY && !ALLOW_PUBLIC_FORWARD) {
    winstonLogger.warn('AUTH_FORWARD_KEY 未设置：生产环境 /forward 将返回 503。如确需匿名访问，请设置 ALLOW_PUBLIC_FORWARD=true')
}
if (__PROD__ && !AUTH_PUSH_KEY && !ALLOW_PUBLIC_PUSH) {
    winstonLogger.warn('AUTH_PUSH_KEY 未设置：生产环境 /push 将返回 503。如确需匿名访问，请设置 ALLOW_PUBLIC_PUSH=true')
}
if (ALLOW_PUBLIC_PUSH) {
    winstonLogger.warn('ALLOW_PUBLIC_PUSH=true：/push 可被匿名调用，存在推送被盗刷的风险')
}
if (ALLOW_PRIVATE_FORWARD) {
    winstonLogger.warn('ALLOW_PRIVATE_FORWARD=true：/forward 可访问私网地址，存在 SSRF 风险，仅建议在受控自托管环境中使用')
}

async function readJson<T>(c: Context): Promise<T> {
    try {
        return await c.req.json<T>()
    } catch {
        throw new HTTPException(400, {
            message: 'Invalid JSON body',
        })
    }
}

const STATUS_TEXT: Record<number, string> = {
    '400': 'BAD_REQUEST',
    '401': 'UNAUTHORIZED',
    '403': 'FORBIDDEN',
    '404': 'NOT_FOUND',
    '405': 'METHOD_NOT_ALLOWED',
    '413': 'PAYLOAD_TOO_LARGE',
    '429': 'TOO_MANY_REQUESTS',
    '503': 'SERVICE_UNAVAILABLE',
    '504': 'GATEWAY_TIMEOUT',
}

app.onError((error, c) => {
    let status: number = 500
    let statusText = 'INTERNAL_SERVER_ERROR'
    let message = 'Internal Server Error'
    if (error instanceof HTTPException) {
        const response = error.getResponse()
        status = response.status
        statusText = response.statusText || STATUS_TEXT[status] || statusText
        message = error.message || statusText
    } else if (__DEV__) {
        message = error.stack ?? error.message
    }
    c.status(status as StatusCode)
    const requestPath = c.req.path
    winstonLogger.error(`Error in ${requestPath}: \n${error.stack ?? error.message}`)
    return c.json({
        status,
        statusText,
        message,
    })
})

interface PushBody {
    title: string
    desp?: string
}

function toStringRecord(value: Record<string, unknown>): Record<string, string> {
    const result: Record<string, string> = {}
    Object.entries(value).forEach(([key, entryValue]) => {
        if (typeof entryValue === 'string') {
            result[key] = entryValue
        }
    })
    return result
}

function assertString(value: unknown, field: string): asserts value is string {
    if (typeof value !== 'string') {
        throw new HTTPException(400, {
            message: `${field} must be a string`,
        })
    }
}

app.post('/push', async (c, next) => {
    if (AUTH_PUSH_KEY) {
        return bearerAuth({ token: AUTH_PUSH_KEY })(c, next)
    }
    if (__PROD__ && !ALLOW_PUBLIC_PUSH) {
        throw new HTTPException(503, {
            message: 'AUTH_PUSH_KEY is required in production; set ALLOW_PUBLIC_PUSH=true to allow anonymous /push',
        })
    }
    return next()
}, async (c) => {
    const { title, desp } = await readJson<PushBody>(c)
    if (!title) {
        throw new HTTPException(400, {
            message: 'title is required',
        })
    }
    assertString(title, 'title')
    if (desp !== undefined) {
        assertString(desp, 'desp')
    }
    const envValue = toStringRecord(env(c))
    const data = await batchPushAllInOne(title, desp, envValue)
    return c.json({
        message: 'OK',
        data,
    })
})

type ForwardBody = {
    title: string
    desp?: string
} & MetaPushConfig<PushType>

app.post('/forward', async (c, next) => {
    if (AUTH_FORWARD_KEY) {
        return bearerAuth({ token: AUTH_FORWARD_KEY })(c, next)
    }
    if (__PROD__ && !ALLOW_PUBLIC_FORWARD) {
        throw new HTTPException(503, {
            message: 'AUTH_FORWARD_KEY is required in production; set ALLOW_PUBLIC_FORWARD=true to allow anonymous /forward',
        })
    }
    return next()
}, async (c) => {
    const { title, desp, type, config, option } = await readJson<ForwardBody>(c)
    if (!title) {
        throw new HTTPException(400, {
            message: 'title is required',
        })
    }
    assertString(title, 'title')
    if (desp !== undefined) {
        assertString(desp, 'desp')
    }
    assertString(type, 'type')
    if (!Object.hasOwn(PushAllInOne, type)) {
        throw new HTTPException(400, {
            message: `Unknown push type: ${type}`,
        })
    }
    if (!ALLOW_PRIVATE_FORWARD) {
        await assertSafeForwardConfig(config)
    }
    const pushConfig = { type, config, option }
    const { data, status, statusText, headers } = ALLOW_PRIVATE_FORWARD
        ? await runPushAllInOne(title, desp ?? '', pushConfig)
        : await runWithForwardSsrfGuard(() => runPushAllInOne(title, desp ?? '', pushConfig))
    return c.json({
        message: 'OK',
        data: {
            data, headers, status, statusText,
        },
    })
})

app.get('/option', (c) => c.json({
    message: 'OK',
    data: {
        option: pushAllInOneSchema,
    },
}))

export default app
