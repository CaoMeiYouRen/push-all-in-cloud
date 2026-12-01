import type { Context, MiddlewareHandler } from 'hono'

interface RateLimitBucket {
    count: number
    resetAt: number
}

export interface RateLimitOptions {
    /** 时间窗口（毫秒） */
    windowMs: number
    /** 窗口内允许的最大请求数，<= 0 表示关闭限流 */
    max: number
    /** 限流 key 前缀，默认使用请求路径 */
    keyPrefix?: string
    /** 是否信任 X-Forwarded-For / X-Real-IP */
    trustProxy?: boolean
}

const MAX_BUCKETS = 50000

const buckets = new Map<string, RateLimitBucket>()

let lastCleanupAt = 0

function cleanupExpired(now: number) {
    buckets.forEach((bucket, key) => {
        if (bucket.resetAt <= now) {
            buckets.delete(key)
        }
    })
    // 防止被大量伪造 IP 撑爆内存，超限时做一次粗略淘汰
    if (buckets.size > MAX_BUCKETS) {
        const overflow = buckets.size - MAX_BUCKETS
        let removed = 0
        for (const key of buckets.keys()) {
            buckets.delete(key)
            if (++removed >= overflow) {
                break
            }
        }
    }
}

function getClientIp(c: Context, trustProxy: boolean): string {
    if (trustProxy) {
        const forwardedFor = c.req.header('x-forwarded-for')
        if (forwardedFor) {
            return forwardedFor.split(',')[0].trim()
        }
        const realIp = c.req.header('x-real-ip')
        if (realIp) {
            return realIp.trim()
        }
    }
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming
    return incoming?.socket?.remoteAddress ?? 'unknown'
}

function setRateLimitHeaders(c: Context, max: number, bucket: RateLimitBucket) {
    c.header('X-RateLimit-Limit', String(max))
    c.header('X-RateLimit-Remaining', String(Math.max(0, max - bucket.count)))
    c.header('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)))
}

/**
 * 进程内固定窗口限流。适用于单实例 / 单函数实例的滥用防护；
 * 多实例部署时每个实例独立计数，属于尽力而为的防护。
 */
export function rateLimit(options: RateLimitOptions): MiddlewareHandler {
    const { windowMs, max, keyPrefix, trustProxy = true } = options
    if (max <= 0 || windowMs <= 0) {
        return async (_c, next) => next()
    }
    return async (c, next) => {
        const now = Date.now()
        if (now - lastCleanupAt >= windowMs) {
            cleanupExpired(now)
            lastCleanupAt = now
        }
        const key = `${keyPrefix ?? c.req.path}:${getClientIp(c, trustProxy)}`
        let bucket = buckets.get(key)
        if (!bucket || bucket.resetAt <= now) {
            bucket = {
                count: 0,
                resetAt: now + windowMs,
            }
            buckets.set(key, bucket)
        }
        bucket.count += 1
        if (bucket.count > max) {
            setRateLimitHeaders(c, max, bucket)
            c.header('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))))
            return c.json({
                status: 429,
                statusText: 'TOO_MANY_REQUESTS',
                message: 'Too Many Requests',
            }, 429)
        }
        await next()
        setRateLimitHeaders(c, max, bucket)
    }
}

/** 仅供测试使用：清空限流计数器 */
export function resetRateLimitStore() {
    buckets.clear()
    lastCleanupAt = 0
}
