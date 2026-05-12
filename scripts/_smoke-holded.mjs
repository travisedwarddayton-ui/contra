import 'dotenv/config';
import { personsCol } from '../src/core/db/mongo.ts';
import { MongoClient } from 'mongodb';

const t = await (await personsCol()).findOne({}, { projection: { tenantId: 1 } });
const client = new MongoClient(process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra');
await client.connect();
const db = client.db(`contra_${t.tenantId.replace(/-/g, '_')}`);

const months = ['2026-01','2026-02','2026-03','2026-04'];
for (const m of months) {
  const [y, mo] = m.split('-');
  const start = new Date(`${m}-01`);
  const end   = new Date(Number(y), Number(mo), 1);
  const rows  = await db.collection('transactions').find({
    source: 'holded', type: 'invoice', currency: 'EUR',
    date: { $gte: start, $lt: end },
  }).toArray();
  const sum = rows.reduce((s,r)=>s+(r.amount||0), 0);
  console.log(`${m} EUR invoices: ${rows.length} rows, sum €${sum.toFixed(2)}`);
}
const top = await db.collection('transactions').find({ source: 'holded' }).sort({ amount: -1 }).limit(3).toArray();
console.log('\nTop-3 by amount:');
for (const r of top) console.log(`  €${r.amount.toFixed(2)} ${r.currency} ${r.partyName} (${r.reference})`);
await client.close();
