# PalletIQ

An independent warehouse inventory/pallet-tracking system, built as a portfolio piece and informed by ~9 years in inventory control at a Target distribution center. It is not affiliated with Target and uses synthetic data only — see [`apps/floor-app/README.md`](apps/floor-app/README.md) for the full story of why this exists and what it does.

## Screenshots

*The floor app running against seeded demo data, at the 1366×1024 tablet resolution it's built for.*

![Home screen: function tiles grouped by Production, GPM, Inventory, Location, Container, and Reporting](Documentation/screenshots/home.png)

| Pallet ID Info: every field of a pallet, with tappable links | Location ID Info: what's stored at a location |
|---|---|
| ![Pallet ID Info](Documentation/screenshots/pallet.png) | ![Location ID Info](Documentation/screenshots/location.png) |
| **Empty Locations by Zone: a visual aisle map for staging** | **Empty Locations by Aisle: open slots by storage code and size** |
| ![Empty Locations by Zone](Documentation/screenshots/empty-zone.png) | ![Empty Locations by Aisle](Documentation/screenshots/empty-aisle.png) |
| **Pallet ID Pull: on-screen numpad, scan-first input** | **Individual Reporting: a worker's productivity against goal** |
| ![Pallet ID Pull](Documentation/screenshots/pull.png) | ![Individual Reporting](Documentation/screenshots/report-individual.png) |
| **Login: badge scan or zNumber + PIN** | |
| ![Login screen](Documentation/screenshots/login.png) | |

### Desktop app

*The Manager desktop app (Electron) against the same demo data, signed in as a Roman-roster lead. More detail in [`apps/desktop-app/README.md`](apps/desktop-app/README.md#screenshots).*

| **Job/Function Assignment: the shift roster as a timeline, staffing vs plan in the header** | **Team Prod Summary: live production against plan, by function** |
|---|---|
| ![Job/Function Assignment](Documentation/screenshots/desktop/job-assignment.png) | ![Team Prod Summary](Documentation/screenshots/desktop/team-prod.png) |
| **Team Prod Summary: Carton Air expanded — workers ranked by % to their (ramping-adjusted) goal** | |
| ![Team Prod Summary, Carton Air expanded](Documentation/screenshots/desktop/team-prod-ca-expanded.png) | |
| **Location Setup: zone cells edited on the aisle grid** | **Location Setup: contraction presets (here, all top locations)** |
| ![Location Setup](Documentation/screenshots/desktop/location-setup.png) | ![Location Setup contraction](Documentation/screenshots/desktop/location-setup-contraction.png) |
| **New aisle: zones, levels per side, and a live preview** | **Prod Goal / Ramping / Daily Plan: targets with the Daily Drop and staffing for reference** |
| ![New aisle form](Documentation/screenshots/desktop/location-setup-new-aisle.png) | ![Prod Goal / Ramping / Daily Plan](Documentation/screenshots/desktop/prod-plan.png) |
| **Audit Tool: three records side by side, linked by cross-reference chips** | **Embedded Floor App: the tablet app in a window, signed in from the desktop session** |
| ![Audit Tool](Documentation/screenshots/desktop/audit-tool.png) | ![Embedded Floor App](Documentation/screenshots/desktop/floor-app.png) |
| **Home** | **Sign-in: zNumber and password** |
| ![Desktop home](Documentation/screenshots/desktop/home.png) | ![Desktop sign-in](Documentation/screenshots/desktop/login.png) |

This repository is a **monorepo of independently-versioned pieces**, each with its own `package.json` and `CHANGELOG.md`:

| Piece | What it is | Own docs |
|---|---|---|
| [`api/`](api/) | Shared backend — Express + Prisma/MySQL, used by both apps below | [`api/CHANGELOG.md`](api/CHANGELOG.md) |
| [`apps/floor-app/`](apps/floor-app/) | The original PalletIQ app — runs on the SYMBOL tablet | [`apps/floor-app/README.md`](apps/floor-app/README.md), [`apps/floor-app/CHANGELOG.md`](apps/floor-app/CHANGELOG.md) |
| [`apps/desktop-app/`](apps/desktop-app/) | Manager-facing desktop app (Electron), covering DPCI/Location Setup, Job/Function Assignment, Team Prod Summary, and more — **so far: Electron shell, password login, the Embedded Floor App, the Audit Tool, Location Setup, Job/Function Assignment, Prod Goal / Daily Plan and Team Prod Summary; DPCI Setup and Hung Pallet Resolution are not built yet** | [`apps/desktop-app/README.md`](apps/desktop-app/README.md), [`apps/desktop-app/CHANGELOG.md`](apps/desktop-app/CHANGELOG.md) |

`shared/` (repo root) holds TypeScript types and constants imported by all three — a `Pallet` or a `Location` is defined once, so a data-shape change is a compile error everywhere it's used, not a runtime surprise.

## Status

| | |
|---|---|
| **Implemented** | Floor app: badge + PIN login, directed and manual Pull and Put, Pallet ID / Location ID / Item ID lookups, Empty Locations by aisle and by zone, Stage Aisle, holds, IRP and other reports. Desktop app: Electron shell, password login, Embedded Floor App, Audit Tool, Location Setup, Job/Function Assignment, Prod Goal / Daily Plan, Team Prod Summary. Shared Express + Prisma/MySQL API with signed JWTs and reservation locking. |
| **Tested** | Playwright end-to-end suites for the floor app and the desktop app (desktop tests drive the built Electron app); API unit tests (`npm test` in `api/`) and DB tests (`npm run test:db`). |
| **Planned** | Desktop: DPCI Setup and Hung Pallet Resolution. See [`Documentation/Roadmap.md`](Documentation/Roadmap.md). |

Runs locally (API + MySQL on a Mac, floor app served over the LAN); it is not hosted.

## Database query failing unexpectedly?

This project migrated off Azure SQL Server to a self-hosted MySQL instance (see GitHub #139). Check [`Documentation/Flowcharts-ERDs/database.mmd`](Documentation/Flowcharts-ERDs/database.mmd)'s "TROUBLESHOOTING" comment block first — a checklist for whether something didn't carry over correctly in that engine switch, before assuming the query logic itself is wrong.

## Where things live

- **Functional spec, screen specs, ERDs:** [`Documentation/`](Documentation/) — currently floor-app-focused (the desktop app's design docs live separately, see below), shared across the monorepo the same way `shared/` and `DevNotes/` are.
- **Design docs / dev session logs:** [`DevNotes/`](DevNotes/) — `DevNotes/DesignPrompts/Desktop/` and `DevNotes/Logs/Desktop/` hold the desktop app's own design history; everything else there is the floor-app/API's.
- **GitHub Issues** track all bugs and feature work — see each app's own `README.md` for how issues are organized for that piece.

## Getting started

Each piece installs and runs independently from its own folder:

```
cd apps/floor-app && npm install && npm run dev     # floor app (Vite dev server)
cd api && npm install && npm start                   # backend (Express, auto-restarts on save)
cd apps/desktop-app && npm install && npm run dev  # desktop app (Electron + Vite on :5174; needs the backend running)
```

See each folder's own `README.md`/`package.json` for the full set of scripts.
