import { Component, type ErrorInfo, type ReactNode } from 'react'
import { navigate } from '../lib/store'
import { Button } from './ui'

type Props = { children: ReactNode; onCrash?: (e: Error) => void }

/**
 * Catches a crash while drawing part of the app, so one bad record shows a notice there
 * instead of a blank page. (A blank page gets reloaded over and over, and every reload
 * spends the daily database read quota.) With onCrash, it calls that and draws nothing.
 */
export class Guard extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Cue: part of the page crashed', error, info.componentStack)
    this.props.onCrash?.(error)
  }
  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.onCrash) return null
    return (
      <div role="alert" className="m-6 max-w-xl self-start rounded-lg border-2 border-fg bg-panel p-5">
        <p className="caps text-[15px] font-bold tracking-[0.1em] text-fg">This page could not be shown</p>
        <p className="mt-1.5 text-[13.5px] text-muted">Something in its data is not in the shape Cue expects. The rest of Cue still works. Reloading will not fix it; tell your admin what it says below.</p>
        <p className="mt-3 break-words rounded-md bg-hover px-2.5 py-2 font-mono text-[12px] text-fg">{error.message}</p>
        <div className="mt-4 flex gap-2">
          <Button variant="primary" onClick={() => (this.setState({ error: null }), navigate({ page: 'home' }))}>
            Back to Home
          </Button>
          <Button variant="outline" onClick={() => this.setState({ error: null })}>
            Try again
          </Button>
        </div>
      </div>
    )
  }
}
