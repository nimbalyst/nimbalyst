// Quick Open and the Changes filter share this comma-separated mask syntax.
// A whole **/ component also matches zero directories. Relative masks match
// the entire supplied path or its basename.
function globToRegex(glob: string): RegExp {
  const normalized = glob.replace(/(^|\/)(?:\*\*\/){2,}/g, '$1**/');
  const pattern = normalized.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token, offset: number) => {
    switch (token) {
      case '**/':
        return offset === 0 || normalized[offset - 1] === '/' ? '(?:.*/)?' : '.*/';
      case '**':
        return '.*';
      case '*':
        return '[^/]*';
      case '?':
        return '[^/]';
      default:
        return '\\' + token;
    }
  });
  return new RegExp(`^${pattern}$`, 'i');
}

export function parseFileMask(mask: string | null | undefined): RegExp[] {
  if (!mask) return [];
  return mask
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(globToRegex);
}

export function matchesFileMask(filePath: string, patterns: RegExp[]): boolean {
  if (patterns.length === 0) return true;
  // Windows paths arrive back-slashed (main runs `path.normalize`). Without
  // this the basename split finds no separator, so the whole absolute path is
  // treated as the filename: `*.md` still matches it but `Ch0*.md` never can,
  // which is the extension-only filtering reported in #1196.
  const normalizedPath = filePath.replace(/\\/g, '/');
  const basename = normalizedPath.split('/').pop() ?? normalizedPath;
  return patterns.some((re) => re.test(basename) || re.test(normalizedPath));
}
