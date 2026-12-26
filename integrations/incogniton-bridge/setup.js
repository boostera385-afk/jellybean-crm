/**
 * Finds the JellyJar folder(s) of this PC. Run by install.bat. It only asks when
 * it can't find one by itself.
 */

const readline = require("readline");
const { addJellyJarFolders, discoverJellyJar } = require("./discover");
const {
  ensureManagedJellyJar,
  findJellyJarFolder,
  listFolders,
  newestLocalJellyJar,
  readFolders,
  upgradeFromLocalJellyJar,
} = require("./jellyjar");

async function main() {
  console.log("Looking for the JellyJar folder...");
  const { folders, certain, copies = [] } = discoverJellyJar();
  if (certain) addJellyJarFolders(folders);
  const known = listFolders().filter((f) => f.version);
  for (const { folder, version } of known) console.log(`  Found: ${folder} (v${version})`);
  if (known.length) return;

  const input = readline.createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  const ask = async (question) => {
    process.stdout.write(question);
    return ((await lines.next()).value || "").trim();
  };
  if (copies.length) {
    console.log("  Found, but maybe not the one your profiles use:");
    for (const copy of copies) console.log(`    ${copy}`);
  }
  if (folders.length && /^y/i.test(await ask("Do your profiles use this one? (y/n): "))) {
    addJellyJarFolders(folders);
    return input.close();
  }
  console.log('\nIt is shown under "Loaded from" on the JellyJar card (Details)');
  console.log("at chrome://extensions in any profile.\n");
  for (;;) {
    const typed = await ask("Paste that folder and press Enter (empty to skip): ");
    if (!typed) break;
    const folder = findJellyJarFolder(typed);
    if (folder) {
      addJellyJarFolders([folder]);
      console.log(`  Added: ${folder}`);
      break;
    }
    console.log("  JellyJar was not found there. Check the path and try again.");
  }
  input.close();
  if (!readFolders().length) console.log("\nSkipped. Run install.bat again to add it later.");
}

main()
  .then(() => {
    const requested = process.argv[2];
    if (!requested) return;
    const bundled = findJellyJarFolder(requested);
    if (!bundled) throw new Error("The JellyJar folder supplied to setup is missing or invalid.");
    const managed = ensureManagedJellyJar({ bundled });
    if (managed) console.log(`  The Bridge loads JellyJar from: ${managed}`);
    else if (!listFolders().some(({ version }) => version))
      throw new Error("Setup could not find a JellyJar folder in use on this PC.");
    const newest = newestLocalJellyJar(undefined, bundled);
    if (!newest) throw new Error("Setup could not find a complete JellyJar copy to install.");
    const results = upgradeFromLocalJellyJar(newest);
    for (const result of results) {
      console.log(
        result.ok
          ? `  Updated to JellyJar ${result.version}: ${result.folder}`
          : `  ${result.folder}: ${result.error}`,
      );
    }
    if (results.some((result) => !result.ok)) process.exitCode = 1;
  })
  .catch((err) => {
    console.error(`JellyJar setup: ${err.message}`);
    process.exitCode = 1;
  });
