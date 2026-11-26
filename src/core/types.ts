export type Language = "py" | "rs" | "cpp";
export type NodeKind = "function" | "method" | "lambda" | "type" | "module" | "package" | "extern";
export type Ownership = "first_party" | "external";
export type ParsedState = "full" | "boundary" | "failed" | "none";
export type EdgeKind = "call" | "reference" | "import" | "include";
export type Confidence = "exact" | "possible" | "heuristic";

export interface SourceSite {
  file: string;
  line: number;
}

export interface DepGraphNode {
  id: string;
  lang: Language;
  kind: NodeKind;
  name: string;
  qualname: string;
  signature: string;
  unit: string;
  owner_type: string | null;
  file: string;
  range: [number, number, number, number];
  ownership: Ownership;
  parsed: ParsedState;
  exported: boolean;
  entry: boolean;
  boundary: "pyo3" | "pybind11" | "extern_c" | "ctypes" | "cffi" | null;
  pythonExport?: { module: string; name: string };
}

export interface DepGraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  confidence: Confidence;
  site: SourceSite | null;
  note: string | null;
  source?: string;
}

export interface Unit {
  id: string;
  lang: Language;
  name: string;
  root: string;
  files: string[];
}

export interface Extractor {
  lang: Language;
  discover(root: string): Unit[];
  symbols(unit: Unit): DepGraphNode[];
  edges(node: DepGraphNode): DepGraphEdge[];
  entries(unit: Unit): DepGraphNode[];
}

export interface BridgeAdapter {
  name: string;
  detect(root: string): boolean;
  resolve(): Array<{ from: string; to: string; confidence: Confidence }>;
}

export interface GraphStats {
  files: number;
  modules: number;
  packages: number;
  externalPackages: number;
  edges: number;
  entries: number;
  failed: number;
  parsedCoverage: number;
  edgeCoverage: number;
  functions?: number;
  calls?: number;
}

export interface AnalysisFailure {
  file: string;
  line: number;
  message: string;
  stage: "ast" | "pyright" | "cargo" | "rust-analyzer";
}

export interface DependencyGraph {
  version: 1;
  milestone: "M0" | "M1" | "M2";
  root: string;
  rootName: string;
  nodes: DepGraphNode[];
  edges: DepGraphEdge[];
  stats: GraphStats;
  failures?: AnalysisFailure[];
  parameters: {
    extractorVersion: string;
    pythonVersion: string;
    pyrightVersion?: string;
    rustAnalyzerVersion?: string;
    rustExtractorVersion?: string;
    platform: string;
    defaultDepth: number;
    excludedDirectories: string[];
  };
}

export type AnalyzeProgress =
  | { type: "start"; root: string; files: number }
  | { type: "file"; file: string; index: number; total: number; cached: boolean }
  | { type: "complete"; nodes: number; edges: number; durationMs: number }
  | { type: "failed"; error: string };

export interface AnalyzeOptions {
  outFile?: string;
  storageDir?: string;
  pythonExecutable?: string;
  pyrightExecutable?: string;
  pyrightArgs?: string[];
  rustAnalyzerExecutable?: string;
  rustAnalyzerArgs?: string[];
  useCache?: boolean;
  signal?: AbortSignal;
  verbose?: boolean;
  onProgress?: (event: AnalyzeProgress) => void;
  onLog?: (level: "INFO" | "DEBUG", message: string) => void;
}

export interface AnalyzeResult {
  graph: DependencyGraph;
  html: string;
  outFile: string | null;
  storageDir: string;
  logFile: string;
  durationMs: number;
  cache: {
    hits: number;
    misses: number;
  };
}
