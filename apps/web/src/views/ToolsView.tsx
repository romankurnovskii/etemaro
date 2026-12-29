import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { CopyButton } from '../components/CopyButton'
import { Button, Field } from '../components/ui'
import { fetchJson } from '../lib/api'
import { enumOptionValue, enumValueFromOption, UNSET_ENUM } from '../lib/enumSelect'
import type { JsonSchema, ToolDescriptor } from '../lib/ipc'
import { useUiStore } from '../stores/uiStore'

interface Props {
  catalog: ToolDescriptor[]
  initialToolName?: string | null
}

/** Thrown when a JSON-typed field cannot be parsed; surfaced next to the field. */
class FieldError extends Error {}

function normalizeArgs(tool: ToolDescriptor, raw: Record<string, unknown>): Record<string, unknown> {
  const props = tool.parameters?.properties ?? {}
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(raw)) {
    const schema = props[name]
    if (value === undefined || value === null || value === '') continue
    const type = schema?.type ?? 'string'
    if (type === 'number' || type === 'integer') out[name] = Number(value)
    else if (type === 'array' && typeof value === 'string') {
      const parts = value
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
      out[name] = schema?.items?.type === 'number' || schema?.items?.type === 'integer' ? parts.map(Number) : parts
    } else if (type === 'object' && typeof value === 'string') {
      try {
        out[name] = JSON.parse(value)
      } catch {
        throw new FieldError(`${name}: not valid JSON`)
      }
    } else out[name] = value
  }
  return out
}

export function ToolsView({ catalog, initialToolName }: Props) {
  const token = useUiStore((s) => s.token)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<string | null>(initialToolName ?? null)
  const [args, setArgs] = useState<Record<string, unknown>>({})
  const [confirm, setConfirm] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  // Each tool gets a fresh form: args from one tool must never leak into another.
  const selectTool = (name: string) => {
    setActive(name)
    setArgs({})
    setConfirm(false)
    setResult(null)
    setFormError(null)
  }

  useEffect(() => {
    if (initialToolName) {
      setActive(initialToolName)
      setArgs({})
      setConfirm(false)
      setResult(null)
      setFormError(null)
    }
  }, [initialToolName])

  const tool = useMemo(() => catalog.find((t) => t.name === active) ?? null, [catalog, active])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q))
  }, [catalog, query])

  const run = async () => {
    if (!tool) return
    setPending(true)
    setResult(null)
    setFormError(null)
    try {
      const body = { name: tool.name, args: normalizeArgs(tool, args), confirm }
      const res = await fetchJson<unknown>('/api/tool', token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      setResult(JSON.stringify(res, null, 2))
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="tool-layout">
      <section className="card">
        <h2>Tools ({catalog.length})</h2>
        <input value={query} placeholder="Search tools" onChange={(e) => setQuery(e.target.value)} />
        <div className="tool-list mt">
          {filtered.map((t) => (
            <button
              type="button"
              key={t.name}
              className={`tool-item${active === t.name ? ' active' : ''}`}
              onClick={() => selectTool(t.name)}
            >
              <div className="name">
                {t.name}{' '}
                <span className={`badge ${t.isWrite ? 'badge-write' : 'badge-read'}`}>
                  {t.isWrite ? 'write' : 'read'}
                </span>
                {t.isProtected && !t.isWrite ? <span className="badge badge-write">protected</span> : null}
              </div>
              <div className="desc">{t.description}</div>
            </button>
          ))}
        </div>
      </section>
      <section className="card">
        {!tool ? (
          <p className="muted">Select a tool on the left to see its parameters and run it.</p>
        ) : (
          <>
            <h2>{tool.name}</h2>
            <p className="muted small">{tool.description}</p>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void run()
              }}
            >
              {Object.entries(tool.parameters?.properties ?? {}).map(([name, schema]) => (
                <ToolField
                  key={name}
                  name={name}
                  schema={schema}
                  required={(tool.parameters.required ?? []).includes(name)}
                  value={args[name]}
                  onChange={(v) => setArgs((prev) => ({ ...prev, [name]: v }))}
                />
              ))}
              {tool.isProtected ? (
                <label className="field">
                  <span className="warn">
                    <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> I
                    understand and want to run it
                  </span>
                </label>
              ) : null}
              <Button type="submit" variant="primary" disabled={pending || (tool.isProtected && !confirm)}>
                {pending ? 'Running…' : 'Run tool'}
              </Button>
            </form>
            {formError ? (
              <p className="msg msg-error mt" role="alert">
                {formError}
              </p>
            ) : null}
            {result ? (
              <div className="result-wrap mt">
                <div className="result-head">
                  <span className="field-label">Output</span>
                  <CopyButton text={result} />
                </div>
                <pre className="result">{result}</pre>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  )
}

function ToolField({
  name,
  schema,
  required,
  value,
  onChange,
}: {
  name: string
  schema: JsonSchema
  required: boolean
  value: unknown
  onChange: (v: unknown) => void
}) {
  const type = schema.type ?? 'string'
  const inputId = `tool-field-${name}`
  let input: ReactNode
  if (Array.isArray(schema.enum)) {
    const options = schema.enum
    input = (
      <select
        id={inputId}
        required={required}
        value={enumOptionValue(options, value)}
        onChange={(e) => onChange(enumValueFromOption(options, e.target.value))}
      >
        <option value={UNSET_ENUM}>{required ? 'Select…' : '— unset —'}</option>
        {options.map((v, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: enum order is fixed by the tool schema and the index is the option value
          <option key={i} value={String(i)}>
            {String(v)}
          </option>
        ))}
      </select>
    )
  } else if (type === 'boolean') {
    input = <input id={inputId} type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
  } else if (type === 'number' || type === 'integer') {
    input = (
      <input
        id={inputId}
        type="number"
        step="any"
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      />
    )
  } else if (type === 'array') {
    input = (
      <input
        id={inputId}
        value={Array.isArray(value) ? value.join(', ') : String(value ?? '')}
        placeholder="comma-separated"
        onChange={(e) => onChange(e.target.value)}
      />
    )
  } else if (type === 'object') {
    input = (
      <textarea
        id={inputId}
        value={typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  } else {
    input = <input id={inputId} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
  }

  return (
    <Field label={name} htmlFor={inputId} required={required} hint={schema.description}>
      {input}
    </Field>
  )
}
