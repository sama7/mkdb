/**
 * Week bookkeeping shared by the promote gate and the weekly pipeline.
 *
 * A "week" here starts Monday 00:00 America/New_York, the moment the weekly
 * promote is due. Everything keyed by week uses date_trunc('week', ...) in that
 * timezone, so a promote that runs late (Tuesday, say) still belongs to the
 * same week.
 */
import pool from '../db/conn.js';
import { sendCriticalAlert } from './alert.js';

const WEEK_START_SQL = `date_trunc('week', NOW() AT TIME ZONE 'America/New_York')`;

/** True once this week's rankings have been computed. */
export async function alreadyPromotedThisWeek(): Promise<boolean> {
    const { rows } = await pool.query<{ done: boolean }>(`
        SELECT COALESCE(MAX(week_computed_at AT TIME ZONE 'America/New_York') >= ${WEEK_START_SQL}, false) AS done
          FROM film_rankings_history
         WHERE network = 'metro'
    `);
    return rows[0]?.done === true;
}

/** Hours since this week's promote ran, or null if it hasn't run yet. */
export async function hoursSincePromote(): Promise<number | null> {
    const { rows } = await pool.query<{ hrs: string | null }>(`
        SELECT EXTRACT(EPOCH FROM (NOW() - MAX(week_computed_at))) / 3600 AS hrs
          FROM film_rankings_history
         WHERE network = 'metro'
           AND week_computed_at AT TIME ZONE 'America/New_York' >= ${WEEK_START_SQL}
    `);
    const hrs = rows[0]?.hrs;
    return hrs == null ? null : Number(hrs);
}

/** Hours since the current week began (Monday 00:00 ET). */
export async function hoursIntoWeek(): Promise<number> {
    const { rows } = await pool.query<{ hrs: string }>(`
        SELECT EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'America/New_York') - ${WEEK_START_SQL})) / 3600 AS hrs
    `);
    return Number(rows[0]?.hrs ?? 0);
}

export async function ensureWeeklyTables(): Promise<void> {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS promote_alert_log (
            week_start date NOT NULL,
            subject    text NOT NULL,
            sent_at    timestamptz NOT NULL DEFAULT NOW(),
            PRIMARY KEY (week_start, subject)
        );
        CREATE TABLE IF NOT EXISTS weekly_pipeline_steps (
            week_start   date NOT NULL,
            step         text NOT NULL,
            completed_at timestamptz NOT NULL DEFAULT NOW(),
            PRIMARY KEY (week_start, step)
        );
    `);
}

/** Whether a pipeline step has already completed this week. */
export async function stepDoneThisWeek(step: string): Promise<boolean> {
    const { rowCount } = await pool.query(
        `SELECT 1 FROM weekly_pipeline_steps WHERE week_start = ${WEEK_START_SQL} AND step = $1`,
        [step],
    );
    return (rowCount ?? 0) > 0;
}

export async function markStepDone(step: string): Promise<void> {
    await pool.query(
        `INSERT INTO weekly_pipeline_steps (week_start, step) VALUES (${WEEK_START_SQL}, $1)
         ON CONFLICT (week_start, step) DO NOTHING`,
        [step],
    );
}

/** Whether an alert with this subject already went out this week. */
export async function alertedThisWeek(subject: string): Promise<boolean> {
    const { rowCount } = await pool.query(
        `SELECT 1 FROM promote_alert_log WHERE week_start = ${WEEK_START_SQL} AND subject = $1`,
        [subject],
    );
    return (rowCount ?? 0) > 0;
}

/** Emails at most once per week per subject, so hourly reruns don't become hourly mail. */
export async function alertOncePerWeek(subject: string, body: string): Promise<void> {
    const { rows } = await pool.query(`
        INSERT INTO promote_alert_log (week_start, subject)
        VALUES (${WEEK_START_SQL}, $1)
        ON CONFLICT (week_start, subject) DO NOTHING
        RETURNING 1
    `, [subject]);
    if (rows.length === 0) {
        console.log(`[alert] already sent this week: "${subject}" — staying quiet`);
        return;
    }
    await sendCriticalAlert(subject, body);
}
