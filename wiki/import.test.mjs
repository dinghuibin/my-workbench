import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { importWikis } from "./import.mjs";

async function setup(t) {
  const base = await mkdtemp(join(await realpath(tmpdir()), "donggong-wiki-import-"));
  t.after(() => rm(base, { recursive: true }));
  const dataRoot = join(base, "target data");
  const makeWiki = async (wiki) => {
    const path = join(base, wiki);
    const dir = join(path, "tiddlers");
    await mkdir(dir, { recursive: true });
    const put = (file, text) => writeFile(join(dir, file), text);
    return { wiki, path, dir, put };
  };
  return { base, dataRoot, makeWiki };
}

async function contents(dir) {
  return Promise.all((await readdir(dir)).sort().map(async (file) => JSON.parse(await readFile(join(dir, file), "utf8"))));
}

const cliPath = fileURLToPath(new URL("./import.mjs", import.meta.url));
const runCli = (...args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });

test("preserves multiline Markdown and wikitext, sidecars and exact binary assets", async (t) => {
  const { dataRoot, makeWiki } = await setup(t);
  const wiki = await makeWiki("丞相府　笔记");
  const old = "!! 标题\r\n\r\n[[跨条目]] <<my-macro>>\r\n";
  const markdown = "# 小记\r\n\r\n[[链接]]\n[img[../图.png]]\r\n";
  const json = JSON.stringify([{ title: "not a separate tiddler", text: "keep literal" }]);
  const bytes = Buffer.from([0, 255, 128, 13, 10]);
  await wiki.put("old.tid", `title: 旧日记\r\ntags: 通知 [[多字 标 签]] 通知 foo bar\r\nmodified: 20260412100000000\r\n\r\n${old}`);
  await wiki.put("title.md", markdown);
  await wiki.put("title.md.meta", "title: 日记\ntype: text/x-markdown\nsource-url: https://example.com/a:b\ncustom: 中文\n");
  await wiki.put("records.json", json);
  await wiki.put("records.json.meta", "title: JSON 笔记\ntype: application/json\n");
  await wiki.put("extensionless", "console.log(1)\n");
  await wiki.put("extensionless.meta", "title: 函数\ntype: text/javascript\n");
  await wiki.put("a.png", bytes);
  await wiki.put("a.png.meta", "title: ../图.png\ntype: image/png\n");
  await wiki.put("b.tid", `title: ../doc.pdf\ntype: application/pdf\n\n${bytes.toString("base64")}\n`);
  await wiki.put("empty.tid", "title: 空白\n");
  await wiki.put("config.tid", "title: $:/config/System\n\nignore");
  await wiki.put("trash.tid", "title: $:/trashbin/废稿\n\nignore");
  await wiki.put("trash2.tid", "title: other trash\ntags: $:/tags/trashbin\n\nignore");
  await mkdir(join(wiki.dir, "nested"));
  await wiki.put("nested/export.json", JSON.stringify([
    { title: "JSON导出", text: "!内容\r\n", tags: ["两个 词"], "other-field": "原样" },
    { title: "$:/config/JSON导出", text: "ignore" },
  ]));
  const options = { wikis: [wiki], dataRoot };
  const dry = await importWikis({ ...options, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.errors));
  assert.equal(dry.totals.planned, 8);
  assert.equal(dry.totals.written, 0);
  assert.equal(dry.totals.system, 2);
  assert.equal(dry.totals.trash, 2);
  await assert.rejects(readdir(dataRoot), { code: "ENOENT" });
  const report = await importWikis(options);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.totals.written, 8);
  assert.equal(report.totals.attachmentBytes, bytes.length * 2);
  const notesDir = join(dataRoot, "notes");
  const notes = Object.fromEntries((await contents(notesDir)).map((note) => [note.title, note]));
  const readBody = (title, extension) => {
    const note = notes[title];
    assert.equal(note.bodyFile, `${note.id}${extension}`);
    assert.equal(Object.hasOwn(note, "text"), false);
    return readFile(join(dataRoot, "bodies", note.bodyFile), "utf8");
  };
  assert.equal(await readBody("日记", ".md"), markdown);
  assert.equal(notes["日记"].format, "markdown");
  assert.deepEqual(notes["日记"].fields, { type: "text/x-markdown", "source-url": "https://example.com/a:b", custom: "中文" });
  assert.deepEqual(notes["日记"].source, { wiki: wiki.wiki, file: "title.md", title: "日记", metaFile: "title.md.meta" });
  assert.equal(await readBody("旧日记", ".wiki"), old);
  assert.equal(notes["旧日记"].format, "wikitext");
  assert.deepEqual(notes["旧日记"].tags, ["通知", "多字 标 签", "foo bar"]);
  assert.equal(notes["旧日记"].fields.modified, "20260412100000000");
  assert.equal(await readBody("JSON 笔记", ".txt"), json);
  assert.equal(await readBody("函数", ".txt"), "console.log(1)\n");
  assert.equal(await readBody("空白", ".wiki"), "");
  assert.equal(notes["JSON导出"].source.index, 0);
  assert.equal(notes["JSON导出"].source.file, "nested/export.json");
  assert.ok((await readdir(notesDir)).every((name) => /^[0-9a-f]{32}\.json$/.test(name)));
  for (const title of ["../图.png", "../doc.pdf"]) {
    const note = notes[title];
    assert.equal(note.format, "binary");
    assert.equal(note.text, "");
    assert.equal(note.attachment.size, bytes.length);
    assert.match(note.attachment.file, /^[0-9a-f]{32}\.(?:png|pdf)$/);
    assert.deepEqual(await readFile(join(dataRoot, "assets", note.attachment.file)), bytes);
  }
  const repeated = await importWikis(options);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.totals.written, 0);
  assert.equal(repeated.totals.existing, 8);
  assert.equal(await readFile(join(wiki.dir, "title.md"), "utf8"), markdown);
});

test("logs title collisions and refuses to replace edited notes or assets", async (t) => {
  const { dataRoot, makeWiki } = await setup(t);
  const one = await makeWiki("one");
  const two = await makeWiki("two");
  await one.put("app.tid", "title: 同名\n\none");
  await one.put("bpp.tid", "title: 同名\n\ntwo");
  await two.put("app.tid", "title: 同名\n\nthree");
  await two.put("a.png", Buffer.from([1, 2, 3]));
  const options = { wikis: [one, two], dataRoot };
  const report = await importWikis(options);
  assert.equal(report.ok, true);
  assert.equal(report.conflicts.length, 2);
  assert.ok(report.conflicts.every(({ kind }) => kind === "duplicate-title"));
  const notesDir = join(dataRoot, "notes");
  const notes = await contents(notesDir);
  assert.equal(notes.length, 4);
  const textBySource = await Promise.all(notes.filter(({ title }) => title === "同名")
    .map(({ bodyFile }) => readFile(join(dataRoot, "bodies", bodyFile), "utf8")));
  assert.deepEqual(textBySource.sort(), ["one", "three", "two"]);
  const edited = notes.find(({ source }) => source.wiki === "one" && source.file === "app.tid");
  edited.fields.localEdit = "Edited locally";
  const editedPath = join(notesDir, `${edited.id}.json`);
  await writeFile(editedPath, JSON.stringify(edited));
  const editedBody = join(dataRoot, "bodies", notes.find(({ source }) => source.file === "bpp.tid").bodyFile);
  await writeFile(editedBody, "Changed body");
  const asset = join(dataRoot, "assets", notes.find((note) => note.attachment).attachment.file);
  await writeFile(asset, Buffer.from([1, 1, 1]));
  const repeated = await importWikis(options);
  assert.equal(repeated.ok, false);
  assert.deepEqual(repeated.conflicts.map(({ kind }) => kind).sort(), [
    "duplicate-title", "duplicate-title", "existing-asset-differs", "existing-body-differs", "existing-note-differs",
  ]);
  assert.equal(repeated.totals.written, 0);
  assert.equal(JSON.parse(await readFile(editedPath, "utf8")).fields.localEdit, "Edited locally");
  assert.equal(await readFile(editedBody, "utf8"), "Changed body");
  assert.deepEqual(await readFile(asset), Buffer.from([1, 1, 1]));
});

test("adopts an identical orphan body and refuses to adopt a differing one", async (t) => {
  const { dataRoot, makeWiki } = await setup(t);
  const wiki = await makeWiki("main");
  await wiki.put("note.md", "# 原文\n");
  const options = { wikis: [wiki], dataRoot };
  assert.equal((await importWikis(options)).ok, true);
  const notesDir = join(dataRoot, "notes");
  const [note] = await contents(notesDir);
  const notePath = join(notesDir, `${note.id}.json`);
  const bodyPath = join(dataRoot, "bodies", note.bodyFile);
  await rm(notePath);
  const recovered = await importWikis(options);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.totals.written, 1);
  assert.deepEqual(await contents(notesDir), [note]);
  await rm(notePath);
  await writeFile(bodyPath, "local data");
  const conflicting = await importWikis(options);
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.conflicts[0].kind, "existing-body-differs");
  assert.deepEqual(await readdir(notesDir), []);
  assert.equal(await readFile(bodyPath, "utf8"), "local data");
});

test("reports unknown formats, invalid bytes and dangling metadata without silent omissions", async (t) => {
  const { dataRoot, makeWiki } = await setup(t);
  const wiki = await makeWiki("库");
  await wiki.put("unknown.weird", "unknown data");
  await wiki.put("bad.tid", "title: bad\ntype: application/pdf\n\n???");
  await wiki.put("bad-utf8.tid", Buffer.from([255]));
  await wiki.put("orphan.txt.meta", "title: orphan");
  await wiki.put("plain.tid", "title: fine\n\nok");
  await wiki.put("external.tid", "title: external\ntype: image/png\n_canonical_uri: ../../outside.png\n");
  await wiki.put("malformed.json", JSON.stringify([{ title: "a", text: 42 }]));
  const report = await importWikis({ wikis: [wiki], dataRoot, dryRun: true });
  assert.equal(report.ok, false);
  assert.equal(report.totals.planned, 2);
  assert.deepEqual(report.errors.map(({ file }) => file).sort(), ["bad-utf8.tid", "bad.tid", "malformed.json", "orphan.txt.meta", "unknown.weird"]);
  assert.deepEqual(report.warnings.map(({ kind }) => kind), ["external-uri-not-followed"]);
  const cli = runCli("--data-root", dataRoot, "--wiki", `库=${wiki.path}`, "--dry-run");
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, false);
  await assert.rejects(readdir(dataRoot), { code: "ENOENT" });
});

test("rejects source/destination symlinks and never follows a file specification", async (t) => {
  const { base, dataRoot, makeWiki } = await setup(t);
  const wiki = await makeWiki("main");
  const external = join(base, "outside");
  await mkdir(external);
  await writeFile(join(external, "secret.tid"), "title: Secret\n\nnot for import");
  await symlink(join(external, "secret.tid"), join(wiki.dir, "symlink.tid"));
  await symlink(external, join(wiki.dir, "nested"));
  await wiki.put("file.txt", "something");
  await symlink(join(external, "secret.tid"), join(wiki.dir, "file.txt.meta"));
  const dry = await importWikis({ dataRoot, wikis: [wiki], dryRun: true });
  assert.equal(dry.ok, false);
  assert.equal(dry.totals.planned, 0);
  assert.deepEqual(dry.errors.map(({ file }) => file).sort(), ["file.txt", "file.txt.meta", "nested", "symlink.tid"]);
  const alias = join(base, "source-alias");
  await symlink(wiki.path, alias);
  const invalid = await importWikis({ dataRoot, wikis: [{ wiki: "alias", path: alias }] });
  assert.equal(invalid.ok, false);
  await assert.rejects(importWikis({ dataRoot: join(wiki.path, "out"), wikis: [wiki] }), /must not overlap/);
  await mkdir(dataRoot);
  await symlink(external, join(dataRoot, "notes"));
  await assert.rejects(importWikis({ dataRoot, wikis: [wiki] }), /symlink/);
  await wiki.put("tiddlywiki.files", JSON.stringify({ tiddlers: [{ file: "../../outside/secret.tid" }] }));
  const specification = await importWikis({ dataRoot: join(base, "new"), wikis: [wiki] });
  assert.equal(specification.totals.planned, 0);
  assert.match(specification.errors[0].message, /specifications are unsupported/);
  assert.deepEqual(await readdir(external), ["secret.tid"]);
});

test("an invalid output parent is never created and CLI documents explicit arguments", async (t) => {
  const { base, makeWiki } = await setup(t);
  const wiki = await makeWiki("main");
  await wiki.put("note.tid", "title: Note\n\nBody");
  const parent = join(base, "absent");
  await assert.rejects(importWikis({ dataRoot: join(parent, "new"), wikis: [wiki] }), /Missing directory/);
  await assert.rejects(readdir(parent), { code: "ENOENT" });
  assert.equal(runCli().status, 2);
  const help = runCli("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--wiki NAME=PATH/);
});
