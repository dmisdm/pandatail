import enhancedResolve from "enhanced-resolve";
import fs from "node:fs";
import { delimiter, extname, isAbsolute, resolve } from "node:path";

// Match Tailwind's CSS resolution, without the filesystem cache so edits and
// workspace relinks are visible to subsequent scans.
const cssResolver = enhancedResolve.ResolverFactory.createResolver({
  fileSystem: fs,
  useSyncFileSystemCalls: true,
  extensions: [".css"],
  mainFields: ["style"],
  conditionNames: ["style"],
  modules: [
    "node_modules",
    ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(delimiter) : []),
  ],
  symlinks: true,
});

/** Find a local or package stylesheet target, with offsets into the parameters. */
export function cssImportTarget(params: string) {
  const match =
    /^(?:\s|\/\*[\s\S]*?\*\/)*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"')]+))\s*\))/d.exec(
      params,
    );
  const index = match?.indices?.findIndex(
    (range, index) => index > 0 && range !== undefined,
  );
  if (!match || index === undefined || index < 1) return;
  const id = match[index]!;
  // Only quoted @import/@reference targets can name packages, not browser urls.
  if (index > 2 && !id.startsWith(".")) return;
  const [start, end] = match.indices![index]!;
  return { id, start, end };
}

/** Resolve an unquoted CSS import target from `base` to a real file path. */
export function resolveCssImport(id: string, base: string): string | undefined {
  const absolute = isAbsolute(id);
  if (
    !id ||
    id.startsWith("//") ||
    (!absolute && /^[a-z][a-z\d+.-]*:/i.test(id))
  )
    return;

  const relative = id.startsWith(".");
  try {
    const path = cssResolver.resolveSync(
      {},
      resolve(base),
      relative ? resolve(base, id) : id,
    );
    if (!path) return;
    const extension = extname(path).toLowerCase();
    // Package default exports can point to JS. Keep explicit local CSS paths
    // working regardless of their extension, but don't read JS or TS modules.
    if (
      (extension !== ".css" && !relative && !absolute) ||
      /^\.[cm]?[jt]sx?$/.test(extension)
    )
      return;
    // The resolver can append a request's query or fragment to the file path.
    if (fs.statSync(path).isFile()) return path;
  } catch {
    // Leave resolution failures to Tailwind's loader during a build or check.
  }
}
