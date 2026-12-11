import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
const rows = db.prepare('SELECT id,label,status FROM accounts ORDER BY created_at DESC LIMIT 4').all();
console.log(JSON.stringify(rows, null, 1));
