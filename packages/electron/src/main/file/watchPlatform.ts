/** Whether `fs.watch` covers a whole tree natively. Linux walks the tree with chokidar instead. */
export const supportsRecursiveWatch =
  process.platform === "darwin" || process.platform === "win32";
