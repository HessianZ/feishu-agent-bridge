// src/worker/feishu/publishReport.ts
import { join as join2 } from "node:path";

// src/worker/feishu/reportFiles.ts
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
var REPORT_LIMIT = 8e3;
var FILE_LIMIT = REPORT_LIMIT * 6 + 256;
var reportName = /^(\d{4}-\d{2}-\d{2})\.([a-f0-9]{64})\.json$/;
var maintenanceTestName = "maintenance-test.json";
var maintenanceAuthorizationName = "maintenance-test-authorization.json";
var backfillDate = "2026-12-10";
var backfillName = `backfill-${backfillDate}.json`;
var backfillDraftName = `backfill-${backfillDate}.md`;
var backfillAuthorizationName = `backfill-${backfillDate}-authorization.json`;
var reportDate = (time, timezone) => new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(time);
function reportPaths() {
  const account = userInfo();
  if (!process.getuid || process.getuid() !== account.uid || process.geteuid?.() !== account.uid || account.uid === 0) throw new Error("unsupported_account");
  const parent = join(account.homedir, ".feishu-agent-bridge");
  const root = join(parent, "scheduled-report");
  return {
    uid: account.uid,
    parent,
    root,
    config: join(root, "settings.json"),
    inbox: join(root, "inbox"),
    receipts: join(root, "receipts")
  };
}
async function refuseMacAcl(path) {
  if (process.platform !== "darwin") return;
  const { stdout } = await promisify(execFile)("/bin/ls", ["-lde", path], {
    timeout: 2e3,
    maxBuffer: 32768
  });
  if (/^\s*\d+:\s/m.test(stdout)) throw new Error("unsafe_acl");
}
async function checkReportDirectory(path, uid) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 4095) !== 448 || await realpath(path) !== path) throw new Error("unsafe_directory");
  await refuseMacAcl(path);
}
async function checkReportPaths(paths) {
  for (const path of [paths.parent, paths.root, paths.inbox, paths.receipts]) {
    await checkReportDirectory(path, paths.uid);
  }
}
function missingFile(error) {
  return error?.code === "ENOENT";
}
async function readPrivateJson(path, uid) {
  const { text, mtime } = await readPrivateText(path, uid);
  return { value: JSON.parse(text), mtime };
}
async function readPrivateText(path, uid, preserveBOM = false) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.uid !== uid || (st.mode & 4095) !== 384 || st.nlink !== 1 || st.size > FILE_LIMIT) throw new Error("unsafe_file");
    await refuseMacAcl(path);
    const buffer = Buffer.alloc(st.size);
    const { bytesRead } = await fd.read(buffer);
    const after = await fd.stat();
    if (bytesRead !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
      throw new Error("file_changed");
    }
    return {
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBOM }).decode(buffer),
      mtime: st.mtimeMs
    };
  } finally {
    await fd.close();
  }
}
async function readBackfillDraft(paths) {
  const { text: markdown } = await readPrivateText(join(paths.root, backfillDraftName), paths.uid, true);
  if (!markdown.trim() || Buffer.byteLength(markdown) > 24e3 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(markdown)) {
    throw new Error("invalid_backfill_markdown");
  }
  return { markdown, sha256: createHash("sha256").update(markdown).digest("hex") };
}
async function readAuthorizedBackfill(paths, settings) {
  const file = join(paths.root, backfillAuthorizationName);
  const { value } = await readPrivateJson(file, paths.uid);
  const a = value;
  const now = Date.now();
  const remaining = (a?.expiresAt ?? 0) - now;
  if (!a || Object.keys(a).length !== 8 || a.date !== backfillDate || reportDate(now, "Asia/Shanghai") !== a.date || typeof a.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(a.sha256) || !Number.isSafeInteger(a.expiresAt) || remaining <= 0 || remaining > 15 * 6e4 || a.automationId !== settings.automationId || a.botId !== settings.botId || a.appId !== settings.appId || a.domain !== settings.domain || a.chatId !== settings.chatId) {
    throw new Error("invalid_backfill_authorization");
  }
  const draft = await readBackfillDraft(paths);
  if (draft.sha256 !== a.sha256) throw new Error("backfill_digest_mismatch");
  const proof = createHash("sha256").update(JSON.stringify([a.date, a.sha256, a.expiresAt, settings])).digest("hex");
  return { ...draft, file, expiresAt: a.expiresAt, proof };
}
function canRetryBackfill(receipt) {
  const status = receipt?.status;
  return status === "rejected" || status === "not_attempted" || status === "target_unavailable" || status === "storage_unavailable" || status === "in_progress";
}
async function readMaintenanceAuthorization(paths) {
  const file = join(paths.root, maintenanceAuthorizationName);
  const { value } = await readPrivateJson(file, paths.uid);
  const a = value;
  if (!a || Object.keys(a).length !== 7 || typeof a.botId !== "string" || !a.botId || typeof a.appId !== "string" || !/^cli_[a-fA-F0-9]{16}$/.test(a.appId) || typeof a.chatId !== "string" || !/^oc_[a-zA-Z0-9_]+$/.test(a.chatId) || a.domain !== "feishu" || typeof a.botOpenId !== "string" || !/^ou_[a-zA-Z0-9_]+$/.test(a.botOpenId) || typeof a.text !== "string" || !a.text || Buffer.byteLength(a.text) > 512 || /[\u0000-\u001f\u007f]/u.test(a.text) || !Number.isSafeInteger(a.expiresAt) || a.expiresAt <= Date.now()) throw new Error("invalid_maintenance_authorization");
  const digest = createHash("sha256").update(JSON.stringify(a)).digest("hex");
  return { file, authorization: a, digest };
}
function encodeReport(value) {
  const report = value;
  if (!report || typeof report !== "object" || Object.keys(report).length !== 2 || typeof report.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(report.date) || typeof report.markdown !== "string") throw new Error("invalid_input");
  const date = report.date;
  const time = Date.parse(date);
  const markdown = report.markdown.trim();
  if (!Number.isFinite(time) || reportDate(time, "UTC") !== date || !markdown || Buffer.byteLength(markdown) > REPORT_LIMIT || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(markdown)) throw new Error("invalid_input");
  const content = JSON.stringify({ date, markdown });
  const digest = createHash("sha256").update(content).digest("hex");
  return { date, markdown, content, name: `${date}.${digest}.json`, marker: `FAB-REPORT-READY ${digest}` };
}
async function writePrivateAtomic(directory, name, data, replace) {
  const oneTime = name === maintenanceTestName || name === backfillName;
  if (!reportName.test(name) && !oneTime) throw new Error("invalid_filename");
  const temporary = join(directory, `.publish-${randomUUID()}`);
  const target = join(directory, name);
  const fd = await open(temporary, "wx", 384);
  try {
    try {
      await fd.writeFile(data);
      await fd.sync();
    } finally {
      await fd.close();
    }
    if (replace) await rename(temporary, target);
    else await link(temporary, target);
  } finally {
    await unlink(temporary).catch((error) => {
      if (!missingFile(error)) throw error;
    });
  }
  if (oneTime) {
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
}

// src/worker/feishu/publishReport.ts
async function main() {
  const [command, date, digest, extra] = process.argv.slice(2);
  const paths = reportPaths();
  await checkReportPaths(paths);
  if (process.argv.length === 3 && command === `backfill-${backfillDate}-digest`) {
    console.log((await readBackfillDraft(paths)).sha256);
    return;
  }
  if (process.argv.length === 3 && command === `backfill-${backfillDate}-receipt`) {
    const receipt = await readPrivateJson(join2(paths.receipts, backfillName), paths.uid);
    console.log(JSON.stringify(receipt.value));
    return;
  }
  if (process.argv.length === 3 && command === `backfill-${backfillDate}`) {
    try {
      const receipt = await readPrivateJson(join2(paths.receipts, backfillName), paths.uid);
      if (!canRetryBackfill(receipt.value)) throw new Error("backfill_already_consumed");
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
    const { value } = await readPrivateJson(paths.config, paths.uid);
    const settings = value;
    if (settings?.mode !== "send" || settings.timezone !== "Asia/Shanghai") throw new Error("backfill_disabled");
    const { proof } = await readAuthorizedBackfill(paths, settings);
    await writePrivateAtomic(paths.inbox, backfillName, JSON.stringify(proof), false);
    return;
  }
  if (command === "maintenance-receipt" && process.argv.length === 3) {
    const receipt = await readPrivateJson(join2(paths.receipts, maintenanceTestName), paths.uid);
    console.log(JSON.stringify(receipt.value));
    return;
  }
  if (command === "maintenance-test" && process.argv.length === 3) {
    const { digest: digest2 } = await readMaintenanceAuthorization(paths);
    await writePrivateAtomic(paths.inbox, maintenanceTestName, JSON.stringify(digest2), false);
    return;
  }
  if (command === "receipt" && !extra && reportName.test(`${date}.${digest}.json`)) {
    const receipt = await readPrivateJson(join2(paths.receipts, `${date}.${digest}.json`), paths.uid);
    console.log(JSON.stringify(receipt.value));
    return;
  }
  if (command !== "publish" || !date || digest || process.stdin.isTTY) {
    throw new Error("usage");
  }
  await readPrivateJson(paths.config, paths.uid);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > REPORT_LIMIT) throw new Error("report_too_large");
    chunks.push(chunk);
  }
  const markdown = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const report = encodeReport({ date, markdown });
  try {
    await writePrivateAtomic(paths.inbox, report.name, report.content, false);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = await readPrivateJson(join2(paths.inbox, report.name), paths.uid);
    if (encodeReport(existing.value).content !== report.content) throw new Error("conflicting_report");
  }
  console.log(report.marker);
}
main().catch((error) => {
  const code = error?.code;
  const message = error instanceof Error ? error.message : "";
  console.error(`Scheduled report: ${code === "ENOENT" ? "not configured or receipt pending" : /^[a-z_]+$/.test(message) ? message : "delivery file rejected"}`);
  process.exitCode = 1;
});
