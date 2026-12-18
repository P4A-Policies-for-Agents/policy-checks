import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import {
  SIMULATION_REQUESTS,
  apiInstanceYaml,
  classifyGatewayLog,
  findInstalledPolicy,
  gatewayExcerpt,
  runFlexSimulationCheck,
  synthesizeConfig,
} from '../scripts/flex-simulation.mjs'

const GROUP = '00000000-0000-0000-0000-000000000000'

const DEFINITION = `apiVersion: gateway.mulesoft.com/v1alpha1
kind: Extension
metadata:
  name: demo-v1-0
spec:
  extends:
    - name: extension-definition
      namespace: default
  properties:
    action:
      type: string
      enum: [block, redact]
      default: block
    limit:
      type: integer
      minimum: 5
  required: [limit]
`

const IMPLEMENTATION = `apiVersion: gateway.mulesoft.com/v1alpha1
kind: Extension
metadata:
  name: demo-flex-v1-0
spec:
  extends:
    - name: demo-v1-0
    - name: extension-implementation
      namespace: default
    - name: envoy-filter
      namespace: default
  properties:
    implementation:
      type: string
      default: base64://AGFzbQEAAAAB
`

const HEALTHY_LOG = `[2026-12-18 10:00:00.000][1][info][config] [flex-gateway-agent][info] starting
[2026-12-18 10:00:02.000][1][warning][config] Deprecated field: type envoy.config.core.v3.Foo
[2026-12-18 10:00:03.000][1][info][upstream] lds: add/update listener 'listener-8081'
`
const REJECTED_LOG = `${HEALTHY_LOG}[2026-12-18 10:00:04.000][flex-gateway-agent][error] Processing commands errors: (ApiInstance default/simulation: has errors: ('policies' has errors: (PolicyBinding default/simulation-p1: is invalid (invalid config: property 'limit': wrong type, it should be integer not string))))
`
const LOAD_FAILED_LOG = `[2026-12-18 10:00:03.000][1][warning][wasm] Wasm VM failed Missing or unknown Proxy-Wasm ABI version
[2026-12-18 10:00:03.001][1][warning][wasm] Wasm VM failed Failed to load Wasm code
[2026-12-18 10:00:03.002][1][critical][wasm] Plugin demo-flex failed to load
[2026-12-18 10:00:03.003][1][warning][config] delta config for type.googleapis.com/envoy.config.listener.v3.Listener rejected
`

let tmp
let crateDir
let logDir
let workRoot

function writePolicy(dir, { definition = DEFINITION, implementation = IMPLEMENTATION } = {}) {
  const base = join(dir, 'target', 'wasm32-wasip1', 'release', GROUP)
  if (definition !== null) {
    mkdirSync(join(base, 'demo', '1.0.0'), { recursive: true })
    writeFileSync(join(base, 'demo', '1.0.0', 'gcl.yaml'), definition)
  }
  if (implementation !== null) {
    mkdirSync(join(base, 'demo-flex', '1.0.0'), { recursive: true })
    writeFileSync(join(base, 'demo-flex', '1.0.0', 'gcl.yaml'), implementation)
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'flex-sim-test-'))
  crateDir = join(tmp, 'crate')
  logDir = join(tmp, 'logs')
  workRoot = join(tmp, 'work')
  mkdirSync(crateDir, { recursive: true })
  mkdirSync(workRoot, { recursive: true })
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('findInstalledPolicy', () => {
  it('finds the implementation, and the definition it extends', async () => {
    writePolicy(crateDir)
    const found = await findInstalledPolicy(crateDir)
    assert.equal(found.implementation.name, 'demo-flex-v1-0')
    assert.equal(found.definition.name, 'demo-v1-0')
    assert.equal(found.definition.rel, join(GROUP, 'demo', '1.0.0', 'gcl.yaml'))
  })

  it('reports no installed policy', async () => {
    assert.match((await findInstalledPolicy(crateDir)).problem, /No installed policy/)
  })

  it('reports an implementation whose definition is not installed', async () => {
    writePolicy(crateDir, { definition: null })
    assert.match((await findInstalledPolicy(crateDir)).problem, /definition demo-v1-0 is not installed/)
  })

  it('reports more than one implementation', async () => {
    writePolicy(crateDir)
    const other = join(crateDir, 'target', 'wasm32-wasip1', 'release', GROUP, 'other-flex', '1.0.0')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'gcl.yaml'), IMPLEMENTATION.replace('demo-flex-v1-0', 'other-flex-v1-0'))
    assert.match((await findInstalledPolicy(crateDir)).problem, /More than one policy implementation/)
  })
})

describe('synthesizeConfig', () => {
  it('uses the defaults and the required properties, and leaves the rest out', () => {
    const spec = load(DEFINITION).spec
    assert.deepEqual(synthesizeConfig(spec), { config: { action: 'block', limit: 5 } })
  })

  it('gives an empty configuration to a definition with nothing required and no defaults', () => {
    assert.deepEqual(synthesizeConfig({ properties: { a: { type: 'string' } } }), { config: {} })
  })

  it('derives placeholders by type, honouring enum, const, minLength and nested required', () => {
    const spec = {
      required: ['s', 'short', 'sel', 'flag', 'list', 'nested', 'fixed', 'num'],
      properties: {
        s: { type: 'string', minLength: 12 },
        short: { type: 'string', format: 'dataweave' },
        sel: { type: 'string', enum: ['b', 'a'] },
        flag: { type: 'boolean' },
        list: { type: 'array', minItems: 2, items: { type: 'integer' } },
        nested: { type: 'object', required: ['k'], properties: { k: { type: 'string' }, other: { type: 'string' } } },
        fixed: { const: 'x' },
        num: { type: 'number', exclusiveMinimum: 1 },
      },
    }
    assert.deepEqual(synthesizeConfig(spec).config, {
      s: 'simulationxx',
      short: "#['simulation']",
      sel: 'b',
      flag: false,
      list: [0, 0],
      nested: { k: 'simulation' },
      fixed: 'x',
      num: 2,
    })
  })

  it('reads required as a flag on the property too', () => {
    assert.deepEqual(synthesizeConfig({ properties: { a: { type: 'string', required: true } } }), { config: { a: 'simulation' } })
  })

  it('cannot derive a service reference, and names where it is', () => {
    const spec = { required: ['upstream'], properties: { upstream: { type: 'string', format: 'service' } } }
    assert.deepEqual(synthesizeConfig(spec), { unsupported: ['upstream'] })
  })
})

describe('apiInstanceYaml', () => {
  it('puts the policy, with the derived configuration, in front of the mock upstream', () => {
    const doc = load(apiInstanceYaml({ policyName: 'demo-flex-v1-0', config: { action: 'block', limit: 5 }, upstream: 'http://host.docker.internal:4000' }))
    assert.equal(doc.kind, 'ApiInstance')
    assert.equal(doc.spec.address, 'http://0.0.0.0:8081')
    assert.equal(doc.spec.services.upstream.address, 'http://host.docker.internal:4000')
    assert.deepEqual(doc.spec.policies, [
      { policyRef: { name: 'demo-flex-v1-0', namespace: 'default' }, config: { action: 'block', limit: 5 } },
    ])
  })
})

describe('SIMULATION_REQUESTS', () => {
  it('is a fixed sequence of three requests', () => {
    assert.equal(SIMULATION_REQUESTS.length, 3)
    assert.ok(Object.isFrozen(SIMULATION_REQUESTS))
  })
})

describe('classifyGatewayLog', () => {
  it('finds nothing wrong in a healthy log, whatever the deprecation warnings', () => {
    assert.equal(classifyGatewayLog(HEALTHY_LOG), null)
    assert.equal(classifyGatewayLog(HEALTHY_LOG, { afterRequests: true }), null)
  })

  it('reports a rejected configuration with the gateway message', () => {
    const found = classifyGatewayLog(REJECTED_LOG)
    assert.equal(found.kind, 'config-rejected')
    assert.match(found.message, /invalid config: property 'limit': wrong type/)
  })

  it('reports a policy that failed to load, once per distinct line', () => {
    const found = classifyGatewayLog(`${LOAD_FAILED_LOG}${LOAD_FAILED_LOG}`)
    assert.equal(found.kind, 'load-failed')
    assert.match(found.message, /^Wasm VM failed Missing or unknown Proxy-Wasm ABI version/)
    assert.match(found.message, /Plugin demo-flex failed to load/)
    assert.equal(found.message.split('; ').length, 3)
  })

  it('prefers a rejected configuration over a load failure', () => {
    assert.equal(classifyGatewayLog(`${LOAD_FAILED_LOG}${REJECTED_LOG}`).kind, 'config-rejected')
  })

  it('reports a policy the agent refused when adding it, without the gateway id', () => {
    const log =
      HEALTHY_LOG +
      '[flex-gateway-agent][error] Gateway default/abc123: Adding Policy default/simulation-p1: ' +
      'invalid import["env"."proxy_call_foreign_function"] function: type index out of range\n'
    const found = classifyGatewayLog(log)
    assert.equal(found.kind, 'load-failed')
    assert.equal(found.message, 'invalid import["env"."proxy_call_foreign_function"] function: type index out of range')
  })

  it('does not mistake an informational Adding Policy line for a failure', () => {
    const log = `${HEALTHY_LOG}[flex-gateway-agent][info] Gateway default/abc123: Adding Policy default/simulation-p1\n`
    assert.equal(classifyGatewayLog(log), null)
  })

  it('reports any other agent error as a gateway error', () => {
    const found = classifyGatewayLog(`${HEALTHY_LOG}[flex-gateway-agent][error] something unexpected broke\n`)
    assert.equal(found.kind, 'gateway-error')
    assert.equal(found.message, 'something unexpected broke')
  })

  it('looks for a trap only after the requests', () => {
    const log = `${HEALTHY_LOG}[2026-12-18][1][error][wasm] thread panicked at src/lib.rs:10`
    assert.equal(classifyGatewayLog(log), null)
    assert.equal(classifyGatewayLog(log, { afterRequests: true }).kind, 'trap')
  })

  it('ignores terminal colour codes', () => {
    const log = `\u001b[31m[flex-gateway-agent][error] Processing commands errors: (bad)\u001b[0m`
    assert.equal(classifyGatewayLog(log).message, '(bad)')
  })
})

describe('gatewayExcerpt', () => {
  it('keeps the warning and error lines, without the deprecation notices', () => {
    const excerpt = gatewayExcerpt(REJECTED_LOG)
    assert.match(excerpt, /Processing commands errors/)
    assert.doesNotMatch(excerpt, /Deprecated field/)
    assert.doesNotMatch(excerpt, /add\/update listener/)
  })

  it('falls back to the tail of the log when there is no warning', () => {
    assert.match(gatewayExcerpt('line one\nline two'), /line two/)
  })
})

/** Fakes for everything outside the process. `logs` is what `docker logs` returns, per call. */
function fakes({ logs = [HEALTHY_LOG], registrationCode = 0, startCode = 0, running = 'true', answers, hits = 3 } = {}) {
  const calls = { run: [], docker: [], requests: [], closed: 0 }
  let logCall = 0
  return {
    calls,
    deps: {
      workRoot,
      readyTimeoutMs: 200,
      settleMs: 0,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      run: async (cmd, args, opts) => {
        calls.run.push({ cmd, args, opts })
        const mount = args.find((a) => a.endsWith(':/registration'))
        if (registrationCode === 0 && mount) writeFileSync(join(mount.slice(0, -':/registration'.length), 'registration.yaml'), 'not-a-real-registration\n')
        return { code: registrationCode, timedOut: false }
      },
      docker: async (args) => {
        calls.docker.push(args)
        switch (args[0]) {
          case 'run':
            return { code: startCode, stdout: 'abc\n', stderr: startCode ? 'Error response from daemon: boom\n' : '' }
          case 'logs': {
            const text = logs[Math.min(logCall, logs.length - 1)]
            logCall += 1
            return { code: 0, stdout: text, stderr: '' }
          }
          case 'inspect':
            return { code: 0, stdout: `${running}\n`, stderr: '' }
          case 'port':
            return { code: 0, stdout: '127.0.0.1:49153\n', stderr: '' }
          default:
            return { code: 0, stdout: '', stderr: '' }
        }
      },
      request: async (base, spec) => {
        calls.requests.push({ base, name: spec.name })
        return answers?.[calls.requests.length - 1] ?? { name: spec.name, status: 200 }
      },
      upstream: async () => ({ port: 4000, state: { hits }, close: async () => { calls.closed += 1 } }),
    },
  }
}

const check = (deps) => runFlexSimulationCheck({ crateDir, env: {}, logDir, deps })

describe('runFlexSimulationCheck', () => {
  it('passes a policy the gateway loads and answers', async () => {
    writePolicy(crateDir)
    const f = fakes()
    const result = await check(f.deps)
    assert.equal(result.status, 'pass')
    assert.match(result.message, /answered 3 requests \(200, 200, 200\)/)
    assert.deepEqual(f.calls.requests.map((r) => r.name), SIMULATION_REQUESTS.map((r) => r.name))
    assert.ok(f.calls.requests.every((r) => r.base === 'http://127.0.0.1:49153'))
  })

  it('mounts the policy read-only, passes no environment to the container, and removes it', async () => {
    writePolicy(crateDir)
    const f = fakes()
    await check({ ...f.deps, env: undefined })
    const start = f.calls.docker.find((a) => a[0] === 'run')
    assert.ok(start.some((a) => a.endsWith('/policy:ro')))
    assert.ok(start.some((a) => a.endsWith('/_dynamic:ro')))
    assert.ok(!start.includes('-e') && !start.includes('--env') && !start.includes('--env-file'))
    assert.ok(start.includes('127.0.0.1::8081'))
    assert.ok(f.calls.docker.some((a) => a[0] === 'rm' && a.includes('-f')))
    assert.equal(f.calls.closed, 1)
  })

  it('writes the derived configuration into the ApiInstance the gateway reads', async () => {
    writePolicy(crateDir)
    const f = fakes()
    let seen
    const docker = f.deps.docker
    f.deps.docker = async (args) => {
      if (args[0] === 'run') {
        const mount = args.find((a) => a.endsWith('/_dynamic:ro'))
        seen = load((await import('node:fs')).readFileSync(join(mount.split(':')[0], 'api.yaml'), 'utf8'))
        const policy = args.find((a) => a.endsWith('/policy:ro')).split(':')[0]
        assert.ok(existsSync(join(policy, GROUP, 'demo-flex', '1.0.0', 'gcl.yaml')))
        assert.ok(existsSync(join(policy, GROUP, 'demo', '1.0.0', 'gcl.yaml')))
      }
      return docker(args)
    }
    await check(f.deps)
    assert.equal(seen.spec.policies[0].policyRef.name, 'demo-flex-v1-0')
    assert.deepEqual(seen.spec.policies[0].config, { action: 'block', limit: 5 })
  })

  it('leaves no registration or work folder behind, for a pass or a failure', async () => {
    writePolicy(crateDir)
    for (const logs of [[HEALTHY_LOG], [REJECTED_LOG]]) {
      await check(fakes({ logs }).deps)
      assert.deepEqual(readdirSync(workRoot), [])
    }
  })

  it('fails with the gateway message when it rejects the configuration', async () => {
    writePolicy(crateDir)
    const result = await check(fakes({ logs: [HEALTHY_LOG, REJECTED_LOG] }).deps)
    assert.equal(result.status, 'fail')
    assert.match(result.message, /^Flex rejected the policy configuration: .*invalid config: property 'limit'/)
    assert.match(result.details.log_excerpt, /Processing commands errors/)
  })

  it('fails when the policy cannot load, without waiting for the listener', async () => {
    writePolicy(crateDir)
    const f = fakes({ logs: [LOAD_FAILED_LOG] })
    const result = await check(f.deps)
    assert.equal(result.status, 'fail')
    assert.match(result.message, /^Flex could not load the policy: Wasm VM failed/)
    assert.equal(f.calls.requests.length, 0)
  })

  it('fails when the gateway does not answer a request', async () => {
    writePolicy(crateDir)
    const answers = [{ name: 'a', status: 200 }, { name: 'POST / (JSON body)', error: 'ECONNREFUSED' }, { name: 'c', status: 200 }]
    const result = await check(fakes({ answers }).deps)
    assert.equal(result.status, 'fail')
    assert.match(result.message, /did not answer a request: POST \/ \(JSON body\) \(ECONNREFUSED\)/)
  })

  it('fails when the policy traps while handling the requests', async () => {
    writePolicy(crateDir)
    const trapped = `${HEALTHY_LOG}[2026-12-18][1][error][wasm] thread panicked at src/lib.rs:10`
    const result = await check(fakes({ logs: [HEALTHY_LOG, HEALTHY_LOG, trapped] }).deps)
    assert.equal(result.status, 'fail')
    assert.match(result.message, /^The policy trapped while handling a request/)
  })

  it('skips a policy whose configuration needs a service reference', async () => {
    writePolicy(crateDir, {
      definition: DEFINITION.replace('required: [limit]', 'required: [limit, svc]').replace(
        '  required:',
        '    svc:\n      type: string\n      format: service\n  required:',
      ),
    })
    const f = fakes()
    const result = await check(f.deps)
    assert.equal(result.status, 'skipped')
    assert.match(result.message, /svc needs a service reference/)
    assert.equal(f.calls.run.length, 0)
  })

  it('skips when nothing was installed', async () => {
    const result = await check(fakes().deps)
    assert.equal(result.status, 'skipped')
    assert.match(result.message, /No installed policy/)
  })

  it('reports an error, never a fail, when the registration cannot be made', async () => {
    writePolicy(crateDir)
    const result = await check(fakes({ registrationCode: 125 }).deps)
    assert.equal(result.status, 'error')
    assert.match(result.message, /could not create the Flex registration \(docker exit 125\)/)
  })

  it('reports an error when docker cannot start the container', async () => {
    writePolicy(crateDir)
    const result = await check(fakes({ startCode: 125 }).deps)
    assert.equal(result.status, 'error')
    assert.match(result.message, /Docker could not start the Flex container: Error response from daemon: boom/)
  })

  it('reports an error when the container stops before it is ready', async () => {
    writePolicy(crateDir)
    const result = await check(fakes({ logs: ['starting\n'], running: 'false' }).deps)
    assert.equal(result.status, 'error')
    assert.match(result.message, /container stopped before it was ready/)
  })

  it('reports an error when the gateway never becomes ready', async () => {
    writePolicy(crateDir)
    const f = fakes({ logs: ['starting\n'] })
    const result = await check({ ...f.deps, readyTimeoutMs: 40 })
    assert.equal(result.status, 'error')
    assert.match(result.message, /did not become ready/)
    assert.equal(f.calls.requests.length, 0)
  })

  it('keeps the gateway log for the artifact when the result is not a pass', async () => {
    writePolicy(crateDir)
    await check(fakes({ logs: [HEALTHY_LOG, REJECTED_LOG] }).deps)
    assert.ok(existsSync(join(logDir, 'tier2-flex-simulation-gateway.log')))
  })
})
