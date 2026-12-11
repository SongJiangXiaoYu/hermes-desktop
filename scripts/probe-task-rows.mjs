import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
const rows = db.prepare(
  "SELECT kind, tier, provider, model, cost_usd, sale_multiplier, status, task_id, uid, error FROM requests WHERE task_id = ? ORDER BY created_at"
).all('task-flow-001');
console.log('任务 task-flow-001 的账本痕迹:');
for (const r of rows) {
  console.log('  kind=' + r.kind + '  model=' + r.model + '  cost=' + r.cost_usd + '  倍率=' + r.sale_multiplier + '  status=' + r.status + '  err=' + (r.error || '-'));
}
console.log('共 ' + rows.length + ' 行');
