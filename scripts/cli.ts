/**
 * Entry point for `npm run start <command>`.
 *
 * `npm run start ingest` invokes `tsx scripts/cli.ts ingest`; npm 7+ forwards
 * the positional arg "ingest" to the script. cli.ts dispatches by command.
 */
const command = process.argv[2];

const handlers: Record<string, () => Promise<void>> = {
  ingest: async () => (await import("./ingest.js")).main(),
  "weekly-digest": async () => (await import("./digest.js")).main(),
};

const handler = handlers[command ?? ""];
if (!handler) {
  process.stderr.write(
    `Usage: npm run start <ingest|weekly-digest>\n` +
      `Got: ${command ?? "(no command)"}\n` +
      `Available: ${Object.keys(handlers).join(", ")}\n`,
  );
  process.exit(2);
}

await handler().catch((e: unknown) => {
  process.stderr.write(
    `${command} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  process.exit(1);
});

// Empty export so TypeScript treats this as a module (required for top-level await).
export {};
