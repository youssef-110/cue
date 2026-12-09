import { Command } from 'cmdk'
import { AnimatePresence, motion } from 'motion/react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Archive, CalendarDays, LifeBuoy, Briefcase, House, Inbox, LayoutDashboard, Moon, Plus, Search, Sun, Table2, Target } from 'lucide-react'
import { addItem, isLive, liveGroups, navigate, openItem, setPalette, setTheme, useCanEdit, useStore, visibleItem } from '../lib/store'
import { useFavorites } from '../lib/favorites'
import { TemplateModal } from './TemplateModal'
import { Kbd } from './ui'

const itemCls =
  'flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-[14px] text-fg data-[selected=true]:bg-accent-soft data-[selected=true]:shadow-[inset_0_0_0_1px_var(--accent)] [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted data-[selected=true]:[&_svg]:text-accent'
const groupCls =
  '[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:font-display [&_[cmdk-group-heading]]:text-[12px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[0.14em] [&_[cmdk-group-heading]]:text-faint'

export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen)
  const boards = useStore((s) => s.board)
  const items = useStore((s) => s.item)
  const kpis = useStore((s) => s.kpi)
  const theme = useStore((s) => s.theme)
  const route = useStore((s) => s.route)
  const ws = useStore((s) => Object.values(s.workspace)[0])
  const editable = useCanEdit()
  const [favs] = useFavorites()
  const [q, setQ] = useState('')
  const [tplFor, setTplFor] = useState<string | null>(null)
  const close = () => (setPalette(false), setQ(''))
  const run = (fn: () => void) => () => (fn(), close())
  const canAdd = (id: string) => editable && isLive(boards[id]) && liveGroups(boards[id]).length > 0
  const current = route.page === 'board' && canAdd(route.boardId) ? boards[route.boardId] : undefined
  // quick capture: the current board first, then favourites
  const targets = [...new Set([...(current ? [current.id] : []), ...favs.filter(canAdd)])].slice(0, 4).map((id) => boards[id])
  const text = q.trim()
  const capture = (b: (typeof targets)[number]) => {
    const it = addItem(b.id, liveGroups(b)[0].id, text, { top: true })
    toast.success(`Added to ${b.name}`, { action: { label: 'Open', onClick: () => (navigate({ page: 'board', boardId: b.id }), openItem(it.id)) } })
  }
  // filter before capping, so items past the cap can still be found
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  const itemList = Object.values(items)
    .filter((i) => visibleItem(i, boards, items) && words.every((w) => i.name.toLowerCase().includes(w)))
    .slice(0, 400)

  return (
    <>
    <TemplateModal workspaceId={tplFor} onClose={() => setTplFor(null)} />
    <AnimatePresence>
      {open && (
        <motion.div className="fixed inset-0 z-[70] flex items-start justify-center p-4 pt-[14vh]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }}>
          <div className="absolute inset-0 bg-ink/45" onClick={close} />
          <motion.div initial={{ y: -4 }} animate={{ y: 0 }} exit={{ y: -2 }} transition={{ duration: 0.14, ease: 'easeOut' }} className="relative w-full max-w-[620px]">
            <Command label="Command menu" loop className="overflow-hidden rounded-lg border border-line-strong bg-panel shadow-pop" onKeyDown={(e) => e.key === 'Escape' && close()}>
              <div className="flex items-center gap-3 border-b-2 border-fg px-4">
                <Search className="size-[18px] text-muted" />
                <Command.Input autoFocus value={q} onValueChange={setQ} placeholder="Search, jump, or type a task to add it…" className="h-13 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-faint" />
                <Kbd>Esc</Kbd>
              </div>
              <Command.List className="max-h-[420px] overflow-y-auto p-2">
                {!(text && targets.length > 0) && <Command.Empty className="px-3 py-8 text-center text-[14px] text-muted">No matches. Try a board or item name.</Command.Empty>}
                {text && targets.length > 0 && (
                  <Command.Group heading="Add" className={groupCls} forceMount>
                    {targets.map((b) => (
                      <Command.Item key={b.id} forceMount value={`add to ${b.id}`} className={itemCls} onSelect={run(() => capture(b))}>
                        <Plus />
                        <span className="flex-1 truncate">
                          Add “{text}”
                        </span>
                        <span className="max-w-[40%] truncate text-[12.5px] text-faint">to {b.name}</span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}
                <Command.Group heading="Actions" className={groupCls}>
                  {current && !text && (
                    <Command.Item className={itemCls} onSelect={run(() => openItem(addItem(current.id, liveGroups(current)[0].id, 'New item', { top: true }).id))}>
                      <Plus /> New item in {current.name}
                    </Command.Item>
                  )}
                  {ws && editable && (
                    <Command.Item className={itemCls} value="new board create template" onSelect={run(() => setTplFor(ws.id))}>
                      <Plus /> New board…
                    </Command.Item>
                  )}
                  <Command.Item className={itemCls} onSelect={run(() => setTheme(theme === 'dark' ? 'light' : 'dark'))}>
                    {theme === 'dark' ? <Sun /> : <Moon />} Switch to {theme === 'dark' ? 'light' : 'dark'} theme
                  </Command.Item>
                </Command.Group>
                <Command.Group heading="Go to" className={groupCls}>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'home' }))}><House /> Home</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'my-work' }))}><Briefcase /> My work</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'inbox' }))}><Inbox /> Inbox</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'calendar' }))}><CalendarDays /> Calendar</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'dashboards' }))}><LayoutDashboard /> Dashboards</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'kpis' }))}><Target /> KPIs</Command.Item>
                  {Object.values(kpis).map((k) => (
                    <Command.Item key={k.id} value={`kpi ${k.name} ${k.id}`} className={itemCls} onSelect={run(() => navigate({ page: 'kpis', id: k.id }))}>
                      <Target /> {k.name} KPIs
                    </Command.Item>
                  ))}
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'archive' }))}><Archive /> Archive &amp; Trash</Command.Item>
                  <Command.Item className={itemCls} onSelect={run(() => navigate({ page: 'help' }))}><LifeBuoy /> Help</Command.Item>
                  {Object.values(boards).filter(isLive).map((b) => (
                    <Command.Item key={b.id} value={`board ${b.name} ${b.id}`} className={itemCls} onSelect={run(() => navigate({ page: 'board', boardId: b.id }))}>
                      <Table2 /> {b.name}
                    </Command.Item>
                  ))}
                </Command.Group>
                <Command.Group heading="Items" className={groupCls}>
                  {itemList.map((i) => (
                      <Command.Item key={i.id} value={`${i.name} ${i.id}`} className={itemCls} onSelect={run(() => (navigate({ page: 'board', boardId: i.boardId }), openItem(i.id)))}>
                        <span className="flex-1 truncate">{i.name}</span>
                        <span className="max-w-[40%] truncate text-[12.5px] text-faint">{boards[i.boardId].name}</span>
                      </Command.Item>
                    ))}
                </Command.Group>
              </Command.List>
            </Command>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
    </>
  )
}
