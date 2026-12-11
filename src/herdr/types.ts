export type HerdrStatus = "working" | "idle" | "done" | "blocked" | "error" | null;

export interface HerdrTemplate {
  name: string;
  runnerId: string;
  filePath: string;
  command: string;
  description: string;
  ready: "status" | "quiet";
  submit?: string;
  stop?: string;
  pasteGapMs?: number;
  body: string;
  readOnly: boolean;
}

export interface HerdrLocator {
  version: 1;
  runId: string;
  terminalName: string;
  address?: string;
  template: string;
  cwd: string;
  machine?: string;
  reportPath: string;
  readOnly: boolean;
  baselinePorcelain: string | null;
  createdAt: number;
}

export interface HerdrTerminalInfo {
  /** The terminal's root program, as `hc get` reports it (after `--keep` recovery: what replaced it). */
  argv?: string[];
  /**
   * The template hc started the terminal from (`"direct"` for a raw command); null once `--keep` recovery
   * replaced the program with a shell (hc 0.1.23). Absent when hc did not say.
   */
  template?: string | null;
  address: string;
  id: string;
  name?: string;
  state: string;
  status: HerdrStatus;
  labels: Record<string, string>;
  cwd?: string;
  firstMessageSent?: boolean;
  firstMessageReason?: string;
  exitCode?: number | null;
}

export interface HerdrRunOptions {
  argv: string[];
  name?: string;
  cwd?: string;
  machine?: string;
  labels?: Record<string, string>;
  background?: boolean;
  keep?: boolean;
  outliveParent?: boolean;
  noParent?: boolean;
  noNotify?: boolean;
  timeoutSec?: number;
}

export interface HerdrRunResult {
  address: string;
  id: string;
  name?: string;
  firstMessageSent?: boolean;
  firstMessageReason?: string;
  raw?: unknown;
}

export interface HerdrEvent {
  type: string;
  address?: string;
  status?: HerdrStatus;
  state?: string;
  raw: Record<string, unknown>;
}

export interface HerdrSubscribeOptions {
  terminal?: string;
  labels?: Record<string, string>;
  onEvent: (event: HerdrEvent) => void;
  onError?: (error: Error) => void;
  signal?: AbortSignal;
}

export interface HerdrClient {
  run(options: HerdrRunOptions): Promise<HerdrRunResult>;
  get(target: string): Promise<HerdrTerminalInfo | null>;
  ls(options?: { all?: boolean; labels?: Record<string, string> }): Promise<HerdrTerminalInfo[]>;
  read(target: string, lines?: number): Promise<string>;
  send(target: string, text: string, options?: { ifStatus?: "idle" | "working" }): Promise<void>;
  interrupt(target: string): Promise<void>;
  keys(target: string, keys: string[]): Promise<void>;
  kill(target: string): Promise<void>;
  rm(target: string): Promise<void>;
  label(target: string, labels: Record<string, string>): Promise<void>;
  templates(): Promise<Array<{ name: string; command: string; description: string }>>;
  machines(): Promise<Array<{ name: string; status: string }>>;
  subscribeEvents(options: HerdrSubscribeOptions): () => void;
  appCommand?(command: string, payload?: Record<string, unknown>): Promise<string>;
}

export interface HerdrReportPayload {
  status: "completed" | "failed" | "blocked";
  summary?: string;
  output?: string;
  files?: string[];
  checks?: Array<{ cmd: string; exitCode: number }>;
  blockedReason?: string;
  /** Reviewers only: the review's verdict. Anything but "pass" or "fail" reads as undefined. */
  verdict?: "pass" | "fail";
}
