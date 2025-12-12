import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { Pool } from "pg";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  host: process.env.PGHOST,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
  port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
  ssl: { rejectUnauthorized: false }
});

// Simple in-memory cache with TTL to satisfy caching rubric item.
const cache = new Map();
const cacheFetch = async (key, ttlMs, fn) => {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expires > now) return cached.value;
  const value = await fn();
  cache.set(key, { value, expires: now + ttlMs });
  return value;
};

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});


// General Game Search by Team and Season (uses team_name)
app.get("/api/games/search", async (req, res) => {
  try {
    const {
      season,
      teamName,
      opponent,
      temp,
      wind,
      humidity,
      tempMin,
      tempMax,
      windMin,
      windMax,
      humidityMin,
      humidityMax,
      weatherDetail
    } = req.query;
    const trimmedTeam = teamName ? teamName.toString().trim() : "";
    if (!trimmedTeam) {
      return res.status(400).json({ error: "Missing teamName" });
    }

    const params = [];
    const conditions = [];

    const seasonText = season ? season.toString().trim().toLowerCase() : "";
    const normalizedSeason =
      seasonText && seasonText !== "any" && seasonText !== "any season" && seasonText !== "all"
        ? seasonText
        : null;

    if (normalizedSeason) {
      params.push(normalizedSeason);
      conditions.push(`g.schedule_season = $${params.length}`);
    }

    params.push(trimmedTeam);
    conditions.push(
      `(LOWER($${params.length}) = LOWER(th.team_name) OR LOWER($${params.length}) = LOWER(ta.team_name) OR LOWER($${params.length}) = LOWER(th.team_code) OR LOWER($${params.length}) = LOWER(ta.team_code))`
    );

    if (opponent) {
      params.push(opponent);
      conditions.push(
        `(LOWER($${params.length}) = LOWER(th.team_name) OR LOWER($${params.length}) = LOWER(ta.team_name) OR LOWER($${params.length}) = LOWER(th.team_code) OR LOWER($${params.length}) = LOWER(ta.team_code))`
      );
    }

    if (weatherDetail) {
      params.push(`%${weatherDetail.toString().toLowerCase()}%`);
      conditions.push(`LOWER(COALESCE(g.weather_detail, '')) LIKE $${params.length}`);
    }

    // Optional weather filters; support exact band or explicit min/max ranges
    const addRange = (column, minVal, maxVal) => {
      const haveMin = minVal !== undefined && minVal !== "" && minVal !== null;
      const haveMax = maxVal !== undefined && maxVal !== "" && maxVal !== null;
      if (haveMin && haveMax) {
        params.push(Number(minVal));
        params.push(Number(maxVal));
        conditions.push(`(${column} BETWEEN $${params.length - 1} AND $${params.length})`);
      } else if (haveMin) {
        params.push(Number(minVal));
        conditions.push(`(${column} >= $${params.length})`);
      } else if (haveMax) {
        params.push(Number(maxVal));
        conditions.push(`(${column} <= $${params.length})`);
      }
    };

    if (temp !== undefined && temp !== "") {
      params.push(Number(temp));
      conditions.push(`(g.weather_temperature BETWEEN $${params.length} - 5 AND $${params.length} + 5)`);
    } else {
      addRange("g.weather_temperature", tempMin, tempMax);
    }

    if (wind !== undefined && wind !== "") {
      params.push(Number(wind));
      conditions.push(`(g.weather_wind_mph BETWEEN $${params.length} - 5 AND $${params.length} + 5)`);
    } else {
      addRange("g.weather_wind_mph", windMin, windMax);
    }

    if (humidity !== undefined && humidity !== "") {
      params.push(Number(humidity));
      conditions.push(`(g.weather_humidity BETWEEN $${params.length} - 2 AND $${params.length} + 2)`);
    } else {
      addRange("g.weather_humidity", humidityMin, humidityMax);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const sql = `
      SELECT
        g.schedule_date AS game_date,
        th.team_name AS home_team,
        th.team_code AS home_code,
        ta.team_name AS away_team,
        ta.team_code AS away_code,
        g.score_home AS home_score,
        g.score_away AS away_score,
        g.weather_temperature AS weather_temperature,
        g.weather_wind_mph AS weather_wind_mph,
        g.weather_humidity AS weather_humidity,
        g.weather_detail AS weather_detail,
        CASE WHEN g.team_favorite_code = g.team_home THEN g.spread_favorite ELSE -g.spread_favorite END AS spread_close,
        g.over_under_line AS over_under,
        g.game_id
      FROM games g
      JOIN teams th ON th.team_code = g.team_home
      JOIN teams ta ON ta.team_code = g.team_away
      ${where}
      ORDER BY g.schedule_date DESC;
    `;
    const { rows } = await pool.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error("games/search error", err);
    res.status(500).json({ error: "Failed to search games" });
  }
});

// Betting: Favorite vs Underdog performance
app.get("/api/betting/fav-underdog", async (req, res) => {
  try {
    const { team } = req.query;
    const trimmed = team ? team.toString().trim() : "";
    if (!trimmed) return res.status(400).json({ error: "Missing team" });

    const { rows } = await pool.query(
      `
      SELECT
         t.team_name,
         CASE WHEN g.team_favorite_code = t.team_code THEN 'Favorite' ELSE 'Underdog' END AS betting_status,
         COUNT(*) AS total_games,
         COUNT(
           CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                  OR (g.team_away = t.team_code AND g.score_away > g.score_home)
           THEN 1 END
         ) AS games_won,
         ROUND(
           (COUNT(
             CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                    OR (g.team_away = t.team_code AND g.score_away > g.score_home)
             THEN 1 END
           ) * 100.0) / COUNT(*), 1
         ) AS win_percentage
      FROM teams t
      JOIN games g ON t.team_code = g.team_home OR t.team_code = g.team_away
      WHERE (t.team_name ILIKE $1 OR t.team_code ILIKE $1)
        AND g.team_favorite_code IS NOT NULL
        AND g.score_home IS NOT NULL
      GROUP BY t.team_name, betting_status
      ORDER BY total_games DESC;
      `,
      [trimmed]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/fav-underdog error", err);
    res.status(500).json({ error: "Failed to fetch favorite/underdog stats" });
  }
});

// Betting: Home vs Away performance
app.get("/api/betting/home-away", async (req, res) => {
  try {
    const { team } = req.query;
    const trimmed = team ? team.toString().trim() : "";
    if (!trimmed) return res.status(400).json({ error: "Missing team" });

    const { rows } = await pool.query(
      `
      SELECT
         t.team_name,
         CASE
             WHEN g.stadium_neutral = TRUE THEN 'Neutral'
             WHEN g.team_home = t.team_code THEN 'Home'
             ELSE 'Away'
         END AS location,
         COUNT(*) AS total_games,
         COUNT(
           CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                  OR (g.team_away = t.team_code AND g.score_away > g.score_home)
           THEN 1 END
         ) AS games_won,
         ROUND(
           (COUNT(
             CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                    OR (g.team_away = t.team_code AND g.score_away > g.score_home)
             THEN 1 END
           ) * 100.0) / COUNT(*), 1
         ) AS win_percentage
      FROM teams t
      JOIN games g ON t.team_code = g.team_home OR t.team_code = g.team_away
      WHERE (t.team_name ILIKE $1 OR t.team_code ILIKE $1)
        AND g.score_home IS NOT NULL
      GROUP BY t.team_name, location
      ORDER BY total_games DESC;
      `,
      [trimmed]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/home-away error", err);
    res.status(500).json({ error: "Failed to fetch home/away stats" });
  }
});

// Betting: Home/Away + Favorite/Underdog split
app.get("/api/betting/location-status", async (req, res) => {
  try {
    const { team } = req.query;
    const trimmed = team ? team.toString().trim() : "";
    if (!trimmed) return res.status(400).json({ error: "Missing team" });

    const { rows } = await pool.query(
      `
      SELECT
         t.team_name,
         CASE WHEN g.team_home = t.team_code THEN 'Home' ELSE 'Away' END AS location,
         CASE WHEN g.team_favorite_code = t.team_code THEN 'Favorite' ELSE 'Underdog' END AS betting_status,
         COUNT(*) AS total_games,
         COUNT(
           CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                  OR (g.team_away = t.team_code AND g.score_away > g.score_home)
           THEN 1 END
         ) AS games_won,
         ROUND(
           (COUNT(
             CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                    OR (g.team_away = t.team_code AND g.score_away > g.score_home)
             THEN 1 END
           ) * 100.0) / COUNT(*), 1
         ) AS win_percentage
      FROM teams t
      JOIN games g ON t.team_code IN (g.team_home, g.team_away)
      WHERE (t.team_name ILIKE $1 OR t.team_code ILIKE $1)
        AND g.team_favorite_code IS NOT NULL
        AND g.score_home IS NOT NULL
      GROUP BY t.team_name, location, betting_status
      ORDER BY location DESC, betting_status;
      `,
      [trimmed]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/location-status error", err);
    res.status(500).json({ error: "Failed to fetch combined stats" });
  }
});

// Betting: Halftime favorite vs final outcome
app.get("/api/betting/halftime-favorite", async (req, res) => {
  try {
    const { team } = req.query;
    const trimmed = team ? team.toString().trim() : "";
    if (!trimmed) return res.status(400).json({ error: "Missing team" });

    const { rows } = await pool.query(
      `
    WITH HalftimeStatus AS (
      SELECT DISTINCT ON (game_id)
          game_id,
          home_wp
      FROM plays
      WHERE qtr = 2 AND home_wp IS NOT NULL
      ORDER BY game_id, play_id DESC
    )
    SELECT
      t.team_name,
      g.schedule_season,
      g.schedule_week,
      g.game_id,
      CASE
          WHEN g.team_home = t.team_code THEN 'Home'
          ELSE 'Away'
      END AS side,
      CASE
          WHEN g.team_home = t.team_code AND g.score_home > g.score_away THEN TRUE
          WHEN g.team_away = t.team_code AND g.score_away > g.score_home THEN TRUE
          ELSE FALSE
      END AS won_game,
      CASE
          WHEN g.team_home = t.team_code AND h.home_wp > 0.5 THEN TRUE
          WHEN g.team_away = t.team_code AND h.home_wp < 0.5 THEN TRUE
          ELSE FALSE
      END AS was_halftime_favorite,
      h.home_wp AS halftime_home_win_probability
    FROM teams t
    JOIN games g
      ON t.team_code = g.team_home OR t.team_code = g.team_away
    LEFT JOIN HalftimeStatus h
      ON g.game_id = h.game_id
    WHERE (t.team_name ILIKE $1 OR t.team_code ILIKE $1)
    ORDER BY g.schedule_season DESC, g.schedule_week DESC
      `,
      [trimmed]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/halftime-favorite error", err);
    res.status(500).json({ error: "Failed to fetch halftime favorite stats" });
  }
});

// Betting: Halftime favorite split by location (home/away) and halftime status
app.get("/api/betting/halftime-location-status", async (req, res) => {
  try {
    const { team } = req.query;
    const trimmed = team ? team.toString().trim() : "";
    if (!trimmed) return res.status(400).json({ error: "Missing team" });

    const { rows } = await pool.query(
      `
      WITH HalftimeStatus AS (
        SELECT DISTINCT ON (game_id)
            game_id,
            home_wp
        FROM plays
        WHERE qtr = 2 AND home_wp IS NOT NULL
        ORDER BY game_id, play_id DESC
      )
      SELECT
        CASE WHEN g.team_home = t.team_code THEN 'Home' ELSE 'Away' END AS location,
        CASE
          WHEN g.team_home = t.team_code AND h.home_wp >= 0.5 THEN 'Favorite'
          WHEN g.team_away = t.team_code AND h.home_wp < 0.5 THEN 'Favorite'
          ELSE 'Underdog'
        END AS status,
        COUNT(*) AS total_games,
        COUNT(
          CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                 OR (g.team_away = t.team_code AND g.score_away > g.score_home)
          THEN 1 END
        ) AS games_won,
        ROUND(
          COUNT(
            CASE WHEN (g.team_home = t.team_code AND g.score_home > g.score_away)
                   OR (g.team_away = t.team_code AND g.score_away > g.score_home)
            THEN 1 END
          ) * 100.0 / NULLIF(COUNT(*), 0), 1
        ) AS win_percentage
      FROM teams t
      JOIN games g ON t.team_code IN (g.team_home, g.team_away)
      JOIN HalftimeStatus h ON g.game_id = h.game_id
      WHERE (t.team_name ILIKE $1 OR t.team_code ILIKE $1)
      GROUP BY location, status
      ORDER BY location DESC, status;
      `,
      [trimmed]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/halftime-location-status error", err);
    res.status(500).json({ error: "Failed to fetch halftime location/status stats" });
  }
});

// Betting: Scores by season and team (search)
app.get("/api/betting/scores", async (req, res) => {
  try {
    const { season, team } = req.query;
    if (!season || !team) return res.status(400).json({ error: "Missing season or team" });

    const { rows } = await pool.query(
      `
      SELECT g.schedule_date, th.team_name AS home_team,
             ta.team_name AS away_team, g.score_home, g.score_away,
             g.over_under_line, g.spread_favorite, g.game_id
      FROM games g
      JOIN teams th ON g.team_home = th.team_code
      JOIN teams ta ON g.team_away = ta.team_code
      WHERE g.schedule_season = $1
        AND (th.team_name ILIKE '%' || $2 || '%' OR ta.team_name ILIKE '%' || $2 || '%' OR th.team_code ILIKE '%' || $2 || '%' OR ta.team_code ILIKE '%' || $2 || '%')
      ORDER BY g.schedule_date DESC;
      `,
      [season, team]
    );
    res.json(rows);
  } catch (err) {
    console.error("betting/scores error", err);
    res.status(500).json({ error: "Failed to fetch score search" });
  }
});

// Distinct seasons for dropdowns
app.get("/api/seasons", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT schedule_season AS season FROM games WHERE schedule_season IS NOT NULL ORDER BY season DESC;`
    );
    res.json(rows.map((r) => r.season));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch seasons" });
  }
});

app.get("/api/games/:id/plays", async (req, res) => {
  try {
    const { id } = req.params;
    const { limit = 200, offset = 0 } = req.query;
    const sql = `
      SELECT p.play_id, p.posteam, p.posteam_type, p.defteam,
             p.side_of_field, g.schedule_date AS game_date, p.drive, p.qtr, p.down, p.yrdln, p.ydstogo,
             p.description, p.play_type, p.yards_gained, p.total_home_score, p.total_away_score,
             p.home_wp, p.away_wp, p.home_wp_post, p.away_wp_post, p.safety, p.touchdown, p.fumble,
             p.complete_pass,
             g.team_home, g.team_away,
             th.team_name AS home_team_name,
             ta.team_name AS away_team_name,
             o.team_name AS offense_team_name,
             d.team_name AS defense_team_name
      FROM plays p
      JOIN games g ON g.game_id = p.game_id
      JOIN teams th ON th.team_code = g.team_home
      JOIN teams ta ON ta.team_code = g.team_away
      LEFT JOIN teams o ON o.team_code = p.posteam
      LEFT JOIN teams d ON d.team_code = p.defteam
      WHERE p.game_id = $1
      ORDER BY p.play_id
      LIMIT $2 OFFSET $3;
    `;
    const { rows } = await pool.query(sql, [id, Number(limit), Number(offset)]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch plays" });
  }
});

// Game-level play analysis (top impact plays, drive summaries, play-type success)
app.get("/api/games/:id/analysis", async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: "Missing game id" });

    const topImpactQuery = `
  SELECT
      play_id,
      qtr,
      play_type,
      yards_gained,
      COALESCE(home_wp_post - home_wp, 0) AS wp_delta,
      description
  FROM plays
  WHERE game_id = $1
  ORDER BY ABS(COALESCE(home_wp_post - home_wp, 0)) DESC
  LIMIT 10;
    `;

    const driveSummaryQuery = `
      SELECT
        drive,
        COUNT(*) AS plays,
        SUM(yards_gained) AS yards,
        (MAX(total_home_score) - MIN(total_home_score)) +
        (MAX(total_away_score) - MIN(total_away_score)) AS points,
        SUM(CASE WHEN LOWER(play_type) = 'punt' THEN 1 ELSE 0 END) AS punts,
        SUM(CASE WHEN yards_gained >= 20 THEN 1 ELSE 0 END) AS explosives,
        CASE WHEN COUNT(*) <= 3 THEN TRUE ELSE FALSE END AS three_and_out
      FROM plays
      WHERE game_id = $1
      GROUP BY drive
      ORDER BY drive;
    `;

    const playTypeQuery = `
      SELECT
        LOWER(COALESCE(play_type, 'other')) AS type,
        COUNT(*) AS plays,
        SUM(
          CASE
            WHEN (yards_gained >= ydstogo) OR touchdown THEN 1
            ELSE 0
          END
        )::float / NULLIF(COUNT(*), 0) * 100 AS success_rate,
        AVG(home_wp_post - home_wp) AS avg_wp_delta,
        SUM(CASE WHEN yards_gained >= 20 THEN 1 ELSE 0 END)::float / NULLIF(COUNT(*), 0) * 100 AS explosive_rate
      FROM plays
      WHERE game_id = $1
      GROUP BY type
      ORDER BY plays DESC;
    `;

    const [topImpact, drives, playTypes] = await Promise.all([
      pool.query(topImpactQuery, [id]),
      pool.query(driveSummaryQuery, [id]),
      pool.query(playTypeQuery, [id])
    ]);

    res.json({
      topImpact: topImpact.rows,
      drives: drives.rows.map((d) => ({
        ...d,
        plays: Number(d.plays),
        yards: Number(d.yards),
        points: Number(d.points),
        punts: Number(d.punts),
        explosives: Number(d.explosives),
        three_and_out: d.three_and_out
      })),
      playTypes: playTypes.rows
    });
  } catch (err) {
    console.error("games/analysis error", err);
    res.status(500).json({ error: "Failed to fetch analysis" });
  }
});

// Game-level win streaks entering the matchup
app.get("/api/games/:id/win-streaks", async (req, res) => {
  try {
    const gameId = req.params.id;
    const { rows } = await pool.query(
      `
    WITH TargetGame AS (
      SELECT game_id, team_home, team_away, schedule_date
      FROM games
      WHERE game_id = $1 -- user input
    ),
    PriorGames AS (
      -- Home Team History
      SELECT
          tg.team_home AS team_code,
          g.schedule_date,
          CASE
              WHEN (g.team_home = tg.team_home AND g.score_home > g.score_away) OR
                    (g.team_away = tg.team_home AND g.score_away > g.score_home)
              THEN 1 -- Win
              ELSE 0 -- Loss or Tie
          END AS is_win
      FROM games g
      CROSS JOIN TargetGame tg
      WHERE (g.team_home = tg.team_home OR g.team_away = tg.team_home)
        AND g.schedule_date < tg.schedule_date
        AND g.score_home IS NOT NULL


      UNION ALL


      -- Away Team History
      SELECT
          tg.team_away AS team_code,
          g.schedule_date,
          CASE
              WHEN (g.team_home = tg.team_away AND g.score_home > g.score_away) OR
                    (g.team_away = tg.team_away AND g.score_away > g.score_home)
              THEN 1 -- Win
              ELSE 0 -- Loss or Tie
          END AS is_win
      FROM games g
      CROSS JOIN TargetGame tg
      WHERE (g.team_home = tg.team_away OR g.team_away = tg.team_away)
        AND g.schedule_date < tg.schedule_date
        AND g.score_home IS NOT NULL
    ),
    LastLosses AS (
      SELECT
          team_code,
          MAX(schedule_date) AS last_loss_date
      FROM PriorGames
      WHERE is_win = 0
      GROUP BY team_code
    ),
    CalculatedStreaks AS (
      SELECT
          pg.team_code,
          COUNT(*) AS win_streak
      FROM PriorGames pg
      LEFT JOIN LastLosses ll ON pg.team_code = ll.team_code
      WHERE pg.schedule_date > COALESCE(ll.last_loss_date, '1900-01-01')
      GROUP BY pg.team_code
    )
    SELECT
      th.team_name AS home_team,
      COALESCE(hs.win_streak, 0) AS home_team_streak,
      ta.team_name AS away_team,
      COALESCE(as_streak.win_streak, 0) AS away_team_streak
    FROM TargetGame tg
    JOIN teams th ON tg.team_home = th.team_code
    JOIN teams ta ON tg.team_away = ta.team_code
    LEFT JOIN CalculatedStreaks hs ON tg.team_home = hs.team_code
    LEFT JOIN CalculatedStreaks as_streak ON tg.team_away = as_streak.team_code;
      `,
      [gameId]
    );
    if (!rows.length) {
      return res.status(404).json({ error: "Game not found" });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("games/win-streaks error", err);
    res.status(500).json({ error: "Failed to fetch win streaks" });
  }
});

// Games for two teams and optional season (for dropdown)
app.get("/api/games/by-teams", async (req, res) => {
  try {
    const { teamA, teamB, season } = req.query;
    if (!teamA || !teamB) return res.status(400).json({ error: "Missing teamA or teamB" });

    const params = [teamA, teamB];
    const conditions = [
      `((g.team_home = $1 AND g.team_away = $2) OR (g.team_home = $2 AND g.team_away = $1))`
    ];

    if (season) {
      params.push(season);
      conditions.push(`g.schedule_season = $${params.length}`);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;

    const { rows } = await pool.query(
      `
      SELECT g.game_id, g.schedule_date, g.schedule_season,
             th.team_name AS home_team, ta.team_name AS away_team,
             g.score_home, g.score_away
      FROM games g
      JOIN teams th ON th.team_code = g.team_home
      JOIN teams ta ON ta.team_code = g.team_away
      ${where}
      ORDER BY g.schedule_date DESC;
      `,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error("games/by-teams error", err);
    res.status(500).json({ error: "Failed to fetch games for teams" });
  }
});


app.get("/api/stats/weather-impact", async (_req, res) => {
  try {
    const key = "weather-impact";
    const rows = await cacheFetch(key, 5 * 60 * 1000, async () => {
      const { rows } = await pool.query(`
        SELECT
          CASE
            WHEN weather_wind_mph >= 15 THEN 'Windy'
            WHEN weather_wind_mph IS NULL THEN 'Unknown'
            ELSE 'Calm'
          END AS wind_bin,
          AVG(score_home + score_away) AS avg_total,
          COUNT(*) AS games
        FROM games
        GROUP BY wind_bin;
      `);
      return rows;
    });
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch weather impact" });
  }
});


// Team ATS stats
app.get("/api/teams/stats/ats", async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      WITH team_games AS (
        SELECT
          t.team_code,
          t.team_name,
          g.score_home,
          g.score_away,
          CASE WHEN g.team_favorite_code = g.team_home THEN g.spread_favorite ELSE -g.spread_favorite END AS home_spread,
          g.team_home,
          g.team_away
        FROM teams t
        JOIN games g ON t.team_code IN (g.team_home, g.team_away)
      ),
      ats_calc AS (
        SELECT
          tg.team_name AS name,
          COUNT(*) AS total_games,
          SUM(
            CASE
              WHEN tg.team_code = tg.team_home THEN
                CASE
                  WHEN (tg.score_home + tg.home_spread) > tg.score_away THEN 1 ELSE 0 END
              ELSE
                CASE
                  WHEN (tg.score_away - tg.home_spread) > tg.score_home THEN 1 ELSE 0 END
            END
          ) AS games_covered,
          SUM(
            CASE
              WHEN tg.team_code = tg.team_home THEN
                CASE
                  WHEN (tg.score_home + tg.home_spread) = tg.score_away THEN 1 ELSE 0 END
              ELSE
                CASE
                  WHEN (tg.score_away - tg.home_spread) = tg.score_home THEN 1 ELSE 0 END
            END
          ) AS games_pushed
        FROM team_games tg
        WHERE tg.score_home IS NOT NULL AND tg.score_away IS NOT NULL AND tg.home_spread IS NOT NULL
        GROUP BY tg.team_name
      )
      SELECT
        name,
        total_games,
        games_covered,
        games_pushed,
        CASE
          WHEN (total_games - games_pushed) > 0 THEN (games_covered::float / (total_games - games_pushed))
          ELSE NULL
        END AS cover_percentage
      FROM ats_calc
      ORDER BY cover_percentage DESC NULLS LAST;
    `);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch ATS stats" });
  }
});

// Team offensive play-calling tendencies
app.get("/api/teams/:teamName/stats/playcalling", async (req, res) => {
  try {
    const { teamName } = req.params;
    if (!teamName) return res.status(400).json({ error: "Missing teamName" });
    const { rows } = await pool.query(
      `
      SELECT play_type, COUNT(*) AS num_plays, AVG(yards_gained) AS avg_yards_gained
      FROM plays p
      JOIN teams t ON t.team_code = p.posteam
      WHERE (LOWER(t.team_name) = LOWER($1) OR LOWER(t.team_code) = LOWER($1))
        AND p.play_type IS NOT NULL
      GROUP BY play_type
      ORDER BY num_plays DESC;
      `,
      [teamName]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch playcalling stats" });
  }
});

// Teams list for autocomplete
app.get("/api/teams", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT team_code AS code, team_name AS name FROM teams ORDER BY team_name;`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch teams" });
  }
});

// Betting line bias calculation
app.get("/api/analytics/bias/spread", async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      WITH team_games AS (
        SELECT
          t.team_code,
          t.team_name,
          g.score_home,
          g.score_away,
          CASE WHEN g.team_favorite_code = g.team_home THEN g.spread_favorite ELSE -g.spread_favorite END AS home_spread,
          g.team_home,
          g.team_away
        FROM teams t
        JOIN games g ON t.team_code IN (g.team_home, g.team_away)
      )
      SELECT
        tg.team_name AS name,
        COUNT(*) AS total_games,
        AVG(
          CASE
            WHEN tg.team_code = tg.team_home THEN (tg.score_home + tg.home_spread) - tg.score_away
            ELSE (tg.score_away - tg.home_spread) - tg.score_home
          END
        ) AS avg_cover_margin_bias
      FROM team_games tg
      WHERE tg.score_home IS NOT NULL AND tg.score_away IS NOT NULL AND tg.home_spread IS NOT NULL
      GROUP BY tg.team_name
      ORDER BY avg_cover_margin_bias DESC;
    `);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch spread bias" });
  }
});

// Random game sample
app.get("/api/games/sample", async (req, res) => {
  try {
    const size = Math.min(Number(req.query.size) || 10, 200);
    const { rows } = await pool.query(
      `
      SELECT game_id, schedule_date AS game_date, team_home, team_away, score_home, score_away,
             over_under_line AS over_under, spread_favorite, team_favorite_code
      FROM games
      ORDER BY random()
      LIMIT $1;
      `,
      [size]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch random games" });
  }
});


const port = process.env.PORT || 4000;
app.listen(port, () => {
  console.log(`API running on port ${port}`);
});
