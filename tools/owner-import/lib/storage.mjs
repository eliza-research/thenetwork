const select = 'select v from solo.kv where k=$1'
const idCheck = /^profile-picks:v1:[a-f0-9]{64}$/
export function memberStore({ db, key, expires, now, person, member }) {
  if (!idCheck.test(key) || !Number.isSafeInteger(expires) || !person || !member) throw Error('scope')
  async function lock(tx) {
    await tx.unsafe('select pg_advisory_xact_lock(hashtextextended($1,0))', [key])
  }
  async function put(tx, value) {
    const bytes = JSON.stringify(value)
    if (bytes.length > 12000) throw Error('record')
    await tx.unsafe(
      'insert into solo.kv(k,v,until_at) values ($1,$2,to_timestamp($3::double precision/1000)) on conflict(k) do update set v=excluded.v,until_at=excluded.until_at',
      [key, bytes, expires],
    )
  }
  const get = async (tx) => {
    const [r] = await tx.unsafe(select, [key])
    return r ? JSON.parse(r.v) : null
  }
  async function removeAll() {
    await db.begin(async (tx) => {
      await lock(tx)
      await tx.unsafe('delete from solo.kv where k=$1', [key])
    })
  }
  async function expire(version, at) {
    await db.begin(async (tx) => {
      await lock(tx)
      const row = await get(tx)
      if (!row || row.version !== version) return
      const keep = row.rows.filter((x) => x.until > at)
      if (keep.length !== row.rows.length) await put(tx, { ...row, rows: keep, receipt: null })
    })
  }
  async function write(action) {
    return db.begin(async (tx) => {
      await lock(tx)
      if (expires <= now()) return { error: 'expired' }
      const result = await action(await get(tx))
      if (!result.value) return result.reply
      const [who] = await tx.unsafe(
        "select m.member_id from platform.memberships m join platform.people p on p.id=m.person_id where m.app_id='ntwrk' and p.id=$1 and m.member_id=$2 and m.state='active' and m.review is null and p.deleted_at is null and not exists(select 1 from platform.networks where matching_enabled) for share of m,p",
        [person, member],
      )
      if (!who || !result.current()) return { error: 'verify' }
      await put(tx, result.value)
      if (!result.current()) throw Error('revoked')
      return result.reply
    })
  }
  return { get: () => get(db), write, removeAll, expire }
}
