/**
 * The weekly publish pipeline: promote, both Letterboxd lists, the #mank post.
 * Cron runs it hourly; each run does whatever is still outstanding this week.
 *
 * It replaces a crontab `&&` chain that failed silently in December 2026. The
 * Letterboxd refresh token was revoked, so the metro list update failed at
 * authentication on Monday. The `&&` stopped the lank list and the Discord post
 * as well, cron discarded the error (the log redirect only covered the last
 * command), and every hourly rerun saw "already promoted" and stopped. Week 107
 * was live on mkdb.co, but #mank stayed silent for a day with no alert.
 *
 * So, per step:
 *   - Completion is recorded per week in weekly_pipeline_steps. A step that
 *     finished never reruns that week, and a step that failed is retried on the
 *     next hourly tick. That is what stops a failed step from being forgotten.
 *   - Steps are independent once the promote has run. A failed list update no
 *     longer blocks the other list or the post.
 *   - The post waits up to POST_WAIT_FOR_LISTS_HOURS for the lists, so a blip
 *     that clears on the next tick doesn't produce a "delayed" post. After
 *     that it goes out with LIST_DELAYED_NOTE instead of claiming the list
 *     was updated, and once both lists catch up a short follow-up
 *     (LIST_FOLLOWUP) is posted on its own.
 *   - Any failed step emails once per week (with the tail of its output), and
 *     again once when it recovers.
 *
 * Every step's output streams to this process's stdout, which cron appends to
 * dumps/pipeline_<date>.log, so nothing is discarded.
 */
import 'dotenv/config';
import '../lib/log-timestamps.js';
import { spawn } from 'node:child_process';
import pool from '../db/conn.js';
import {
    alertOncePerWeek, alertedThisWeek, alreadyPromotedThisWeek, ensureWeeklyTables,
    hoursSincePromote, markStepDone, stepDoneThisWeek,
} from '../lib/weekly.js';

/** How long the post waits for the list updates before going out without them. */
const POST_WAIT_FOR_LISTS_HOURS = 2;

/** Replaces the "list has been updated" line when the lists aren't done. */
const LIST_DELAYED_NOTE = '(working on an issue with the letterboxd list update) (sorry for the delay)';

/**
 * Posted on its own once the lists catch up after a week that went out with
 * LIST_DELAYED_NOTE. It's the line the delayed post left out; the link matches
 * METRO_LIST_SHORTLINK in post-weekly-update.ts.
 */
const LIST_FOLLOWUP = 'list has been updated on letterboxd: https://boxd.it/HRGYm';

/** Lines of a failed step's output to include in its alert email. */
const ALERT_TAIL_LINES = 40;

/** Arbitrary constant for pg_try_advisory_lock: one pipeline run at a time. */
const PIPELINE_LOCK_KEY = 7_204_311;

const LIST_STEPS = ['list:metro', 'list:lank'] as const;

interface StepResult {
    ok: boolean;
    tail: string;
}

/**
 * Run one compiled script as a child process. Its output streams through to
 * ours (and so into the cron log), and the last lines are kept for the alert.
 */
function runScript(script: string, args: string[] = []): Promise<StepResult> {
    return new Promise((resolve) => {
        const child = spawn('node', [`dist/scripts/${script}.js`, ...args], { cwd: process.cwd() });
        const lines: string[] = [];
        const keep = (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n')) {
                if (!line.trim()) continue;
                lines.push(line);
                if (lines.length > ALERT_TAIL_LINES) lines.shift();
            }
        };
        child.stdout.on('data', (c: Buffer) => { process.stdout.write(c); keep(c); });
        child.stderr.on('data', (c: Buffer) => { process.stderr.write(c); keep(c); });
        child.on('error', (err) => resolve({ ok: false, tail: `failed to start: ${err.message}` }));
        child.on('close', (code) => resolve({ ok: code === 0, tail: lines.join('\n') }));
    });
}

const failureSubject = (step: string) => `weekly pipeline: ${step} FAILING`;

/** Record a step's outcome, emailing on first failure and on recovery. */
async function settle(step: string, result: StepResult): Promise<boolean> {
    if (result.ok) {
        await markStepDone(step);
        console.log(`[pipeline] ${step}: done`);
        if (await alertedThisWeek(failureSubject(step))) {
            await alertOncePerWeek(
                `weekly pipeline: ${step} recovered`,
                `${step} failed earlier this week and has now succeeded on a retry. Nothing to do.`,
            );
        }
        return true;
    }
    console.error(`[pipeline] ${step}: FAILED — will retry next hour`);
    await alertOncePerWeek(
        failureSubject(step),
        `The weekly pipeline step "${step}" failed. It retries every hour, and you'll get one more\n` +
        `email when it recovers. Every run's full output is in dumps/pipeline_<date>.log on the VPS.\n\n` +
        `Last ${ALERT_TAIL_LINES} lines of output:\n\n${result.tail}`,
    );
    return false;
}

async function runPipeline(): Promise<boolean> {
    await ensureWeeklyTables();
    let allOk = true;

    // 1. Promote, behind the data-completeness gate. The gate itself decides
    //    when to wait (sync running, staging incomplete) and alerts if a week
    //    gets stuck, so a held promote here is quiet rather than a failure.
    if (!(await alreadyPromotedThisWeek())) {
        const gate = await runScript('preflight-promote');
        if (!gate.ok) {
            console.log('[pipeline] promote gate is holding — nothing else can run this hour');
            return true;
        }
        if (!(await settle('promote', await runScript('promote')))) return false;
    }

    // 2. The Letterboxd lists, each retried independently until it succeeds.
    for (const step of LIST_STEPS) {
        if (await stepDoneThisWeek(step)) continue;
        const network = step.split(':')[1];
        allOk = (await settle(step, await runScript('update-letterboxd-list', [network]))) && allOk;
    }

    // 3. The #mank post — once per week, never twice.
    if (!(await stepDoneThisWeek('discord'))) {
        const listsDone = (await Promise.all(LIST_STEPS.map(stepDoneThisWeek))).every(Boolean);
        const hrs = (await hoursSincePromote()) ?? 0;
        if (listsDone) {
            allOk = (await settle('discord', await runScript('post-weekly-update'))) && allOk;
        } else if (hrs >= POST_WAIT_FOR_LISTS_HOURS) {
            console.warn(`[pipeline] lists still not updated ${hrs.toFixed(1)}h after promote — posting without them`);
            const posted = await settle('discord', await runScript('post-weekly-update', ['--list-note', LIST_DELAYED_NOTE]));
            // Remember the post went out without the list line, so the
            // follow-up below knows to fill it in once the lists catch up.
            if (posted) await markStepDone('discord:lists-delayed');
            allOk = posted && allOk;
        } else {
            console.log(`[pipeline] holding the #mank post for the lists (${hrs.toFixed(1)}h of ${POST_WAIT_FOR_LISTS_HOURS}h)`);
        }
    }

    // 4. The follow-up for a delayed post, once per week. Runs in the same tick
    //    that the lists finally succeed, since the list steps above run first.
    if (await stepDoneThisWeek('discord:lists-delayed') && !(await stepDoneThisWeek('discord:lists-followup'))) {
        const listsDone = (await Promise.all(LIST_STEPS.map(stepDoneThisWeek))).every(Boolean);
        if (listsDone) {
            allOk = (await settle('discord:lists-followup', await runScript('mank-message', ['post', LIST_FOLLOWUP]))) && allOk;
        }
    }

    return allOk;
}

async function main(): Promise<number> {
    // Hold a session-level advisory lock for the whole run so an hourly tick
    // can never overlap a slow previous one and run a step twice.
    const lockClient = await pool.connect();
    try {
        const { rows } = await lockClient.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [PIPELINE_LOCK_KEY]);
        if (!rows[0].locked) {
            console.log('[pipeline] another run is still in progress — skipping this tick');
            return 0;
        }
        console.log(`[pipeline] start at ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`);
        const ok = await runPipeline();
        console.log(`[pipeline] finished${ok ? '' : ' with failures (retrying next hour)'}`);
        return ok ? 0 : 1;
    } finally {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [PIPELINE_LOCK_KEY]).catch(() => {});
        lockClient.release();
    }
}

main()
    .then(async (code) => {
        await pool.end();
        process.exit(code);
    })
    .catch(async (err) => {
        console.error('[pipeline] fatal:', err);
        await alertOncePerWeek(
            'weekly pipeline CRASHED',
            `The weekly pipeline runner itself threw, so no steps could run:\n\n${err?.stack || err}\n\n` +
            `It retries every hour.`,
        ).catch(() => {});
        await pool.end().catch(() => {});
        process.exit(1);
    });
