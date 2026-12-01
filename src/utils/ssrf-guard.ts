import { AsyncLocalStorage } from 'node:async_hooks'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { HTTPException } from 'hono/http-exception'

/**
 * /forward 的 SSRF 防护：
 * 1. 请求前校验用户可控的 URL / 主机字段，拒绝私网、回环、链路本地、CGNAT、云元数据与保留地址。
 * 2. 通过 AsyncLocalStorage 标记只对 /forward 生效的连接期校验，覆盖重定向与 DNS rebinding。
 * 3. 连接期校验通过 http(s).globalAgent 的 lookup 实现；关闭 keepAlive 避免复用未校验的旧连接。
 */

const blockedAddresses = new net.BlockList()

const ipv4BlockedSubnets: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
]

const ipv6BlockedSubnets: Array<[string, number]> = [
    ['::', 96],
    ['64:ff9b::', 96],
    ['100::', 64],
    ['2001::', 32],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
]

ipv4BlockedSubnets.forEach(([address, prefix]) => blockedAddresses.addSubnet(address, prefix, 'ipv4'))
ipv6BlockedSubnets.forEach(([address, prefix]) => blockedAddresses.addSubnet(address, prefix, 'ipv6'))

const BLOCKED_HOST_SUFFIXES = [
    '.localhost',
    '.local',
    '.internal',
    '.home.arpa',
]

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i
const URL_FIELD_PATTERN = /(?:^|_)(URL|ENDPOINT|WEBHOOK)$/i
const HOST_FIELD_PATTERN = /(?:^|_)(HOST|HOSTNAME)$/i

const guardStorage = new AsyncLocalStorage<boolean>()

let agentsInstalled = false

function createBlockedAddressError(target: string): NodeJS.ErrnoException {
    const error = new Error(`Blocked non-public address: ${target}`) as NodeJS.ErrnoException
    error.code = 'EACCES'
    return error
}

function toIpv4FromMappedIpv6(address: string): string | undefined {
    const lower = address.toLowerCase()
    if (!lower.startsWith('::ffff:')) {
        return undefined
    }
    const suffix = lower.slice('::ffff:'.length)
    if (net.isIPv4(suffix)) {
        return suffix
    }
    const groups = suffix.split(':')
    if (groups.length !== 2) {
        return undefined
    }
    const high = Number.parseInt(groups[0], 16)
    const low = Number.parseInt(groups[1], 16)
    if (Number.isNaN(high) || Number.isNaN(low)) {
        return undefined
    }
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

/** 判断 IP 是否属于禁止 /forward 访问的地址段 */
export function isBlockedAddress(address: string): boolean {
    const family = net.isIP(address)
    if (family === 4) {
        return blockedAddresses.check(address, 'ipv4')
    }
    if (family === 6) {
        const mappedIpv4 = toIpv4FromMappedIpv6(address)
        if (mappedIpv4) {
            return blockedAddresses.check(mappedIpv4, 'ipv4')
        }
        return blockedAddresses.check(address, 'ipv6')
    }
    return true
}

type GuardedLookupCallback = (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void

function guardedLookup(
    hostname: string,
    options: dns.LookupOptions,
    callback: GuardedLookupCallback,
): void {
    if (!guardStorage.getStore()) {
        if (options.all) {
            dns.lookup(hostname, { ...options, all: true }, (error, addresses) => callback(error, addresses))
        } else {
            dns.lookup(hostname, options, (error, address, family) => callback(error, address, family))
        }
        return
    }
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) {
            callback(error, '', 0)
            return
        }
        const list = Array.isArray(addresses) ? addresses : []
        if (!list.length) {
            callback(createBlockedAddressError(hostname), '', 0)
            return
        }
        const blocked = list.find((item) => isBlockedAddress(item.address))
        if (blocked) {
            callback(createBlockedAddressError(blocked.address), '', 0)
            return
        }
        if (options.all) {
            callback(null, list)
            return
        }
        callback(null, list[0].address, list[0].family)
    })
}

function assertSafeLiteralHost(options: http.ClientRequestArgs): void {
    if (!guardStorage.getStore()) {
        return
    }
    const host = options.host ?? options.hostname
    if (host && net.isIP(host) && isBlockedAddress(host)) {
        throw createBlockedAddressError(host)
    }
}

class GuardedHttpAgent extends http.Agent {
    override createConnection(options: http.ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): Duplex | null | undefined {
        assertSafeLiteralHost(options)
        return super.createConnection(options, callback)
    }
}

class GuardedHttpsAgent extends https.Agent {
    override createConnection(options: http.ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): Duplex | null | undefined {
        assertSafeLiteralHost(options)
        return super.createConnection(options, callback)
    }
}

/** 安装连接期 SSRF 校验 agent（幂等） */
export function installSsrfGuardAgents(): void {
    if (agentsInstalled) {
        return
    }
    // keepAlive=false 避免复用未经过校验的旧连接；通知服务对长连接不敏感。
    http.globalAgent = new GuardedHttpAgent({ keepAlive: false, lookup: guardedLookup })
    https.globalAgent = new GuardedHttpsAgent({ keepAlive: false, lookup: guardedLookup })
    agentsInstalled = true
}

/** 在 /forward 执行期间启用连接期 SSRF 校验 */
export function runWithForwardSsrfGuard<T>(fn: () => Promise<T>): Promise<T> {
    installSsrfGuardAgents()
    return guardStorage.run(true, fn)
}

function normalizeHostname(hostname: string): string {
    return hostname.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
}

function isBlockedHostname(hostname: string): boolean {
    return hostname === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
}

async function assertSafeHostname(hostname: string, field: string): Promise<void> {
    const normalized = normalizeHostname(hostname)
    if (!normalized) {
        throw new HTTPException(400, { message: `${field} 不能为空` })
    }
    if (isBlockedHostname(normalized)) {
        throw new HTTPException(400, { message: `${field} 指向禁止访问的地址` })
    }
    if (net.isIP(normalized)) {
        if (isBlockedAddress(normalized)) {
            throw new HTTPException(400, { message: `${field} 指向禁止访问的地址` })
        }
        return
    }
    let addresses: dns.LookupAddress[]
    try {
        addresses = await dns.promises.lookup(normalized, { all: true })
    } catch {
        throw new HTTPException(400, { message: `${field} 无法解析` })
    }
    if (!addresses.length || addresses.some((item) => isBlockedAddress(item.address))) {
        throw new HTTPException(400, { message: `${field} 指向禁止访问的地址` })
    }
}

function parseForwardUrl(value: string, field: string): URL {
    try {
        // 兼容省略协议的自托管地址，如 127.0.0.1:5700
        return new URL(SCHEME_PATTERN.test(value) ? value : `http://${value}`)
    } catch {
        throw new HTTPException(400, { message: `${field} 不是合法的 URL` })
    }
}

/**
 * 校验 /forward 的用户配置，拒绝内网目标与用户自带代理。
 * 仅在 ALLOW_PRIVATE_FORWARD 未开启时调用。
 */
export async function assertSafeForwardConfig(config: unknown): Promise<void> {
    if (config === undefined || config === null) {
        return
    }
    if (typeof config !== 'object' || Array.isArray(config)) {
        throw new HTTPException(400, { message: 'config 必须是对象' })
    }
    const entries = Object.entries(config as Record<string, unknown>)
    await Promise.all(entries.map(async ([field, value]) => {
        if (typeof value !== 'string' || !value.trim()) {
            return
        }
        if (field === 'PROXY_URL') {
            throw new HTTPException(400, { message: 'PROXY_URL 不允许在 /forward 中使用，请通过服务端环境变量配置代理' })
        }
        if (SCHEME_PATTERN.test(value) || URL_FIELD_PATTERN.test(field)) {
            const url = parseForwardUrl(value, field)
            if (url.protocol !== 'http:' && url.protocol !== 'https:') {
                throw new HTTPException(400, { message: `${field} 仅支持 http/https` })
            }
            await assertSafeHostname(url.hostname, field)
            return
        }
        if (HOST_FIELD_PATTERN.test(field)) {
            await assertSafeHostname(value, field)
        }
    }))
}
