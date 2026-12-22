import app from './app'
import { batchPushAllInOne, runPushAllInOne } from './utils/push'
import { winstonLogger } from './utils/logger'

jest.mock('./utils/push', () => ({
    batchPushAllInOne: jest.fn(async () => [{ status: 'fulfilled', value: { data: 'pushed' } }]),
    runPushAllInOne: jest.fn(async () => ({
        data: 'forwarded',
        status: 200,
        statusText: 'OK',
        headers: { 'x-forward': '1' },
    })),
}))

jest.mock('./utils/logger', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    winstonLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// 默认不开启鉴权；鉴权用例直接改动该 mock 对象的属性（app.ts 在请求时读取）
jest.mock('./env', () => ({
    __esModule: true,
    AUTH_PUSH_KEY: undefined,
    AUTH_FORWARD_KEY: undefined,
    ALLOW_PUBLIC_FORWARD: false,
    ALLOW_PUBLIC_PUSH: false,
    ALLOW_PRIVATE_FORWARD: false,
    RATE_LIMIT_MAX: 0,
    RATE_LIMIT_WINDOW_MS: 60000,
    TRUST_PROXY: true,
    CORS_ORIGIN: [],
    __PROD__: false,
    __DEV__: false,
    PORT: 3000,
    TIMEOUT: 20000,
}))

const mockedBatchPush = jest.mocked(batchPushAllInOne)
const mockedForwardPush = jest.mocked(runPushAllInOne)
const mockedWinstonLogger = jest.mocked(winstonLogger)

const envMock = jest.requireMock('./env') as {
    AUTH_PUSH_KEY?: string
    AUTH_FORWARD_KEY?: string
    ALLOW_PUBLIC_FORWARD?: boolean
    ALLOW_PUBLIC_PUSH?: boolean
    ALLOW_PRIVATE_FORWARD?: boolean
    __PROD__?: boolean
}

interface PushResponse {
    message: string
    data: unknown
}

interface ErrorResponse {
    status: number
    statusText: string
    message: string
}

interface OptionResponse {
    message: string
    data: { option: Record<string, unknown> }
}

const jsonRequest = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
})

beforeEach(() => {
    mockedBatchPush.mockClear()
    mockedForwardPush.mockClear()
    mockedWinstonLogger.error.mockClear()
})

afterEach(() => {
    delete process.env.PUSH_TEST_SENTINEL
    envMock.AUTH_PUSH_KEY = undefined
    envMock.AUTH_FORWARD_KEY = undefined
    envMock.ALLOW_PUBLIC_FORWARD = false
    envMock.ALLOW_PUBLIC_PUSH = false
    envMock.ALLOW_PRIVATE_FORWARD = false
    envMock.__PROD__ = false
})

describe('GET /option', () => {
    it('应返回全部推送方式的 avue 配置', async () => {
        const response = await app.request('/option')
        const body = await response.json() as OptionResponse

        expect(response.status).toBe(200)
        expect(body.message).toBe('OK')
        expect(Object.keys(body.data.option).length).toBeGreaterThan(0)
    })
})

describe('CORS', () => {
    it('默认不返回跨域响应头', async () => {
        const response = await app.request('/option', {
            headers: { Origin: 'https://evil.example' },
        })

        expect(response.status).toBe(200)
        expect(response.headers.get('access-control-allow-origin')).toBeNull()
    })
})

describe('POST /push', () => {
    it('缺少 title 时应返回 400', async () => {
        const response = await jsonRequest('/push', { desp: '描述' })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.status).toBe(400)
        expect(body.message).toContain('title is required')
        expect(mockedBatchPush).not.toHaveBeenCalled()
    })

    it('请求体不是合法 JSON 时应返回 400', async () => {
        const response = await app.request('/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{bad',
        })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.message).toContain('Invalid JSON body')
        expect(mockedBatchPush).not.toHaveBeenCalled()
    })

    it('title 不是字符串时应返回 400', async () => {
        const response = await jsonRequest('/push', { title: 123 })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.message).toContain('title must be a string')
        expect(mockedBatchPush).not.toHaveBeenCalled()
    })

    it('推送实现抛出普通异常时应返回 500 且不泄露错误详情', async () => {
        mockedBatchPush.mockRejectedValueOnce(new Error('secret internal error'))

        const response = await jsonRequest('/push', { title: '标题' })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(500)
        expect(body).toEqual({
            status: 500,
            statusText: 'INTERNAL_SERVER_ERROR',
            message: 'Internal Server Error',
        })
        expect(mockedWinstonLogger.error).toHaveBeenCalled()
    })

    it('应把进程环境变量中的字符串配置传给 batchPushAllInOne', async () => {
        process.env.PUSH_TEST_SENTINEL = 'sentinel'

        const response = await jsonRequest('/push', { title: '标题', desp: '描述' })
        const body = await response.json() as PushResponse

        expect(response.status).toBe(200)
        expect(body).toEqual({
            message: 'OK',
            data: [{ status: 'fulfilled', value: { data: 'pushed' } }],
        })

        expect(mockedBatchPush).toHaveBeenCalledTimes(1)
        const [title, desp, env] = mockedBatchPush.mock.calls[0]
        expect(title).toBe('标题')
        expect(desp).toBe('描述')
        // 非字符串环境变量会被过滤
        expect(env?.PUSH_TEST_SENTINEL).toBe('sentinel')
        expect(Object.values(env ?? {}).every((value) => typeof value === 'string')).toBe(true)
    })
})

describe('POST /forward', () => {
    it('缺少 title 时应返回 400', async () => {
        const response = await jsonRequest('/forward', { type: 'ServerChanTurbo', config: {} })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.message).toContain('title is required')
        expect(mockedForwardPush).not.toHaveBeenCalled()
    })

    it('应透传 type/config/option 并返回推送结果', async () => {
        const payload = {
            title: '标题',
            desp: '描述',
            type: 'ServerChanTurbo',
            config: { ServerChanTurbo: { SERVER_CHAN_TURBO_SENDKEY: 'sct' } },
            option: { msgtype: 'text' },
        }

        const response = await jsonRequest('/forward', payload)
        const body = await response.json() as PushResponse

        expect(response.status).toBe(200)
        expect(mockedForwardPush).toHaveBeenCalledWith('标题', '描述', {
            type: 'ServerChanTurbo',
            config: { ServerChanTurbo: { SERVER_CHAN_TURBO_SENDKEY: 'sct' } },
            option: { msgtype: 'text' },
        })
        expect(body).toEqual({
            message: 'OK',
            data: {
                data: 'forwarded',
                status: 200,
                statusText: 'OK',
                headers: { 'x-forward': '1' },
            },
        })
    })

    it('默认拒绝访问私网地址且不调用推送实现', async () => {
        const response = await jsonRequest('/forward', {
            title: '标题',
            type: 'Ntfy',
            config: { NTFY_URL: 'http://127.0.0.1:3998', NTFY_TOPIC: 't' },
        })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.message).toContain('禁止访问')
        expect(mockedForwardPush).not.toHaveBeenCalled()
    })

    it('显式开启 ALLOW_PRIVATE_FORWARD 后允许私网地址', async () => {
        envMock.ALLOW_PRIVATE_FORWARD = true

        const response = await jsonRequest('/forward', {
            title: '标题',
            type: 'Ntfy',
            config: { NTFY_URL: 'http://127.0.0.1:3998', NTFY_TOPIC: 't' },
        })

        expect(response.status).toBe(200)
        expect(mockedForwardPush).toHaveBeenCalledTimes(1)
    })

    it('未知 type 时应返回 400，且不调用推送实现', async () => {
        const response = await jsonRequest('/forward', {
            title: '标题',
            type: '__proto__',
            config: {},
        })
        const body = await response.json() as ErrorResponse

        expect(response.status).toBe(400)
        expect(body.message).toContain('Unknown push type')
        expect(mockedForwardPush).not.toHaveBeenCalled()
    })
})

describe('鉴权', () => {
    // app.ts 在请求时读取鉴权配置，因此直接改动被 mock 的 env 模块即可
    afterEach(() => {
        envMock.AUTH_PUSH_KEY = undefined
        envMock.AUTH_FORWARD_KEY = undefined
        envMock.ALLOW_PUBLIC_FORWARD = false
        envMock.ALLOW_PUBLIC_PUSH = false
        envMock.ALLOW_PRIVATE_FORWARD = false
        envMock.__PROD__ = false
    })

    it('配置 AUTH_PUSH_KEY 后 /push 需要 Bearer token，/forward 不受影响', async () => {
        envMock.AUTH_PUSH_KEY = 'push-secret'

        const unauthorized = await app.request('/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题' }),
        })
        expect(unauthorized.status).toBe(401)

        const authorized = await app.request('/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer push-secret' },
            body: JSON.stringify({ title: '标题' }),
        })
        expect(authorized.status).toBe(200)

        const forward = await app.request('/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题', type: 'ServerChanTurbo', config: {} }),
        })
        expect(forward.status).toBe(200)
    })

    it('生产环境未配置 AUTH_PUSH_KEY 且未显式放行时 /push 返回 503', async () => {
        envMock.__PROD__ = true
        envMock.ALLOW_PUBLIC_PUSH = false

        const response = await app.request('/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题' }),
        })

        expect(response.status).toBe(503)
        expect(mockedBatchPush).not.toHaveBeenCalled()
    })

    it('生产环境设置 ALLOW_PUBLIC_PUSH=true 后允许匿名 /push', async () => {
        envMock.__PROD__ = true
        envMock.ALLOW_PUBLIC_PUSH = true

        const response = await app.request('/push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题' }),
        })

        expect(response.status).toBe(200)
        expect(mockedBatchPush).toHaveBeenCalledTimes(1)
    })

    it('配置 AUTH_FORWARD_KEY 后 /forward 需要 Bearer token', async () => {
        envMock.AUTH_FORWARD_KEY = 'forward-secret'

        const unauthorized = await app.request('/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题', type: 'ServerChanTurbo', config: {} }),
        })
        expect(unauthorized.status).toBe(401)

        const authorized = await app.request('/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer forward-secret' },
            body: JSON.stringify({ title: '标题', type: 'ServerChanTurbo', config: {} }),
        })
        expect(authorized.status).toBe(200)
    })

    it('生产环境未配置 AUTH_FORWARD_KEY 且未显式放行时 /forward 返回 503', async () => {
        envMock.__PROD__ = true
        envMock.ALLOW_PUBLIC_FORWARD = false

        const response = await app.request('/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题', type: 'ServerChanTurbo', config: {} }),
        })

        expect(response.status).toBe(503)
        expect(mockedForwardPush).not.toHaveBeenCalled()
    })

    it('生产环境设置 ALLOW_PUBLIC_FORWARD=true 后允许匿名 /forward', async () => {
        envMock.__PROD__ = true
        envMock.ALLOW_PUBLIC_FORWARD = true

        const response = await app.request('/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: '标题', type: 'ServerChanTurbo', config: {} }),
        })

        expect(response.status).toBe(200)
        expect(mockedForwardPush).toHaveBeenCalledTimes(1)
    })
})
