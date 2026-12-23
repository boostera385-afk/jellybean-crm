/** Asks which JellyJar folders on this PC the CRM may update. Run by install.bat. */

const readline = require("readline");
const { findJellyJarFolder, listFolders, readFolders, saveFolders } = require("./jellyjar");

const input = readline.createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
async function ask(question) {
  process.stdout.write(question);
  const { value } = await lines.next();
  return value || "";
}

async function main() {
  console.log("Which JellyJar folder do your Incogniton profiles use?");
  console.log('It is shown under "Loaded from" on the JellyJar card (Details)');
  console.log("at chrome://extensions, for example C:\\JellyJar\\JellyJar\n");
  for (const { folder, version } of listFolders()) {
    console.log(`  Already added: ${folder} (${version ? `v${version}` : "JellyJar not found"})`);
  }
  for (;;) {
    const typed = (await ask("Paste a folder and press Enter (empty when done): ")).trim();
    if (!typed) break;
    const folder = findJellyJarFolder(typed);
    if (!folder) {
      console.log("  JellyJar was not found there. Check the path and try again.");
      continue;
    }
    const saved = readFolders();
    if (!saved.some((f) => f.toLowerCase() === folder.toLowerCase())) {
      saveFolders([...saved, folder]);
    }
    console.log(`  Added: ${folder}`);
  }
  if (!readFolders().length) {
    console.log("\nNo folder added. Launching profiles works, but the CRM can't update JellyJar.");
    console.log("Run install.bat again to add one.");
  }
  input.close();
}

main();
