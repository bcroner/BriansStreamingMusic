// Jobs for whoever runs the server:  npm run admin -- <command> <handle>
import { randomBytes } from 'node:crypto';
import { configFromEnv } from './src/config.js';
import { openDb } from './src/db.js';
import { hashPassword } from './src/auth.js';

const [command, handle] = process.argv.slice(2);
const commands = {
  async 'make-admin'(db, user) {
    db.run('UPDATE users SET admin = 1 WHERE id = ?', user.id);
    return `${user.handle} can now review reports at /admin.`;
  },
  async 'remove-admin'(db, user) {
    db.run('UPDATE users SET admin = 0 WHERE id = ?', user.id);
    return `${user.handle} is no longer an admin.`;
  },
  async 'reset-password'(db, user) {
    const password = randomBytes(12).toString('base64url');
    db.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(password), user.id);
    db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
    return `New password for ${user.handle}: ${password}\nThey are signed out everywhere and should change it in Settings.`;
  },
};

if (!commands[command] || !handle) {
  console.error(`Usage: npm run admin -- <${Object.keys(commands).join('|')}> <handle>`);
  process.exit(1);
}
const db = openDb(configFromEnv(process.env).dataDir);
const user = db.get('SELECT * FROM users WHERE domain IS NULL AND handle = ?', handle.toLowerCase());
if (!user) {
  console.error(`No account called ${handle}.`);
  process.exitCode = 1;
} else {
  console.log(await commands[command](db, user));
}
db.close();
