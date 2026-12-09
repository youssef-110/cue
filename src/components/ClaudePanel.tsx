// Connect Claude to Cue: the connector address, how to add it in each Claude app, and the connections
// this person made (with a way to cut one off). The server side is worker/index.ts (/mcp, /authorize).
import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Loader2, Plug, Unlink } from 'lucide-react'
import { toast } from 'sonner'
import { auth } from '../lib/sync'
import { Button, cx } from './ui'

type Grant = { id: string; client: string; createdAt: number }
export const MCP_URL = `${location.origin}/mcp`

async function grantsCall(body: Record<string, unknown>) {
  const token = await auth!.currentUser!.getIdToken()
  const res = await fetch('/api/claude', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, token }) })
  const j = (await res.json().catch(() => ({}))) as { grants?: Grant[]; error?: string }
  if (!res.ok) throw new Error(j.error ?? 'Cue did not answer. Try again.')
  return j
}

function CopyLine({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <div className="flex items-stretch overflow-hidden rounded-md border border-line-strong bg-panel">
      <code className="min-w-0 flex-1 truncate px-3 py-2 font-mono text-[13px]">{text}</code>
      <button
        type="button"
        aria-label={label}
        onClick={() => navigator.clipboard.writeText(text).then(() => (setDone(true), setTimeout(() => setDone(false), 1500)))}
        className="flex items-center gap-1.5 border-l border-line-strong px-3 text-[12.5px] font-medium text-muted hover:bg-hover hover:text-fg"
      >
        {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

const APPS = {
  web: {
    label: 'Claude app',
    steps: [
      <>Open Claude (claude.ai or the desktop app) and go to <b>Settings → Connectors</b>.</>,
      <>Choose <b>Add custom connector</b>, name it <b>Cue</b> and paste the address above.</>,
      <>Click <b>Connect</b>. Cue opens and asks you to allow it; you sign in here if you are not already.</>,
      <>In a chat, turn Cue on from the tools menu and ask, for example, “what is on my plate this week?”</>,
    ],
  },
  code: {
    label: 'Claude Code',
    steps: [
      <>In a terminal, run the command below once.</>,
      <>Start <b>claude</b>, type <b>/mcp</b>, pick <b>cue</b> and choose to authenticate. Cue opens in your browser; allow it.</>,
    ],
  },
} as const

/** The profile's Claude section. */
export function ClaudePanel() {
  const [tab, setTab] = useState<keyof typeof APPS>('web')
  const [grants, setGrants] = useState<Grant[] | null>(null)
  const [busy, setBusy] = useState('')
  const load = useCallback(() => grantsCall({ op: 'list' }).then((j) => setGrants(j.grants ?? []), () => setGrants([])), [])
  useEffect(() => void load(), [load])
  const revoke = async (g: Grant) => {
    setBusy(g.id)
    try {
      await grantsCall({ op: 'revoke', id: g.id })
      toast(`${g.client} can no longer reach Cue`)
      await load()
    } catch (e) {
      toast.error((e as Error).message)
    }
    setBusy('')
  }

  return (
    <section aria-labelledby="claude-h" className="overflow-hidden rounded-lg border border-line">
      <header className="flex items-center gap-2 border-b border-line bg-panel-2 px-4 py-2.5">
        <Plug className="size-4 text-muted" />
        <h3 id="claude-h" className="caps text-[14px] font-bold tracking-[0.1em]">
          Claude
        </h3>
        {!!grants?.length && (
          <span className="ml-auto flex items-center gap-1 rounded-sm bg-ink px-1.5 py-0.5 font-mono text-[11px] font-semibold text-on-ink dark:bg-signal dark:text-on-signal">
            <Check className="size-3" /> CONNECTED
          </span>
        )}
      </header>
      <div className="space-y-3 p-4">
        <p className="text-[13.5px] text-muted">
          Ask Claude about your boards, or have it add and update items for you. It acts as you: it sees only the boards you see, and the board log shows its changes under your name.
        </p>
        <CopyLine text={MCP_URL} label="Copy the connector address" />
        <div role="tablist" aria-label="Which Claude" className="flex gap-1">
          {(Object.keys(APPS) as (keyof typeof APPS)[]).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={cx('rounded-md px-2.5 py-1 text-[13px] font-medium', tab === k ? 'bg-ink text-on-ink dark:bg-signal dark:text-on-signal' : 'text-muted hover:bg-hover hover:text-fg')}
            >
              {APPS[k].label}
            </button>
          ))}
        </div>
        <ol className="list-decimal space-y-1.5 pl-5 text-[13.5px] marker:font-mono marker:text-faint">
          {APPS[tab].steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        {tab === 'code' && <CopyLine text={`claude mcp add --transport http cue ${MCP_URL}`} label="Copy the command" />}
        {grants === null ? (
          <p className="flex items-center gap-2 text-[13px] text-faint">
            <Loader2 className="size-3.5 animate-spin" /> Checking your connections
          </p>
        ) : grants.length ? (
          <ul className="divide-y divide-line rounded-md border border-line">
            {grants.map((g) => (
              <li key={g.id} className="flex items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium">{g.client}</span>
                  <span className="font-mono text-[11.5px] text-faint">connected {new Date(g.createdAt * (g.createdAt < 1e12 ? 1000 : 1)).toLocaleDateString()}</span>
                </span>
                <Button type="button" variant="ghost" disabled={busy === g.id} onClick={() => revoke(g)}>
                  {busy === g.id ? <Loader2 className="animate-spin" /> : <Unlink />} Disconnect
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  )
}
