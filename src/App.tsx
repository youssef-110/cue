import { Suspense, lazy, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Toaster, toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { checkDateAutomations, init, openItem, setNotifyHook, setPalette, setTheme, undo, useStore } from './lib/store'
import { onAuthStateChanged, signOut } from 'firebase/auth'
import { auth, localAdapter } from './lib/sync'
import { openCloud } from './lib/cloud'
import { emailNotifications } from './lib/team'
import { pauseWhenAway } from './lib/away'
import { liveBuild, reloadWhenStale } from './lib/fresh'
import { Sidebar } from './components/Sidebar'
import { ItemPanel } from './components/ItemPanel'
import { CommandPalette } from './components/CommandPalette'
import { ChangePassword, ClaimWorkspace, ConnectConsent, NotOnTeam, Onboarding, SignIn, Splash } from './pages/Auth'
import { BoardPage } from './pages/BoardPage'
import { MyWork } from './pages/MyWork'
import { Inbox } from './pages/Inbox'
import { Home } from './pages/Home'
import { ArchivePage } from './pages/ArchivePage'
import { DocPage } from './pages/DocPage'
import { HelpPage } from './pages/Help'
import { Tour } from './components/Tour'
import { Guard } from './components/Guard'
import { ROLE_LABEL } from './components/Roles'
// recharts-heavy, loaded on demand
const Dashboards = lazy(() => import('./pages/Dashboards').then((m) => ({ default: m.Dashboards })))
const Kpis = lazy(() => import('./pages/Kpis').then((m) => ({ default: m.Kpis })))
const CalendarPage = lazy(() => import('./pages/Calendar').then((m) => ({ default: m.CalendarPage })))

const LOCAL_ME = 'tideline:me'

export default function App() {
  const { ready, theme, meId, route } = useStore(useShallow((s) => ({ ready: s.ready, theme: s.theme, meId: s.meId, route: s.route })))
  const hasProfile = useStore((s) => !!s.user[s.meId])
  const openItemId = useStore((s) => s.openItemId)
  const [session, setSession] = useState<'loading' | 'out' | 'password' | 'claim' | 'denied' | 'in'>(auth ? 'loading' : 'in')

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
  }, [theme])

  // tabs open for days pick up new builds (sync fixes only help once every tab runs them)
  useEffect(() => (import.meta.env.PROD ? reloadWhenStale(import.meta.env.VITE_BUILD, liveBuild, () => location.reload()) : undefined), [])

  // connect storage: local mode, or Firebase sign-in -> team check -> live sync
  useEffect(() => {
    if (!auth) {
      init(localAdapter(), localStorage.getItem(LOCAL_ME) ?? '')
      return
    }
    let unwatch = () => {}
    const off = onAuthStateChanged(auth, async (u) => {
      unwatch()
      if (!u) return setSession('out')
      const report = (msg: string) => window.dispatchEvent(new CustomEvent('tideline:sync-error', { detail: msg }))
      const cloud = openCloud((fresh) => u.getIdToken(fresh), report)
      unwatch = () => cloud.close()
      try {
        const hello = await cloud.hello
        if (!hello.me) return setSession(hello.setup ? 'denied' : 'claim')
        if (hello.me.mustChangePassword) return setSession('password')
        useStore.setState({ isAdmin: hello.me.role === 'admin', role: hello.me.role })
        if (!useStore.getState().ready) await init(cloud.adapter(), u.uid)
        setNotifyHook((ids) => void emailNotifications(ids).catch(() => undefined)) // best effort: in-app inbox is the source of truth
        setSession('in')
        // nobody looking: drop the connection, and catch up on return
        const away = pauseWhenAway({ pause: () => cloud.pause(), resume: () => cloud.resume() })
        // role changes by an admin apply live; removal signs this person out
        const watch = cloud.onMe((m) => {
          if (!m) return void signOut(auth!).then(() => location.reload())
          if (m.role === useStore.getState().role) return
          // admins load every board; others only boards shared with them, so a switch needs a fresh load
          if ((m.role === 'admin') !== useStore.getState().isAdmin) return location.reload()
          useStore.setState({ isAdmin: m.role === 'admin', role: m.role })
          toast(`Your role is now ${ROLE_LABEL[m.role]}`)
        })
        unwatch = () => (away(), watch(), cloud.close())
      } catch (e) {
        toast.error('Could not load your team data: ' + (e as Error).message)
      }
    })
    return () => (unwatch(), off())
  }, [])

  useEffect(() => {
    if (!ready) return
    checkDateAutomations()
    const t = setInterval(checkDateAutomations, 60 * 60 * 1000)
    const onErr = (e: Event) => toast.error('Sync problem: ' + (e as CustomEvent).detail)
    addEventListener('tideline:sync-error', onErr)
    return () => (clearInterval(t), removeEventListener('tideline:sync-error', onErr))
  }, [ready])

  // global shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement).tagName) || (e.target as HTMLElement).isContentEditable
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault()
        undo()
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette(!useStore.getState().paletteOpen)
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape') openItem(null)
      // the calendar uses D for its day view
      if (e.key.toLowerCase() === 'd' && useStore.getState().route.page !== 'calendar') setTheme(useStore.getState().theme === 'dark' ? 'light' : 'dark')
      if (e.key === '/') {
        e.preventDefault()
        document.querySelector<HTMLInputElement>('[data-board-search]')?.focus()
      }
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault()
        window.dispatchEvent(new Event('tideline:new-item'))
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  let body
  if (session === 'loading' || (session === 'in' && !ready)) body = <Splash />
  else if (session === 'out') body = <SignIn />
  else if (session === 'password') body = <ChangePassword />
  else if (session === 'claim') body = <ClaimWorkspace />
  else if (session === 'denied') body = <NotOnTeam />
  else if (session === 'in' && location.hash.startsWith('#/connect?')) body = <ConnectConsent />
  else if (!meId || !hasProfile) body = <Onboarding localKey={LOCAL_ME} />
  else
    body = (
      <div className="flex h-full overflow-hidden">
        <Sidebar />
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          <AnimatePresence mode="wait">
            <motion.div
              key={route.page === 'board' ? route.boardId : route.page === 'doc' ? route.id : route.page}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, transition: { duration: 0.08 } }}
              transition={{ duration: 0.16, ease: [0.2, 0.7, 0.2, 1] }}
              className="flex min-h-0 flex-1 flex-col"
            >
              <Guard>
              {route.page === 'board' ? (
                <BoardPage boardId={route.boardId} viewId={route.viewId} />
              ) : route.page === 'my-work' ? (
                <MyWork />
              ) : route.page === 'inbox' ? (
                <Inbox />
              ) : route.page === 'archive' ? (
                <ArchivePage />
              ) : route.page === 'help' ? (
                <HelpPage />
              ) : route.page === 'doc' ? (
                <DocPage id={route.id} />
              ) : route.page === 'dashboards' ? (
                <Suspense fallback={<div className="flex-1 animate-pulse bg-panel-2/40" />}>
                  <Dashboards id={route.id} />
                </Suspense>
              ) : route.page === 'calendar' ? (
                <Suspense fallback={<div className="flex-1 animate-pulse bg-panel-2/40" />}>
                  <CalendarPage />
                </Suspense>
              ) : route.page === 'kpis' ? (
                <Suspense fallback={<div className="flex-1 animate-pulse bg-panel-2/40" />}>
                  <Kpis id={route.id} />
                </Suspense>
              ) : (
                <Home />
              )}
              </Guard>
            </motion.div>
          </AnimatePresence>
        </main>
        <Guard key={openItemId ?? ''} onCrash={(e) => (toast.error('Could not open this item: ' + e.message), openItem(null))}>
          <ItemPanel />
        </Guard>
        <CommandPalette />
        <Tour />
      </div>
    )

  return (
    <>
      <Guard>{body}</Guard>
      <Toaster
        theme={theme}
        position="bottom-right"
        toastOptions={{
          className: '!rounded-lg !border !border-line-strong !bg-panel !font-sans !text-[13.5px] !text-fg !shadow-pop',
          classNames: { error: '!border-alert [&_[data-icon]]:!text-alert', success: '[&_[data-icon]]:!text-fg', description: '!text-muted' },
        }}
      />
    </>
  )
}

