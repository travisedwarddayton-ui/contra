import 'dotenv/config';
import { personsCol } from '../src/core/db/mongo.ts';
import { MongoClient } from 'mongodb';

const t = await (await personsCol()).findOne({}, { projection: { tenantId: 1, connectedIntegrations: 1 } });
console.log('connected integrations:', t?.connectedIntegrations?.join(', '));
const client = new MongoClient(process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra');
await client.connect();
const db = client.db(`contra_${t.tenantId.replace(/-/g, '_')}`);
const tokens = await db.collection('oauth_tokens').find({}, { projection: { _id: 0, provider: 1, accountId: 1, expiryDate: 1, updatedAt: 1, needsReauth: 1 } }).toArray();
console.log('\noauth_tokens rows:', tokens.length);
const now = Date.now();
for (const tk of tokens) {
  const exp = new Date(tk.expiryDate ?? 0).toISOString();
  const expired = (tk.expiryDate ?? 0) < now;
  console.log(`  provider=${tk.provider} expires=${exp} ${expired ? 'EXPIRED' : 'live'} updated=${tk.updatedAt}`);
}
const accts = await db.collection('email_accounts').find({}, { projection: { _id: 0, address: 1, provider: 1, isConnected: 1, needsReauth: 1, reauthReason: 1 } }).toArray();
console.log('\nemail_accounts:', accts.length);
for (const a of accts) console.log(`  ${a.address} provider=${a.provider} connected=${a.isConnected} needsReauth=${a.needsReauth ?? false} reason=${a.reauthReason ?? '-'}`);
await client.close();
