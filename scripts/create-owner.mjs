// Generates the SQL that creates YOUR platform owner login. Usage (password is read from the
// environment so it never lands in shell history or this repo):
//   OWNER_PASSWORD='your-long-password' node scripts/create-owner.mjs you@example.com "Your Name" > owner.sql
//   wrangler d1 execute school-platform --remote --file owner.sql    (then delete owner.sql)
import { hashPassword, passwordIsStrong } from '../src/lib/crypto.js';
const [email, name] = process.argv.slice(2);
const pw = process.env.OWNER_PASSWORD;
if (!email || !name || !passwordIsStrong(pw)) { console.error('Need email, name and OWNER_PASSWORD (10+ chars, letters and numbers)'); process.exit(1); }
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
console.log(`INSERT INTO platform_admins (email,full_name,password_hash,is_owner) VALUES (${q(email.toLowerCase())},${q(name)},${q(await hashPassword(pw))},1);`);
