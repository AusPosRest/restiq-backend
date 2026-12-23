import { Controller, Get } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Test } from '@nestjs/testing'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { ClientIp, resolveClientIp } from './client-ip'

const req = (headers: Record<string, string>) => ({ ip: '10.0.0.1', headers })

describe('resolveClientIp (#171)', () => {
  afterEach(() => {
    delete process.env.PROXY_SHARED_SECRET
  })

  it('believes the forwarded address only with the right proxy secret', () => {
    process.env.PROXY_SHARED_SECRET = 's3cret-value'
    expect(resolveClientIp(req({ 'x-restiq-client-ip': '203.0.113.9', 'x-restiq-proxy-secret': 's3cret-value' }))).toBe('203.0.113.9')
    expect(resolveClientIp(req({ 'x-restiq-client-ip': '203.0.113.9', 'x-restiq-proxy-secret': 'wrong-value!' }))).toBe('10.0.0.1')
    expect(resolveClientIp(req({ 'x-restiq-client-ip': '203.0.113.9' }))).toBe('10.0.0.1')
    expect(resolveClientIp(req({ 'x-restiq-client-ip': 'not-an-ip', 'x-restiq-proxy-secret': 's3cret-value' }))).toBe('10.0.0.1')
  })

  it('ignores the header entirely when no secret is configured', () => {
    expect(resolveClientIp(req({ 'x-restiq-client-ip': '203.0.113.9', 'x-restiq-proxy-secret': '' }))).toBe('10.0.0.1')
  })
})

@Controller()
class EchoIp {
  @Get()
  ip(@ClientIp() ip: string): { ip: string } {
    return { ip }
  }
}

// #346: the Android app calls the Fly address directly, so the deployed hop count must hold without Cloudflare
// in front. Fly's proxy appends the caller AND the app's own Fly address to X-Forwarded-For (checked against
// debug.fly.dev, 2026-12-23), and keeps whatever the caller wrote to the left of them.
describe.each(['fly.toml', 'fly.dev.toml'])('client address behind Fly with the hops in %s (#346)', (file) => {
  const CLIENT = '203.0.113.9'
  const FLY_APP = '66.241.125.7'
  const CLOUDFLARE = '172.67.181.44'

  async function seenAs(forwardedFor: string): Promise<string> {
    const hops = Number(/^\s*TRUST_PROXY_HOPS = "(\d+)"/m.exec(readFileSync(file, 'utf8'))?.[1])
    const moduleRef = await Test.createTestingModule({ controllers: [EchoIp] }).compile()
    const app = moduleRef.createNestApplication<NestExpressApplication>()
    app.set('trust proxy', hops)
    await app.init()
    try {
      const res = await request(app.getHttpServer()).get('/').set('X-Forwarded-For', forwardedFor)
      return (res.body as { ip: string }).ip
    } finally {
      await app.close()
    }
  }

  it('direct to Fly: the real caller, whatever X-Forwarded-For they send themselves', async () => {
    expect(await seenAs(`${CLIENT}, ${FLY_APP}`)).toBe(CLIENT)
    expect(await seenAs(`198.51.100.7, ${CLIENT}, ${FLY_APP}`)).toBe(CLIENT)
  })

  it('through Cloudflare: its edge address, never one the caller wrote', async () => {
    expect(await seenAs(`198.51.100.7, ${CLIENT}, ${CLOUDFLARE}, ${FLY_APP}`)).toBe(CLOUDFLARE)
  })
})
