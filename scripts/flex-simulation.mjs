// Deployment simulation in Flex local mode (#1380): load the built policy into a
// Flex Gateway container and send it a short, fixed request sequence.
//
// It answers one question the unit and integration tests do not: does the gateway
// accept this policy, as built, with a configuration derived from its schema? It
// runs in the Docker job (scripts/run-docker-check.mjs), after the integration
// tests, on the checkout the same no-secrets build produced.
//
// Secretless by design, like the integration check: the job makes a disconnected
// Flex registration itself, from the same digest-pinned image, in a temporary
// folder outside the checkout. The upstream is a mock this script runs, so no real
// backend is involved. The policy's files and the registration are only mounted
// into the container. Nothing from the job's environment is passed to it.
//
// How a failure shows (observed on Flex 1.13.0):
//   - The gateway rejects the configuration: the agent logs "Processing commands
//     errors: (ApiInstance ...)" and the listener comes up without the policy, so
//     the log, not an HTTP status, is the signal.
//   - The policy does not load (a bad or unsupported Wasm module, or on_configure
//     refusing the configuration): envoy logs "Plugin ... failed to load" and
//     rejects the listener, so the port never answers.
//
// Result semantics (docs/contract.md):
//   pass     the policy loaded, the gateway accepted the configuration and answered
//            every request of the sequence.
//   fail     the gateway rejected the configuration, the policy failed to load or
//            trapped, or the gateway did not answer a request.
//   skipped  tier1.build did not pass, no installed policy was found, or the
//            policy needs a configuration this check cannot derive.
//   error    Docker, the registration, the image or the container could not run to
//            readiness, or the timeout fired. Never fail.

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { clipMessage, logExcerpt, runLogged } from './build-check.mjs'
import { FLEX_REGISTRATION_IMAGE, INFRA_RE, REGISTRATION_TIMEOUT_MS, registrationArgs } from './docker-integration.mjs'

export const FLEX_SIMULATION_ID = 'tier2.flex-simulation'
export const READY_TIMEOUT_MS = 2 * 60 * 1000
export const REQUEST_TIMEOUT_MS = 10 * 1000
export const SETTLE_MS = 3 * 1000
export const GATEWAY_PORT = 8081
const API_NAME = 'simulation'
const POLICY_BINDING_NAMESPACE = 'default'
const BUILT_IN_EXTENSIONS = new Set(['extension-implementation', 'extension-definition', 'envoy-filter', 'proxy-wasm-filter'])

const errored = (message, details) => ({ status: 'error', message: clipMessage(message), ...(details ? { details } : {}) })
const skipped = (message) => ({ status: 'skipped', message: clipMessage(message) })
const failed = (message, details) => ({ status: 'fail', message: clipMessage(message), ...(details ? { details } : {}) })

/** The fixed request sequence. Any HTTP answer counts: a policy may refuse a request on purpose. */
export const SIMULATION_REQUESTS = Object.freeze([
  { name: 'GET /', method: 'GET', path: '/' },
  {
    name: 'POST / (JSON body)',
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json' },
    body: '{"simulation":true}',
  },
  {
    name: 'POST / (MCP tools/list)',
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  },
])

// ---- Finding the installed policy -----------------------------------------------------

/** Every gcl.yaml below `dir`, as absolute paths. */
function gclFiles(dir, depth = 0) {
  if (depth > 8 || !existsSync(dir)) return []
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...gclFiles(path, depth + 1))
    else if (entry.name === 'gcl.yaml') found.push(path)
  }
  return found
}

/**
 * The implementation and definition Extensions that `make build` installed for Flex under
 * `target/wasm32-wasip1/release/`, the folder pdk-test mounts. The implementation is the one
 * that extends `extension-implementation`; its definition is the first other Extension it
 * extends. The names are the ones Flex resolves, so they are read, not derived.
 *
 * Returns { implementation: {file, name}, definition: {file, name, spec} } or { problem }.
 */
export async function findInstalledPolicy(crateDir) {
  const { load } = await import('js-yaml')
  const root = join(crateDir, 'target', 'wasm32-wasip1', 'release')
  const extensions = []
  for (const file of gclFiles(root)) {
    let doc
    try {
      doc = load(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (doc?.kind === 'Extension' && typeof doc?.metadata?.name === 'string') {
      extensions.push({ file, rel: relative(root, file), name: doc.metadata.name, spec: doc.spec ?? {} })
    }
  }
  const extendsOf = (e) => (Array.isArray(e.spec.extends) ? e.spec.extends.map((x) => x?.name).filter(Boolean) : [])
  const implementations = extensions.filter((e) => extendsOf(e).includes('extension-implementation'))
  if (implementations.length === 0) {
    return { problem: 'No installed policy was found under target/wasm32-wasip1/release after the build.' }
  }
  if (implementations.length > 1) {
    return { problem: `More than one policy implementation is installed (${implementations.map((i) => i.name).join(', ')}).` }
  }
  const implementation = implementations[0]
  const definitionName = extendsOf(implementation).find((n) => !BUILT_IN_EXTENSIONS.has(n))
  const definition = extensions.find((e) => e.name === definitionName)
  if (!definition) {
    return { problem: `The policy definition ${definitionName ?? '(none named)'} is not installed next to the implementation.` }
  }
  return { implementation, definition }
}

// ---- The configuration -----------------------------------------------------------------

/**
 * A value that satisfies a property's schema, or `UNSUPPORTED` when the schema needs
 * something this check cannot invent (a service reference). Defaults win, then a
 * constant, then the first enum value, then a placeholder of the right type.
 */
export const UNSUPPORTED = Symbol('unsupported')

export function synthesizeValue(schema, path, unsupported) {
  if (!schema || typeof schema !== 'object') return null
  if (schema.default !== undefined) return schema.default
  if (schema.const !== undefined) return schema.const
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  if (schema.format === 'service') {
    unsupported.push(path)
    return UNSUPPORTED
  }
  switch (schema.type) {
    case 'string': {
      if (schema.format === 'dataweave') return "#['simulation']"
      if (schema.format === 'uri' || schema.format === 'url') return 'https://example.com'
      const text = 'simulation'
      return schema.minLength > text.length ? text.padEnd(schema.minLength, 'x') : text
    }
    case 'integer':
    case 'number': {
      if (typeof schema.minimum === 'number') return schema.minimum
      if (typeof schema.exclusiveMinimum === 'number') return schema.exclusiveMinimum + 1
      return typeof schema.maximum === 'number' && schema.maximum < 0 ? schema.maximum : 0
    }
    case 'boolean':
      return false
    case 'array': {
      const count = Number.isInteger(schema.minItems) ? schema.minItems : 0
      return Array.from({ length: count }, (_, i) => synthesizeValue(schema.items, `${path}[${i}]`, unsupported))
    }
    case 'object':
      return synthesizeObject(schema, path, unsupported)
    default:
      return null
  }
}

/**
 * An object holding the properties of `schema` that are required or have a default. Required
 * is read both as a list on the object (JSON Schema style) and as a flag on the property.
 */
function synthesizeObject(schema, path, unsupported) {
  const out = {}
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const listed = new Set(Array.isArray(schema.required) ? schema.required : [])
  for (const [name, prop] of Object.entries(properties)) {
    const required = listed.has(name) || prop?.required === true
    if (!required && prop?.default === undefined) continue
    out[name] = synthesizeValue(prop, path ? `${path}.${name}` : name, unsupported)
  }
  return out
}

/**
 * The configuration the simulation applies: every required property and every property with a
 * default, so the gateway validates the schema's own defaults as well as the required shape.
 * Returns { config } or { unsupported: [paths] }.
 */
export function synthesizeConfig(definitionSpec) {
  const unsupported = []
  const config = synthesizeObject(definitionSpec ?? {}, '', unsupported)
  return unsupported.length > 0 ? { unsupported } : { config }
}

/** The ApiInstance GCL that puts the policy in front of the mock upstream. policyName is the implementation's metadata.name. */
export function apiInstanceYaml({ policyName, config, upstream }) {
  return [
    '---',
    'apiVersion: gateway.mulesoft.com/v1alpha1',
    'kind: ApiInstance',
    'metadata:',
    `  name: ${API_NAME}`,
    'spec:',
    `  address: http://0.0.0.0:${GATEWAY_PORT}`,
    '  services:',
    '    upstream:',
    `      address: ${upstream}`,
    '      routes:',
    '        - config:',
    '            destinationPath: /',
    '  policies:',
    '    - policyRef:',
    `        name: ${policyName}`,
    `        namespace: ${POLICY_BINDING_NAMESPACE}`,
    `      config: ${JSON.stringify(config)}`,
    '',
  ].join('\n')
}

// ---- Reading the gateway's log ---------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g
// Envoy and agent lines start with bracketed groups: timestamp, thread, level, component.
const PREFIX_RE = /^(\[[^\]]*\]\s*)+/
const LISTENER_READY_RE = new RegExp(`lds: add/update listener 'listener-${GATEWAY_PORT}'`)
// The agent validates and applies the configuration. A healthy run logs no error line at all.
const AGENT_ERROR_RE = /\[flex-gateway-agent\]\[error\]\s*(.*)/
const CONFIG_REJECTED_RE = /^Processing commands errors:\s*(.*)/
const POLICY_REJECTED_RE = /^(?:Gateway [^:]+:\s*)?Adding Policy [^:]+:\s*(.*)/
const LOAD_FAILED_RE = /Wasm VM failed|Plugin .* failed to load|Unable to create Wasm plugin/
const TRAP_RE = /panicked at|Uncaught RuntimeError|wasm trap/i

const clean = (line) => line.replace(ANSI_RE, '').trim()
const message = (line) => clean(line).replace(PREFIX_RE, '')
const unique = (items, max = 3) => [...new Set(items)].slice(0, max).join('; ')

/** True once Flex has added the listener for the simulated API. */
export const isReady = (log) => LISTENER_READY_RE.test(log)

/**
 * What the gateway's log says went wrong, or null. In order of precedence:
 *   config-rejected  the agent refused the ApiInstance or a policy binding ("Processing commands errors"),
 *                    and names the offending property;
 *   load-failed      the policy was refused when added ("Adding Policy ...") or the Wasm VM could not
 *                    load it;
 *   gateway-error    any other agent error line;
 *   trap             the policy panicked. Only looked for when `afterRequests` is set, because it takes
 *                    a request to reach the policy.
 */
export function classifyGatewayLog(log, { afterRequests = false } = {}) {
  const lines = log.split('\n').map(clean)
  const agentErrors = lines.map((l) => AGENT_ERROR_RE.exec(l)?.[1].trim()).filter(Boolean)

  const rejected = agentErrors.map((m) => CONFIG_REJECTED_RE.exec(m)?.[1].trim()).filter(Boolean)
  if (rejected.length > 0) return { kind: 'config-rejected', message: unique(rejected, 1) }

  const refused = agentErrors.map((m) => POLICY_REJECTED_RE.exec(m)?.[1].trim()).filter(Boolean)
  const loadLines = lines.filter((l) => LOAD_FAILED_RE.test(l)).map(message)
  if (refused.length + loadLines.length > 0) return { kind: 'load-failed', message: unique([...refused, ...loadLines]) }

  if (agentErrors.length > 0) return { kind: 'gateway-error', message: unique(agentErrors) }

  if (afterRequests) {
    const trap = lines.find((l) => TRAP_RE.test(l))
    if (trap) return { kind: 'trap', message: message(trap) }
  }
  return null
}

/** The warning-and-above lines of the gateway log, falling back to its tail. */
export function gatewayExcerpt(log) {
  const important = log
    .split('\n')
    .map(clean)
    .filter((l) => /\]\[(error|critical|warning)\]/.test(l) && !/Deprecated field/.test(l))
  return logExcerpt((important.length > 0 ? important : log.split('\n')).join('\n'))
}

// ---- Docker and the mock upstream ------------------------------------------------------

function dockerExec(args, { env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolveP) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn('docker', args, { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    } catch (err) {
      return resolveP({ code: null, stdout, stderr, spawnError: err.message })
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (err) => {
      clearTimeout(timer)
      resolveP({ code: null, stdout, stderr, spawnError: err.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveP({ code, stdout, stderr })
    })
  })
}

/** A mock upstream on a free port. Counts the requests it sees. */
export function startUpstream() {
  return new Promise((resolveP, rejectP) => {
    const state = { hits: 0 }
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        state.hits += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    server.on('error', rejectP)
    server.listen(0, '0.0.0.0', () => {
      resolveP({ port: server.address().port, state, close: () => new Promise((r) => server.close(r)) })
    })
  })
}

async function sendRequest(baseUrl, spec) {
  try {
    const res = await fetch(`${baseUrl}${spec.path}`, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    await res.arrayBuffer()
    return { name: spec.name, status: res.status }
  } catch (err) {
    return { name: spec.name, error: err?.cause?.code ?? err?.name ?? String(err) }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- The check -------------------------------------------------------------------------

/**
 * Simulate the deployment of the built policy in Flex local mode. Never throws.
 *
 * input: { crateDir, env, logDir }. The gateway log goes to logDir, which the job uploads
 *        when the result is not a pass.
 * deps:  { run, docker, request, upstream, sleep, workRoot, image } replace the real thing in
 *        tests. run has the runLogged signature, docker returns { code, stdout, stderr }.
 */
export async function runFlexSimulationCheck({ crateDir, env, logDir, deps = {} }) {
  const run = deps.run ?? runLogged
  const docker = deps.docker ?? ((args, opts) => dockerExec(args, { env, ...opts }))
  const request = deps.request ?? sendRequest
  const wait = deps.sleep ?? sleep
  const image = deps.image ?? FLEX_REGISTRATION_IMAGE
  const readyTimeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS
  const settleMs = deps.settleMs ?? SETTLE_MS

  mkdirSync(logDir, { recursive: true })
  const installed = await findInstalledPolicy(crateDir)
  if (installed.problem) return skipped(installed.problem)
  const derived = synthesizeConfig(installed.definition.spec)
  if (derived.unsupported) {
    return skipped(
      `The simulation cannot derive a configuration: ${derived.unsupported.join(', ')} needs a service reference, which it cannot create.`,
    )
  }

  const work = mkdtempSync(join(deps.workRoot ?? env?.RUNNER_TEMP ?? tmpdir(), 'flex-simulation-'))
  const containerName = `policy-checks-flex-simulation-${process.pid}`
  const gatewayLog = join(logDir, 'tier2-flex-simulation-gateway.log')
  let upstream
  let started = false
  try {
    const common = join(work, 'common')
    const policy = join(work, 'policy')
    const dynamic = join(work, 'dynamic')
    for (const dir of [common, policy, dynamic]) mkdirSync(dir, { recursive: true })
    // Keep each file at its path under release/, as the build left it: the implementation embeds its
    // Wasm as base64, so the two gcl.yaml files are all the gateway needs.
    for (const ext of [installed.definition, installed.implementation]) {
      mkdirSync(join(policy, dirname(ext.rel)), { recursive: true })
      cpSync(ext.file, join(policy, ext.rel))
    }

    const registration = await run('docker', registrationArgs(common, image), {
      cwd: crateDir,
      env,
      logPath: join(logDir, 'tier2-flex-simulation-registration.log'),
      timeoutMs: REGISTRATION_TIMEOUT_MS,
    })
    if (registration.timedOut) return errored('flexctl did not create the Flex registration within 5 minutes.')
    if (registration.spawnError) return errored(`Could not run docker: ${registration.spawnError}`)
    if (registration.code !== 0) {
      return errored(`flexctl could not create the Flex registration (docker exit ${registration.code}). See the registration log.`)
    }
    if (!existsSync(join(common, 'registration.yaml'))) return errored('flexctl exited 0 but wrote no registration.yaml.')

    upstream = await (deps.upstream ?? startUpstream)()
    writeFileSync(
      join(dynamic, 'api.yaml'),
      apiInstanceYaml({
        policyName: installed.implementation.name,
        config: derived.config,
        upstream: `http://host.docker.internal:${upstream.port}`,
      }),
    )

    const base = '/usr/local/share/mulesoft/flex-gateway/conf.d'
    const start = await docker([
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1::${GATEWAY_PORT}`,
      '--add-host',
      'host.docker.internal:host-gateway',
      '-v',
      `${policy}:${base}/policy:ro`,
      '-v',
      `${common}:${base}/common`,
      '-v',
      `${dynamic}:${base}/_dynamic:ro`,
      image,
    ])
    if (start.spawnError || start.code !== 0) {
      return errored(`Docker could not start the Flex container: ${(start.spawnError ?? start.stderr).trim().split('\n').pop()}`)
    }
    started = true

    const readLog = async () => {
      const r = await docker(['logs', containerName])
      return `${r.stdout}${r.stderr}`
    }

    // Wait for the listener, or for the gateway to say why it will not come.
    let log = ''
    const deadline = Date.now() + readyTimeoutMs
    let problem = null
    let ready = false
    while (Date.now() < deadline) {
      log = await readLog()
      problem = classifyGatewayLog(log)
      if (problem) break
      if (isReady(log)) {
        ready = true
        break
      }
      const state = await docker(['inspect', '-f', '{{.State.Running}}', containerName])
      if (state.stdout.trim() === 'false') {
        writeFileSync(gatewayLog, log)
        return errored('The Flex container stopped before it was ready. See the gateway log.', { log_excerpt: gatewayExcerpt(log) })
      }
      await wait(1000)
    }
    if (ready) {
      // The agent can log a rejected configuration just after the listener is added.
      await wait(settleMs)
      log = await readLog()
      problem = classifyGatewayLog(log)
    }
    if (!problem && !ready) {
      writeFileSync(gatewayLog, log)
      if (INFRA_RE.test(log)) return errored('Docker or the Flex image could not start the gateway. See the gateway log.')
      return errored(`Flex did not become ready within ${Math.round(readyTimeoutMs / 60000)} minutes. See the gateway log.`, {
        log_excerpt: gatewayExcerpt(log),
      })
    }
    if (problem) return conclude(problem, log, gatewayLog)

    const port = await docker(['port', containerName, `${GATEWAY_PORT}/tcp`])
    const mapped = /:(\d+)\s*$/m.exec(port.stdout)
    if (port.code !== 0 || !mapped) return errored('Docker did not report the gateway port.')
    const baseUrl = `http://127.0.0.1:${mapped[1]}`

    const answers = []
    for (const spec of SIMULATION_REQUESTS) answers.push(await request(baseUrl, spec))
    await wait(1000)
    log = await readLog()
    writeFileSync(gatewayLog, log)

    const trap = classifyGatewayLog(log, { afterRequests: true })
    if (trap) return conclude(trap, log, gatewayLog)
    const unanswered = answers.filter((a) => a.error)
    if (unanswered.length > 0) {
      const names = unanswered.map((a) => `${a.name} (${a.error})`).join(', ')
      return failed(`Flex did not answer ${unanswered.length === 1 ? 'a request' : `${unanswered.length} requests`}: ${names}.`, {
        log_excerpt: gatewayExcerpt(log),
      })
    }
    const statuses = answers.map((a) => a.status).join(', ')
    const seen = upstream.state.hits
    return {
      status: 'pass',
      message: `Flex loaded the policy, accepted its configuration and answered ${answers.length} requests (${statuses}). The mock upstream saw ${seen}.`,
    }
  } finally {
    if (started) {
      const last = await docker(['logs', containerName]).catch(() => undefined)
      if (last && !existsSync(gatewayLog)) writeFileSync(gatewayLog, `${last.stdout}${last.stderr}`)
      await docker(['rm', '-f', containerName]).catch(() => undefined)
    }
    await upstream?.close().catch(() => undefined)
    // The registration is a credential-shaped file: never leave it behind.
    rmSync(work, { recursive: true, force: true })
  }
}

/** The failing outcome for a problem the gateway reported. Writes the log first. */
function conclude(problem, log, gatewayLog) {
  writeFileSync(gatewayLog, log)
  const lead = {
    'config-rejected': 'Flex rejected the policy configuration',
    'load-failed': 'Flex could not load the policy',
    'gateway-error': 'Flex reported an error',
    trap: 'The policy trapped while handling a request',
  }[problem.kind]
  return failed(`${lead}: ${problem.message}`, { log_excerpt: gatewayExcerpt(log) })
}
