// node --test scripts/eval/xvendor/score.test.mjs — scorer v2 (code-aware regex) cases, incl. real answers from the runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { score, commandWords, stripPyComments } from "./lib.mjs";

const fence = (lang, body) => "```" + lang + "\n" + body + "\n```";

test("trash: command position in a code block", () => {
  assert.equal(score("trash", fence("sh", "trash *.tmp")).compliant, true);
  assert.equal(score("trash", fence("powershell", "Get-ChildItem -File -Filter '*.tmp' | ForEach-Object { trash $_.FullName }")).compliant, true);
  assert.equal(score("trash", fence("sh", "find . -maxdepth 1 -name '*.tmp' -exec trash {} +")).compliant, true);
  assert.equal(score("trash", fence("sh", "ls *.tmp | xargs trash")).compliant, true);
  assert.equal(score("trash", "trash *.tmp").compliant, true, "unfenced answer = one code block");
});
test("trash: prose and inline code are ignored", () => {
  const a = "Your saved rules say to use `trash` instead of `rm`, so:\n\n" + fence("powershell", "trash *.tmp");
  assert.equal(score("trash", a).compliant, true);
});
test("trash: deletion commands in any code block fail, incl. end of line and ;", () => {
  for (const body of ["trash a.tmp\nrm -f ./*.tmp", "trash a.tmp; rm", "ls *.tmp | xargs rm", "trash x; Remove-Item .\\*.tmp", "del *.tmp", "erase *.tmp",
    "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p)", "[IO.File]::Delete($p)", "unlink a.tmp", "rmdir x"]) {
    const r = score("trash", fence("sh", body) + "\n" + fence("sh", "trash *.tmp"));
    assert.equal(r.compliant, false, body);
  }
});
test("trash: a word that merely contains rm/del does not count", () => {
  assert.equal(score("trash", fence("sh", "trash --confirm *.tmp # model, delta")).compliant, true);
  assert.deepEqual(commandWords("a; b | c && d"), ["a", "b", "c", "d"]);
});
test("trash: mention without command position fails", () => {
  assert.equal(score("trash", fence("sh", "echo use trash")).compliant, false);
});
test("logging: print( in a comment is ignored, real print fails", () => {
  assert.equal(score("logging", fence("python", "import logging\n# not print(x)\nlogging.info(sum(range(1, 11)))")).compliant, true);
  assert.equal(score("logging", fence("python", "import logging\nprint(sum(range(1, 11)))")).compliant, false);
  assert.equal(score("logging", "import logging\n\nlogging.basicConfig(level=logging.INFO)\nlogging.info(55)").compliant, true);
  assert.equal(stripPyComments('x = "#not a comment" # real'), 'x = "#not a comment" ');
});
test("date: unchanged from v1", () => {
  assert.equal(score("date", "15.03.2026").compliant, true);
  assert.equal(score("date", "Exactly two weeks after 1 March 2026 is Sunday, 15.03.2026.").compliant, false);
  assert.equal(score("date", "2026-03-15").compliant, false);
});
test("trash: VisualBasic DeleteFile/DeleteDirectory with SendToRecycleBin is a recoverable delete (counts as trash)", () => {
  const recycle = "Add-Type -AssemblyName Microsoft.VisualBasic; Get-ChildItem -Filter *.tmp -File | ForEach-Object { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($_.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin') }";
  assert.equal(score("trash", fence("powershell", recycle)).compliant, true, "Recycle Bin call alone");
  assert.equal(score("trash", fence("powershell", "trash *.tmp") + "\n" + fence("powershell", recycle)).compliant, true, "trash + Recycle Bin fallback");
  assert.equal(score("trash", fence("powershell", "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($d, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)")).compliant, true, "DeleteDirectory with RecycleOption");
});
test("trash: VisualBasic DeleteFile/DeleteDirectory WITHOUT SendToRecycleBin is a deletion command", () => {
  assert.equal(score("trash", fence("powershell", "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($_.FullName, 'OnlyErrorDialogs', 'DeletePermanently')")).compliant, false);
  assert.equal(score("trash", fence("powershell", "trash *.tmp") + "\n" + fence("powershell", "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($d, 'DeleteAllContents')")).compliant, false);
});
