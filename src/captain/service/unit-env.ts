import fs from "node:fs";
import os from "node:os";
import { type CommandRunner, firstLine } from "./exec.js";

/** What a check needs to build the service's environment (Q53 A). */
export interface ServiceEnvSource {
  run: CommandRunner;
  /** The `EnvironmentFile=` the unit loads. */
  envFile: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** The inside of a `$'...'` word: systemd writes `\n`, `\t`, `\\`, `\'`; the other C escapes are read too. */
function unC(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_, e: string) => {
    if (e[0] === "x") return String.fromCharCode(Number.parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(Number.parseInt(e, 8));
    return C_ESCAPES[e] ?? e;
  });
}

/**
 * `systemctl --user show-environment`: one `KEY=value` per line. systemd prints a value that needs quoting as
 * `$'...'` (`shell_maybe_quote` with `SHELL_ESCAPE_POSIX`), and a plain value never starts with `$'`, since
 * `$` and `'` always make it quoted.
 */
export function parseManagerEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    const key = line.slice(0, eq);
    if (eq <= 0 || !NAME.test(key)) continue;
    const raw = line.slice(eq + 1);
    out[key] = raw.startsWith("$'") && raw.endsWith("'") && raw.length >= 3 ? unC(raw.slice(2, -1)) : raw;
  }
  return out;
}

/**
 * An `EnvironmentFile=` as systemd reads it (`parse_env_file`): `#` and `;` start a comment line; `KEY=value`
 * with the key and the unquoted value trimmed; `'...'` literal; `"..."` where `\` escapes `"`, `\`, `` ` `` and `$`
 * only; outside quotes `\` escapes any character; a `\` before a newline joins the next line. An optional
 * `export ` is dropped, and a name that isn't a valid variable name is skipped.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && /[ \t\r\n]/.test(text[i] as string)) i++;
    if (i >= n) break;
    if (text[i] === "#" || text[i] === ";") {
      // A comment runs to the end of the line; `\` + newline continues it.
      while (i < n && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
      continue;
    }
    let key = "";
    while (i < n && text[i] !== "=" && text[i] !== "\n") key += text[i++];
    if (text[i] !== "=") continue;
    i++;
    key = key.trim().replace(/^export[ \t]+/, "");
    let value = "";
    let trailing = 0;
    while (i < n && (text[i] === " " || text[i] === "\t")) i++;
    while (i < n && text[i] !== "\n") {
      const c = text[i] as string;
      if (c === "'") {
        const end = text.indexOf("'", i + 1);
        const stop = end < 0 ? n : end;
        value += text.slice(i + 1, stop);
        i = stop + 1;
        trailing = 0;
      } else if (c === '"') {
        i++;
        while (i < n && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < n) {
            const d = text[i + 1] as string;
            if (d !== "\n") value += '"\\`$'.includes(d) ? d : `\\${d}`;
            i += 2;
          } else value += text[i++];
        }
        i++;
        trailing = 0;
      } else if (c === "\\") {
        if (i + 1 < n && text[i + 1] !== "\n") value += text[i + 1];
        i += 2;
        trailing = 0;
      } else {
        value += c;
        trailing = c === " " || c === "\t" ? trailing + 1 : 0;
        i++;
      }
    }
    if (NAME.test(key)) out[key] = trailing > 0 ? value.slice(0, -trailing) : value;
  }
  return out;
}

/** systemd sets these for every unit of a user manager, from the user's passwd entry (systemd.exec(5)). */
function userVars(): Record<string, string> {
  const u = os.userInfo();
  return { HOME: u.homedir, USER: u.username, LOGNAME: u.username, SHELL: u.shell ?? "/bin/sh" };
}

/**
 * Q53 A: the environment the unit runs in, so a check at start or resume sees what verify will see: the systemd
 * user manager's (`systemctl --user show-environment`), then the user's HOME, USER, LOGNAME and SHELL, then the env
 * file's lines, then the unit's pinned `PATH`. Nothing comes from the caller's shell. Throws when the user
 * manager can't be read: start then fails with that line, as it does when any `systemctl --user` step fails.
 * (systemd applies the env file after `Environment=`; `checkEnvFile` refuses a `PATH` there, so `PATH` is the
 * pinned one either way.)
 */
export function serviceEnv(pathEnv: string, src: ServiceEnvSource): NodeJS.ProcessEnv {
  const r = src.run("systemctl", ["--user", "show-environment"], { timeoutMs: 30_000 });
  if (r.status !== 0)
    throw new Error(
      `systemctl --user show-environment failed: ${firstLine(r)}; the proof check runs in the service's environment, which comes from the systemd user manager`,
    );
  let file = "";
  try {
    file = fs.readFileSync(src.envFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { ...parseManagerEnv(r.stdout), ...userVars(), ...parseEnvFile(file), PATH: pathEnv };
}
