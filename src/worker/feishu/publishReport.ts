import { join } from 'node:path'
import {
  checkReportPaths, encodeReport, maintenanceTestName, readMaintenanceAuthorization, readPrivateJson, REPORT_LIMIT, reportName,
  reportPaths, writePrivateAtomic
} from './reportFiles'

async function main() {
  const [command, date, digest, extra] = process.argv.slice(2)
  const paths = reportPaths()
  await checkReportPaths(paths)
  if (command === 'maintenance-receipt' && process.argv.length === 3) {
    const receipt = await readPrivateJson(join(paths.receipts, maintenanceTestName), paths.uid)
    console.log(JSON.stringify(receipt.value))
    return
  }
  if (command === 'maintenance-test' && process.argv.length === 3) {
    const { digest } = await readMaintenanceAuthorization(paths)
    await writePrivateAtomic(paths.inbox, maintenanceTestName, JSON.stringify(digest), false)
    return
  }
  if (command === 'receipt' && !extra && reportName.test(`${date}.${digest}.json`)) {
    const receipt = await readPrivateJson(join(paths.receipts, `${date}.${digest}.json`), paths.uid)
    console.log(JSON.stringify(receipt.value))
    return
  }
  if (command !== 'publish' || !date || digest || process.stdin.isTTY) {
    throw new Error('usage')
  }
  await readPrivateJson(paths.config, paths.uid)
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > REPORT_LIMIT) throw new Error('report_too_large')
    chunks.push(chunk)
  }
  const markdown = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  const report = encodeReport({ date, markdown })
  try {
    await writePrivateAtomic(paths.inbox, report.name, report.content, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = await readPrivateJson(join(paths.inbox, report.name), paths.uid)
    if (encodeReport(existing.value).content !== report.content) throw new Error('conflicting_report')
  }
  console.log(report.marker)
}

main().catch(error => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const message = error instanceof Error ? error.message : ''
  console.error(`Scheduled report: ${code === 'ENOENT' ? 'not configured or receipt pending'
    : /^[a-z_]+$/.test(message) ? message : 'delivery file rejected'}`)
  process.exitCode = 1
})
