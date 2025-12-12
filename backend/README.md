# Backend (Express + Postgres)

## Setup
1. Copy `.env.example` to `.env` and adjust `PGDATABASE` if needed.
2. `npm install`
3. `npm run dev` (listens on `PORT` or 4000).

## API
- `GET /api/health` — status check.
- `GET /api/games/search?season=YYYY&teamName=Team+Name` — games for a team/season with scores and closing lines.
- `GET /api/games/:id/plays` — play-by-play with team names.
- `GET /api/teams/stats/ats` — ATS record per team.
- `GET /api/teams/:teamName/stats/playcalling` — play mix and avg yards by play type.
- `GET /api/analytics/bias/spread` — average cover margin bias per team.
- `GET /api/games/sample?size=10` — random games sample.
- Existing stats/sim routes: `/api/stats/weather-impact`, `/api/stats/clutch`, `/api/stats/cover`, `/api/stats/drive-lengths`, `POST /api/simulate`.

## Notes
- SSL to RDS is enabled (`ssl: { rejectUnauthorized: false }`).
- Includes a small in-memory cache for heavier stats endpoints. Replace with Redis/ElastiCache for production.
