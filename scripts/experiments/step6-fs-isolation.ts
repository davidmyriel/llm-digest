/**
 * Step 6 pre-implementation experiment — HISTORICAL RECORD.
 *
 * This experiment confirmed that agent-shell's MountableFs is fully
 * isolated from the OS filesystem, which meant Claude Code (a child
 * process writing to the OS FS) could not have its writes flow through
 * agent-shell's flush(). The skip-flush rollback architecture
 * committed at 779bb0d depended on that flow and therefore did not
 * work as written. The architecture was replaced with staging-then-
 * promote on the Tigris S3 SDK directly — see TIGRIS_FEATURES.md.
 *
 * As of this commit, @tigrisdata/agent-shell is no longer a dependency.
 * To re-run this script you'd need to temporarily reinstall it
 * (`npm install @tigrisdata/agent-shell@0.6.1`) and remove the
 * `scripts/experiments` exclude from tsconfig.json. Kept here because
 * deleting the primary evidence for an architectural change felt wrong.
 *
 * Original behavior: requires fake Tigris creds; never calls flush().
 */
import { TigrisShell } from "@tigrisdata/agent-shell";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

async function main() {
  const shell = new TigrisShell({
    accessKeyId: "experiment-stub",
    secretAccessKey: "experiment-stub",
    bucket: "experiment-stub",
  });

  console.log("--- baseline: shell can see its own writes ---");
  await shell.exec("echo 'from-shell' > /workspace/from-shell.txt");
  const r1 = await shell.exec("cat /workspace/from-shell.txt");
  console.log(
    `shell→shell roundtrip: stdout=${JSON.stringify(r1.stdout.trim())} exit=${r1.exitCode}`,
  );

  console.log("\n--- can the shell see an OS-level path that exists? ---");
  const osTestDir = resolve(process.cwd(), ".step6-experiment-tmp");
  const osTestFile = join(osTestDir, "from-os.txt");
  mkdirSync(osTestDir, { recursive: true });
  writeFileSync(osTestFile, "from-os-write");
  console.log(`OS file exists at ${osTestFile}: ${existsSync(osTestFile)}`);

  // Try to see it from inside the shell (using the absolute OS path).
  const r2 = await shell.exec(`cat '${osTestFile.replace(/\\/g, "/")}'`);
  console.log(
    `shell view of OS path: stdout=${JSON.stringify(r2.stdout.trim())} stderr=${JSON.stringify(r2.stderr.trim())} exit=${r2.exitCode}`,
  );

  // And in the shell's /workspace using the same filename.
  const r3 = await shell.exec("cat /workspace/from-os.txt");
  console.log(
    `shell view of /workspace/from-os.txt: stdout=${JSON.stringify(r3.stdout.trim())} stderr=${JSON.stringify(r3.stderr.trim())} exit=${r3.exitCode}`,
  );

  console.log("\n--- can the OS see the shell's writes? ---");
  // The shell wrote /workspace/from-shell.txt above. Does it show up on disk?
  const candidates = [
    "/workspace/from-shell.txt",
    resolve(process.cwd(), "workspace/from-shell.txt"),
    resolve("/", "workspace/from-shell.txt"),
  ];
  for (const p of candidates) {
    console.log(`  OS sees ${p}? ${existsSync(p)}`);
  }

  console.log("\n--- conclusion ---");
  if (r1.exitCode === 0 && r2.exitCode !== 0 && r3.exitCode !== 0) {
    console.log(
      "agent-shell is filesystem-isolated from the OS. Child-process writes\nwill NOT be visible to flush(). Skip-flush rollback architecture\nrequires a sync-out/work/sync-in shim around the Claude Code invocation.",
    );
  } else if (r1.exitCode === 0 && (r2.exitCode === 0 || r3.exitCode === 0)) {
    console.log(
      "agent-shell appears to share the OS filesystem in some form. Re-check\nbefore concluding — the skip-flush rollback may still work directly.",
    );
  } else {
    console.log(
      "Unexpected baseline result; investigate before drawing conclusions.",
    );
  }

  rmSync(osTestDir, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
