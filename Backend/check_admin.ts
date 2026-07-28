import { poolPromise } from './db.js';
async function main() {
  const pool = await poolPromise;
  const admins = await pool.request().query('SELECT TOP 20 Id, Email, Password, CreatedAt FROM admin_users ORDER BY CreatedAt DESC');
  console.log('ADMINS', admins.recordset.length);
  console.table(admins.recordset);
  const roles = await pool.request().query('SELECT TOP 20 UserId, Role FROM user_roles');
  console.log('ROLES', roles.recordset.length);
  console.table(roles.recordset);
}
main().catch(e => { console.error(e); process.exit(1); });
