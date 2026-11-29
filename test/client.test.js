import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('client: DSH module factory loads and registers sidebar + main panel', () => {
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let factory
  const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
  const React = {
    createElement: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
  }
  const document = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '' }),
    head: { appendChild: () => {} },
  }
  const sandbox = {
    window,
    document,
    navigator: { language: 'zh' },
    console,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async () => ({ ok: false, text: async () => '' }),
    Symbol, Object, Array, String, Number, Boolean, Math, Date, JSON, Promise, Set, Map, Error,
  }
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client.js' })
  assert.ok(factory, 'module factory should be captured')
  const mod = factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected module: ' + name)
  })
  assert.equal(mod.name, 'dsh-plugin-companion-memory')
  assert.equal(typeof mod.apply, 'function')
  const names = []
  const ctx = {
    slots: {
      register: (entry) => { names.push(entry.name); return () => {} },
      inject: (_name, fn) => fn(),
    },
    effect: (fn) => fn(),
    layout: { selectPanel: () => {} },
  }
  mod.apply(ctx)
  assert.ok(names.includes('main'))
  assert.ok(names.includes('sidebar.panellist'))
})
