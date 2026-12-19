// Minimal glob matcher for protectedGlobs. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Supported syntax (matched against repo-relative POSIX paths):
//   **      any sequence of characters, including "/" ("dir/**" also matches "dir")
//   *       any sequence of characters except "/"
//   ?       one character except "/"
//   [abc]   one character from the set; [!abc] or [^abc] negates; ranges like [a-z]
//   \x      a literal x
// A pattern without "/" matches the basename at any depth ("*.lock" matches
// "a/b/c.lock"), like .gitignore. A leading "/" or "./" anchors to the repo root.
// Paths are normalized first: backslashes, "./" segments and duplicate slashes
// are removed, and any path containing ".." is treated as matching every
// pattern (a patch that escapes the tree is always protected).

/** Normalize a repo-relative path. Returns null for paths that escape the tree. */
export function normalizePath(p) {
  let s = String(p).replace(/\\/g, "/");
  s = s.replace(/^(\.\/)+/, "").replace(/\/+/g, "/").replace(/^\//, "");
  const parts = [];
  for (const seg of s.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.join("/");
}

function escapeRe(c) {
  return /[\\^$.*+?()[\]{}|]/.test(c) ? `\\${c}` : c;
}

/** Compile one glob into a RegExp over normalized paths. */
export function globToRegExp(glob) {
  let g = String(glob);
  let anchored = false;
  if (g.startsWith("./")) {
    g = g.slice(2);
    anchored = true;
  } else if (g.startsWith("/")) {
    g = g.slice(1);
    anchored = true;
  }
  if (g.endsWith("/")) g += "**";
  if (!anchored && !g.includes("/")) g = `**/${g}`;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "\\" && i + 1 < g.length) {
      re += escapeRe(g[++i]);
    } else if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        const atSegmentStart = i - 2 < 0 || g[i - 2] === "/";
        if (atSegmentStart && g[i + 1] === "/") {
          i++; // "**/" matches zero or more whole directories
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const end = g.indexOf("]", i + 2);
      if (end === -1) {
        re += "\\[";
        continue;
      }
      let body = g.slice(i + 1, end);
      let neg = false;
      if (body[0] === "!" || body[0] === "^") {
        neg = true;
        body = body.slice(1);
      }
      body = body.replace(/[\\\]^]/g, (m) => `\\${m}`);
      re += neg ? `(?!/)[^${body}]` : `[${body}]`;
      i = end;
    } else re += escapeRe(c);
  }
  // "dir/**" also matches "dir" itself.
  if (re.endsWith("/.*")) re = `${re.slice(0, -3)}(?:/.*)?`;
  return new RegExp(`^${re}$`);
}

/** True when `path` matches `glob`. Paths escaping the tree match everything. */
export function matchGlob(glob, path) {
  const p = normalizePath(path);
  if (p === null) return true;
  return globToRegExp(glob).test(p);
}

/** The first glob in `globs` matching `path`, or null. */
export function firstMatch(globs, path) {
  for (const g of globs ?? []) if (matchGlob(g, path)) return g;
  return null;
}
