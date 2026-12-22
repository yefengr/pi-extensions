import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import test from "node:test";

test("Windows package jobs share Node limits and participate in the reusable required gate", async () => {
  const root = JSON.parse(await readFile("package.json", "utf8"));
  const workflow = await readFile(".github/workflows/ci.yml", "utf8");
  // biome-ignore lint/complexity/noAdjacentSpacesInRegex: 两个空格是 YAML 缩进，必须原样匹配
  const windows = /^  windows:[\s\S]*?(?=^  verify:)/m.exec(workflow)?.[0];
  assert.ok(windows, "Windows checks must not be a separate optional workflow");
  assert.match(windows, /runs-on: windows-/);
  assert.match(windows, /runtime: \[primary, minimum\]/);
  assert.match(windows, /node-version-file: \.node-version/);
  assert.equal(/node-version: "([^"]+)"/.exec(windows)?.[1], root.engines.node.replace(/^>=/, ""));
  const windowsPackages = ["pi-monitor", "pi-worktree", "pi-subagents", "pi-task-status"];
  for (const script of ["typecheck", "lint", "test"]) {
    const command = new RegExp(`^\\s*run: npm (?:run )?${script} .*$`, "m").exec(windows)?.[0];
    assert.ok(command, `windows job must run ${script}`);
    for (const name of windowsPackages) {
      assert.ok(command.includes(`-w @yefengr/${name}`), `windows ${script} must cover ${name}`);
    }
  }
  // biome-ignore lint/complexity/noAdjacentSpacesInRegex: 两个空格是 YAML 缩进，必须原样匹配
  const gate = /^  verify:[\s\S]*$/m.exec(workflow)?.[0] ?? "";
  assert.match(gate, /needs: \[[^\]]*windows[^\]]*\]/);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 这是 GitHub Actions 表达式的字面量
  assert.ok(gate.includes("WINDOWS: ${{ needs.windows.result }}"));
  assert.ok(gate.includes('test "$WINDOWS" = success'));
  const release = await readFile(".github/workflows/release.yml", "utf8");
  assert.match(release, /uses: \.\/\.github\/workflows\/ci\.yml/);
});

test("CI compat job and package engines share the minimum Node version", async () => {
  const root = JSON.parse(await readFile("package.json", "utf8"));
  const expected = root.engines.node.replace(/^>=/, "");
  const workflow = await readFile(".github/workflows/ci.yml", "utf8");
  const compat = /name: compat[\s\S]*?node-version: "([^"]+)"/.exec(workflow);
  assert.ok(compat, "compat job must pin a Node version");
  assert.equal(compat[1], expected, "compat job must match the root engines lower bound");
  const packageFiles = await Array.fromAsync(glob("packages/*/package.json"));
  assert.ok(packageFiles.length > 0, "Expected workspace package manifests");
  for (const file of packageFiles) {
    const pkg = JSON.parse(await readFile(file, "utf8"));
    assert.equal(pkg.engines?.node, root.engines.node, `${file} engines must match the root`);
  }
});
