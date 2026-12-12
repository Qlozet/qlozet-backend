// scripts/backfill-transaction-channels.ts
//
// Gives old transactions their real channel. TransactionService.create used
// to drop it, so top-ups, refunds, payouts, wallet payments and reservation
// fees were all saved as 'checkout'. Payment confirmation, the top-up check,
// payout webhooks (a failed payout returning money to the vendor) and order
// refunds all route on the channel, so those rows were handled as card
// checkouts or not at all. The rule is inferChannel; rows it can't tell
// stay as they are. Safe to run again: only 'checkout' rows are looked at.
//
// Usage:
//   npm run backfill:transaction-channels -- --dry   # report only
//   npm run backfill:transaction-channels            # apply
//   On Fly: node dist/scripts/backfill-transaction-channels.js --dry
//
import * as dotenv from 'dotenv';
import mongoose from 'mongoose';
import { inferChannel } from '../src/modules/transactions/transaction-channel';

dotenv.config();

async function run() {
  const dryRun = process.argv.includes('--dry');
  const uri =
    process.env.MONGO_URI ||
    process.env.MONGODB_URI ||
    process.env.DATABASE_URL;
  if (!uri) {
    console.error('MONGO_URI is not set in the environment (.env).');
    process.exit(1);
  }

  await mongoose.connect(uri);
  const transactions = mongoose.connection.collection('transactions');

  const rows = await transactions
    .find(
      { channel: 'checkout' },
      { projection: { reference: 1, channel: 1, type: 1, description: 1, metadata: 1 } },
    )
    .toArray();

  const counts: Record<string, number> = {};
  const ops: any[] = [];
  for (const row of rows) {
    const channel = inferChannel(row as any);
    if (!channel) continue;
    counts[channel] = (counts[channel] ?? 0) + 1;
    ops.push({
      updateOne: {
        filter: { _id: row._id, channel: 'checkout' },
        update: { $set: { channel } },
      },
    });
  }

  console.log(`${rows.length} rows saved as 'checkout'; ${ops.length} get their real channel:`);
  for (const [channel, n] of Object.entries(counts)) console.log(`  ${channel}: ${n}`);

  if (dryRun) {
    console.log('Dry run: nothing written.');
  } else if (ops.length) {
    const res = await transactions.bulkWrite(ops, { ordered: false });
    console.log(`Updated ${res.modifiedCount}.`);
  }
  await mongoose.disconnect();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
