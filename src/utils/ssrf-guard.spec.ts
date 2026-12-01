import http from 'node:http'
import type { AddressInfo } from 'node:net'
import axios from 'axios'
import { assertSafeForwardConfig, isBlockedAddress, runWithForwardSsrfGuard } from './ssrf-guard'

describe('isBlockedAddress', () => {
    it.each([
        '127.0.0.1',
        '10.0.0.1',
        '172.16.0.1',
        '192.168.1.1',
        '169.254.169.254',
        '100.100.100.200',
        '100.64.0.1',
        '0.0.0.0',
        '224.0.0.1',
        '255.255.255.255',
        '::1',
        '::',
        'fe80::1',
        'fc00::1',
        'fd00:ec2::254',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
    ])('应拦截 %s', (address) => {
        expect(isBlockedAddress(address)).toBe(true)
    })

    it.each([
        '1.1.1.1',
        '8.8.8.8',
        '93.184.216.34',
        '2606:4700:4700::1111',
        '2001:4860:4860::8888',
    ])('应允许 %s', (address) => {
        expect(isBlockedAddress(address)).toBe(false)
    })

    it('非 IP 地址按危险处理', () => {
        expect(isBlockedAddress('localhost')).toBe(true)
    })
})

describe('assertSafeForwardConfig', () => {
    it('允许公网字面量地址', async () => {
        await expect(assertSafeForwardConfig({
            NTFY_URL: 'http://1.1.1.1',
            NTFY_TOPIC: 'topic',
        })).resolves.toBeUndefined()
    })

    it('拒绝私网、回环与云元数据地址', async () => {
        await expect(assertSafeForwardConfig({ NTFY_URL: 'http://127.0.0.1:3998' })).rejects.toThrow(/禁止访问/)
        await expect(assertSafeForwardConfig({ ONE_BOT_BASE_URL: 'http://10.0.0.1:5700' })).rejects.toThrow(/禁止访问/)
        await expect(assertSafeForwardConfig({ NTFY_URL: 'http://169.254.169.254' })).rejects.toThrow(/禁止访问/)
        await expect(assertSafeForwardConfig({ EMAIL_HOST: '127.0.0.1' })).rejects.toThrow(/禁止访问/)
        await expect(assertSafeForwardConfig({ PUSH_DEER_ENDPOINT: 'http://localhost:8800' })).rejects.toThrow(/禁止访问/)
        await expect(assertSafeForwardConfig({ ONE_BOT_BASE_URL: '127.0.0.1:5700' })).rejects.toThrow(/禁止访问/)
    })

    it('拒绝用户自带代理', async () => {
        await expect(assertSafeForwardConfig({
            DISCORD_WEBHOOK: 'http://1.1.1.1/webhook',
            PROXY_URL: 'http://1.1.1.1:8080',
        })).rejects.toThrow(/PROXY_URL/)
    })

    it('拒绝非 http/https 协议', async () => {
        await expect(assertSafeForwardConfig({ NTFY_URL: 'file:///etc/passwd' })).rejects.toThrow(/仅支持 http\/https/)
    })

    it('拒绝非对象 config', async () => {
        await expect(assertSafeForwardConfig('http://127.0.0.1')).rejects.toThrow(/config 必须是对象/)
        await expect(assertSafeForwardConfig(['http://127.0.0.1'])).rejects.toThrow(/config 必须是对象/)
    })
})

describe('runWithForwardSsrfGuard', () => {
    let server: http.Server
    let port: number

    beforeAll(async () => {
        server = http.createServer((_req, res) => {
            res.end('ok')
        })
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve())
        })
        port = (server.address() as AddressInfo).port
    })

    afterAll(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
        })
    })

    it('守卫开启时阻止连接回环地址（IP 字面量）', async () => {
        await expect(runWithForwardSsrfGuard(() => axios.get(`http://127.0.0.1:${port}`, {
            timeout: 5000,
        }))).rejects.toThrow()
    })

    it('守卫开启时阻止连接 localhost（域名解析路径）', async () => {
        await expect(runWithForwardSsrfGuard(() => axios.get(`http://localhost:${port}`, {
            timeout: 5000,
        }))).rejects.toThrow()
    })

    it('守卫关闭时仍允许 /push 访问自托管内网服务', async () => {
        const response = await axios.get(`http://127.0.0.1:${port}`, {
            timeout: 5000,
        })
        expect(response.data).toBe('ok')
    })
})
