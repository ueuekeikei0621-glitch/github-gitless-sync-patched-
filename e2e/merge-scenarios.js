// "Merge automatically": a note edited on two devices, or by Claude and on a
// device, before either synced. The edits of both sides end up in it without
// the conflict view, and nothing typed is lost. Starts from an empty
// repository.
// Usage: node e2e/merge-scenarios.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const obsidian = require("./obsidian-mock");
const { FakeGitHub, Phone, git } = require("./lib");

let failures = 0;
function check(cond, message) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${message}`);
  if (!cond) failures++;
}
function section(title) { console.log(`\n== ${title}`); }

const root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-e2e-"));
const remote = path.join(root, "remote.git");
execFileSync("git", ["init", "--quiet", "--bare", remote]);
const fake = new FakeGitHub(remote);
obsidian.setRequestHandler((req) => fake.handle(req));

const noErrors = (r) => !r.notices.some((n) => n.startsWith("Error"));
const logged = (r, message) => r.log.some((e) => e.message === message);
const quiet = (r) => noErrors(r) && !r.notices.some((n) => n.includes("changed in the same place"));

// A device set up from the repository as it is now
async function newDevice(name) {
  const now = fake.manifest();
  const files = {};
  for (const [p, entry] of Object.entries(now.files)) {
    if (entry.deleted || entry.sha === null || p.split("/").some((s) => s.startsWith("."))) continue;
    files[p] = git(remote, ["cat-file", "blob", entry.sha]);
  }
  const device = new Phone(path.join(root, name));
  await device.init(files, now);
  device.vault.iosLike = true;
  device.settings.conflictHandling = "merge";
  return device;
}

const NOTE = "# 鼻血\n\n## 対応\n小鼻をつまんで前かがみ。冷やす。\n\n## 薬\nトランサミン\n\n## メモ\n";

async function main() {
  const iphone = new Phone(path.join(root, "iphone"));
  await iphone.init({
    "鼻血.md": NOTE,
    "買い物.md": "牛乳\n卵\n",
    "予定.md": "月曜 外来\n火曜 当直\n",
    "消す.md": "古いメモ\n",
    "表.md": "|品目|数|\n|---|---|\n|牛乳|2|\n\nメモ\n",
    "図.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
  }, { lastSync: 0, files: {} });
  iphone.vault.iosLike = true;
  iphone.settings.conflictHandling = "merge";
  // The photo came from the repository, so it syncs like a note
  iphone.settings.keepMediaLocal = false;
  await iphone.manager.firstSync();
  let r = await iphone.sync();
  check(noErrors(r) && fake.file("鼻血.md") === NOTE, "the iPhone's notes are on GitHub");
  const ipad = await newDevice("ipad");
  ipad.settings.keepMediaLocal = false;
  r = await ipad.sync();
  check(noErrors(r) && ipad.read("鼻血.md") === NOTE, "the iPad has them too");

  section("1. Different parts of a note edited on two devices");
  await iphone.edit("鼻血.md", NOTE + "iPhoneで追記\n");
  await ipad.edit("鼻血.md", NOTE.replace("トランサミン", "トランサミン 250mg"));
  r = await iphone.sync();
  check(quiet(r), "the iPhone syncs first");
  const both = NOTE.replace("トランサミン", "トランサミン 250mg") + "iPhoneで追記\n";
  let seen = ipad.conflicts.length;
  r = await ipad.sync();
  check(quiet(r) && ipad.conflicts.length === seen, "the iPad syncs: no conflict view, no notice");
  check(fake.file("鼻血.md") === both && ipad.read("鼻血.md") === both, "GitHub and the iPad have both edits");
  check(logged(r, "Merged conflicts"), "the merge is in the log");
  r = await iphone.sync();
  check(quiet(r) && iphone.read("鼻血.md") === both, "the iPhone gets them at its next sync");
  r = await ipad.sync();
  check(logged(r, "Nothing to sync"), "then the iPad has nothing to do");
  r = await iphone.sync();
  check(logged(r, "Nothing to sync"), "nor the iPhone");

  section("2. Two places of the same paragraph");
  const para = both.replace("小鼻をつまんで前かがみ。冷やす。", "小鼻を強くつまんで前かがみ。冷やす。");
  await iphone.edit("鼻血.md", para);
  await ipad.edit("鼻血.md", both.replace("冷やす。", "首を冷やす。"));
  await iphone.sync();
  r = await ipad.sync();
  const paraBoth = para.replace("冷やす。", "首を冷やす。");
  check(quiet(r) && fake.file("鼻血.md") === paraBoth && ipad.read("鼻血.md") === paraBoth,
    "both edits are in the paragraph, no notice");
  await iphone.sync();

  section("3. The same words changed on both devices");
  await iphone.edit("予定.md", "月曜 外来\n火曜 休み\n");
  await ipad.edit("予定.md", "月曜 外来\n火曜 学会\n");
  await iphone.sync();
  seen = ipad.conflicts.length;
  r = await ipad.sync();
  const kept = "月曜 外来\n火曜 休み\n火曜 学会\n";
  check(noErrors(r) && ipad.conflicts.length === seen, "no conflict view");
  check(fake.file("予定.md") === kept && ipad.read("予定.md") === kept,
    "both versions of the line are kept, the one on GitHub first");
  check(r.notices.some((n) => n.startsWith("予定.md changed in the same place")), "a notice says so");
  r = await iphone.sync();
  check(quiet(r) && iphone.read("予定.md") === kept, "the iPhone gets the note with both");
  r = await ipad.sync();
  check(logged(r, "Nothing to sync"), "and that's settled");

  section("4. Claude edits a note the iPhone is editing");
  fake.externalCommit({ write: { "買い物.md": "牛乳\n卵\nパン（Claude）\n" }, message: "買い物にパンを足す" });
  await iphone.edit("買い物.md", "牛乳 2本\n卵\n");
  r = await iphone.sync();
  check(quiet(r) && fake.file("買い物.md") === "牛乳 2本\n卵\nパン（Claude）\n" &&
    iphone.read("買い物.md") === "牛乳 2本\n卵\nパン（Claude）\n", "Claude's line and the iPhone's edit are both in");
  await ipad.sync();

  section("5. Deleted on the iPhone while edited on the iPad");
  await iphone.remove("消す.md");
  await iphone.sync();
  await ipad.edit("消す.md", "古いメモ\nまだ要る\n");
  r = await ipad.sync();
  check(quiet(r) && fake.file("消す.md") === "古いメモ\nまだ要る\n" && ipad.read("消す.md") === "古いメモ\nまだ要る\n",
    "the edited note comes back on GitHub");
  r = await iphone.sync();
  check(noErrors(r) && iphone.read("消す.md") === "古いメモ\nまだ要る\n", "and on the iPhone");

  section("6. A table realigned on one device, a cell edited on the other");
  const padded = "| 品目 | 数  |\n| ---- | --- |\n| 牛乳 | 2   |\n\nメモ\n";
  await iphone.edit("表.md", padded);
  await ipad.edit("表.md", "|品目|数|\n|---|---|\n|牛乳|3|\n\nメモ\n");
  await iphone.sync();
  r = await ipad.sync();
  check(quiet(r) && fake.file("表.md") === "|品目|数|\n|---|---|\n|牛乳|3|\n\nメモ\n",
    "the edit wins over the realignment, and the table isn't doubled");
  await iphone.sync();

  section("7. A photo changed on both devices");
  const fromIphone = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
  const fromIpad = Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 7, 7, 7]);
  iphone.vault.writeFile("図.png", fromIphone);
  await iphone.vault.flush();
  ipad.vault.writeFile("図.png", fromIpad);
  await ipad.vault.flush();
  await iphone.sync();
  seen = ipad.conflicts.length;
  r = await ipad.sync();
  const copies = fs.readdirSync(ipad.root).filter((n) => n.startsWith("図（端末の版 "));
  check(noErrors(r) && ipad.conflicts.length === seen, "no conflict view, and the sync doesn't stop on iOS");
  check(Buffer.compare(fs.readFileSync(path.join(ipad.root, "図.png")), fromIphone) === 0,
    "the photo on GitHub takes its place");
  check(copies.length === 1 && Buffer.compare(fs.readFileSync(path.join(ipad.root, copies[0])), fromIpad) === 0,
    "the iPad's version is kept next to it");
  r = await ipad.sync();
  check(noErrors(r) && fake.bytes(copies[0]) !== null, "and goes up like any new file");
  await iphone.sync();

  section("8. Typing on while the merge is committed");
  await iphone.edit("鼻血.md", paraBoth + "iPhone 1行目\n");
  await iphone.sync();
  await ipad.edit("鼻血.md", paraBoth.replace("# 鼻血", "# 鼻血・鼻出血"));
  // The iPad's user goes on typing just as its sync commits
  fake.once("PATCH git/refs", async () => {
    fs.writeFileSync(path.join(ipad.root, "鼻血.md"),
      paraBoth.replace("# 鼻血", "# 鼻血・鼻出血").replace("## 薬", "## 薬（小児は量を減らす）"));
  });
  r = await ipad.sync();
  const merged = paraBoth.replace("# 鼻血", "# 鼻血・鼻出血") + "iPhone 1行目\n";
  const typed = merged.replace("## 薬", "## 薬（小児は量を減らす）");
  check(quiet(r) && fake.file("鼻血.md") === merged, "the merge goes up");
  check(ipad.read("鼻血.md") === typed, "and what was typed meanwhile stays in the note on the iPad");
  r = await ipad.sync();
  check(quiet(r) && fake.file("鼻血.md") === typed, "it goes up at the next sync");
  r = await iphone.sync();
  check(quiet(r) && iphone.read("鼻血.md") === typed, "and reaches the iPhone");

  section("9. The last synced version can't be fetched");
  await iphone.edit("買い物.md", "牛乳 2本\n卵\nパン（Claude）\nバター\n");
  await iphone.sync();
  await ipad.edit("買い物.md", "牛乳 2本\n卵 10個\nパン（Claude）\n");
  const lastSynced = JSON.parse(fs.readFileSync(path.join(ipad.root, ".obsidian/github-sync-metadata.json"))).files["買い物.md"].sha;
  fake.faults.push({ key: `GET git/blobs/${lastSynced}`, status: 500 });
  r = await ipad.sync();
  check(fake.faults.length === 0 && r.log.some((e) => e.message === "Couldn't get the last synced version"),
    "the iPad can't get the version it last synced");
  const kept2 = fake.file("買い物.md");
  check(noErrors(r) && kept2 === "牛乳 2本\n卵\n卵 10個\nパン（Claude）\nバター\n",
    "both edits are kept anyway: lines only one side has stay, the one on GitHub first");
  check(ipad.read("買い物.md") === kept2, "and the iPad has the same");

  section("10. Ask still opens the conflict view");
  await iphone.sync();
  await ipad.sync();
  ipad.settings.conflictHandling = "ask";
  await iphone.edit("予定.md", kept + "水曜 iPhone\n");
  await iphone.sync();
  await ipad.edit("予定.md", kept + "水曜 iPad\n");
  seen = ipad.conflicts.length;
  r = await ipad.sync();
  check(noErrors(r) && ipad.conflicts.length === seen + 1 && ipad.conflicts[seen].filePath === "予定.md",
    "the conflict view opens");
  check(fake.file("予定.md") === kept + "水曜 iPad\n", "and its resolution goes up");

  console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}  (work dir: ${root})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
