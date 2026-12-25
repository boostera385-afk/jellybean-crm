/**
 * Finds the JellyJar folder(s) of this PC. Run by install.bat. It only asks when
 * it can't find one by itself.
 */

const readline = require("readline");
const { discoverJellyJar } = require("./discover");
const { findJellyJarFolder, listFolders, readFolders, saveFolders } = require("./jellyjar");

const add = (folders) => {
  const saved = readFolders();
  const known = new Set(saved.map((f) => f.toLowerCase()));
  saveFolders([...saved, ...folders.filter((f) => !known.has(f.toLowerCase()))]);
};

async function main() {
  console.log("Looking for the JellyJar folder...");
  const { folders, certain, copies = [] } = discoverJellyJar();
  if (certain) add(folders);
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
    add(folders);
    return input.close();
  }
  console.log('\nIt is shown under "Loaded from" on the JellyJar card (Details)');
  console.log("at chrome://extensions in any profile.\n");
  for (;;) {
    const typed = await ask("Paste that folder and press Enter (empty to skip): ");
    if (!typed) break;
    const folder = findJellyJarFolder(typed);
    if (folder) {
      add([folder]);
      console.log(`  Added: ${folder}`);
      break;
    }
    console.log("  JellyJar was not found there. Check the path and try again.");
  }
  input.close();
  if (!readFolders().length) console.log("\nSkipped. Run install.bat again to add it later.");
}

main();
