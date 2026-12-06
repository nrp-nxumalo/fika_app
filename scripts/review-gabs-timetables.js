const { Pool } = require('pg');
const { ensureTimetableReliabilitySchema } = require('../lib/timetableReliabilitySchema');
const { rebuildReviewSummaries, runAutomaticReviews, publishScheduledTimetables } = require('../lib/gabsTimetableWorkflow');

async function main() {
  const args = process.argv.slice(2);
  const runArg = args.find(arg => arg.startsWith('--run-id='));
  const publish = args.includes('--publish');
  const recordOnly = args.includes('--record-only');
  // Fallback for the publication worker: publishes timetables approved in
  // advance whose effective date has arrived. Reviewers approved them already.
  const scheduled = args.includes('--publish-scheduled');
  const dryRun = !publish && !recordOnly;
  if (publish && (recordOnly || args.includes('--dry-run'))) throw new Error('Choose one review mode.');
  if (scheduled && (runArg || args.includes('--rebuild'))) throw new Error('Run --publish-scheduled on its own.');
  if (publish && process.env.GABS_AUTO_APPROVE !== '1') throw new Error('Set GABS_AUTO_APPROVE=1 to enable automatic publishing.');
  if (!scheduled && !args.includes('--rebuild') && !runArg) {
    throw new Error('Use --rebuild, --publish-scheduled or --run-id=<check ID> [--dry-run|--publish].');
  }
  const database = new Pool(process.env.FIKA_GABS_DATABASE_CONFIG
    ? JSON.parse(process.env.FIKA_GABS_DATABASE_CONFIG) : { connectionString: process.env.DATABASE_URL });
  try {
    if (scheduled) {
      await ensureTimetableReliabilitySchema(database);
      const result = await publishScheduledTimetables(database);
      console.log(JSON.stringify({ published: result.published.map(item => item.number), failed: result.failed }));
      if (result.failed.length) process.exitCode = 1;
      return;
    }
    let rebuilt = 0;
    if (!dryRun || args.includes('--rebuild')) {
      await ensureTimetableReliabilitySchema(database);
      rebuilt = await rebuildReviewSummaries(database);
    }
    const result = runArg ? await runAutomaticReviews(database, { runId: runArg.slice(9), dryRun, recordOnly }) : { rebuilt };
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  } finally { await database.end(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
