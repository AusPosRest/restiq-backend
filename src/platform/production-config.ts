// restiq-backend#175 (audit PROD-11): in production a missing or unsafe
// setting stops the boot with every problem listed, before any traffic -
// rather than a wrong region label, a guessable token secret or the payment
// simulator surfacing later in front of a venue. Only checks what is wrong
// on its face; whether HOME_REGION matches the tenants' data is the launch
// checklist's job (wiki/ops/launch-configuration.md).
const JWT_SECRETS = ['OPS_JWT_SECRET', 'ADMIN_JWT_SECRET', 'POS_JWT_SECRET', 'GUEST_JWT_SECRET'] as const
const MIN_SECRET_LENGTH = 32

/**
 * restiq-backend#346: extra browser origins CORS allows next to WEB_ORIGIN, comma-separated - the Android
 * app's bundled till screens call this API from their WebView origin. CORS is not the access control here:
 * every POS/kitchen request still needs its bearer token. Throws on anything that is not a bare origin.
 */
export function appOrigins(env: NodeJS.ProcessEnv): string[] {
  const origins = (env.APP_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean)
  const bad = origins.filter((origin) => !URL.canParse(origin) || new URL(origin).origin !== origin)
  if (bad.length > 0) throw new Error(`APP_ORIGINS must be a comma-separated list of origins like https://host - not: ${bad.join(', ')}`)
  return origins
}

export function productionConfigProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = []

  if (!env.HOME_REGION) problems.push('HOME_REGION must be set explicitly (the region existing tenants are registered in)')

  // restiq-backend#274: `off` is the explicit choice of log-only alerts until a webhook exists; unset is still a mistake.
  if (!env.ALERT_WEBHOOK_URL?.trim()) problems.push('ALERT_WEBHOOK_URL must be set (or `off` for log-only) so silent-device alerts reach the responder')

  const secrets = JWT_SECRETS.map((name) => [name, env[name] ?? ''] as const)
  for (const [name, value] of secrets) {
    if (value.length < MIN_SECRET_LENGTH) problems.push(`${name} must be at least ${MIN_SECRET_LENGTH} characters`)
  }
  const values = secrets.map(([, value]) => value).filter(Boolean)
  if (new Set(values).size !== values.length) problems.push('The JWT secrets must all be different - a shared secret merges two sign-in realms')

  if (!env.PROXY_SHARED_SECRET || env.PROXY_SHARED_SECRET.length < MIN_SECRET_LENGTH) {
    problems.push(`PROXY_SHARED_SECRET must be set (at least ${MIN_SECRET_LENGTH} characters, same value as the web app) so sign-in throttling sees real client addresses`)
  }
  if (env.PAYMENTS_SIMULATOR === 'on') problems.push('PAYMENTS_SIMULATOR must not be on in production - it approves card payments with no money moving')
  if (!env.WEB_ORIGIN?.startsWith('https://')) problems.push('WEB_ORIGIN must be the https:// origin of the web app')
  // #346: the same rule for the app's extra origins. A malformed entry already stops the boot in appOrigins().
  if ((env.APP_ORIGINS ?? '').split(',').some((origin) => origin.trim() && !origin.trim().startsWith('https://'))) {
    problems.push('APP_ORIGINS must list https:// origins only')
  }

  // restiq-backend#274: `simulator` is allowed until Mailjet exists - reset and invite mail lands in the ops
  // dev inbox for an operator to pass on. `log` stays out: it would put reset links in the server log.
  if (env.MAIL_PROVIDER === 'mailjet') {
    for (const name of ['MAILJET_API_KEY', 'MAILJET_API_SECRET', 'MAIL_FROM_EMAIL'] as const) {
      if (!env[name]) problems.push(`${name} must be set when MAIL_PROVIDER is mailjet`)
    }
  } else if (env.MAIL_PROVIDER !== 'simulator') {
    problems.push('MAIL_PROVIDER must be mailjet (or simulator) - owners reset their password by email, and the log provider sends nothing')
  }

  return problems
}

/** Throws with every problem at once when running in production. */
export function assertProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return
  const problems = productionConfigProblems(env)
  if (problems.length > 0) {
    throw new Error(`Refusing to start - production configuration problems:\n- ${problems.join('\n- ')}`)
  }
}
