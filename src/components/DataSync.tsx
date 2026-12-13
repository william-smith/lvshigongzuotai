import { useRef, useState, type FormEvent } from 'react'
import { Icon } from './Icon'
import { runSync, type SyncReport, type TableSyncStat } from '../lib/syncOps'
import { readCustom, normalizeRestBase } from '../lib/apiConfig'
import { clearCloudBinding, cloudAccountEmail, cloudAccountUid, signInToCloud, useAuth } from '../lib/auth'

/**
 * 云端公开库 ↔ 自建库 的双向增量同步（仅 role=nas 的账号可见）。
 *
 * token（云端新 secret key / NAS service_role）**只存在当前页面内存里，不写入 localStorage**——
 * 它是全表读写的钥匙，刷新即清空，避免长期留在浏览器里。
 *
 * 自建库的地址与 anon key 来自本人在「设置→数据源」填写并保存在本机的内容，
 * **不进构建包**——公开产物里不会出现任何人的自建库地址。
 */

const CLOUD_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '').replace(/\/+$/, '')

/**
 * 网关 apikey：云端用构建内置的公开 anon key；自建库用本机保存的那条。
 * kong 只比对 apikey 是否在白名单，真正的权限由 Bearer 里的 JWT + 库 RLS 决定，
 * 因此动态签发的短期 token 走 Bearer 就能通过网关，不必登记进白名单。
 */
const CLOUD_ANON = ((import.meta.env.VITE_API_KEY as string | undefined) ?? '').trim()

export function DataSync() {
  const [cloudBase, setCloudBase] = useState(CLOUD_BASE)
  const [cloudToken, setCloudToken] = useState('')
  const [nasBase, setNasBase] = useState(() => readCustom().base)
  const [nasToken, setNasToken] = useState('')
  const [showTokens, setShowTokens] = useState(false)

  const [running, setRunning] = useState(false)
  const [log, setLog] = useState<TableSyncStat[]>([])
  const [report, setReport] = useState<SyncReport | null>(null)
  const [err, setErr] = useState('')

  // 一次性绑定云端账号：同步需用云端 uid 标记归属（绑定后本机永久记住）
  const [hasCloudUid, setHasCloudUid] = useState(() => Boolean(cloudAccountUid()))
  const [bindEmail, setBindEmail] = useState('')
  const [bindPw, setBindPw] = useState('')
  const [bindErr, setBindErr] = useState('')
  const [bindBusy, setBindBusy] = useState(false)
  /** 绑定表单的密码框 DOM 引用：密码管理器自动填充不触发 React onChange 时兜底取值 */
  const bindPwRef = useRef<HTMLInputElement | null>(null)

  const bothConfigured = Boolean(cloudBase.trim() && nasBase.trim())

  const bindCloud = async (e: FormEvent) => {
    e.preventDefault()
    // 兜底：密码管理器（Bitwarden 等）直接改 DOM、不触发 React onChange，
    // 输入框看着已填但 state 里是空串 → 提交空密码 → 误报「邮箱或密码不对」。
    const domPw = bindPwRef.current?.value ?? ''
    const effPw = bindPw || domPw
    if (!bindEmail.trim() || !effPw) {
      setBindErr('请填写云端账号邮箱和密码')
      return
    }
    setBindBusy(true)
    setBindErr('')
    const r = await signInToCloud(bindEmail.trim(), effPw)
    setBindBusy(false)
    if (!r.ok) {
      setBindErr(r.error || '登录云端失败')
      return
    }
    setHasCloudUid(true)
    setBindErr('')
  }

  /** 更换绑定的云端账号：清掉已记住的云端 uid / 会话，回到绑定表单 */
  const rebindCloud = () => {
    clearCloudBinding()
    setHasCloudUid(false)
    setBindErr('')
    setBindPw('')
  }

  const start = async () => {
    setErr('')
    if (!cloudBase.trim() || !nasBase.trim()) {
      setErr('两边的接口地址都不能为空')
      return
    }
    if (!cloudToken.trim() || !nasToken.trim()) {
      setErr('请填写两边的 token（云端 secret key、NAS service_role，同步需要绕过 RLS 的全表读写权限）')
      return
    }
    // 同步给云端行打「归属 uid」必须取自云端本人账号，不能用当前 NAS 会话的 uid，
    // 否则写进云端的行主人是 NAS uid，切回云端登录后 RLS 按 auth.uid() 过滤会整批看不见。
    const cloudUid = cloudAccountUid()
    if (!cloudUid) {
      setErr('请先在上方「绑定你的云端账号」——同步需要用云端 uid 标记归属。')
      return
    }
    setRunning(true)
    setLog([])
    setReport(null)
    try {
      const r = await runSync(
        // 云端是所有律师共用的多租户库：必须带上自己的 uid，只同步归属自己的行
        {
          base: cloudBase,
          token: cloudToken.trim(),
          anonKey: CLOUD_ANON || undefined,
          scopeUid: cloudUid,
        },
        // 自建库是本人独用，全表都是自己的，不做归属过滤。
        // 基址强制归一化：手填漏 /rest/v1（或多写 /api）会打到反代的 HTML 页上，
        // 表现为全部表报 `Unexpected token '<' … not valid JSON`。
        { base: normalizeRestBase(nasBase), token: nasToken.trim(), anonKey: readCustom().key || undefined },
        (s) => setLog((l) => [...l, s]),
      )
      setReport(r)
    } catch (e) {
      setErr((e as Error).message || '同步失败')
    } finally {
      setRunning(false)
    }
  }

  const rows = report?.stats ?? log

  const { email: nasEmail } = useAuth()
  const cloudEmail = cloudAccountEmail()

  return (
    <div className="mt-4 rounded-xl border border-line bg-white p-5">
      <div className="flex items-center gap-2 mb-1">
        <Icon name="sync" className="w-4 h-4 text-ink-2" />
        <div className="text-sm font-semibold text-ink">双向同步（云端 ↔ NAS）</div>
      </div>
      <p className="text-xs text-ink-3 mb-4 leading-relaxed">
        按主键逐表比对，两边都有以<strong className="text-ink-2">较新</strong>的为准；判不出的记为「冲突」、两边不动。
        <br />
        你只需填两边的 token：云端填 <strong className="text-ink-2">secret key</strong>（`sb_secret_` 开头），NAS 填{' '}
        <strong className="text-ink-2">service_role key</strong>（token 仅存本页）。
      </p>

      {/* 一次性绑定云端账号：同步需用云端 uid 标记归属，绑定后本机永久记住 */}
      {!hasCloudUid && (
        <form onSubmit={bindCloud} className="mb-4 rounded-lg border border-brand/30 bg-brand/5 p-4">
          <div className="text-xs font-medium text-ink-2 mb-1">先绑定你的云端账号（一次性）</div>
          <p className="text-2xs text-ink-3 leading-relaxed mb-3">
            写入云端时要用你<strong className="text-ink-2">云端账号的 uid</strong> 标记归属，
            否则切回云端后 RLS 会过滤掉这些行。登录一次即绑定，本机永久记住。
          </p>
          <input
            type="email"
            autoComplete="username"
            value={bindEmail}
            onChange={(e) => setBindEmail(e.target.value)}
            placeholder="云端账号邮箱"
            className="w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand mb-1.5"
          />
          <input
            ref={bindPwRef}
            type="password"
            autoComplete="current-password"
            value={bindPw}
            onChange={(e) => setBindPw(e.target.value)}
            placeholder="云端账号密码"
            className="w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand"
          />
          {bindErr && (
            <div className="mt-2 px-2.5 py-1.5 rounded-lg bg-danger/6 border border-danger/20 text-2xs text-danger">
              {bindErr}
            </div>
          )}
          <button
            type="submit"
            disabled={bindBusy}
            className="mt-3 px-3.5 h-9 rounded-lg bg-brand hover:bg-brand-hover disabled:opacity-60 text-white text-xs font-medium transition-colors"
          >
            {bindBusy ? '正在绑定…' : '绑定云端账号并继续'}
          </button>
        </form>
      )}

      {/* 云端侧 */}
      <div className="rounded-lg border border-line bg-canvas/50 p-3.5 mb-2.5">
        <div className="flex items-center gap-2 mb-2.5">
          <Icon name="cloud" className="w-3.5 h-3.5 text-ink-3 shrink-0" />
          <span className="text-xs font-semibold text-ink-2 shrink-0">云端 Supabase</span>
          {hasCloudUid ? (
            <>
              <span className="flex items-center gap-1 text-2xs text-ink-3 min-w-0" title={cloudEmail || ''}>
                <Icon name="user" className="w-3 h-3 shrink-0" />
                <span className="truncate">{cloudEmail || '已绑定'}</span>
              </span>
              <button
                type="button"
                onClick={rebindCloud}
                title="改为绑定另一个云端账号"
                className="ml-auto shrink-0 text-2xs text-brand hover:underline transition-colors"
              >
                更换账号
              </button>
            </>
          ) : (
            <span className="text-2xs text-warn">未绑定账号</span>
          )}
        </div>
        <input
          value={cloudBase}
          onChange={(e) => setCloudBase(e.target.value)}
          placeholder="https://xxx.supabase.co/rest/v1"
          className="w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand"
        />
        <input
          type={showTokens ? 'text' : 'password'}
          value={cloudToken}
          onChange={(e) => setCloudToken(e.target.value)}
          placeholder="secret key（sb_secret_ 开头 · Supabase 控制台 → Project settings → API keys）"
          autoComplete="off"
          className="mt-1.5 w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand font-mono"
        />
      </div>

      {/* NAS 侧 */}
      <div className="rounded-lg border border-line bg-canvas/50 p-3.5">
        <div className="flex items-center gap-2 mb-2.5">
          <Icon name="device" className="w-3.5 h-3.5 text-ink-3 shrink-0" />
          <span className="text-xs font-semibold text-ink-2 shrink-0">NAS 自建库</span>
          <span className="flex items-center gap-1 text-2xs text-ink-3 min-w-0" title={nasEmail}>
            <Icon name="user" className="w-3 h-3 shrink-0" />
            <span className="truncate">{nasEmail || '当前登录账号'}</span>
          </span>
        </div>
        <input
          value={nasBase}
          onChange={(e) => setNasBase(e.target.value)}
          placeholder="https://你的反代域名/rest/v1"
          className="w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand"
        />
        <input
          type={showTokens ? 'text' : 'password'}
          value={nasToken}
          onChange={(e) => setNasToken(e.target.value)}
          placeholder="service_role token（NAS 的 .env 里 SERVICE_ROLE_KEY）"
          autoComplete="off"
          className="mt-1.5 w-full h-9 px-3 rounded-lg border border-line bg-white text-xs text-ink outline-none focus:border-brand font-mono"
        />
      </div>

      <label className="flex items-center gap-2 mt-3 text-2xs text-ink-3 select-none">
        <input
          type="checkbox"
          checked={showTokens}
          onChange={(e) => setShowTokens(e.target.checked)}
          className="w-3.5 h-3.5 accent-[#1D4ED8]"
        />
        显示 token
      </label>

      {!bothConfigured && (
        <div className="mt-3 rounded-lg bg-[#FFFAEB] border border-[#FEDF89] px-3 py-2 text-2xs text-warn leading-relaxed">
          未内置后端地址，请在上方手动填写两边接口地址。
        </div>
      )}

      <button
        type="button"
        onClick={start}
        disabled={running}
        className="mt-4 w-full h-10 rounded-lg bg-brand hover:bg-brand-hover disabled:opacity-60 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors"
      >
        {running && <span className="w-3.5 h-3.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />}
        {running ? `同步中…（${log.length}/8 表）` : '开始双向同步'}
      </button>

      {err && (
        <div className="mt-3 px-3 py-2 rounded-lg bg-danger/6 border border-danger/20 text-xs text-danger">{err}</div>
      )}

      {rows.length > 0 && (
        <div className="mt-4">
          <div className="text-xs font-medium text-ink-2 mb-2">同步结果</div>
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full text-2xs">
              <thead className="bg-canvas text-ink-3">
                <tr>
                  <th className="text-left font-medium px-2.5 py-1.5">表</th>
                  <th className="text-right font-medium px-2 py-1.5">补→NAS</th>
                  <th className="text-right font-medium px-2 py-1.5">补→云</th>
                  <th className="text-right font-medium px-2 py-1.5">云较新</th>
                  <th className="text-right font-medium px-2 py-1.5">NAS较新</th>
                  <th className="text-right font-medium px-2 py-1.5">删除</th>
                  <th className="text-right font-medium px-2 py-1.5">冲突</th>
                  <th className="text-right font-medium px-2 py-1.5">一致</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.table} className="border-t border-line">
                    <td className="px-2.5 py-1.5 text-ink font-mono">{s.table}</td>
                    {s.error ? (
                      <td colSpan={7} className="px-2 py-1.5 text-right text-danger">
                        {s.error}
                      </td>
                    ) : (
                      <>
                        <td className="px-2 py-1.5 text-right tabular-nums text-ink-2">{s.onlyCloud || ''}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-ink-2">{s.onlyNas || ''}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-ink-2">{s.cloudNewer || ''}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-ink-2">{s.nasNewer || ''}</td>
                        <td
                          className={`px-2 py-1.5 text-right tabular-nums ${s.deleted ? 'text-danger font-medium' : 'text-ink-2'}`}
                        >
                          {s.deleted || ''}
                        </td>
                        <td
                          className={`px-2 py-1.5 text-right tabular-nums ${s.conflicts ? 'text-warn font-medium' : 'text-ink-2'}`}
                        >
                          {s.conflicts || ''}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-ink-3">{s.unchanged || ''}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {report && (
            <div className="mt-2.5 text-2xs text-ink-3 leading-relaxed">
              写入 <span className="text-ink-2 font-medium">{report.written}</span> 行
              {report.deleted > 0 && (
                <span>
                  {' '}
                  · 删除 <span className="text-danger font-medium">{report.deleted}</span> 行
                </span>
              )}
              {' '}· 耗时{' '}
              <span className="text-ink-2 font-medium">{((report.finishedAt - report.startedAt) / 1000).toFixed(1)}s</span>
              {report.conflictTotal > 0 && (
                <span className="text-warn">
                  {' '}
                  · 有 <span className="font-medium">{report.conflictTotal}</span> 行无法自动判定，两边均已保留未改
                </span>
              )}
              {report.hasError && <span className="text-danger"> · 部分表失败（见上表）</span>}
            </div>
          )}

          {/* 同步明细：默认收起，点开看这次动了哪些案件、哪些字段从什么变成什么 */}
          {report && report.details.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer select-none text-2xs text-ink-2 hover:text-ink">
                本次同步明细（{report.details.length} 行 · 点开查看改动内容）
              </summary>
              <div className="mt-1.5 max-h-72 overflow-auto rounded-lg border border-line bg-canvas px-2.5 py-2 space-y-1.5">
                {report.details.slice(0, 300).map((d, i) => (
                  <div key={`${d.table}-${d.id}-${i}`} className="text-2xs leading-snug">
                    <div className="text-ink">
                      <span className="font-mono text-ink-3">[{d.table}]</span>{' '}
                      {d.caseName && <strong className="font-semibold">{d.caseName}</strong>}
                      {d.label && <span className="text-ink-2"> · {d.label}</span>}
                      <span className="ml-1 text-ink-3">{d.dir === 'toNas' ? '→NAS' : '→云'}</span>
                      {d.kind === 'add' && <span className="ml-1 text-brand">新增</span>}
                      {d.kind === 'delete' && (
                        <span className="ml-1 text-danger">已删除（按对端墓碑同步删除）</span>
                      )}
                      {d.kind === 'update' && d.changes.length === 0 && (
                        <span className="ml-1 text-ink-3">内容无可见变化（覆盖写入）</span>
                      )}
                    </div>
                    {d.changes.length > 0 && (
                      <div className="pl-3 space-y-0.5">
                        {d.changes.map((ch) => (
                          <div key={ch.field} className="text-ink-2">
                            · {ch.label}：<span className="text-ink-3 line-through">{ch.from}</span> →{' '}
                            <span className="text-ink">{ch.to}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {report.details.length > 300 && (
                  <div className="text-2xs text-ink-3">…其余 {report.details.length - 300} 行略</div>
                )}
              </div>
            </details>
          )}

          {report && report.conflicts.length > 0 && (
            <div className="mt-2 rounded-lg border border-[#FEDF89] bg-[#FFFAEB] px-3 py-2.5 space-y-2.5">
              <div className="text-2xs font-medium text-warn">
                冲突明细（共 {report.conflicts.length} 行，两边均保留未改，需人工取舍）
              </div>
              {report.conflicts.map((c, i) => {
                const enc = c.diffs.filter((d) => d.field.endsWith('_enc'))
                const plain = c.diffs.filter((d) => !d.field.endsWith('_enc'))
                return (
                  <div
                    key={`${c.table}-${c.id}-${i}`}
                    className="rounded-md bg-white/80 border border-[#FEDF89] px-2.5 py-2 space-y-1"
                  >
                    {/* 第一行：哪张表 · 哪个案子 · 哪条数据 */}
                    <div className="text-2xs text-ink">
                      <span className="font-mono text-ink-3">[{c.table}]</span>{' '}
                      {c.caseName && <strong className="font-semibold">{c.caseName}</strong>}
                      {c.label && <span className="text-ink-2"> · {c.label}</span>}
                      <span className="ml-1 font-mono text-ink-3">id={c.id}</span>
                    </div>

                    {/* 普通字段：字段名一行，云 / NAS 各占一行对齐 */}
                    {plain.map((d) => (
                      <div key={d.field} className="text-2xs leading-snug">
                        <div className="text-ink-2">
                          · {d.label}
                          <span className="text-ink-3">（{d.field}）</span>
                        </div>
                        <div className="pl-3">
                          <span className="text-ink-3">云　</span>
                          <span className="text-ink">{d.cloud}</span>
                        </div>
                        <div className="pl-3">
                          <span className="text-ink-3">NAS</span>
                          <span className="text-ink">{d.nas}</span>
                        </div>
                      </div>
                    ))}

                    {/* 密文字段合并一行，不逐条刷屏 */}
                    {enc.length > 0 && (
                      <div className="text-2xs text-ink-3">
                        · 密文不一致（{enc.map((d) => d.field).join('、')}）：需在原App打开对照或解密后比对
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex items-start gap-2 px-1">
        <Icon name="shield" className="w-3.5 h-3.5 text-ink-3 mt-0.5 shrink-0" />
        <p className="text-[11px] text-ink-3 leading-relaxed">
          NAS token 取 <span className="font-mono">.env</span> 的{' '}
          <span className="font-mono">SERVICE_ROLE_KEY</span>（旧 JWT，`eyJ` 开头）；云端填{' '}
          <span className="font-mono">secret key</span>（`sb_secret_` 开头，Supabase 控制台{' '}
          <span className="font-mono">Project Settings → API keys</span>）
        </p>
      </div>
    </div>
  )
}
