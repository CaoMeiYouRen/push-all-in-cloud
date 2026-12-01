import { Hono } from 'hono'
import { rateLimit, resetRateLimitStore } from './rate-limit'

function createApp(max: number, windowMs = 60000) {
    const app = new Hono()
    app.use('/limited', rateLimit({
        keyPrefix: 'limited',
        max,
        windowMs,
        trustProxy: true,
    }))
    app.get('/limited', (c) => c.text('ok'))
    return app
}

function request(app: Hono, ip: string) {
    return app.request('/limited', {
        headers: {
            'x-forwarded-for': ip,
        },
    })
}

beforeEach(() => {
    resetRateLimitStore()
})

describe('rateLimit', () => {
    it('超过窗口内最大请求数后返回 429', async () => {
        const app = createApp(2)

        expect((await request(app, '1.1.1.1')).status).toBe(200)
        expect((await request(app, '1.1.1.1')).status).toBe(200)
        const limited = await request(app, '1.1.1.1')

        expect(limited.status).toBe(429)
        expect(limited.headers.get('retry-after')).toBeTruthy()
        expect(limited.headers.get('x-ratelimit-remaining')).toBe('0')
    })

    it('不同 IP 使用独立计数', async () => {
        const app = createApp(1)

        expect((await request(app, '1.1.1.1')).status).toBe(200)
        expect((await request(app, '1.1.1.1')).status).toBe(429)
        expect((await request(app, '2.2.2.2')).status).toBe(200)
    })

    it('max=0 时关闭限流', async () => {
        const app = createApp(0)

        expect((await request(app, '1.1.1.1')).status).toBe(200)
        expect((await request(app, '1.1.1.1')).status).toBe(200)
        expect((await request(app, '1.1.1.1')).status).toBe(200)
    })

    it('窗口过期后重新计数', async () => {
        const app = createApp(1, 50)

        expect((await request(app, '1.1.1.1')).status).toBe(200)
        expect((await request(app, '1.1.1.1')).status).toBe(429)
        await new Promise((resolve) => {
            setTimeout(resolve, 80)
        })
        expect((await request(app, '1.1.1.1')).status).toBe(200)
    })
})
