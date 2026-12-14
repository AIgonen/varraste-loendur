import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

// Exercise the real YOLO wrapper without downloading a model, using a GPU, or
// starting a browser. Each harness gets its own module-level session state.
const sourceUrl = new URL('../src/lib/yolo.ts', import.meta.url)
const source = (await readFile(sourceUrl, 'utf8'))
  .replaceAll('import.meta.env.BASE_URL', JSON.stringify('/app/'))
const { outputText } = ts.transpileModule(source, {
  fileName: 'yolo.ts',
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

const size = 1024
const pixels = new Uint8ClampedArray(size * size * 4)
pixels.set([255, 128, 64, 255])
const image = { width: 640, height: 480 }

function outputTensor({ dims = [1, 5, 1], data = [100, 80, 20, 10, 0.8], type = 'float32' } = {}) {
  return {
    dims,
    type,
    data: new Float32Array(data),
    disposals: 0,
    dispose() { this.disposals++ },
  }
}

function harness({ gpu = false, gpuDevice = gpu, output = { output0: outputTensor() }, run, create } = {}) {
  const calls = { creates: [], inputs: [], draws: [], releases: 0, events: [], warnings: [] }
  const runtimeSession = {
    async run(feeds) {
      calls.events.push('run')
      return run ? run(feeds) : output
    },
    async release() {
      calls.releases++
      calls.events.push('release')
    },
  }
  class InputTensor {
    constructor(type, data, dims) {
      Object.assign(this, { type, data, dims, disposals: 0 })
      calls.inputs.push(this)
    }
    dispose() { this.disposals++ }
  }
  const ort = {
    // A visible adapter must not override a deliberately selected WASM mode.
    env: { wasm: {}, webgpu: gpuDevice ? { device: {} } : {} },
    Tensor: InputTensor,
    InferenceSession: {
      async create(url, options) {
        const providers = Array.from(options.executionProviders)
        calls.creates.push({ url, providers })
        calls.events.push(`create:${providers.join(',')}`)
        return create ? create({ url, providers, runtimeSession }) : runtimeSession
      },
    },
  }
  const module = { exports: {} }
  const context = vm.createContext({
    module,
    exports: module.exports,
    require(name) {
      assert.equal(name, './contrast')
      return { clahe() { throw new Error('These tests use the unmodified RGB input path') } }
    },
    ort,
    URL,
    Float32Array,
    Uint8ClampedArray,
    location: { href: 'https://test.invalid/app/' },
    navigator: { hardwareConcurrency: 8, ...(gpu ? { gpu: {} } : {}) },
    self: { crossOriginIsolated: false },
    performance: { now: () => performance.now() },
    console: { warn: (...args) => calls.warnings.push(args) },
  })
  new vm.Script(outputText, { filename: sourceUrl.pathname }).runInContext(context)
  const view = { data: pixels, width: size, height: size }
  const ctx = {
    fillStyle: '',
    fillRect() {},
    drawImage(...args) { calls.draws.push(args) },
    getImageData() { return view },
  }
  const canvas = {
    width: size,
    height: size,
    getContext(kind) { assert.equal(kind, '2d'); return ctx },
  }
  return { api: module.exports, calls, canvas, ort, view }
}

function closeTo(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} should be close to ${expected}`)
}

test('explicit WASM mode never requests WebGPU, even when a GPU adapter is present', async () => {
  const h = harness({ gpu: true })
  assert.equal(await h.api.loadModel('/model.onnx', 'wasm'), 'wasm')
  assert.deepEqual(h.calls.creates, [{ url: '/model.onnx', providers: ['wasm'] }])
  assert.equal(h.ort.env.wasm.numThreads, 1)
  assert.equal(h.ort.env.wasm.wasmPaths, 'https://test.invalid/app/ort/')
})

test('auto mode uses a GPU-capable path when available and reports that configured path', async () => {
  const h = harness({ gpu: true })
  assert.equal(await h.api.loadModel('/model.onnx'), 'webgpu')
  assert.equal(h.calls.creates.length, 1)
  assert.equal(h.calls.creates[0].providers[0], 'webgpu')
  const result = await h.api.infer(image, h.canvas)
  assert.equal(result.diagnostics.backend, 'webgpu')
})

test('a WebGPU session creation error retries with a WASM-only session', async () => {
  const h = harness({
    gpu: true,
    create({ providers, runtimeSession }) {
      if (providers.includes('webgpu')) throw new Error('GPU adapter initialization failed')
      return runtimeSession
    },
  })
  assert.equal(await h.api.loadModel('/model.onnx'), 'wasm')
  assert.equal(h.calls.creates.length, 2)
  assert.equal(h.calls.creates[0].providers[0], 'webgpu')
  assert.deepEqual(h.calls.creates[1].providers, ['wasm'])
  const result = await h.api.infer(image, h.canvas)
  assert.equal(result.diagnostics.backend, 'wasm')
})

test('a session created after ORT silently drops WebGPU is reported as WASM', async () => {
  const h = harness({ gpu: true, gpuDevice: false })
  assert.equal(await h.api.loadModel('/model.onnx'), 'wasm')
  assert.deepEqual(h.calls.creates[0].providers, ['webgpu', 'wasm'])
  const result = await h.api.infer(image, h.canvas)
  assert.equal(result.diagnostics.backend, 'wasm')
})

test('a compatibility request after an in-flight automatic load becomes the active session', async () => {
  let start, release
  const gpuStarted = new Promise(resolve => { start = resolve })
  const gpuWait = new Promise(resolve => { release = resolve })
  const h = harness({
    gpu: true,
    async create({ providers, runtimeSession }) {
      if (providers.includes('webgpu')) { start(); await gpuWait }
      return runtimeSession
    },
  })
  const automatic = h.api.loadModel('/model.onnx')
  await gpuStarted
  const compatible = h.api.loadModel('/model.onnx', 'wasm')
  const nextRun = h.api.infer(image, h.canvas)
  release()
  assert.equal(await automatic, 'webgpu')
  assert.equal(await compatible, 'wasm')
  assert.equal((await nextRun).diagnostics.backend, 'wasm')
  assert.deepEqual(h.calls.events, ['create:webgpu,wasm', 'release', 'create:wasm', 'run'])
})

test('an active run finishes before a replacement releases its session', async () => {
  let start, complete
  const running = new Promise(resolve => { start = resolve })
  const result = new Promise(resolve => { complete = resolve })
  const h = harness({ gpu: true, run() { start(); return result } })
  await h.api.loadModel('/model.onnx')
  const first = h.api.infer(image, h.canvas)
  await running
  const compatible = h.api.loadModel('/model.onnx', 'wasm')
  await Promise.resolve()
  const releasesDuringRun = h.calls.releases
  complete({ output0: outputTensor() })
  assert.equal((await first).diagnostics.backend, 'webgpu')
  assert.equal(await compatible, 'wasm')
  assert.equal(releasesDuringRun, 0)
  assert.deepEqual(h.calls.events, ['create:webgpu,wasm', 'run', 'release', 'create:wasm'])
})

test('auto mode without navigator.gpu creates only a WASM session', async () => {
  const h = harness()
  assert.equal(await h.api.loadModel('/model.onnx'), 'wasm')
  assert.deepEqual(h.calls.creates[0].providers, ['wasm'])
})

test('reloading releases the old session before creating its replacement', async () => {
  const h = harness({ gpu: true })
  await h.api.loadModel('/first.onnx')
  await h.api.loadModel('/second.onnx', 'wasm')
  assert.equal(h.calls.releases, 1)
  assert.equal(h.calls.events[1], 'release')
  assert.equal(h.calls.events[2], 'create:wasm')
})

test('a failed replacement cannot silently reuse the released model', async () => {
  const h = harness({
    create({ url, runtimeSession }) {
      if (url === '/broken.onnx') throw new Error('Model download failed')
      return runtimeSession
    },
  })
  await h.api.loadModel('/working.onnx', 'wasm')
  await assert.rejects(h.api.loadModel('/broken.onnx', 'wasm'), /Model download failed/)
  assert.equal(h.calls.releases, 1)
  await assert.rejects(h.api.infer(image, h.canvas), /mudel laadimata/)
  assert.equal(h.calls.inputs.length, 0)
})

test('RGB input and channel-major multi-class output produce correct boxes and diagnostics', async () => {
  const output = outputTensor({
    dims: [1, 6, 3],
    data: [
      100, 200, 300, // centre x
      80, 160, 240, // centre y
      20, 40, 60, // width
      10, 20, 30, // height
      0.1, 0.8, 0.01, // class 0 scores
      0.7, 0.2, 0.04, // class 1 scores
    ],
  })
  const auxiliary = outputTensor()
  const h = harness({ output: { output0: output, auxiliary, sameOutputAlias: output } })
  await h.api.loadModel('/model.onnx', 'wasm')
  const result = await h.api.infer(image, h.canvas)
  assert.deepEqual(Array.from(result.cands, ({ id, x1, y1, x2, y2 }) => ({ id, x1, y1, x2, y2 })), [
    { id: 1, x1: 180, y1: 150, x2: 220, y2: 170 },
    { id: 0, x1: 90, y1: 75, x2: 110, y2: 85 },
  ])
  closeTo(result.cands[0].s, 0.8)
  closeTo(result.cands[1].s, 0.7)
  assert.deepEqual(Array.from(result.diagnostics.outputShape), [1, 6, 3])
  assert.equal(result.diagnostics.backend, 'wasm')
  assert.equal(result.diagnostics.candidates, 2)
  closeTo(result.diagnostics.maxScore, 0.8)
  assert.equal(result.view, h.view)
  assert.ok(Number.isFinite(result.ms) && result.ms >= 0)
  assert.deepEqual(h.calls.draws[0], [image, 0, 128, 1024, 768])
  assert.equal(h.calls.inputs.length, 1)
  const input = h.calls.inputs[0]
  assert.equal(input.type, 'float32')
  assert.deepEqual(Array.from(input.dims), [1, 3, 1024, 1024])
  assert.equal(input.data.length, 3 * size * size)
  closeTo(input.data[0], 1)
  closeTo(input.data[size * size], 128 / 255)
  closeTo(input.data[2 * size * size], 64 / 255)
  assert.equal(input.disposals, 1)
  assert.equal(output.disposals, 1, 'aliased output tensors must only be disposed once')
  assert.equal(auxiliary.disposals, 1)
})

test('finite low-confidence predictions remain a legitimate zero, with useful diagnostics', async () => {
  const output = outputTensor({ dims: [1, 5, 2], data: [100, 200, 80, 160, 20, 40, 10, 20, 0.01, 0.04] })
  const h = harness({ output: { output0: output } })
  await h.api.loadModel('/model.onnx', 'wasm')
  const result = await h.api.infer(image, h.canvas)
  assert.equal(result.cands.length, 0)
  assert.equal(h.api.select(result.cands, h.api.defaultTune(0.25)).length, 0)
  assert.equal(result.diagnostics.candidates, 0)
  closeTo(result.diagnostics.maxScore, 0.04)
  assert.equal(output.disposals, 1)
  assert.equal(h.calls.inputs[0].disposals, 1)
})

test('a runtime rejection propagates instead of becoming a count of zero', async () => {
  const failure = new Error('GPU device lost during inference')
  const h = harness({ run() { throw failure } })
  await h.api.loadModel('/model.onnx', 'wasm')
  await assert.rejects(h.api.infer(image, h.canvas), error => error === failure)
  assert.equal(h.calls.inputs[0].disposals, 1)
})

test('missing output0 is rejected while any returned tensors are released', async () => {
  const otherOutput = outputTensor()
  const h = harness({ output: { differentName: otherOutput } })
  await h.api.loadModel('/model.onnx', 'wasm')
  await assert.rejects(h.api.infer(image, h.canvas), /väljund.*kujuga/i)
  assert.equal(h.calls.inputs[0].disposals, 1)
  assert.equal(otherOutput.disposals, 1)
})

test('malformed output shapes, lengths, and types fail explicitly', async t => {
  const cases = [
    ['rank two', { dims: [1, 5] }],
    ['unexpected batch', { dims: [2, 5, 1] }],
    ['no class channel', { dims: [1, 4, 1], data: [100, 80, 20, 10] }],
    ['no prediction dimension', { dims: [1, 5, 0], data: [] }],
    ['fractional dimension', { dims: [1, 5, 1.5] }],
    ['truncated buffer', { dims: [1, 5, 2], data: [100, 80, 20, 10, 0.8] }],
    ['wrong tensor type', { type: 'float16' }],
  ]
  for (const [name, options] of cases) {
    await t.test(name, async () => {
      const output = outputTensor(options)
      const h = harness({ output: { output0: output } })
      await h.api.loadModel('/model.onnx', 'wasm')
      await assert.rejects(h.api.infer(image, h.canvas), /väljund.*(kujuga|puudulik)/i)
      assert.equal(output.disposals, 1)
      assert.equal(h.calls.inputs[0].disposals, 1)
    })
  }
})

test('NaN and infinities in scores or coordinates cannot be reported as a successful zero', async t => {
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const [field, index] of [['score', 4], ['coordinate', 0]]) {
      await t.test(`${field}: ${String(value)}`, async () => {
        const data = [100, 80, 20, 10, 0.8]
        data[index] = value
        const output = outputTensor({ data })
        const h = harness({ output: { output0: output } })
        await h.api.loadModel('/model.onnx', 'wasm')
        await assert.rejects(h.api.infer(image, h.canvas), /vigased arvud/i)
        assert.equal(output.disposals, 1)
        assert.equal(h.calls.inputs[0].disposals, 1)
      })
    }
  }
})

test('non-positive dimensions of a retained detection are rejected', async t => {
  for (const [name, data] of [
    ['zero width', [100, 80, 0, 10, 0.8]],
    ['negative height', [100, 80, 20, -1, 0.8]],
  ]) {
    await t.test(name, async () => {
      const output = outputTensor({ data })
      const h = harness({ output: { output0: output } })
      await h.api.loadModel('/model.onnx', 'wasm')
      await assert.rejects(h.api.infer(image, h.canvas), /vigase piirdekasti/i)
      assert.equal(output.disposals, 1)
      assert.equal(h.calls.inputs[0].disposals, 1)
    })
  }
})
