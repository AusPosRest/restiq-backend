// Nest bootstrap. Every address comes from the environment so that no
// hostname is ever written in source - see restiq-design/setup/01-dev-environment.md
import 'dotenv/config'
import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { AppModule } from './app.module'
import { appOrigins, assertProductionConfig } from './platform'

async function bootstrap(): Promise<void> {
  // restiq-backend#175: a production boot with a missing/unsafe setting stops here, listing all of them.
  assertProductionConfig()
  // Required, not defaulted: a silent fallback would allow the wrong origin in prod.
  const webOrigin = process.env.WEB_ORIGIN
  if (!webOrigin) {
    throw new Error('WEB_ORIGIN is not set - it must name the site allowed to call this API')
  }

  // rawBody: the /sync/v1 device signature covers the exact bytes sent (restiq-backend#185).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true })
  // restiq-backend#171: sign-in throttling keys on the client IP (req.ip).
  // Behind a proxy that address is in X-Forwarded-For, which a client can
  // also write itself - so trust exactly the proxy hops we run behind (Fly
  // = 2, see fly.toml) and no more. Unset/0: use the socket address, ignore the header.
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0)
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a whole number of proxy hops (0 = none)')
  }
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops)
  // restiq-backend#175: on SIGTERM (every Fly deploy/restart) Nest runs its
  // shutdown hooks - in-flight requests finish and the DB pool closes cleanly.
  app.enableShutdownHooks()
  // Uploaded item photos travel inline as data:image URLs (issue #142, up to
  // ~280 KB of base64) - above Express's 100 KB JSON default.
  app.useBodyParser('json', { limit: '512kb' })
  // #282: rawBody (above) keeps req.rawBody for Stripe webhook signature checks.
  // credentials: the operator's session cookie rides this same path.
  // #346: plus the Android app's bundled screens (APP_ORIGINS), which send a bearer token and no cookie.
  app.enableCors({ origin: [webOrigin, ...appOrigins(process.env)], credentials: true })

  // .env sets 8180 on the dev machine. This fallback matches Fly's internal_port,
  // so fly.toml needs no [env] block.
  const port = Number(process.env.PORT ?? 8080)
  // 0.0.0.0, not localhost: Caddy reaches this from 192.168.1.41.
  await app.listen(port, '0.0.0.0')
  console.log(`restiq-backend listening on 0.0.0.0:${port}`)
}

bootstrap().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
