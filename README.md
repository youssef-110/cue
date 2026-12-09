<p align="center">
  <img src="public/favicon.svg" width="72" height="72" alt="Cue logo" />
</p>

<h1 align="center">Cue</h1>

<p align="center">
  Free, open-source work management, built by the Deep Echo team for itself.<br />
  Boards, typed columns, ten views and automations. MIT licensed.
</p>

<p align="center">
  <a href="https://youssef-110.github.io/cue/">Website</a>
</p>

---

Cue is the work manager the Deep Echo team runs its day on: tasks, sales leads and investor prep, each on its own board. Items carry typed columns, the same board opens as a table, a Kanban, a timeline, a calendar and more, and small automations handle the follow-ups.

The team's hosted workspace is private. There is no public sign-up: the team's admin creates every login. The code is public, so anyone can run their own copy with their own free Firebase project. Your data stays in your backend; nothing from ours is in this repository.

## Features

**Boards**
- Boards with coloured, collapsible groups, items and subitems
- 32 column types: status, priority, people, date, timeline, text, long text, numbers, tags, checkbox, link, rating, progress, formula, time tracking, dependency, connect boards, mirror, file links, email, phone, location, vote, creation log, last updated, item ID, hour, week, country, world clock, colour picker and button
- Board templates to start from
- CSV and Excel (.xlsx) import with column-type detection, and CSV export
- Archive and trash, with restore

**Views**
- **Table**: groups, inline editing, typed cells
- **Kanban**: drag cards between status columns
- **Timeline**: a Gantt view of any timeline column, with dependencies and a line for today
- **Calendar**: dated items on a month grid
- **Dashboard**: counts and charts from the board's data, plus dashboards that combine several boards
- **Workload**: each person's load per week against a capacity
- **Cards**: every item as an editable card
- **Form**: an intake form that adds items to the board
- **Files**: every attached file link on the board in one list
- **Docs**: markdown pages beside the boards, with checklists and links

**KPI boards**
- The numbers a company is steered by, on one page: the round (government and investor money, soft commits, still open), milestones against their own targets, revenue, cost, cash and runway, the investor funnel, the sales pipeline, opportunities by chance and value, weekly activity, readiness scores, and the team with its open roles
- The investor funnel and the sales pipeline can come live from any board: each item is an entry and its status, matched to a stage, places it
- Milestones can count themselves from investor money, the whole round, or accounts that reached a pipeline stage; the nearest open deadline is called out at the top
- Edit any panel in place as a small table; amounts accept 2,600, 12k or 1.2M
- **TV board**: full screen as a lit departure board with split-flap figures, updating live and keeping the screen awake
- Private to their maker until shared (admins can always open them), enforced on the server

**Calendar**
- The team's schedule in one place, in Day, Week and Month views, with a line for now and overlapping events side by side
- Drag to create (snaps to 15 minutes), drag to move, drag the bottom edge to resize, and delete with undo
- Weekly repeats on chosen weekdays with an optional end date; changing one date asks "this event" or "all events"
- Everyone sees everyone's events, each person in their own colour, with a per-person filter; you edit only your own, enforced on the server
- Times keep their wall clock across daylight-saving changes and show in each viewer's own time zone

**Working together**
- Updates on every item, with @mentions, likes and threaded replies
- Inbox for mentions and changes
- **My work**: everything assigned to you across all boards
- Realtime sync for the whole team through Firebase

**Automations** (no code)
- Triggers: a status changes, any column changes, a person is assigned, an item is created, a date arrives or is near, or a recurring schedule (every day or every Monday)
- Actions: move to a group, notify, assign, set a status or date, create an item on another board, clear a column, archive or duplicate

**Accounts** (team mode)
- Username and password logins created by an admin; no public sign-up
- Admin, member and viewer roles; role changes apply live
- Private boards: shared with chosen people only, enforced on the server (admins can always open them)
- Email notifications: each person connects their email with a 6-digit code; the team server sends assignments, mentions and replies through Resend or SMTP
- Welcome tour for everyone, an admin tour, and a built-in Help page
- The admin resets forgotten passwords; people choose their own password at their next sign-in

**Speed**
- Command palette with <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>K</kbd>
- Keyboard shortcuts for the common actions, and Ctrl+Z to undo edits
- Light and dark themes

## Quick start

Requires Node.js 20 or newer.

```bash
npm install
npm run dev
```

Open <http://localhost:5173/app.html>. With no Firebase config, Cue runs in **local mode**: boards are saved in your browser's storage, no account is needed, and nothing leaves your machine.

The website lives at <http://localhost:5173/> (`index.html`); the product is `app.html`.

## Team mode

Team mode shares boards in realtime and puts the workspace behind admin-created logins. It runs free:

- **Cloudflare Worker** ([`worker/`](worker)): serves the app and keeps the team's data in one SQLite Durable Object. Every write is checked by the same access rules the app shows (viewers read and comment, private boards stay private), and changes reach everyone over a WebSocket.
- **Firebase Auth** (Spark plan): logins and password-reset emails only. It holds no board data.
- **Team server** ([`api/team.ts`](api/team.ts), Vercel): creates and removes logins and sends notification emails.

Logins are usernames. Firebase Auth needs an email address, so each username is stored as `<username>@cue.invalid`, a reserved domain, until the person connects a real address.

1. **Firebase sign-in.** Create a project at [console.firebase.google.com](https://console.firebase.google.com), turn on **Email/Password** sign-in, turn off **Enable create (sign-up)** under Authentication → Settings → User actions, and add your Worker's host under **Authorized domains**. Register a web app and copy its config into `.env.production` (see [`.env.example`](.env.example)).

   ```bash
   VITE_FIREBASE_API_KEY=...
   VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
   VITE_FIREBASE_PROJECT_ID=your-project
   VITE_FIREBASE_APP_ID=...
   ```

2. **The Worker.** Edit `account_id`, `FIREBASE_PROJECT`, `FIREBASE_API_KEY`, `APP_URL` and the `VERCEL_*` values in [`wrangler.jsonc`](wrangler.jsonc). Set the owner's login as a secret (only that login can claim a fresh workspace), then build and deploy:

   ```bash
   npx wrangler secret put OWNER_EMAIL     # e.g. yourname@cue.invalid
   npm run build
   npx wrangler deploy
   ```

   The free Workers plan is enough for a small team. No domain is needed: the app is at `https://<worker>.<subdomain>.workers.dev/app`.

3. **The team server.** Browsers cannot create accounts or change another person's password, so the Team screen calls `api/team.ts` on Vercel. It needs **no key file**: Vercel's per-request OIDC token is exchanged for Google credentials through workload identity federation, and the same token proves the server to the Worker.

   - In Google Cloud (your Firebase project): enable the IAM, IAM Service Account Credentials and Security Token Service APIs; create a service account with **Firebase Authentication Admin**; create a workload identity pool `vercel` with an OIDC provider `vercel` (issuer `https://oidc.vercel.com/<team-slug>`, audience `https://vercel.com/<team-slug>`, mapping `google.subject = assertion.sub`, condition `assertion.sub == "owner:<team-slug>:project:<project>:environment:production"`); grant that principal **Workload Identity User** on the service account.
   - Edit the project number, project id and service-account email at the top of `api/team.ts`.
   - On Vercel set `WORKER_URL` (the Worker's address), `APP_URL` (the app's address, for links in emails) and `ALLOWED_ORIGINS` (the Worker's origin).
   - For email notifications set `RESEND_API_KEY` (and `MAIL_FROM` once your domain is verified in Resend), or SMTP: `SMTP_USER` and `SMTP_PASS`, plus `SMTP_HOST` and `SMTP_PORT` for a provider other than Gmail.
   - Build the app with `VITE_ADMIN_API` set to the function's full URL.

4. **Set up the owner.** In Firebase → Authentication → Users → **Add user**, add the owner login from step 2 with your own password. Open the app, sign in and press **Claim workspace**. This works once; that login becomes the admin.
5. **Create the team's logins** from the **Team** screen: a username, a name, a role (admin, member or viewer) and a starting password. Each person picks their own password at first sign-in. Anyone with a connected email can reset a forgotten password from the sign-in screen; admins can also reset it from the Team screen.

Run the whole stack locally with the Firebase Auth emulator, `npx wrangler dev` (put `EMULATOR=1`, `OWNER_EMAIL` and `APP_URL=http://localhost:8787/app` in a `.dev.vars` file) and `npm run dev -- --mode emu`. `node --test tests/*-cf.test.mjs` runs the Worker's rules, sign-in and Claude-tool tests.

## Claude

Cue is also an MCP server, so people can use their boards from Claude. The connector address is `https://<your-worker>/mcp`; each person connects it once from their profile (**Claude** section), which shows the steps for the Claude apps and Claude Code. Claude signs in through Cue (OAuth), acts as that person under the same rules as the app, and its changes show in the board log marked "via Claude". People can disconnect it from the same place.

Tools: list boards, list and search items, my work, read an item, list people, create and update items, comment.

## Deploy

[`.github/workflows/cloudflare.yml`](.github/workflows/cloudflare.yml) tests, builds and deploys the Worker on every push to `main`. It needs one repository secret, `CLOUDFLARE_API_TOKEN`: a Cloudflare API token from the **Edit Cloudflare Workers** template, scoped to your account.

The site can also run on any static host in local mode (`npm run build`, then serve `dist/`).

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl</kbd> + <kbd>K</kbd> / <kbd>⌘</kbd> + <kbd>K</kbd> | Open the command palette |
| <kbd>N</kbd> | New item |
| <kbd>/</kbd> | Search |
| <kbd>Esc</kbd> | Close the open panel |
| <kbd>D</kbd> | Toggle light and dark theme (in the calendar: day view) |
| <kbd>C</kbd> / <kbd>T</kbd> / <kbd>W</kbd> / <kbd>M</kbd> | Calendar: create, today, week, month |
| <kbd>J</kbd> <kbd>K</kbd> or <kbd>←</kbd> <kbd>→</kbd> | Calendar: next and previous |

## Tech stack

- [React 19](https://react.dev) and TypeScript
- [Vite](https://vite.dev) (multi-page: `index.html` for the site, `app.html` for the app)
- [Tailwind CSS v4](https://tailwindcss.com), with Geist and Geist Mono self-hosted through Fontsource
- [Motion](https://motion.dev) for animation
- [Zustand](https://zustand.docs.pmnd.rs) for state
- [dnd-kit](https://dndkit.com) for drag and drop
- [cmdk](https://cmdk.paco.me) for the command palette
- [Recharts](https://recharts.org) for dashboard charts
- [read-excel-file](https://gitlab.com/catamphetamine/read-excel-file) for .xlsx import
- [date-fns](https://date-fns.org), [lucide-react](https://lucide.dev) icons, [Sonner](https://sonner.emilkowal.ski) toasts
- [Cloudflare Workers](https://workers.cloudflare.com) and a SQLite Durable Object for the team's data, [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) for the Claude connector
- [Firebase Auth](https://firebase.google.com) for logins, and `firebase-admin` in the team server

## Project structure

```
.
├── index.html               # Website entry
├── app.html                 # Product entry
├── public/                  # Static assets (favicon, social card)
├── wrangler.jsonc           # Cloudflare Worker config
├── worker/                  # The Worker: team data (Durable Object), access rules, sign-in checks, Claude connector (MCP)
├── api/team.ts              # Team server (Vercel): create and remove logins, notification emails
├── firestore.rules          # Old Firestore rules, kept as the reference the Worker's rules were ported from
├── tests/                   # Rules, sync, Claude tools, KPI, calendar and markdown tests
├── src/
│   ├── main.tsx             # App bootstrap
│   ├── App.tsx              # App shell and routing between pages
│   ├── index.css            # Design tokens and global styles (shared by site and app)
│   ├── components/          # Shared UI: cells, sidebar, automations, team, primitives
│   ├── views/               # Table, Kanban, Timeline, Calendar, Dashboard and Workload views
│   ├── pages/               # Board, Calendar, Docs, KPIs, My work, Inbox, Archive, sign-in and other pages
│   ├── kpi/                 # KPI board panels, marks and the TV board
│   ├── calendar/            # Team calendar: time grid, month view, event editor
│   ├── lib/                 # Types, store, sync (local and Cloudflare), team, KPI and calendar models, seed data, CSV
│   └── landing/             # Website components
└── .github/workflows/
    ├── cloudflare.yml       # Test, build and deploy the Worker on push
    └── deploy.yml           # GitHub Pages: forwards the old address to Cloudflare
```

## Contributing

Issues and pull requests are welcome. Run `npm run lint` and `npm run build` before opening a pull request.

## License

[MIT](LICENSE) © 2026 Deep Echo
