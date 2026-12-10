import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const REPORT_LIMIT = 8_000
const FILE_LIMIT = REPORT_LIMIT * 6 + 256
export const reportName = /^(\d{4}-\d{2}-\d{2})\.([a-f0-9]{64})\.json$/
export const maintenanceTestName = 'maintenance-test.json'
export const maintenanceAuthorizationName = 'maintenance-test-authorization.json'
export const backfillDate = '2026-12-10'
export const backfillName = `backfill-${backfillDate}.json`
export const backfillDraftName = `backfill-${backfillDate}.md`
export const backfillAuthorizationName = `backfill-${backfillDate}-authorization.json`
export const reportDate = (time: number, timezone: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(time)

export function reportPaths() {
  const account = userInfo()
  if (!process.getuid || process.getuid() !== account.uid ||
      process.geteuid?.() !== account.uid || account.uid === 0) throw new Error('unsupported_account')
  const parent = join(account.homedir, '.feishu-agent-bridge')
  const root = join(parent, 'scheduled-report')
  return {
    uid: account.uid, parent, root, config: join(root, 'settings.json'),
    inbox: join(root, 'inbox'), receipts: join(root, 'receipts')
  }
}

export type ReportPaths = ReturnType<typeof reportPaths>

async function refuseMacAcl(path: string): Promise<void> {
  if (process.platform !== 'darwin') return
  const { stdout } = await promisify(execFile)('/bin/ls', ['-lde', path], {
    timeout: 2_000, maxBuffer: 32_768
  })
  if (/^\s*\d+:\s/m.test(stdout)) throw new Error('unsafe_acl')
}

export async function checkReportDirectory(path: string, uid: number): Promise<void> {
  const st = await lstat(path)
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== 0o700 ||
      await realpath(path) !== path) throw new Error('unsafe_directory')
  await refuseMacAcl(path)
}

export async function checkReportPaths(paths: ReportPaths): Promise<void> {
  for (const path of [paths.parent, paths.root, paths.inbox, paths.receipts]) {
    await checkReportDirectory(path, paths.uid)
  }
}

export function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

export async function readPrivateJson(path: string, uid: number) {
  const { text, mtime } = await readPrivateText(path, uid)
  return { value: JSON.parse(text) as unknown, mtime }
}

async function readPrivateText(path: string, uid: number, preserveBOM = false) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await fd.stat()
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== 0o600 ||
        st.nlink !== 1 || st.size > FILE_LIMIT) throw new Error('unsafe_file')
    await refuseMacAcl(path)
    const buffer = Buffer.alloc(st.size)
    const { bytesRead } = await fd.read(buffer)
    const after = await fd.stat()
    if (bytesRead !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
      throw new Error('file_changed')
    }
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBOM }).decode(buffer),
      mtime: st.mtimeMs }
  } finally {
    await fd.close()
  }
}

export async function readBackfillDraft(paths: ReportPaths) {
  const { text: markdown } = await readPrivateText(join(paths.root, backfillDraftName), paths.uid, true)
  if (!markdown.trim() || Buffer.byteLength(markdown) > 24_000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(markdown)) {
    throw new Error('invalid_backfill_markdown')
  }
  return { markdown, sha256: createHash('sha256').update(markdown).digest('hex') }
}

type BackfillTarget = {
  automationId: string; botId: string; appId: string; domain: 'feishu' | 'lark'; chatId: string
}

export async function readAuthorizedBackfill(paths: ReportPaths, settings: BackfillTarget) {
  const file = join(paths.root, backfillAuthorizationName)
  const { value } = await readPrivateJson(file, paths.uid)
  const a = value as (BackfillTarget & { date: string; sha256: string; expiresAt: number }) | null
  const now = Date.now()
  const remaining = (a?.expiresAt ?? 0) - now
  if (!a || Object.keys(a).length !== 8 || a.date !== backfillDate ||
      reportDate(now, 'Asia/Shanghai') !== a.date || typeof a.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(a.sha256) || !Number.isSafeInteger(a.expiresAt) ||
      remaining <= 0 || remaining > 15 * 60_000 ||
      a.automationId !== settings.automationId || a.botId !== settings.botId ||
      a.appId !== settings.appId || a.domain !== settings.domain || a.chatId !== settings.chatId) {
    throw new Error('invalid_backfill_authorization')
  }
  const draft = await readBackfillDraft(paths)
  if (draft.sha256 !== a.sha256) throw new Error('backfill_digest_mismatch')
  const proof = createHash('sha256').update(JSON.stringify([a.date, a.sha256, a.expiresAt, settings])).digest('hex')
  return { ...draft, file, expiresAt: a.expiresAt, proof }
}

export function canRetryBackfill(receipt: unknown) {
  const status = (receipt as { status?: unknown } | null)?.status
  return status === 'rejected' || status === 'not_attempted' || status === 'target_unavailable' ||
    status === 'storage_unavailable' || status === 'in_progress'
}

type Authorization = {
  botId: string; appId: string; chatId: string; domain: 'feishu'
  botOpenId: string; text: string; expiresAt: number
}

export async function readMaintenanceAuthorization(paths: ReportPaths) {
  const file = join(paths.root, maintenanceAuthorizationName)
  const { value } = await readPrivateJson(file, paths.uid)
  const a = value as Authorization | null
  if (!a || Object.keys(a).length !== 7 || typeof a.botId !== 'string' || !a.botId ||
      typeof a.appId !== 'string' || !/^cli_[a-fA-F0-9]{16}$/.test(a.appId) ||
      typeof a.chatId !== 'string' || !/^oc_[a-zA-Z0-9_]+$/.test(a.chatId) ||
      a.domain !== 'feishu' || typeof a.botOpenId !== 'string' || !/^ou_[a-zA-Z0-9_]+$/.test(a.botOpenId) ||
      typeof a.text !== 'string' || !a.text || Buffer.byteLength(a.text) > 512 || /[\u0000-\u001f\u007f]/u.test(a.text) ||
      !Number.isSafeInteger(a.expiresAt) || a.expiresAt <= Date.now()) throw new Error('invalid_maintenance_authorization')
  const digest = createHash('sha256').update(JSON.stringify(a)).digest('hex')
  return { file, authorization: a, digest }
}

export function encodeReport(value: unknown) {
  const report = value as { date?: unknown; markdown?: unknown } | null
  if (!report || typeof report !== 'object' || Object.keys(report).length !== 2 ||
      typeof report.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(report.date) ||
      typeof report.markdown !== 'string') throw new Error('invalid_input')
  const date = report.date
  const time = Date.parse(date)
  const markdown = report.markdown.trim()
  if (!Number.isFinite(time) || reportDate(time, 'UTC') !== date ||
      !markdown || Buffer.byteLength(markdown) > REPORT_LIMIT ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(markdown)) throw new Error('invalid_input')
  const content = JSON.stringify({ date, markdown })
  const digest = createHash('sha256').update(content).digest('hex')
  return { date, markdown, content, name: `${date}.${digest}.json`, marker: `FAB-REPORT-READY ${digest}` }
}

export async function writePrivateAtomic(directory: string, name: string, data: string, replace: boolean) {
  const oneTime = name === maintenanceTestName || name === backfillName
  if (!reportName.test(name) && !oneTime) throw new Error('invalid_filename')
  const temporary = join(directory, `.publish-${randomUUID()}`)
  const target = join(directory, name)
  const fd = await open(temporary, 'wx', 0o600)
  try {
    try {
      await fd.writeFile(data)
      await fd.sync()
    } finally {
      await fd.close()
    }
    if (replace) await rename(temporary, target)
    else await link(temporary, target)
  } finally {
    await unlink(temporary).catch(error => {
      if (!missingFile(error)) throw error
    })
  }
  if (oneTime) {
    const parent = await open(directory, 'r')
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
  }
}
