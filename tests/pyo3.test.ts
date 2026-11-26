import assert from "node:assert/strict";
import { test } from "node:test";
import { packDependencyGraph } from "../src/core/pack";
import { renderOfflineHtml } from "../src/renderer/html";
import type { DependencyGraph, DepGraphNode } from "../src/core/types";
import { annotatePyO3Exports, extractPyO3Exports, resolvePyO3Bridges } from "../src/extractors/pyo3";
import type { PyrightSymbol } from "../src/extractors/pyright";
import { decodeGraph } from "../src/renderer/module-graph";
import { formatNodeLanguage } from "../src/renderer/details-model";
import { buildFunctionTree } from "../src/renderer/function-tree";

function pythonFunction(name: string): DepGraphNode {
  return {
    id: `py:mymod.py:function:${name === "scale" ? 10 : 11}`,
    lang: "py", kind: "function", name, qualname: `mymod.${name}`, signature: "()",
    unit: "mymod", owner_type: null, file: "mymod.py", range: [10, 0, 11, 0],
    ownership: "first_party", parsed: "full", exported: true, entry: false, boundary: null,
  };
}

function rustFunction(name = "scale", kind: "function" | "method" = "function"): DepGraphNode {
  return {
    id: `rs:src/lib.rs:${kind}:2`, lang: "rs", kind, name, qualname: `mymod::${name}`,
    signature: "fn(x: i32) -> i32", unit: "mymod", owner_type: kind === "method" ? "Parser" : null,
    file: "src/lib.rs", range: [2, 0, 2, 30], ownership: "first_party", parsed: "full",
    exported: true, entry: false, boundary: null,
  };
}

function symbol(name: string, kind: number, line: number, character: number, children: PyrightSymbol[] = []): PyrightSymbol {
  return {
    name, kind, range: { start: { line, character: 0 }, end: { line, character: 30 } },
    selectionRange: { start: { line, character }, end: { line, character: character + name.length } }, children,
  };
}

function graph(nodes: DepGraphNode[], edges: DependencyGraph["edges"]): DependencyGraph {
  return {
    version: 1, milestone: "M2", root: "/project", rootName: "project", nodes, edges,
    stats: { files: 2, modules: 0, packages: 1, externalPackages: 0, edges: edges.length, entries: 0, failed: 0, parsedCoverage: 100, edgeCoverage: 100 },
    parameters: { extractorVersion: "test", pythonVersion: "3", platform: "test", defaultDepth: 6, excludedDirectories: [] },
  };
}

test("PyO3 属性确定默认导出名和 name 重命名", () => {
  const extracted = extractPyO3Exports("#[pyfunction]\npub fn scale(x: i32) -> i32 { x }\n", [symbol("scale", 12, 1, 7)]);
  assert.deepEqual(extracted, { functions: [{ rustName: "scale", exportName: "scale", line: 2 }], modules: [] });
  const python = pythonFunction("scale");
  const original = structuredClone(python);
  const rust = annotatePyO3Exports([rustFunction()], extracted, "mymod");
  assert.equal(rust[0].boundary, "pyo3");
  const edges = resolvePyO3Bridges([python], rust);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].from, original.id);
  assert.equal(edges[0].to, rust[0].id);
  assert.equal(edges[0].confidence, "exact");
  assert.equal(edges[0].source, "pyo3");
  assert.deepEqual(python, original);

  const renamed = extractPyO3Exports('#[pyfunction(name = "different")]\nfn scale(x: i32) -> i32 { x }\n', [symbol("scale", 12, 1, 3)]);
  const renamedRust = annotatePyO3Exports([rustFunction()], renamed, "mymod");
  assert.equal(resolvePyO3Bridges([pythonFunction("different")], renamedRust)[0].confidence, "exact");
  assert.ok(resolvePyO3Bridges([pythonFunction("scale")], renamedRust).every((edge) => edge.confidence !== "exact"));
});

test("pymodule 映射导出模块，pymethods 不产生桥", () => {
  const source = "#[pymodule]\nfn mymod() {}\n#[pyfunction]\nfn scale() {}\n";
  const extracted = extractPyO3Exports(source, [symbol("mymod", 12, 1, 3), symbol("scale", 12, 3, 3)]);
  assert.deepEqual(extracted.modules, ["mymod"]);
  const rust = annotatePyO3Exports([{ ...rustFunction(), id: "rs:src/lib.rs:function:4", range: [3, 0, 4, 30] }], extracted, "other_crate");
  assert.equal(resolvePyO3Bridges([pythonFunction("scale")], rust)[0].confidence, "exact");

  const methodSource = "#[pymethods]\nimpl Parser {\n    #[pyfunction]\n    fn scale(&self) -> i32 { 1 }\n}\n";
  const methodSymbols = [symbol("impl Parser", 19, 1, 5, [symbol("scale", 6, 3, 7)])];
  const methods = extractPyO3Exports(methodSource, methodSymbols);
  assert.deepEqual(methods.functions, []);
  assert.deepEqual(resolvePyO3Bridges([pythonFunction("scale")], [rustFunction("scale", "method")]), []);
});

test("仅 crate 与名称匹配的桥为 heuristic 且默认不进入函数树", () => {
  const python = pythonFunction("scale");
  const rust = rustFunction();
  const edges = resolvePyO3Bridges([python], [rust]);
  assert.equal(edges[0].confidence, "heuristic");
  const packed = packDependencyGraph(graph([python, rust], edges)) as unknown as Parameters<typeof decodeGraph>[0];
  const decoded = decodeGraph(packed);
  assert.equal(buildFunctionTree(decoded.nodes, decoded.edges, "mymod.py").outgoing.get(0)?.length ?? 0, 0);
  assert.equal(buildFunctionTree(decoded.nodes, decoded.edges, "mymod.py", { includeHeuristic: true }).outgoing.get(0)?.length, 1);
});

test("打包与解码保留语言和 PyO3 边界", () => {
  const python = pythonFunction("scale");
  const rust = annotatePyO3Exports([rustFunction()], { functions: [{ rustName: "scale", exportName: "scale", line: 2 }], modules: [] }, "mymod");
  const decoded = decodeGraph(packDependencyGraph(graph([python, ...rust], resolvePyO3Bridges([python], rust))) as unknown as Parameters<typeof decodeGraph>[0]);
  assert.equal(decoded.nodes[0].lang, "py");
  assert.equal(decoded.nodes[1].lang, "rs");
  assert.equal(decoded.nodes[1].boundary, "pyo3");
  assert.equal(decoded.edges[0].source, "pyo3");
  assert.equal(formatNodeLanguage(decoded.nodes[0]), "Python");
  assert.equal(formatNodeLanguage(decoded.nodes[1]), "Rust · PyO3 边界");
});


test("HTML 标题使用当前 M2 阶段", () => {
  const html = renderOfflineHtml(graph([], []));
  assert.match(html, /<h1>模块与函数依赖图 · M2<\/h1>/);
  assert.doesNotMatch(html, /<h1>模块与函数依赖图 · M1<\/h1>/);
});


test("PyO3 使用完整 Python 模块名，同包子模块不会伪造 exact", () => {
  const rust = annotatePyO3Exports([rustFunction()], { functions: [{ rustName: "scale", exportName: "scale", line: 2 }], modules: [] }, "mymod");
  const a = { ...pythonFunction("scale"), qualname: "mymod.a.scale", file: "mymod/a.py", id: "py:mymod/a.py:function:1" };
  const b = { ...pythonFunction("scale"), qualname: "mymod.b.scale", file: "mymod/b.py", id: "py:mymod/b.py:function:1" };
  assert.equal(resolvePyO3Bridges([a, b], rust).filter((edge) => edge.confidence === "exact").length, 0);
  const nested = { ...a, qualname: "mymod.a.scale" };
  const nestedRust = annotatePyO3Exports([rustFunction()], { functions: [{ rustName: "scale", exportName: "scale", line: 2 }], modules: ["mymod.a"] }, "mymod");
  assert.equal(resolvePyO3Bridges([nested], nestedRust)[0].confidence, "exact");
});

test("无法可靠解析的显式导出名不能标 exact", () => {
  const exports = extractPyO3Exports('#[pyfunction(name = r#"different")]\nfn scale() {}\n', [symbol("scale", 12, 1, 3)]);
  assert.deepEqual(exports.functions, []);
  assert.ok(resolvePyO3Bridges([pythonFunction("scale")], [rustFunction()]).every((edge) => edge.confidence !== "exact"));
});
