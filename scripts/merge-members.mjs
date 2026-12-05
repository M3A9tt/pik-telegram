// Сливает второй аккаунт сотрудника в основной: все записи переходят к основному, второй отключается.
//
//   npm run members:merge -- <лишний id> <основной id>            — проверка: отчёт, транзакция откатывается
//   npm run members:merge -- <лишний id> <основной id> --apply    — то же, с фиксацией
//
// id — Telegram ID из раздела «Команда» или из базы (members.id).
// Ссылки на сотрудника находятся автоматически по внешним ключам на members, поэтому новые таблицы подхватываются сами.
// Если у основного аккаунта уже есть такая же запись (подписка, отметка явки за тот же день), запись лишнего удаляется.
// Лишний аккаунт не удаляется, а отключается: так история входов и заявок остаётся целой.

import pg from 'pg'

const apply = process.argv.includes('--apply')
const [from, to] = process.argv.slice(2).filter(arg => arg !== '--apply')
if (!from || !to || from === to) throw new Error('Укажите: <лишний id> <основной id> [--apply]')
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const db = await pool.connect()
const quote = name => '"' + name.replaceAll('"', '""') + '"'
try {
  await db.query('BEGIN')
  const { rows: people } = await db.query('SELECT id, name, role, active FROM members WHERE id = ANY($1) FOR UPDATE', [[from, to]])
  const extra = people.find(row => row.id === from), main = people.find(row => row.id === to)
  if (!extra || !main) throw new Error('Не найден один из аккаунтов.')
  if (from === process.env.PIK_ADMIN_TELEGRAM_ID) throw new Error('Аккаунт владельца сливать нельзя.')
  console.log(`Лишний: ${extra.id} (${extra.role}${extra.active ? '' : ', отключён'}) → основной: ${main.id} (${main.role})`)

  // Все столбцы, ссылающиеся на members, и уникальные ключи их таблиц.
  const { rows: links } = await db.query(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col,
      coalesce((SELECT json_agg(json_build_object('cols', (SELECT json_agg(k.attname) FROM pg_attribute k
          WHERE k.attrelid = i.indrelid AND k.attnum = ANY(i.indkey)), 'partial', i.indpred IS NOT NULL))
        FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indisunique AND a.attnum = ANY(i.indkey)), '[]') AS uniques
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.confrelid = 'members'::regclass AND c.contype = 'f' ORDER BY 1, 2`)
  let moved = 0
  for (const { tbl, col, uniques } of links) {
    // Сначала убираем записи лишнего, которые после переноса совпали бы с записями основного.
    let dropped = 0
    for (const unique of uniques) {
      if (unique.partial) continue
      const others = unique.cols.filter(name => name !== col)
      const match = others.map(name => `o.${quote(name)} = t.${quote(name)}`).join(' AND ')
      dropped += (await db.query(`DELETE FROM ${tbl} t WHERE t.${quote(col)} = $1 AND EXISTS (
        SELECT FROM ${tbl} o WHERE o.${quote(col)} = $2${match ? ' AND ' + match : ''})`, [from, to])).rowCount
    }
    const result = await db.query(`UPDATE ${tbl} SET ${quote(col)} = $2 WHERE ${quote(col)} = $1`, [from, to])
    moved += result.rowCount
    if (result.rowCount || dropped) console.log(`  ${tbl}.${col}: перенесено ${result.rowCount}${dropped ? `, совпавших удалено ${dropped}` : ''}`)
  }
  await db.query('UPDATE members SET active = false WHERE id = $1', [from])
  console.log(`Итого перенесено записей: ${moved}. Лишний аккаунт отключён.`)
  await db.query(apply ? 'COMMIT' : 'ROLLBACK')
  console.log(apply ? 'Готово, изменения сохранены.' : 'Проверка: ничего не изменено. Для применения добавьте --apply.')
} catch (error) {
  await db.query('ROLLBACK')
  throw error
} finally {
  db.release()
  await pool.end()
}
