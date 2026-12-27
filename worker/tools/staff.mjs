import { readFileSync } from 'node:fs';
import { accountValues } from '../src/auth.mjs';

try {
  const [role, studentNo, name] = process.argv.slice(2);
  if (process.argv.length !== 5 || !['teacher', 'editor', 'admin'].includes(role)) {
    throw new Error('用法：node worker/tools/staff.mjs teacher|editor|admin studentNo name（密码从 stdin 读取）');
  }
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  const values = await accountValues({ studentNo, name, password }, role);
  const quoted = values.map(value => `'${value.replaceAll("'", "''")}'`);
  console.log(`INSERT INTO users (id, student_no, name, class_name, role, nickname, password_hash) VALUES (${quoted.join(', ')});`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
